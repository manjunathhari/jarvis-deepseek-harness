//! The service's state and its background refreshers. Requests read memory;
//! only the timers touch the network.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use morning_core::text::clean_text;
use morning_core::{ChannelInfo, Device, Feed, LayoutOp, Quota, SearchItem, SearchResults, Snapshot, TileKind, TopStory, Video, Weather, apply, clean_scope};

use crate::config::{ChannelSource, Sources, find_channel, squash};
use crate::net::Fetcher;
use crate::news::{self, FeedState, Item};
use crate::store::{Budget, ChannelStore, LayoutStore, MAX_MY_CHANNELS, MyChannel, now_s, write_atomic};
use crate::weather::{self, WEATHER_TTL};
use crate::youtube::{self, ChannelRef, ChannelStatus, FoundChannel, LIVE_TTL, YtState};

/// The same search within this long is answered from the cache (no quota).
pub const SEARCH_TTL: i64 = 6 * 3600;
/// Recent uploads looked at for one of the user's channels (fewer than the built-ins, to save quota).
const MY_RECENT: usize = 4;

#[derive(Default)]
pub struct SearchState {
    /// "live:query" -> (results, when fetched).
    cache: HashMap<String, (Vec<SearchItem>, i64)>,
    /// Each device's latest search, for its Search tile.
    last: HashMap<&'static str, SearchResults>,
}

/// What adding a channel came to.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase", tag = "result")]
pub enum ChannelAdd {
    /// Saved (or a hidden built-in shown again).
    Added { channel: ChannelInfo, message: String },
    /// A plain name: these may be it; nothing saved until one is chosen by id.
    Candidates { candidates: Vec<FoundChannel>, message: String },
}

fn device_key(d: Device) -> &'static str {
    if d == Device::Phone { "phone" } else { "pc" }
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Data {
    pub weather: Option<Weather>,
    pub weather_error: Option<String>,
    pub feeds: HashMap<String, FeedState>,
    pub top: Option<TopStory>,
}

pub struct App {
    pub sources: Sources,
    pub fetcher: Fetcher,
    pub budget: Arc<Budget>,
    pub layouts: LayoutStore,
    pub data: RwLock<Data>,
    pub yt: Mutex<YtState>,
    pub youtube_key: Option<String>,
    pub data_dir: Option<PathBuf>,
    pub my_channels: ChannelStore,
    pub search: Mutex<SearchState>,
    ticks: AtomicU64,
}

impl App {
    pub fn new(sources: Sources, data_dir: Option<PathBuf>, youtube_key: Option<String>) -> anyhow::Result<App> {
        let budget = Arc::new(match &data_dir {
            Some(d) => Budget::load(d.join("budget.json"), sources.budgets.default_per_host_per_day, sources.budgets.youtube_units_per_day, sources.budgets.live_searches_per_day),
            None => Budget::in_memory(sources.budgets.default_per_host_per_day, sources.budgets.youtube_units_per_day, sources.budgets.live_searches_per_day),
        });
        let budget =
            Arc::new(Arc::try_unwrap(budget).ok().unwrap().with_host_caps(sources.budgets.per_host.clone()).with_search_cap(sources.budgets.searches_per_day));
        let fetcher = Fetcher::new(sources.allowlist(), budget.clone())?;
        // The last good data from before a restart: shown at once, marked stale until refreshed.
        let mut data: Data = data_dir
            .as_ref()
            .and_then(|d| std::fs::read_to_string(d.join("cache.json")).ok())
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        if let Some(w) = data.weather.as_mut() {
            w.stale = true;
        }
        if let Some(t) = data.top.as_mut() {
            t.stale = true;
        }
        let mut yt = YtState::default();
        for c in &sources.channels {
            yt.channels.insert(c.key.clone(), ChannelStatus { id: c.id.clone(), ..Default::default() });
        }
        let my_channels = ChannelStore::load(data_dir.as_ref().map(|d| d.join("channels.json")));
        for c in my_channels.get().mine {
            yt.channels.insert(c.key.clone(), ChannelStatus { id: c.id.clone(), mine: true, ..Default::default() });
        }
        let layouts = LayoutStore::load(data_dir.as_ref().map(|d| d.join("layouts.json")));
        Ok(App {
            sources,
            fetcher,
            budget,
            layouts,
            data: RwLock::new(data),
            yt: Mutex::new(yt),
            youtube_key,
            data_dir,
            my_channels,
            search: Mutex::new(SearchState::default()),
            ticks: AtomicU64::new(0),
        })
    }

