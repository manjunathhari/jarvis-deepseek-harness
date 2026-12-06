//! The service's state and its background refreshers. Requests read memory;
//! only the timers touch the network.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use morning_core::{Device, Feed, Snapshot, TileKind, TopStory, Video, Weather};

use crate::config::Sources;
use crate::net::Fetcher;
use crate::news::{self, FeedState, Item};
use crate::store::{now_s, write_atomic, Budget, LayoutStore};
use crate::weather::{self, WEATHER_TTL};
use crate::youtube::{self, ChannelStatus, YtState, LIVE_TTL};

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
}

impl App {
    pub fn new(sources: Sources, data_dir: Option<PathBuf>, youtube_key: Option<String>) -> anyhow::Result<App> {
        let budget = Arc::new(match &data_dir {
            Some(d) => Budget::load(d.join("budget.json"), sources.budgets.default_per_host_per_day, sources.budgets.youtube_units_per_day, sources.budgets.live_searches_per_day),
            None => Budget::in_memory(sources.budgets.default_per_host_per_day, sources.budgets.youtube_units_per_day, sources.budgets.live_searches_per_day),
        });
        let budget = Arc::new(Arc::try_unwrap(budget).ok().unwrap().with_host_caps(sources.budgets.per_host.clone()));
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
        let layouts = LayoutStore::load(data_dir.as_ref().map(|d| d.join("layouts.json")));
        Ok(App { sources, fetcher, budget, layouts, data: RwLock::new(data), yt: Mutex::new(yt), youtube_key, data_dir })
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
        let Some(key) = self.youtube_key.clone() else { return };
        let ids: Vec<(String, String)> = self.yt.lock().unwrap().channels.iter().map(|(k, s)| (k.clone(), s.id.clone())).collect();
        let mut all = Vec::new();
        for (k, id) in ids {
            match youtube::uploads(&self.fetcher, &id).await {
                Ok(recent) => {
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
        let Some(key) = self.youtube_key.clone() else { return };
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
        let c = self.sources.channel(query).ok_or_else(|| {
            let names: Vec<&str> = self.sources.channels.iter().map(|c| c.name.as_str()).collect();
            format!("no configured channel matches \"{}\"; the room has {}", query.chars().take(60).collect::<String>(), names.join(", "))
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
        let (v, _, _) = found.into_iter().next().ok_or("YouTube does not know that video (private or removed)")?;
        self.yt.lock().unwrap().videos.insert(v.video_id.clone(), (v.clone(), now_s()));
        Ok(v)
    }

    pub fn feed(&self, scope: &str, count: usize) -> Feed {
        news::build_feed(&self.sources, &self.data.read().unwrap().feeds, scope, count)
    }

    pub fn snapshot(&self, device: Device, view: &str) -> Snapshot {
        let layout = self.layouts.get(device);
        let d = self.data.read().unwrap();
        let mut scopes: Vec<String> = vec!["world".into(), "india".into(), "local".into()];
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
            ticker: news::ticker(&d.feeds, 20),
            channels: youtube::channel_infos(&self.sources, &self.yt.lock().unwrap()),
            youtube: self.youtube_key.is_some(),
            as_of: now_s(),
        };
        drop(d);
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
