//! The Morning Room's payloads. Field names are camelCase on the wire.

use serde::{Deserialize, Serialize};

use crate::text::{clean_text, safe_url, valid_country};

/// The longest a headline title may be once cleaned.
pub const MAX_TITLE: usize = 200;
/// The longest a summary may be once cleaned.
pub const MAX_SUMMARY: usize = 400;
/// The most items one feed carries to a window.
pub const MAX_ITEMS: usize = 20;

/// One headline, from one outlet or standing for a cluster of them.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Headline {
    pub title: String,
    /// The outlet's short name ("BBC", "The Hindu").
    pub source: String,
    /// ISO 3166-1 alpha-2 code of the outlet's country ("IN", "GB"), or empty.
    pub country: String,
    pub url: String,
    /// Unix seconds; 0 when the feed gave no time.
    pub published: i64,
    /// How many different outlets carried this story (1 when not clustered).
    pub outlets: u32,
    pub cluster_id: String,
    /// The feed's own category ("Cricket", "Football", "Tennis"...), or empty.
    pub category: String,
    /// The link goes through Google News rather than straight to the outlet.
    pub via_google: bool,
}

impl Headline {
    /// Clean every field in place; returns false when nothing usable is left.
    pub fn sanitize(&mut self) -> bool {
        self.title = clean_text(&self.title, MAX_TITLE);
        self.source = clean_text(&self.source, 60);
        if !valid_country(&self.country) {
            self.country.clear();
        }
        self.url = safe_url(&self.url).unwrap_or_default();
        self.cluster_id = self.cluster_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect();
        self.category = clean_text(&self.category, 60);
        self.outlets = self.outlets.clamp(1, 999);
        !self.title.is_empty() && !self.url.is_empty()
    }
}

/// A list of headlines for one scope ("world", "india", "local", later "JP", "g7"...).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Feed {
    pub scope: String,
    pub items: Vec<Headline>,
    /// Some or all of it is older than it should be because a source failed.
    pub stale: bool,
    /// Unix seconds of the newest successful fetch behind it.
    pub as_of: i64,
    /// One short phrase about sources that failed ("NDTV feed is down"), or empty.
    pub note: String,
}

