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
    /// The tile the story's own address files it under ("world", "india", "local", "sport"), or empty.
    pub section: String,
    /// The tile whose feed brought it, when its section moved it to another; else empty.
    pub arrived_in: String,
    /// The same story from other outlets (their own headline, address and summary), for when
    /// this outlet's page cannot be read: the relay then tells it from one of these instead.
    pub also: Vec<AltStory>,
}

/// Another outlet's copy of a brief story.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AltStory {
    pub title: String,
    pub source: String,
    pub url: String,
    pub summary: String,
}

/// Other outlets in a brief story's place.
pub const BRIEF_ALSO: usize = 2;

/// Other outlets' copies of the same story in our own feeds (not Google News redirects), best summary first.
fn alternates(states: &HashMap<String, FeedState>, title: &str, source: &str, extra: &[(String, String)]) -> Vec<AltStory> {
    let w = words(title);
    let mut out: Vec<AltStory> = Vec::new();
    let mut seen: HashSet<String> = HashSet::from([source.to_lowercase()]);
    let mut items: Vec<&Item> = states.values().flat_map(|s| s.items.iter()).filter(|i| !i.headline.via_google && !i.headline.url.is_empty() && similarity(&words(&i.headline.title), &w) >= SAME_STORY).collect();
    items.sort_by(|a, b| b.summary.len().cmp(&a.summary.len()).then(a.headline.url.cmp(&b.headline.url)));
    for i in items {
        if out.len() == BRIEF_ALSO {
            break;
        }
        if seen.insert(i.headline.source.to_lowercase()) {
            out.push(AltStory { title: clean_text(&i.headline.title, 200), source: clean_text(&i.headline.source, 60), url: i.headline.url.clone(), summary: clean_text(&i.summary, 600) });
        }
    }
    for (name, url) in extra {
        if out.len() == BRIEF_ALSO {
            break;
        }
        if !url.is_empty() && !url.contains("news.google.") && seen.insert(name.to_lowercase()) {
            out.push(AltStory { title: clean_text(title, 200), source: clean_text(name, 60), url: url.clone(), summary: String::new() });
        }
    }
    out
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

/// The tile a story's own address files it under ("news/international" is world), or None when
/// the address names no section. Only the folders count, never the story's own slug.
pub fn url_section(url: &str) -> Option<&'static str> {
    let path = url.split("://").nth(1).unwrap_or(url);
    let path = path.split(['?', '#']).next().unwrap_or("");
    let mut parts: Vec<&str> = path.split('/').skip(1).filter(|p| !p.is_empty()).collect();
    // The last part is the article itself (a slug or an id), unless the address ends in "/".
    if !path.ends_with('/') {
        parts.pop();
    }
    // A folder with many hyphens is a slug ("war-in-the-region"), not a section.
    let folders: Vec<String> = parts.iter().filter(|p| p.matches('-').count() <= 2).map(|p| p.to_ascii_lowercase()).collect();
    let has = |names: &[&str]| folders.iter().any(|f| names.iter().any(|n| f == n || f.split('-').any(|w| w == *n)));
    if has(&["sport", "sports", "cricket", "football", "tennis", "hockey", "olympics", "ipl"]) {
        return Some("sport");
    }
    if has(&["bengaluru", "bangalore", "karnataka", "mysuru", "mysore", "mangaluru", "hubballi"]) {
        return Some("local");
    }
    if has(&["india", "national", "nation"]) {
        return Some("india");
    }
    if has(&["world", "international", "global", "asia", "europe", "africa", "americas", "us", "uk", "middle-east", "middleeast"]) {
        return Some("world");
    }
    None
}

