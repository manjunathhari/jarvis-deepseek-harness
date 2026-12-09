//! Sources: feeds, the weather place, top-story endpoints, YouTube channels and
//! budgets. Built in from config/sources.json; MORNING_SOURCES may point at
//! another file with the same shape.

use std::collections::BTreeSet;

use serde::Deserialize;

use morning_core::text::host_of;

const BUILT_IN: &str = include_str!("../../config/sources.json");

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Sources {
    pub checked: String,
    pub place: Place,
    pub feeds: Vec<FeedSource>,
    pub top_story: TopSources,
    pub channels: Vec<ChannelSource>,
    pub api_hosts: Vec<String>,
    pub budgets: Budgets,
}

#[derive(Deserialize, Clone, Debug)]
pub struct Place {
    pub name: String,
    pub lat: f64,
    pub lon: f64,
    pub timezone: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FeedSource {
    pub scope: String,
    pub source: String,
    pub country: String,
    pub url: String,
    /// Links go through Google News.
    #[serde(default)]
    pub via_google: bool,
    /// Used only when the scope's other feeds give fewer than five stories.
    #[serde(default)]
    pub fallback: bool,
    /// Not checked yet: a failure is logged but never mentioned to the user.
    #[serde(default)]
    pub optional: bool,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TopSources {
    pub gdelt: String,
    pub google_top: String,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSource {
    pub key: String,
    pub name: String,
    pub handle: String,
    pub id: String,
    pub language: String,
    /// Runs a 24/7 live stream (worth one live search when the uploads feed shows none).
    #[serde(default)]
    pub all_day: bool,
    /// Saved by the user, not built in.
    #[serde(default)]
    pub mine: bool,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Budgets {
    pub default_per_host_per_day: u32,
    /// Hosts that need more than the default (the YouTube uploads feeds, read every 5 minutes).
    #[serde(default)]
    pub per_host: std::collections::HashMap<String, u32>,
    pub youtube_units_per_day: u32,
    pub live_searches_per_day: u32,
    /// The user's YouTube searches (100 units each), including channel lookups by name.
    #[serde(default = "default_searches")]
    pub searches_per_day: u32,
}

fn default_searches() -> u32 {
    50
}

impl Sources {
    pub fn load() -> anyhow::Result<Sources> {
        let text = match std::env::var("MORNING_SOURCES") {
            Ok(path) if !path.is_empty() => std::fs::read_to_string(&path)?,
            _ => BUILT_IN.to_string(),
        };
        let sources: Sources = serde_json::from_str(&text)?;
        for f in &sources.feeds {
            anyhow::ensure!(f.url.starts_with("https://"), "feed {} is not https", f.url);
        }
        Ok(sources)
    }

    /// Every host the service may fetch from: the feeds' hosts and the API hosts.
    pub fn allowlist(&self) -> BTreeSet<String> {
        let mut hosts: BTreeSet<String> = self.feeds.iter().filter_map(|f| host_of(&f.url)).collect();
        hosts.extend(self.api_hosts.iter().map(|h| h.to_ascii_lowercase()));
        for u in [&self.top_story.gdelt, &self.top_story.google_top] {
            hosts.extend(host_of(u));
        }
        hosts
    }
}

/// A channel in a list by key, name or handle, loosely.
pub fn find_channel<'a>(channels: &'a [ChannelSource], query: &str) -> Option<&'a ChannelSource> {
    let q = squash(query);
    if q.is_empty() {
        return None;
    }
    channels
        .iter()
        .find(|c| squash(&c.key) == q || squash(&c.name) == q || squash(&c.handle) == q || c.id == query.trim())
        .or_else(|| channels.iter().find(|c| squash(&c.name).contains(&q) || q.contains(&squash(&c.key))))
}

pub fn squash(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_sources_load() {
        let s = Sources::load().unwrap();
        assert!(s.feeds.iter().any(|f| f.scope == "world"));
        assert!(s.feeds.iter().any(|f| f.scope == "india"));
        assert!(s.feeds.iter().any(|f| f.scope == "local"));
        assert!(s.feeds.iter().any(|f| f.scope == "sport"));
        let allow = s.allowlist();
        assert!(allow.contains("feeds.bbci.co.uk"));
        assert!(allow.contains("api.open-meteo.com"));
        assert!(allow.contains("www.googleapis.com"));
        assert!(!allow.contains("example.com"));
        assert_eq!(find_channel(&s.channels, "Al Jazeera English").unwrap().key, "aljazeera");
        assert_eq!(find_channel(&s.channels, "al jazeera").unwrap().key, "aljazeera");
        assert_eq!(find_channel(&s.channels, "DW").unwrap().key, "dw");
        assert_eq!(find_channel(&s.channels, "Asianet Suvarna News").unwrap().language, "kn");
        assert!(find_channel(&s.channels, "cartoon network").is_none());
    }
}