    /// The room's channels: the built-ins the user has not hidden, then the user's own.
    pub fn channel_list(&self) -> Vec<ChannelSource> {
        let lists = self.my_channels.get();
        let mut out: Vec<ChannelSource> = self.sources.channels.iter().filter(|c| !lists.hidden.contains(&c.key)).cloned().collect();
        out.extend(lists.mine.into_iter().map(|m| ChannelSource {
            key: m.key,
            name: m.name,
            handle: m.handle,
            id: m.id,
            language: String::new(),
            all_day: false,
            mine: true,
        }));
        out
    }

    pub fn channel_infos(&self) -> Vec<ChannelInfo> {
        youtube::channel_infos(&self.channel_list(), &self.yt.lock().unwrap())
    }

    pub fn quota(&self) -> Quota {
        let (units, cap) = self.budget.youtube();
        let (searches, search_cap) = self.budget.searches();
        Quota { units, cap, searches, search_cap }
    }

    /// Search YouTube for a device: the same query within 6 hours comes from the cache.
    /// The results become that device's Search tile (added to its layout if missing).
    pub async fn search_videos(&self, device: Device, query: &str, live_only: bool) -> Result<SearchResults, String> {
        let query = clean_text(query, 100);
        if query.is_empty() {
            return Err("say what to search for".into());
        }
        let cache_key = format!("{}:{}", if live_only { "live" } else { "any" }, query.to_lowercase().split_whitespace().collect::<Vec<_>>().join(" "));
        let now = now_s();
        let cached = self.search.lock().unwrap().cache.get(&cache_key).filter(|(_, at)| now - at < SEARCH_TTL).cloned();
        let (items, cached, as_of) = match cached {
            Some((items, at)) => (items, true, at),
            None => {
                let key = self.youtube_key.clone().ok_or("no YouTube key is set on the server yet (YOUTUBE_API_KEY)")?;
                self.budget.spend_search()?;
                let items = youtube::search_videos(&self.fetcher, &key, &query, live_only).await?;
                // Playing a result then needs no second lookup.
                {
                    let mut yt = self.yt.lock().unwrap();
                    for i in &items {
                        let v =
                            Video { video_id: i.video_id.clone(), title: i.title.clone(), channel: i.channel.clone(), live: i.live, embeddable: i.embeddable };
                        yt.videos.insert(i.video_id.clone(), (v, now));
                    }
                }
                let mut st = self.search.lock().unwrap();
                st.cache.retain(|_, (_, at)| now - *at < SEARCH_TTL);
                st.cache.insert(cache_key, (items.clone(), now));
                (items, false, now)
            }
        };
        let mut results = SearchResults { query, live_only, items, cached, as_of };
        results.sanitize();
        self.search.lock().unwrap().last.insert(device_key(device), results.clone());
        let layout = self.layouts.get(device);
        if !layout.tiles.iter().any(|t| t.kind == TileKind::Search)
            && let Ok(next) = apply(&layout, &LayoutOp::Add { kind: TileKind::Search, scope: None, title: None, x: None, y: Some(0), w: None, h: None }, device)
        {
            self.layouts.set(device, next);
        }
        Ok(results)
    }

    /// One of a device's latest search results, counting from 1.
    pub fn search_result(&self, device: Device, n: usize) -> Option<SearchItem> {
        let st = self.search.lock().unwrap();
        n.checked_sub(1).and_then(|i| st.last.get(device_key(device)).and_then(|r| r.items.get(i).cloned()))
    }