/// Pieces the brief never reads: lifestyle and travel, "best places" and listicles,
/// horoscopes, photo galleries, live blogs, and a headline that asks a question.
pub fn brief_excluded(title: &str, url: &str) -> Option<&'static str> {
    let t = title.trim();
    let lower = t.to_lowercase();
    let path = url.split("://").nth(1).unwrap_or(url).to_ascii_lowercase();
    let folders: Vec<&str> = path.split(['?', '#']).next().unwrap_or("").split('/').skip(1).collect();
    let folder_has = |names: &[&str]| folders.iter().take(folders.len().saturating_sub(1)).filter(|f| f.matches('-').count() <= 2).any(|f| names.iter().any(|n| f == n || f.split('-').any(|w| w == *n)));
    if folder_has(&["lifestyle", "life-and-style", "life", "travel", "food", "fashion", "wellness", "relationships"]) {
        return Some("lifestyle or travel");
    }
    if folder_has(&["horoscope", "horoscopes", "astrology", "zodiac"]) || lower.contains("horoscope") || lower.contains("zodiac sign") {
        return Some("horoscope");
    }
    if folder_has(&["photos", "photo", "gallery", "galleries", "pictures", "in-pictures", "picture-gallery", "slideshow", "web-stories", "webstories"])
        || lower.starts_with("in pictures") || lower.starts_with("photos:") || lower.contains("in photos")
    {
        return Some("photo gallery");
    }
    if folder_has(&["live", "liveblog", "live-updates", "live-news"]) || lower.contains("live updates") || lower.contains("live blog") || lower.starts_with("live:") || lower.contains("as it happened") || lower.contains("live news") {
        return Some("live blog");
    }
    if lower.contains("best places") || lower.contains("places to visit") || lower.contains("things to do") {
        return Some("best places");
    }
    let mut w = lower.split_whitespace();
    if let (Some(first), Some(second)) = (w.next(), w.next()) {
        let number = first.chars().all(|c| c.is_ascii_digit()) || ["five", "six", "seven", "eight", "nine", "ten", "top"].contains(&first);
        let listy = ["best", "things", "ways", "places", "reasons", "tips", "foods", "dishes", "destinations", "signs", "habits", "secrets", "facts", "must-visit", "must-try"];
        if number && (listy.contains(&second) || lower.split_whitespace().nth(2).is_some_and(|x| listy.contains(&x))) {
            return Some("listicle");
        }
    }
    if t.ends_with('?') {
        return Some("a question for a headline");
    }
    None
}

