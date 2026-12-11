//! Headlines and the most-covered story.
//!
//! Feeds are fetched on a timer (every 10 minutes, ETag-aware); a scope's list
//! is built from memory on request. A failed feed keeps its last good items and
//! marks the scope stale with one short phrase ("NDTV feed is down").

use std::collections::{BTreeSet, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use morning_core::cluster::{self, similarity, words, SAME_STORY};
use morning_core::text::{clean_text, host_of, safe_url};
use morning_core::{Feed, Headline, Outlet, TopStory};

use crate::config::{FeedSource, Sources};
use crate::net::{Body, Fetcher};
use crate::parse::{parse_feed, split_google_title, usable, Entry};
use crate::store::now_s;

/// A feed older than 30 minutes counts as stale (it refreshes every 10).
const STALE_AFTER: i64 = 1800;

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Item {
    pub headline: Headline,
    pub summary: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct FeedState {
    pub items: Vec<Item>,
    /// Last successful fetch (unix seconds), 0 if never.
    pub ok_at: i64,
    pub error: Option<String>,
}

fn to_items(feed: &FeedSource, entries: Vec<Entry>) -> Vec<Item> {
    usable(entries)
        .into_iter()
        .take(40)
        .filter_map(|e| {
            let (title, outlet) = if feed.via_google { split_google_title(&e.title) } else { (e.title.clone(), None) };
            let source = if feed.via_google {
                outlet.or_else(|| (!e.source.is_empty()).then(|| e.source.clone())).unwrap_or_else(|| feed.source.clone())
            } else {
                feed.source.clone()
            };
            let mut h = Headline {
                title,
                source,
                country: feed.country.clone(),
                url: e.link,
                published: e.published,
                outlets: 1,
                cluster_id: String::new(),
                via_google: feed.via_google,
                category: e.category.clone(),
            };
            h.sanitize().then(|| Item { headline: h, summary: clean_text(&e.summary, 400) })
        })
        .collect()
}

/// Fetch one feed and fold the answer into its state.
pub async fn refresh_feed(fetcher: &Fetcher, feed: &FeedSource, state: &mut FeedState) {
    match fetcher.get(&feed.url, 0).await {
        Ok(Body::Fresh(bytes)) => match parse_feed(&bytes) {
            Ok(entries) => {
                state.items = to_items(feed, entries);
                state.ok_at = now_s();
                state.error = None;
            }
            Err(e) => state.error = Some(e),
        },
        Ok(Body::NotModified) => {
            state.ok_at = now_s();
            state.error = None;
        }
        Err(e) => state.error = Some(e.0),
    }
}

/// Which feeds feed a scope, direct ones first.
pub fn feeds_for<'a>(sources: &'a Sources, scope: &str) -> Vec<&'a FeedSource> {
    let mut f: Vec<&FeedSource> = sources.feeds.iter().filter(|f| f.scope == scope).collect();
    f.sort_by_key(|f| f.fallback);
    f
}

pub fn known_scope(sources: &Sources, scope: &str) -> bool {
    sources.feeds.iter().any(|f| f.scope == scope)
}

/// A scope's headlines from memory: one row per story, newest first.
pub fn build_feed(sources: &Sources, states: &HashMap<String, FeedState>, scope: &str, count: usize) -> Feed {
    let now = now_s();
    let feeds = feeds_for(sources, scope);
    let mut items: Vec<Headline> = Vec::new();
    let mut down: Vec<String> = Vec::new();
    let mut stale = false;
    let mut as_of = 0;
    let direct_count: usize = feeds.iter().filter(|f| !f.fallback).filter_map(|f| states.get(&f.url)).map(|s| s.items.len()).sum();
    for f in &feeds {
        let Some(s) = states.get(&f.url) else { continue };
        // Google News only fills in when the direct feeds are thin.
        if f.fallback && direct_count >= 8 {
            continue;
        }
        items.extend(s.items.iter().map(|i| i.headline.clone()));
        as_of = as_of.max(s.ok_at);
        let failing = s.error.is_some() || (s.ok_at > 0 && now - s.ok_at > STALE_AFTER) || s.ok_at == 0;
        if failing && !f.optional && !f.fallback {
            stale = true;
            if !down.contains(&f.source) {
                down.push(f.source.clone());
            }
        }
    }
    let note = match down.len() {
        0 => String::new(),
        1 => format!("{} feed is down", down[0]),
        _ => format!("{} feeds are down", down.join(" and ")),
    };
    let mut feed = Feed { scope: scope.to_string(), items: cluster::dedupe(&items, count.clamp(1, 20)), stale, as_of, note };
    feed.sanitize();
    feed
}