    /// Save a channel by handle, link, id or name. A name only lists candidates.
    pub async fn add_channel(&self, query: &str) -> Result<ChannelAdd, String> {
        let r = youtube::parse_channel_ref(query).ok_or("that is not a YouTube channel link, @handle or name")?;
        let hidden = self.my_channels.get().hidden;
        // A built-in, by name or handle: show it again if it was hidden.
        let builtin = match &r {
            ChannelRef::Id(id) => self.sources.channels.iter().find(|c| &c.id == id),
            ChannelRef::Handle(h) => self.sources.channels.iter().find(|c| c.handle.eq_ignore_ascii_case(h)),
            ChannelRef::User(_) => None,
            ChannelRef::Name(n) => find_channel(&self.sources.channels, n).filter(|c| squash(&c.name) == squash(n) || squash(&c.key) == squash(n)),
        };
        if let Some(b) = builtin {
            return self.unhide(b, &hidden);
        }
        let key = self.youtube_key.clone().ok_or("no YouTube key is set on the server yet (YOUTUBE_API_KEY)")?;
        let found = match &r {
            ChannelRef::Name(name) => {
                if let Some(m) = find_channel(&self.channel_list(), name).filter(|c| c.mine && squash(&c.name) == squash(name)) {
                    return Err(format!("{} is already in your channels", m.name));
                }
                self.budget.spend_search()?;
                let candidates = youtube::search_channels(&self.fetcher, &key, name).await?;
                if candidates.is_empty() {
                    return Err(format!("YouTube found no channel called \"{name}\""));
                }
                let message = format!(
                    "{} channel{} match \"{name}\"; nothing is saved until one is chosen",
                    candidates.len(),
                    if candidates.len() == 1 { "" } else { "s" }
                );
                return Ok(ChannelAdd::Candidates { candidates, message });
            }
            other => youtube::channel_lookup(&self.fetcher, &key, other)
                .await?
                .ok_or_else(|| format!("YouTube knows no channel {}", query.trim().chars().take(60).collect::<String>()))?,
        };
        if let Some(b) = self.sources.channels.iter().find(|c| c.id == found.id) {
            return self.unhide(b, &hidden);
        }
        let mine = self.my_channels.update(|l| {
            if let Some(m) = l.mine.iter().find(|m| m.id == found.id) {
                return Err(format!("{} is already in your channels", m.name));
            }
            if l.mine.len() >= MAX_MY_CHANNELS {
                return Err(format!("you have {MAX_MY_CHANNELS} channels saved, the most there can be; remove one first"));
            }
            let base = clean_scope(&squash(if found.handle.is_empty() { &found.name } else { &found.handle }));
            let base: String = if base.is_empty() { "channel".into() } else { base.chars().take(24).collect() };
            let taken = |k: &str| self.sources.channels.iter().any(|c| c.key == k) || l.mine.iter().any(|m| m.key == k);
            let key = (1..).map(|n| if n == 1 { base.clone() } else { format!("{base}-{n}") }).find(|k| !taken(k)).unwrap();
            let m = MyChannel { key, name: found.name.clone(), handle: found.handle.clone(), id: found.id.clone() };
            l.mine.push(m.clone());
            Ok(m)
        })?;
        self.yt.lock().unwrap().channels.insert(mine.key.clone(), ChannelStatus { id: mine.id.clone(), mine: true, ..Default::default() });
        // Look at it now (free feed, 1 unit), so the room can show it at once.
        if let Ok(recent) = youtube::uploads(&self.fetcher, &mine.id).await {
            let recent: Vec<String> = recent.into_iter().take(MY_RECENT).collect();
            let found = youtube::videos(&self.fetcher, &key, &recent).await.unwrap_or_default();
            let mut yt = self.yt.lock().unwrap();
            if let Some(s) = yt.channels.get_mut(&mine.key) {
                s.recent = recent;
            }
            youtube::apply_lookup(&mut yt, &found);
        }
        let info = self.channel_infos().into_iter().find(|c| c.key == mine.key).unwrap_or_default();
        let subs = if found.subscribers > 0 { format!(", {} subscribers", people(found.subscribers)) } else { String::new() };
        Ok(ChannelAdd::Added {
            message: format!("Saved {}{}{subs}", mine.name, if mine.handle.is_empty() { String::new() } else { format!(" ({})", mine.handle) }),
            channel: info,
        })
    }