/// The stories for the written brief: the most-covered story, then each tile's top three
/// by coverage and then freshness. A story is used once in the whole brief. Tile membership
/// is checked, not trusted: a story whose own address files it under another tile's section
/// moves to that tile (foreign news in the India feed goes to world). Lifestyle, listicles,
/// horoscopes, galleries, live blogs and question headlines are left out.
pub fn brief_source(sources: &Sources, states: &HashMap<String, FeedState>, top: Option<&TopStory>, now: i64) -> BriefSource {
    let summary_of = |h: &Headline| -> String {
        states
            .values()
            .flat_map(|s| s.items.iter())
            .find(|i| i.headline.url == h.url && i.headline.source == h.source)
            .map(|i| clean_text(&i.summary, 600))
            .unwrap_or_default()
    };
    let mut used: Vec<BTreeSet<String>> = Vec::new();
    let top_story = top.filter(|t| !t.title.is_empty()).map(|t| {
        used.push(words(&t.title));
        let first = t.outlets.first();
        let url = first.map(|o| o.url.clone()).unwrap_or_default();
        let source = first.map(|o| o.name.clone()).unwrap_or_default();
        let others: Vec<(String, String)> = t.outlets.iter().skip(1).map(|o| (o.name.clone(), o.url.clone())).collect();
        BriefStory {
            also: alternates(states, &t.title, &source, &others),
            title: clean_text(&t.title, 200),
            source: first.map(|o| clean_text(&o.name, 60)).unwrap_or_default(),
            section: url_section(&url).unwrap_or("").into(),
            url,
            published: t.as_of,
            outlets: t.outlet_count,
            summary: clean_text(&t.summary, 600),
            arrived_in: String::new(),
        }
    });
    // Every tile's candidates first, so a story can move to the tile its section names.
    let scopes: Vec<(&str, &str)> = BRIEF_TILES.iter().copied().filter(|(scope, _)| known_scope(sources, scope)).collect();
    let mut pools: HashMap<&str, Vec<(Headline, &str)>> = HashMap::new();
    let mut feeds = Vec::new();
    for (scope, _) in &scopes {
        let feed = build_feed(sources, states, scope, 20);
        for h in feed.items.iter().filter(|h| h.published == 0 || now - h.published <= BRIEF_MAX_AGE) {
            if brief_excluded(&h.title, &h.url).is_some() {
                continue;
            }
            let home: &str = match url_section(&h.url) {
                Some(section) if scopes.iter().any(|(s, _)| *s == section) => scopes.iter().find(|(s, _)| *s == section).map(|(s, _)| *s).unwrap_or(scope),
                _ => scope,
            };
            pools.entry(home).or_default().push((h.clone(), *scope));
        }
        feeds.push((*scope, feed.as_of, feed.stale));
    }
    let mut tiles = Vec::new();
    for (scope, label) in scopes {
        let mut leads = pools.remove(scope).unwrap_or_default();
        // Most covered first, then newest (sort is stable).
        leads.sort_by(|a, b| b.0.outlets.cmp(&a.0.outlets).then(b.0.published.cmp(&a.0.published)));
        let mut stories = Vec::new();
        for (h, arrived) in leads {
            if stories.len() == BRIEF_PER_TILE {
                break;
            }
            let w = words(&h.title);
            if used.iter().any(|u| similarity(&w, u) >= SAME_STORY) {
                continue;
            }
            used.push(w);
            let summary = summary_of(&h);
            stories.push(BriefStory {
                also: alternates(states, &h.title, &h.source, &[]),
                title: clean_text(&h.title, 200),
                source: clean_text(&h.source, 60),
                url: h.url.clone(),
                published: h.published,
                outlets: h.outlets.max(1),
                summary,
                section: url_section(&h.url).unwrap_or("").into(),
                arrived_in: if arrived == scope { String::new() } else { arrived.into() },
            });
        }
        let (as_of, stale) = feeds.iter().find(|f| f.0 == scope).map(|f| (f.1, f.2)).unwrap_or((0, true));
        tiles.push(BriefTile { scope: scope.into(), label: label.into(), as_of, stale, stories });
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
        // The storm also came from the other world feed and an India feed: other outlets, never the story's own.
        assert!(!w[0].also.is_empty(), "other outlets for the storm: {:?}", w[0].also);
        assert!(w[0].also.iter().all(|a| a.source != w[0].source && a.title.contains("Portugal")), "{:?}", w[0].also);
        assert!(w[0].also.len() <= BRIEF_ALSO);
        let i = &b.tiles.iter().find(|t| t.scope == "india").unwrap().stories;
        assert_eq!(i.len(), 1, "the Portugal storm was already used in World: {i:?}");
        assert_eq!(i[0].title, "Parliament passes the new data bill");
        assert_eq!(b.tiles.iter().map(|t| t.scope.as_str()).collect::<Vec<_>>(), ["world", "india", "local", "sport"]);
    }

    #[test]
    fn sections_come_from_the_folders_not_the_slug() {
        assert_eq!(url_section("https://www.thehindu.com/news/international/war-in-india-region/article1.ece"), Some("world"));
        assert_eq!(url_section("https://www.thehindu.com/news/national/karnataka/bills-adopted/article2.ece"), Some("local"));
        assert_eq!(url_section("https://www.thehindu.com/news/national/some-story/article3.ece"), Some("india"));
        assert_eq!(url_section("https://www.ndtv.com/world-news/some-story-123"), Some("world"));
        assert_eq!(url_section("https://www.thehindu.com/sport/cricket/india-win/article4.ece"), Some("sport"));
        assert_eq!(url_section("https://www.theguardian.com/world/2026/dec/11/india-floods"), Some("world"));
        assert_eq!(url_section("https://www.bbc.com/news/articles/c0abc"), None);
        assert_eq!(url_section("https://news.google.com/rss/articles/CBMi"), None);
    }

    #[test]
    fn the_brief_leaves_out_soft_pieces() {
        assert!(brief_excluded("Ten best places to visit in Coorg this winter", "https://x.example/travel/coorg").is_some());
        assert!(brief_excluded("7 things to do in Mysuru", "https://x.example/news/a").is_some());
        assert!(brief_excluded("Horoscope today: what the stars say", "https://x.example/news/b").is_some());
        assert!(brief_excluded("In pictures: Hornbill festival", "https://x.example/news/c").is_some());
        assert!(brief_excluded("Parliament session live updates", "https://x.example/news/d").is_some());
        assert!(brief_excluded("Is the monsoon over for good?", "https://x.example/news/e").is_some());
        assert!(brief_excluded("Fashion week opens", "https://x.example/lifestyle/fashion/f").is_some());
        assert_eq!(brief_excluded("3 killed as bus overturns near Hassan", "https://x.example/news/g"), None);
        assert_eq!(brief_excluded("Parliament passes the new data bill", "https://www.thehindu.com/news/national/data-bill/article5.ece"), None);
    }

    #[test]
    fn a_story_filed_under_world_leaves_the_india_tile() {
        let sources = Sources::load().unwrap();
        let now = now_s();
        let india = feeds_for(&sources, "india");
        let mut foreign = item("Ceasefire talks resume in Cairo", &india[0].source, now - 10);
        foreign.headline.url = "https://www.thehindu.com/news/international/ceasefire-talks/article9.ece".into();
        let mut home = item("Parliament passes the new data bill", &india[0].source, now - 20);
        home.headline.url = "https://www.thehindu.com/news/national/data-bill/article8.ece".into();
        let gallery = item("In pictures: the Republic Day rehearsal", &india[0].source, now - 5);
        let mut states = HashMap::new();
        states.insert(india[0].url.clone(), FeedState { items: vec![foreign, home, gallery], ok_at: now, error: None });
        let b = brief_source(&sources, &states, None, now);
        let tile = |s: &str| b.tiles.iter().find(|t| t.scope == s).unwrap().stories.clone();
        let i = tile("india");
        assert_eq!(i.iter().map(|s| s.title.as_str()).collect::<Vec<_>>(), ["Parliament passes the new data bill"], "the gallery is out, the Cairo story moved");
        let w = tile("world");
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].title, "Ceasefire talks resume in Cairo");
        assert_eq!(w[0].section, "world");
        assert_eq!(w[0].arrived_in, "india");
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