/// The newest stories across every scope but sport, one row each.
/// Sport is read through news_digest only for now; it gets a tile later.
pub fn ticker(sources: &Sources, states: &HashMap<String, FeedState>, max: usize) -> Vec<Headline> {
    let sport: HashSet<&str> = sources.feeds.iter().filter(|f| f.scope == "sport").map(|f| f.url.as_str()).collect();
    let all: Vec<Headline> = states
        .iter()
        .filter(|(url, _)| !sport.contains(url.as_str()))
        .flat_map(|(_, s)| s.items.iter().map(|i| i.headline.clone()))
        .filter(|h| !h.via_google)
        .collect();
    cluster::dedupe(&all, max)
}

#[derive(Deserialize, Default)]
struct GdeltAnswer {
    #[serde(default)]
    articles: Vec<GdeltArticle>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct GdeltArticle {
    url: String,
    title: String,
    seendate: String,
    domain: String,
}

fn gdelt_date(s: &str) -> i64 {
    // 20261206T080000Z
    chrono::NaiveDateTime::parse_from_str(s, "%Y%m%dT%H%M%SZ").map(|d| d.and_utc().timestamp()).unwrap_or(0)
}

fn outlet_name(domain: &str) -> String {
    let d = domain.trim_start_matches("www.");
    let name = d.split('.').next().unwrap_or(d);
    let mut c = name.chars();
    match c.next() {
        // Short names are usually initials: CNN, BBC, NDTV.
        Some(_) if name.len() <= 4 => name.to_uppercase(),
        Some(f) => f.to_uppercase().chain(c).collect(),
        None => String::new(),
    }
}

pub fn parse_gdelt(bytes: &[u8]) -> Result<Vec<Headline>, String> {
    let answer: GdeltAnswer = serde_json::from_slice(bytes).map_err(|_| "GDELT did not answer with JSON".to_string())?;
    Ok(answer
        .articles
        .into_iter()
        .filter_map(|a| {
            let url = safe_url(&a.url)?;
            let domain = if a.domain.is_empty() { host_of(&url).unwrap_or_default() } else { a.domain };
            let mut h = Headline { title: a.title, source: outlet_name(&domain), url, published: gdelt_date(&a.seendate), outlets: 1, ..Default::default() };
            h.sanitize().then_some(h)
        })
        .collect())
}

/// Decide the most-covered story.
///
/// GDELT's last six hours are clustered by title; the biggest cluster (at least
/// three outlets) wins. It counts as confirmed when the Google News world top
/// stories carry the same story ("gdelt+gnews"); otherwise it is reported as
/// GDELT-only. Without GDELT, our own feeds plus Google's top stories decide ("feeds").
pub fn decide_top(gdelt: Option<&[Headline]>, google_top: &[Headline], feed_items: &[Item]) -> Option<TopStory> {
    let gdelt_best = gdelt.and_then(|g| cluster::cluster(g).into_iter().next()).filter(|c| c.outlets >= 3);
    let (best, method) = match gdelt_best {
        Some(c) => (c, "gdelt"),
        None => {
            let mut pool: Vec<Headline> = feed_items.iter().map(|i| i.headline.clone()).collect();
            pool.extend(google_top.iter().cloned());
            (cluster::cluster(&pool).into_iter().next().filter(|c| c.outlets >= 2)?, "feeds")
        }
    };
    let story_words: BTreeSet<String> = best.members.iter().flat_map(|m| words(&m.title)).collect();
    let lead_words = words(&best.lead.title);
    let matches = |title: &str| {
        let w = words(title);
        similarity(&w, &lead_words) >= SAME_STORY || similarity(&w, &story_words) >= SAME_STORY
    };
    let agree = method == "gdelt" && google_top.iter().any(|g| matches(&g.title));
    // Our own feeds name outlets cleanly and give a summary; put them first.
    let ours: Vec<&Item> = feed_items.iter().filter(|i| matches(&i.headline.title)).collect();
    let mut outlets: Vec<Outlet> = Vec::new();
    let mut seen = HashSet::new();
    for (name, url) in ours.iter().map(|i| (i.headline.source.clone(), i.headline.url.clone())).chain(best.members.iter().map(|m| (m.source.clone(), m.url.clone()))) {
        if outlets.len() < 5 && seen.insert(name.to_lowercase()) {
            outlets.push(Outlet { name, url });
        }
    }
    let lead = ours.iter().filter(|i| !i.headline.via_google).min_by_key(|i| i.headline.published).map(|i| i.headline.title.clone());
    let summary = ours.iter().map(|i| i.summary.clone()).find(|s| !s.is_empty()).unwrap_or_default();
    let count = (best.outlets as usize).max(seen.len()) as u32;
    let mut top = TopStory {
        title: lead.unwrap_or(best.lead.title.clone()),
        summary,
        outlets,
        outlet_count: count,
        label: "most covered".into(),
        method: if agree { "gdelt+gnews".into() } else { method.into() },
        gdelt_only: method == "gdelt" && !agree,
        stale: false,
        as_of: now_s(),
    };
    top.sanitize().then_some(top)
}

/// Google's top world stories, as headlines.
/// The tiles a brief covers, in the order it is read.
pub const BRIEF_TILES: [(&str, &str); 4] = [("world", "World"), ("india", "India"), ("local", "Bengaluru and Karnataka"), ("sport", "Sport")];
/// Stories per tile in a brief.
pub const BRIEF_PER_TILE: usize = 3;
/// Older stories are not "this morning's" news.
const BRIEF_MAX_AGE: i64 = 36 * 3600;

/// One story for the brief: the headline and its own outlet's summary, nothing else.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct BriefStory {
    pub title: String,
    pub source: String,
    pub url: String,
    pub published: i64,
    pub outlets: u32,
    /// The outlet's own summary of this article, or empty (never another outlet's words).
    pub summary: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct BriefTile {
    pub scope: String,
    pub label: String,
    /// When this tile's stories were gathered (newest successful fetch), unix seconds.
    pub as_of: i64,
    pub stale: bool,
    pub stories: Vec<BriefStory>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct BriefSource {
    pub as_of: i64,
    pub top: Option<BriefStory>,
    pub top_as_of: i64,
    pub tiles: Vec<BriefTile>,
}

/// The stories for the written brief: the most-covered story, then each tile's top three
/// by coverage and then freshness. A story is used once in the whole brief.
pub fn brief_source(sources: &Sources, states: &HashMap<String, FeedState>, top: Option<&TopStory>, now: i64) -> BriefSource {
    let summary_of = |h: &Headline| -> String {
        states
            .values()
            .flat_map(|s| s.items.iter())
            .find(|i| i.headline.url == h.url && i.headline.source == h.source)
            .map(|i| clean_text(&i.summary, 400))
            .unwrap_or_default()
    };
    let mut used: Vec<BTreeSet<String>> = Vec::new();
    let top_story = top.filter(|t| !t.title.is_empty()).map(|t| {
        used.push(words(&t.title));
        let first = t.outlets.first();
        BriefStory {
            title: clean_text(&t.title, 200),
            source: first.map(|o| clean_text(&o.name, 60)).unwrap_or_default(),
            url: first.map(|o| o.url.clone()).unwrap_or_default(),
            published: t.as_of,
            outlets: t.outlet_count,
            summary: clean_text(&t.summary, 400),
        }
    });
    let mut tiles = Vec::new();
    for (scope, label) in BRIEF_TILES {
        if !known_scope(sources, scope) {
            continue;
        }
        let feed = build_feed(sources, states, scope, 20);
        let mut leads: Vec<Headline> = feed.items.into_iter().filter(|h| h.published == 0 || now - h.published <= BRIEF_MAX_AGE).collect();
        // Most covered first, then newest (sort is stable).
        leads.sort_by(|a, b| b.outlets.cmp(&a.outlets).then(b.published.cmp(&a.published)));
        let mut stories = Vec::new();
        for h in leads {
            if stories.len() == BRIEF_PER_TILE {
                break;
            }
            let w = words(&h.title);
            if used.iter().any(|u| similarity(&w, u) >= SAME_STORY) {
                continue;
            }
            used.push(w);
            let summary = summary_of(&h);
            stories.push(BriefStory { title: clean_text(&h.title, 200), source: clean_text(&h.source, 60), url: h.url.clone(), published: h.published, outlets: h.outlets.max(1), summary });
        }
        tiles.push(BriefTile { scope: scope.into(), label: label.into(), as_of: feed.as_of, stale: feed.stale, stories });
    }
    BriefSource { as_of: now, top: top_story, top_as_of: top.map(|t| t.as_of).unwrap_or(0), tiles }
}

pub fn google_top(bytes: &[u8]) -> Vec<Headline> {
    let feed = FeedSource { scope: "top".into(), source: "Google News".into(), country: String::new(), url: String::new(), via_google: true, fallback: true, optional: true };
    parse_feed(bytes).map(|e| to_items(&feed, e).into_iter().map(|i| i.headline).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(title: &str, source: &str, t: i64) -> Item {
        Item { headline: Headline { title: title.into(), source: source.into(), url: format!("https://{}.example/{t}", source.replace(' ', "")), published: t, outlets: 1, ..Default::default() }, summary: format!("{source} summary") }
    }

    fn gd(title: &str, domain: &str) -> Headline {
        Headline { title: title.into(), source: outlet_name(domain), url: format!("https://{domain}/x"), published: 1, outlets: 1, ..Default::default() }
    }

    #[test]
    fn gdelt_and_google_agree() {
        let g = vec![
            gd("Ceasefire agreed in Gaza after talks in Cairo", "reuters.com"),
            gd("Gaza ceasefire agreed after Cairo talks", "cnn.com"),
            gd("Cairo talks produce Gaza ceasefire agreement", "france24.com"),
            gd("Local football results", "example.com"),
        ];
        let google = vec![Headline { title: "Gaza ceasefire agreed in Cairo".into(), source: "AP".into(), ..Default::default() }];
        let feeds = vec![item("Gaza ceasefire agreed after Cairo talks, officials say", "BBC", 5)];
        let top = decide_top(Some(&g), &google, &feeds).unwrap();
        assert_eq!(top.method, "gdelt+gnews");
        assert!(!top.gdelt_only);
        assert_eq!(top.label, "most covered");
        assert_eq!(top.outlets[0].name, "BBC");
        assert!(top.outlet_count >= 3);
        assert_eq!(top.summary, "BBC summary");
    }

    #[test]
    fn brief_takes_three_per_tile_most_covered_first_and_never_repeats() {
        let sources = Sources::load().unwrap();
        let now = now_s();
        let mut states = HashMap::new();
        let world = feeds_for(&sources, "world");
        let india = feeds_for(&sources, "india");
        let (w1, w2) = (&world[0], &world[1]);
        states.insert(w1.url.clone(), FeedState { items: vec![
            item("Ceasefire agreed in Gaza after Cairo talks", &w1.source, now - 100),
            item("Storm batters coast of Portugal overnight", &w1.source, now - 50),
            item("Chess champion retires after final match", &w1.source, now - 40),
            item("Old story about a museum opening", &w1.source, now - 40 * 3600),
            item("Rocket launch delayed by weather in Florida", &w1.source, now - 30),
        ], ok_at: now, error: None });
        states.insert(w2.url.clone(), FeedState { items: vec![item("Storm batters Portugal coast overnight, thousands without power", &w2.source, now - 60)], ok_at: now, error: None });
        states.insert(india[0].url.clone(), FeedState { items: vec![
            item("Portugal storm batters coast overnight", &india[0].source, now - 20),
            item("Parliament passes the new data bill", &india[0].source, now - 10),
        ], ok_at: now, error: None });
        let top = TopStory { title: "Gaza ceasefire agreed after Cairo talks".into(), summary: "Talks ended.".into(), outlets: vec![Outlet { name: "BBC".into(), url: "https://bbc.example/x".into() }], outlet_count: 4, as_of: now, ..Default::default() };
        let b = brief_source(&sources, &states, Some(&top), now);
        assert_eq!(b.top.as_ref().unwrap().source, "BBC");
        let w = &b.tiles.iter().find(|t| t.scope == "world").unwrap().stories;
        let titles: Vec<&str> = w.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(titles.len(), 3, "{titles:?}");
        assert!(titles[0].starts_with("Storm batters"), "two outlets first: {titles:?}");
        assert!(!titles.iter().any(|t| t.contains("Gaza")), "the most-covered story is not repeated");
        assert!(!titles.iter().any(|t| t.contains("museum")), "too old");
        assert_eq!(w[0].summary, format!("{} summary", w[0].source), "own outlet's summary");
        let i = &b.tiles.iter().find(|t| t.scope == "india").unwrap().stories;
        assert_eq!(i.len(), 1, "the Portugal storm was already used in World: {i:?}");
        assert_eq!(i[0].title, "Parliament passes the new data bill");
        assert_eq!(b.tiles.iter().map(|t| t.scope.as_str()).collect::<Vec<_>>(), ["world", "india", "local", "sport"]);
    }

    #[test]
    fn gdelt_alone_is_marked() {
        let g = vec![gd("Volcano erupts in Iceland near Grindavik", "a.com"), gd("Iceland volcano erupts near Grindavik", "b.com"), gd("Grindavik volcano eruption in Iceland", "c.com")];
        let top = decide_top(Some(&g), &[], &[]).unwrap();
        assert_eq!(top.method, "gdelt");
        assert!(top.gdelt_only);
    }

    #[test]
    fn without_gdelt_feeds_decide() {
        let feeds = vec![item("Floods hit Chennai as rains continue", "The Hindu", 1), item("Chennai floods as heavy rains continue", "NDTV", 2), item("Something else entirely", "BBC", 3)];
        let top = decide_top(None, &[], &feeds).unwrap();
        assert_eq!(top.method, "feeds");
        assert_eq!(top.outlet_count, 2);
        assert!(decide_top(None, &[], &feeds[2..]).is_none(), "one outlet is not 'most covered'");
    }

    #[test]
    fn stale_scope_names_the_failed_feed() {
        let sources = Sources::load().unwrap();
        let mut states = HashMap::new();
        for f in feeds_for(&sources, "india") {
            let mut s = FeedState { items: vec![item(&format!("{} story about budget", f.source), &f.source, 10)], ok_at: now_s(), error: None };
            if f.source == "NDTV" {
                s.error = Some("feeds.feedburner.com answered 503".into());
            }
            states.insert(f.url.clone(), s);
        }
        let feed = build_feed(&sources, &states, "india", 5);
        assert!(feed.stale);
        assert_eq!(feed.note, "NDTV feed is down");
        assert!(!feed.items.is_empty());
    }

    #[test]
    fn sport_entries_carry_category() {
        let feed = FeedSource { scope: "sport".into(), source: "The Hindu".into(), country: "IN".into(), url: "https://www.thehindu.com/sport/feeder/default.rss".into(), via_google: false, fallback: false, optional: false };
        let entries = vec![Entry { title: "India win the series".into(), link: "https://www.thehindu.com/sport/cricket/1".into(), summary: String::new(), published: 100, source: String::new(), video_id: String::new(), category: "Cricket".into() }];
        let items = to_items(&feed, entries);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].headline.category, "Cricket");
        assert_eq!(items[0].headline.source, "The Hindu");
        assert_eq!(items[0].headline.published, 100);
    }

    #[test]
    fn sport_scope_serves_stale_when_its_feed_is_down() {
        let sources = Sources::load().unwrap();
        let mut states = HashMap::new();
        for f in feeds_for(&sources, "sport") {
            let mut s = FeedState { items: vec![item("India win the series", &f.source, 100)], ok_at: now_s() - 2000, error: None };
            if f.source == "The Hindu" {
                s.error = Some("thehindu.com answered 503".into());
            }
            states.insert(f.url.clone(), s);
        }
        let feed = build_feed(&sources, &states, "sport", 10);
        assert!(feed.stale);
        assert_eq!(feed.note, "The Hindu feed is down");
        assert!(!feed.items.is_empty(), "last good items are served");
        assert!(feed.as_of > 0);
    }

    #[test]
    fn ticker_leaves_sport_out() {
        let sources = Sources::load().unwrap();
        let sport_url = feeds_for(&sources, "sport")[0].url.clone();
        let world_url = feeds_for(&sources, "world")[0].url.clone();
        let mut states = HashMap::new();
        states.insert(sport_url, FeedState { items: vec![item("Gukesh retains the title", "The Hindu", 100)], ok_at: now_s(), error: None });
        states.insert(world_url, FeedState { items: vec![item("Leaders meet for talks", "BBC", 99)], ok_at: now_s(), error: None });
        let t = ticker(&sources, &states, 10);
        assert!(t.iter().any(|h| h.source == "BBC"));
        assert!(!t.iter().any(|h| h.title == "Gukesh retains the title"));
    }

    #[test]
    fn gdelt_json() {
        let j = br#"{"articles":[{"url":"https://www.reuters.com/a","title":"Hello world story","seendate":"20261206T080000Z","domain":"reuters.com"}]}"#;
        let h = parse_gdelt(j).unwrap();
        assert_eq!(h[0].source, "Reuters");
        assert_eq!(outlet_name("cnn.com"), "CNN");
        assert_eq!(h[0].published, 1_796_544_000);
        assert!(parse_gdelt(b"Your query was too short").is_err());
    }
}