    fn unhide(&self, b: &ChannelSource, hidden: &[String]) -> Result<ChannelAdd, String> {
        if !hidden.contains(&b.key) {
            return Err(format!("{} is already in the room (it is built in)", b.name));
        }
        let k = b.key.clone();
        self.my_channels.update(|l| {
            l.hidden.retain(|h| h != &k);
            Ok(())
        })?;
        let info = self.channel_infos().into_iter().find(|c| c.key == b.key).unwrap_or_default();
        Ok(ChannelAdd::Added { channel: info, message: format!("{} is back in the room", b.name) })
    }

    /// Remove one of the user's channels, or hide a built-in.
    pub fn remove_channel(&self, query: &str) -> Result<String, String> {
        let list = self.channel_list();
        let c = find_channel(&list, query).ok_or_else(|| format!("no channel matches \"{}\"", query.trim().chars().take(60).collect::<String>()))?.clone();
        if c.mine {
            self.my_channels.update(|l| {
                l.mine.retain(|m| m.key != c.key);
                Ok(())
            })?;
            self.yt.lock().unwrap().channels.remove(&c.key);
            Ok(format!("Removed {} from your channels", c.name))
        } else {
            self.my_channels.update(|l| {
                if !l.hidden.contains(&c.key) {
                    l.hidden.push(c.key.clone());
                }
                Ok(())
            })?;
            Ok(format!("Hid {} (a built-in channel; add it again to bring it back)", c.name))
        }
    }

    fn save_cache(&self) {
        let Some(dir) = &self.data_dir else { return };
        let text = serde_json::to_vec(&*self.data.read().unwrap());
        if let Ok(text) = text
            && let Err(e) = write_atomic(&dir.join("cache.json"), &text) {
                println!("cache: could not save: {e}");
            }
    }

    pub async fn refresh_weather(&self) {
        match weather::fetch(&self.fetcher, &self.sources.place).await {
            Ok(w) => {
                let mut d = self.data.write().unwrap();
                d.weather = Some(w);
                d.weather_error = None;
            }
            Err(e) => {
                println!("weather: {e}");
                let mut d = self.data.write().unwrap();
                d.weather_error = Some(e);
                if let Some(w) = d.weather.as_mut() {
                    w.stale = now_s() - w.as_of > WEATHER_TTL * 2;
                }
            }
        }
        self.save_cache();
    }

    pub async fn refresh_feeds(&self) {
        let direct: Vec<_> = self.sources.feeds.iter().filter(|f| !f.fallback).cloned().collect();
        let mut jobs = Vec::new();
        for f in direct {
            let mut state = self.data.read().unwrap().feeds.get(&f.url).cloned().unwrap_or_default();
            jobs.push(async move {
                news::refresh_feed(&self.fetcher, &f, &mut state).await;
                (f, state)
            });
        }
        for (f, state) in futures_join(jobs).await {
            if let Some(e) = &state.error {
                println!("feed {} ({}): {e}", f.source, f.scope);
            }
            self.data.write().unwrap().feeds.insert(f.url.clone(), state);
        }
        // Google News fills in for a scope whose own feeds came back thin.
        for f in self.sources.feeds.iter().filter(|f| f.fallback) {
            let have: usize = news::feeds_for(&self.sources, &f.scope)
                .iter()
                .filter(|x| !x.fallback)
                .filter_map(|x| self.data.read().unwrap().feeds.get(&x.url).map(|s| s.items.len()))
                .sum();
            if have >= 8 {
                continue;
            }
            let mut state = self.data.read().unwrap().feeds.get(&f.url).cloned().unwrap_or_default();
            news::refresh_feed(&self.fetcher, f, &mut state).await;
            self.data.write().unwrap().feeds.insert(f.url.clone(), state);
        }
        self.save_cache();
    }