impl Feed {
    pub fn sanitize(&mut self) {
        self.scope = clean_scope(&self.scope);
        self.items.retain_mut(Headline::sanitize);
        self.items.truncate(MAX_ITEMS);
        self.note = clean_text(&self.note, 120);
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DayWeather {
    pub high: f64,
    pub low: f64,
    /// Highest chance of rain in the day, percent.
    pub rain_chance: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Weather {
    pub place: String,
    /// Degrees Celsius.
    pub temp: f64,
    pub feels_like: f64,
    /// WMO weather code from Open-Meteo.
    pub code: u32,
    pub condition: String,
    pub today: DayWeather,
    pub tomorrow: DayWeather,
    /// Local time, "06:31".
    pub sunrise: String,
    pub sunset: String,
    pub stale: bool,
    pub as_of: i64,
}

impl Weather {
    pub fn sanitize(&mut self) {
        self.place = clean_text(&self.place, 60);
        self.condition = clean_text(&self.condition, 60);
        for t in [&mut self.sunrise, &mut self.sunset] {
            if !is_clock(t) {
                t.clear();
            }
        }
        for v in [&mut self.temp, &mut self.feels_like, &mut self.today.high, &mut self.today.low, &mut self.tomorrow.high, &mut self.tomorrow.low] {
            if !v.is_finite() || v.abs() > 80.0 {
                *v = 0.0;
            }
        }
        self.today.rain_chance = self.today.rain_chance.min(100);
        self.tomorrow.rain_chance = self.tomorrow.rain_chance.min(100);
    }
}

fn is_clock(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 5 && b[2] == b':' && b.iter().enumerate().all(|(i, c)| i == 2 || c.is_ascii_digit())
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Outlet {
    pub name: String,
    pub url: String,
}

/// The story most outlets are covering. Always labelled "most covered", never "top".
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct TopStory {
    pub title: String,
    pub summary: String,
    pub outlets: Vec<Outlet>,
    /// How many outlets carry it in all (may be more than the links listed).
    pub outlet_count: u32,
    pub label: String,
    /// "gdelt+gnews" when both agree, "gdelt" or "feeds" otherwise.
    pub method: String,
    pub gdelt_only: bool,
    pub stale: bool,
    pub as_of: i64,
}

impl TopStory {
    pub fn sanitize(&mut self) -> bool {
        self.title = clean_text(&self.title, MAX_TITLE);
        self.summary = clean_text(&self.summary, MAX_SUMMARY);
        self.outlets.retain_mut(|o| {
            o.name = clean_text(&o.name, 60);
            o.url = safe_url(&o.url).unwrap_or_default();
            !o.name.is_empty() && !o.url.is_empty()
        });
        self.outlets.truncate(5);
        self.label = "most covered".into();
        self.method = self.method.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '+').take(20).collect();
        !self.title.is_empty()
    }
}

/// A YouTube video the room may play.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Video {
    pub video_id: String,
    pub title: String,
    pub channel: String,
    pub live: bool,
    pub embeddable: bool,
}

impl Video {
    pub fn sanitize(&mut self) -> bool {
        self.title = clean_text(&self.title, MAX_TITLE);
        self.channel = clean_text(&self.channel, 100);
        valid_video_id(&self.video_id)
    }
}

/// YouTube video ids are 11 characters of A-Z a-z 0-9 - _.
pub fn valid_video_id(id: &str) -> bool {
    id.len() == 11 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// A configured news channel, as the room lists it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ChannelInfo {
    pub key: String,
    pub name: String,
    pub language: String,
    pub live: bool,
    /// One the user saved ("add WION to my channels"), not a built-in.
    pub mine: bool,
    /// What it would play now: its live stream's title, else its latest upload's; may be empty.
    pub now: String,
}

/// One YouTube search result.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchItem {
    pub video_id: String,
    pub title: String,
    pub channel: String,
    pub live: bool,
    /// Length in seconds; 0 for a live stream or when YouTube did not say.
    pub duration: u32,
    /// Unix seconds it was published; 0 when unknown.
    pub published: i64,
    pub embeddable: bool,
}

impl SearchItem {
    pub fn sanitize(&mut self) -> bool {
        self.title = clean_text(&self.title, MAX_TITLE);
        self.channel = clean_text(&self.channel, 100);
        self.duration = self.duration.min(100 * 3600);
        valid_video_id(&self.video_id) && !self.title.is_empty()
    }
}

/// The latest YouTube search for a device, as the Search tile shows it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchResults {
    pub query: String,
    pub live_only: bool,
    pub items: Vec<SearchItem>,
    /// Answered from the 6-hour cache (no quota spent).
    pub cached: bool,
    pub as_of: i64,
}

impl SearchResults {
    pub fn sanitize(&mut self) {
        self.query = clean_text(&self.query, 100);
        self.items.truncate(MAX_SEARCH);
        self.items.retain_mut(SearchItem::sanitize);
    }
}

/// The most results a search returns.
pub const MAX_SEARCH: usize = 8;

/// Today's YouTube quota, for the player tile's footer.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Quota {
    pub units: u32,
    pub cap: u32,
    pub searches: u32,
    pub search_cap: u32,
}

/// What a tile shows.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "kebab-case")]
pub enum TileKind {
    Weather,
    TopStory,
    Headlines,
    Ticker,
    Player,
    Search,
}