    pub async fn refresh_top(&self) {
        let gdelt = match self.fetcher.get_fresh(&self.sources.top_story.gdelt, 0).await {
            Ok(b) => news::parse_gdelt(&b).map_err(|e| println!("gdelt: {e}")).ok(),
            Err(e) => {
                println!("gdelt: {e}");
                None
            }
        };
        let google = match self.fetcher.get_fresh(&self.sources.top_story.google_top, 0).await {
            Ok(b) => news::google_top(&b),
            Err(e) => {
                println!("google top stories: {e}");
                Vec::new()
            }
        };
        let world: Vec<Item> = {
            let d = self.data.read().unwrap();
            news::feeds_for(&self.sources, "world").iter().chain(news::feeds_for(&self.sources, "india").iter()).filter_map(|f| d.feeds.get(&f.url)).flat_map(|s| s.items.clone()).collect()
        };
        let top = news::decide_top(gdelt.as_deref(), &google, &world);
        {
            let mut d = self.data.write().unwrap();
            match top {
                Some(t) => d.top = Some(t),
                None => {
                    if let Some(t) = d.top.as_mut() {
                        t.stale = true;
                    }
                }
            }
        }
        self.save_cache();
    }

    /// Check every channel: uploads feeds (free) and one batch lookup (1 unit).
    pub async fn refresh_channels(&self) {
        let Some(key) = self.youtube_key.clone() else {
            return;
        };
        // The user's own channels every other round (10 minutes), hidden built-ins never.
        let mine_too = self.ticks.fetch_add(1, Ordering::Relaxed).is_multiple_of(2);
        let hidden = self.my_channels.get().hidden;
        let ids: Vec<(String, String, bool)> = self
            .yt
            .lock()
            .unwrap()
            .channels
            .iter()
            .filter(|(k, s)| !hidden.contains(k) && (mine_too || !s.mine))
            .map(|(k, s)| (k.clone(), s.id.clone(), s.mine))
            .collect();
        let mut all = Vec::new();
        for (k, id, mine) in ids {
            match youtube::uploads(&self.fetcher, &id).await {
                Ok(recent) => {
                    let recent: Vec<String> = if mine { recent.into_iter().take(MY_RECENT).collect() } else { recent };
                    all.extend(recent.iter().cloned());
                    if let Some(s) = self.yt.lock().unwrap().channels.get_mut(&k) {
                        s.recent = recent;
                        s.error = None;
                    }
                }
                Err(e) => {
                    println!("youtube uploads {k}: {e}");
                    if let Some(s) = self.yt.lock().unwrap().channels.get_mut(&k) {
                        s.error = Some(e);
                    }
                }
            }
        }
        // Keep streams found by search in the lookup, so their end is noticed.
        all.extend(self.yt.lock().unwrap().channels.values().filter_map(|s| s.live.as_ref().map(|l| l.video_id.clone())));
        all.sort();
        all.dedup();
        match youtube::videos(&self.fetcher, &key, &all).await {
            Ok(found) => youtube::apply_lookup(&mut self.yt.lock().unwrap(), &found),
            Err(e) => println!("youtube lookup: {e}"),
        }
    }

    /// Confirm channel ids by handle once at start (1 unit each).
    pub async fn confirm_channels(&self) {
        let Some(key) = self.youtube_key.clone() else {
            return;
        };
        for c in &self.sources.channels {
            match youtube::resolve_handle(&self.fetcher, &key, &c.handle).await {
                Ok(id) if id != c.id => {
                    println!("youtube: {} is {id} by its handle {}, not {} as configured; using {id}", c.name, c.handle, c.id);
                    if let Some(s) = self.yt.lock().unwrap().channels.get_mut(&c.key) {
                        s.id = id;
                    }
                }
                Ok(_) => {}
                Err(e) => println!("youtube: could not confirm {} ({}): {e}", c.name, c.handle),
            }
        }
    }

    /// What a channel would play now: live if possible, else its latest upload.
    pub async fn live(&self, query: &str) -> Result<(String, Video), String> {
        let list = self.channel_list();
        let c = find_channel(&list, query).ok_or_else(|| {
            let names: Vec<&str> = list.iter().map(|c| c.name.as_str()).collect();
            format!("no channel in the room matches \"{}\"; the room has {}", query.chars().take(60).collect::<String>(), names.join(", "))
        })?;
        let key = self.youtube_key.clone().ok_or("no YouTube key is set on the server yet (YOUTUBE_API_KEY)")?;
        let status = self.yt.lock().unwrap().channels.get(&c.key).cloned().unwrap_or_default();
        if now_s() - status.checked_at > LIVE_TTL || status.recent.is_empty() {
            // A cold channel: check just this one now.
            let recent = youtube::uploads(&self.fetcher, &status.id).await.unwrap_or_default();
            let found = youtube::videos(&self.fetcher, &key, &recent).await?;
            let mut yt = self.yt.lock().unwrap();
            if let Some(s) = yt.channels.get_mut(&c.key) {
                s.recent = recent;
            }
            youtube::apply_lookup(&mut yt, &found);
        }
        let status = self.yt.lock().unwrap().channels.get(&c.key).cloned().unwrap_or_default();
        if youtube::needs_search(c, &status) {
            if let Some(s) = self.yt.lock().unwrap().channels.get_mut(&c.key) {
                s.searched_at = now_s();
            }
            match youtube::search_live(&self.fetcher, &self.budget, &key, &status.id).await {
                Ok(Some(id)) => {
                    let found = youtube::videos(&self.fetcher, &key, &[id]).await?;
                    let mut yt = self.yt.lock().unwrap();
                    for (v, _, _) in &found {
                        yt.videos.insert(v.video_id.clone(), (v.clone(), now_s()));
                    }
                    if let (Some(s), Some((v, _, _))) = (yt.channels.get_mut(&c.key), found.into_iter().find(|(v, _, _)| v.live)) {
                        s.live = Some(v);
                    }
                }
                Ok(None) => {}
                Err(e) => println!("youtube live search {}: {e}", c.key),
            }
        }
        let status = self.yt.lock().unwrap().channels.get(&c.key).cloned().unwrap_or_default();
        youtube::pick(&status).map(|v| (c.name.clone(), v)).ok_or_else(|| format!("{} has nothing to play right now", c.name))
    }

    /// One video's details, embeddable checked (cached a day).
    pub async fn video(&self, id: &str) -> Result<Video, String> {
        if !morning_core::valid_video_id(id) {
            return Err("that is not a YouTube video id".into());
        }
        if let Some(v) = youtube::embed_cached(&self.yt.lock().unwrap(), id) {
            return Ok(v);
        }
        let key = self.youtube_key.clone().ok_or("no YouTube key is set on the server yet (YOUTUBE_API_KEY)")?;
        let found = youtube::videos(&self.fetcher, &key, &[id.to_string()]).await?;
        let (v, _, _) = found.into_iter().find(|(v, _, _)| v.video_id == id).ok_or("YouTube does not know that video (private or removed)")?;
        self.yt.lock().unwrap().videos.insert(v.video_id.clone(), (v.clone(), now_s()));
        Ok(v)
    }

    pub fn feed(&self, scope: &str, count: usize) -> Feed {
        news::build_feed(&self.sources, &self.data.read().unwrap().feeds, scope, count)
    }