impl TileKind {
    pub fn name(self) -> &'static str {
        match self {
            TileKind::Weather => "weather",
            TileKind::TopStory => "top-story",
            TileKind::Headlines => "headlines",
            TileKind::Ticker => "ticker",
            TileKind::Player => "player",
            TileKind::Search => "search",
        }
    }
    /// Size a new tile of this kind gets on the PC (columns, rows).
    pub fn default_size(self) -> (u32, u32) {
        match self {
            TileKind::Weather => (4, 4),
            TileKind::TopStory => (4, 4),
            TileKind::Headlines => (4, 5),
            TileKind::Ticker => (12, 1),
            TileKind::Player => (4, 5),
            TileKind::Search => (4, 5),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum TileState {
    #[default]
    Normal,
    /// Fills the window until restored. At most one tile at a time.
    Expanded,
    /// Only its header shows; it takes one row.
    Collapsed,
}

/// One tile on the board. Positions are in columns (0-11) and rows (0-).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tile {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: TileKind,
    #[serde(default)]
    pub title: String,
    /// For headlines: the scope it lists ("world", "india", "local"). Empty otherwise.
    #[serde(default)]
    pub scope: String,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    #[serde(default)]
    pub state: TileState,
}

impl Tile {
    /// Rows it takes on the board now (one when collapsed).
    pub fn rows(&self) -> u32 {
        if self.state == TileState::Collapsed { 1 } else { self.h }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Layout {
    pub tiles: Vec<Tile>,
}

/// Everything a Morning Room window opens with (the `room` field of `window.open`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Snapshot {
    pub layout: Layout,
    /// The view Dan asked for ("home", "world", "india", "local", "player").
    pub view: String,
    pub weather: Option<Weather>,
    pub top: Option<TopStory>,
    pub feeds: Vec<Feed>,
    pub ticker: Vec<Headline>,
    pub channels: Vec<ChannelInfo>,
    /// A YouTube key is configured on the server.
    pub youtube: bool,
    /// This device's latest YouTube search, for the Search tile.
    pub search: Option<SearchResults>,
    /// Today's YouTube quota use.
    pub quota: Option<Quota>,
    pub as_of: i64,
}

impl Snapshot {
    /// Clean everything a window is about to show. The server does this before
    /// sending and the apps (in WebAssembly) again before drawing.
    pub fn sanitize(&mut self) {
        self.layout = crate::layout::validate_layout(&self.layout, crate::layout::Device::Pc).unwrap_or_default();
        self.view = clean_scope(&self.view);
        if let Some(w) = self.weather.as_mut() {
            w.sanitize();
        }
        if self.top.as_mut().is_some_and(|t| !t.sanitize()) {
            self.top = None;
        }
        self.feeds.truncate(12);
        self.feeds.iter_mut().for_each(Feed::sanitize);
        self.ticker.retain_mut(Headline::sanitize);
        self.ticker.truncate(30);
        self.channels.truncate(32);
        self.channels.retain_mut(|c| {
            c.key = clean_scope(&c.key);
            c.name = clean_text(&c.name, 60);
            c.language = clean_scope(&c.language);
            c.now = clean_text(&c.now, 120);
            !c.key.is_empty()
        });
        if let Some(s) = self.search.as_mut() {
            s.sanitize();
        }
    }
}

/// Scopes, keys and views: lowercase letters, digits, ':' and '-' only, short.
pub fn clean_scope(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == ':' || *c == '-')
        .take(32)
        .collect::<String>()
        .to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, title: &str) -> SearchItem {
        SearchItem { video_id: id.into(), title: title.into(), channel: "Ch".into(), duration: 999_999_999, ..Default::default() }
    }

    #[test]
    fn search_results_drop_bad_items_and_cap() {
        let mut r = SearchResults { query: "  lok\u{0}  sabha ".into(), ..Default::default() };
        r.items.push(item("bad", "Not an id"));
        r.items.push(item("LokSabha001", ""));
        r.items.push(item("LokSabha002", "Debate"));
        for n in 0..10 {
            r.items.push(item(&format!("Video{n:06}"), "x"));
        }
        r.sanitize();
        assert!(r.items.len() <= MAX_SEARCH);
        assert!(r.items.iter().all(|i| valid_video_id(&i.video_id) && !i.title.is_empty()));
        assert_eq!(r.items[0].video_id, "LokSabha002");
        assert_eq!(r.items[0].duration, 100 * 3600);
        assert!(!r.query.contains('\u{0}'));
    }
}