    pub fn snapshot(&self, device: Device, view: &str) -> Snapshot {
        let layout = self.layouts.get(device);
        let d = self.data.read().unwrap();
        // Sport is always carried, tile or no tile: room_tile adds a tile to a room that is
        // already open and sends it only the new layout, so its headlines must be here already.
        let mut scopes: Vec<String> = vec!["world".into(), "india".into(), "local".into(), "sport".into()];
        for t in layout.tiles.iter().filter(|t| t.kind == TileKind::Headlines) {
            if !scopes.contains(&t.scope) && news::known_scope(&self.sources, &t.scope) {
                scopes.push(t.scope.clone());
            }
        }
        let feeds = scopes.iter().map(|s| news::build_feed(&self.sources, &d.feeds, s, 10)).collect();
        let mut snap = Snapshot {
            layout,
            view: view.to_string(),
            weather: d.weather.clone(),
            top: d.top.clone(),
            feeds,
            ticker: news::ticker(&self.sources, &d.feeds, 20),
            channels: Vec::new(),
            youtube: self.youtube_key.is_some(),
            search: self.search.lock().unwrap().last.get(device_key(device)).cloned(),
            quota: Some(self.quota()),
            as_of: now_s(),
        };
        drop(d);
        snap.channels = self.channel_infos();
        snap.sanitize();
        snap
    }

    /// Start the timers. Each runs once right away, then on its interval.
    pub fn start(self: &Arc<Self>) {
        let every = |app: Arc<App>, secs: u64, delay: u64, job: fn(Arc<App>) -> futures_box::BoxFut| {
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(delay)).await;
                let mut tick = tokio::time::interval(Duration::from_secs(secs));
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                loop {
                    tick.tick().await;
                    job(app.clone()).await;
                }
            });
        };
        every(self.clone(), 1800, 0, |a| Box::pin(async move { a.refresh_weather().await }));
        // The top story is first worked out right after the first feeds land (so "feeds" can
        // stand in for GDELT), then on its own 15-minute timer.
        every(self.clone(), 600, 0, |a| {
            Box::pin(async move {
                a.refresh_feeds().await;
                let missing = a.data.read().unwrap().top.is_none();
                if missing {
                    a.refresh_top().await;
                }
            })
        });
        every(self.clone(), 900, 900, |a| Box::pin(async move { a.refresh_top().await }));
        let app = self.clone();
        tokio::spawn(async move {
            app.confirm_channels().await;
            let mut tick = tokio::time::interval(Duration::from_secs(LIVE_TTL as u64));
            loop {
                tick.tick().await;
                app.refresh_channels().await;
            }
        });
    }
}

/// "9.1 million", "250,000"-ish, for reading aloud.
pub fn people(n: u64) -> String {
    match n {
        0..=9_999 => n.to_string(),
        10_000..=999_999 => format!("{} thousand", n / 1000),
        _ => {
            let m = n as f64 / 1e6;
            if m < 10.0 { format!("{:.1} million", m) } else { format!("{} million", m.round()) }
        }
    }
}

pub mod futures_box {
    pub type BoxFut = std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>;
}

/// Run futures together and collect their results in order.
async fn futures_join<F: std::future::Future>(jobs: Vec<F>) -> Vec<F::Output> {
    let mut set = Vec::with_capacity(jobs.len());
    let pinned: Vec<std::pin::Pin<Box<F>>> = jobs.into_iter().map(Box::pin).collect();
    let mut pending: Vec<Option<std::pin::Pin<Box<F>>>> = pinned.into_iter().map(Some).collect();
    let mut results: Vec<Option<F::Output>> = (0..pending.len()).map(|_| None).collect();
    std::future::poll_fn(|cx| {
        let mut all_done = true;
        for (i, slot) in pending.iter_mut().enumerate() {
            if let Some(f) = slot {
                match f.as_mut().poll(cx) {
                    std::task::Poll::Ready(out) => {
                        results[i] = Some(out);
                        *slot = None;
                    }
                    std::task::Poll::Pending => all_done = false,
                }
            }
        }
        if all_done { std::task::Poll::Ready(()) } else { std::task::Poll::Pending }
    })
    .await;
    for r in results {
        set.push(r.unwrap());
    }
    set
}
