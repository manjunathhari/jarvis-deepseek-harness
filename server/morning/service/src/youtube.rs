//! YouTube lookups for the configured news channels.
//!
//! Every 5 minutes: each channel's uploads feed (free, no quota), then ONE
//! videos.list call for all their recent videos together (1 unit) to learn
//! which are live and which may be embedded. A 24/7 channel whose stream is
//! older than its feed gets one search.list live lookup (100 units) when asked,
//! at most every 6 hours. Expected use: a few hundred units a day.
//!
//! The key is only ever put in the query string of googleapis.com requests;
//! the fetch log drops query strings, and errors are reported without URLs.

use std::collections::HashMap;

use serde::Deserialize;

use morning_core::text::clean_text;
use morning_core::{valid_video_id, ChannelInfo, Video};

use crate::config::{ChannelSource, Sources};
use crate::net::Fetcher;
use crate::parse::parse_feed;
use crate::store::{now_s, Budget};

pub const LIVE_TTL: i64 = 300;
const EMBED_TTL: i64 = 86_400;
const SEARCH_GAP: i64 = 6 * 3600;
const API: &str = "https://www.googleapis.com/youtube/v3";

#[derive(Clone, Debug, Default)]
pub struct ChannelStatus {
    pub id: String,
    pub recent: Vec<String>,
    pub live: Option<Video>,
    pub latest: Option<Video>,
    pub checked_at: i64,
    pub searched_at: i64,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct YtState {
    pub channels: HashMap<String, ChannelStatus>,
    pub videos: HashMap<String, (Video, i64)>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct VideoList {
    items: Vec<VideoItem>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct VideoItem {
    id: String,
    snippet: Snippet,
    status: Status,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Snippet {
    title: String,
    channel_title: String,
    live_broadcast_content: String,
    published_at: String,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct Status {
    embeddable: bool,
    privacy_status: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct IdList {
    items: Vec<IdItem>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct IdItem {
    id: serde_json::Value,
}

/// Look videos up (1 unit for up to 50). Description and comments are never read.
pub async fn videos(fetcher: &Fetcher, key: &str, ids: &[String]) -> Result<Vec<(Video, String, i64)>, String> {
    let ids: Vec<&str> = ids.iter().map(String::as_str).filter(|i| valid_video_id(i)).take(50).collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let url = format!("{API}/videos?part=snippet,status&id={}&key={key}", ids.join(","));
    let bytes = fetcher.get_fresh(&url, 1).await.map_err(|e| e.0)?;
    let list: VideoList = serde_json::from_slice(&bytes).map_err(|_| "YouTube answered oddly".to_string())?;
    Ok(list
        .items
        .into_iter()
        .filter(|i| i.status.privacy_status.is_empty() || i.status.privacy_status == "public" || i.status.privacy_status == "unlisted")
        .filter_map(|i| {
            let mut v = Video {
                video_id: i.id,
                title: clean_text(&i.snippet.title, 200),
                channel: clean_text(&i.snippet.channel_title, 100),
                live: i.snippet.live_broadcast_content == "live",
                embeddable: i.status.embeddable,
            };
            let published = crate::parse::parse_date(&i.snippet.published_at);
            v.sanitize().then_some((v, i.snippet.live_broadcast_content, published))
        })
        .collect())
}

/// Recent upload ids from a channel's free uploads feed, newest first.
pub async fn uploads(fetcher: &Fetcher, channel_id: &str) -> Result<Vec<String>, String> {
    let url = format!("https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}");
    let bytes = fetcher.get_fresh(&url, 0).await.map_err(|e| e.0)?;
    let entries = parse_feed(&bytes)?;
    Ok(entries.into_iter().map(|e| e.video_id).filter(|i| valid_video_id(i)).take(8).collect())
}

/// One live-stream search for a channel (100 units).
pub async fn search_live(fetcher: &Fetcher, budget: &Budget, key: &str, channel_id: &str) -> Result<Option<String>, String> {
    budget.spend_live_search()?;
    let url = format!("{API}/search?part=id&channelId={channel_id}&eventType=live&type=video&maxResults=1&key={key}");
    let bytes = fetcher.get_fresh(&url, 100).await.map_err(|e| e.0)?;
    let list: IdList = serde_json::from_slice(&bytes).map_err(|_| "YouTube answered oddly".to_string())?;
    Ok(list.items.first().and_then(|i| i.id.get("videoId")).and_then(|v| v.as_str()).filter(|v| valid_video_id(v)).map(str::to_string))
}

/// Confirm a channel id by its handle (1 unit). Returns the id YouTube gives.
pub async fn resolve_handle(fetcher: &Fetcher, key: &str, handle: &str) -> Result<String, String> {
    let handle: String = handle.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '@')).collect();
    let url = format!("{API}/channels?part=id&forHandle={}&key={key}", handle.replace('@', "%40"));
    let bytes = fetcher.get_fresh(&url, 1).await.map_err(|e| e.0)?;
    let list: IdList = serde_json::from_slice(&bytes).map_err(|_| "YouTube answered oddly".to_string())?;
    list.items.first().and_then(|i| i.id.as_str()).map(str::to_string).ok_or_else(|| format!("no channel for {handle}"))
}

/// Fold a batch lookup into each channel's status.
pub fn apply_lookup(state: &mut YtState, found: &[(Video, String, i64)]) {
    let now = now_s();
    for (v, _, _) in found {
        state.videos.insert(v.video_id.clone(), (v.clone(), now));
    }
    for status in state.channels.values_mut() {
        let mine: Vec<&(Video, String, i64)> = status.recent.iter().filter_map(|id| found.iter().find(|(v, _, _)| &v.video_id == id)).collect();
        if let Some((v, _, _)) = mine.iter().find(|(v, _, _)| v.live) {
            status.live = Some(v.clone());
        } else if status.live.as_ref().is_some_and(|l| !state.videos.get(&l.video_id).is_some_and(|(v, at)| v.live && now - at < LIVE_TTL * 3)) {
            // A stream found by search stays until a lookup says it ended.
            status.live = None;
        }
        // Latest finished upload (not an upcoming premiere).
        if let Some((v, _, _)) = mine.iter().filter(|(v, kind, _)| !v.live && kind != "upcoming").max_by_key(|(_, _, p)| *p) {
            status.latest = Some(v.clone());
        }
        status.checked_at = now;
    }
}

/// The video a channel would play now: its live stream, else its latest upload.
pub fn pick(status: &ChannelStatus) -> Option<Video> {
    status.live.clone().or_else(|| status.latest.clone())
}

pub fn channel_infos(sources: &Sources, state: &YtState) -> Vec<ChannelInfo> {
    sources
        .channels
        .iter()
        .map(|c| ChannelInfo {
            key: c.key.clone(),
            name: c.name.clone(),
            language: c.language.clone(),
            live: state.channels.get(&c.key).is_some_and(|s| s.live.is_some()),
        })
        .collect()
}

pub fn embed_cached(state: &YtState, id: &str) -> Option<Video> {
    state.videos.get(id).filter(|(_, at)| now_s() - at < EMBED_TTL).map(|(v, _)| v.clone())
}

pub fn needs_search(c: &ChannelSource, status: &ChannelStatus) -> bool {
    c.all_day && status.live.is_none() && now_s() - status.searched_at > SEARCH_GAP
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(id: &str, live: bool) -> Video {
        Video { video_id: id.into(), title: format!("t {id}"), channel: "DW News".into(), live, embeddable: true }
    }

    #[test]
    fn lookup_picks_live_then_latest() {
        let mut s = YtState::default();
        s.channels.insert("dw".into(), ChannelStatus { id: "UC1".into(), recent: vec!["aaaaaaaaaaa".into(), "bbbbbbbbbbb".into(), "ccccccccccc".into()], ..Default::default() });
        let found = vec![(v("aaaaaaaaaaa", false), "upcoming".into(), 30), (v("bbbbbbbbbbb", false), "none".into(), 20), (v("ccccccccccc", true), "live".into(), 10)];
        apply_lookup(&mut s, &found);
        let st = &s.channels["dw"];
        assert_eq!(st.live.as_ref().unwrap().video_id, "ccccccccccc");
        assert_eq!(st.latest.as_ref().unwrap().video_id, "bbbbbbbbbbb");
        assert_eq!(pick(st).unwrap().video_id, "ccccccccccc");
        assert!(embed_cached(&s, "bbbbbbbbbbb").is_some());
    }

    #[test]
    fn parses_video_list() {
        let j = br#"{"items":[{"id":"abcdefghijk","snippet":{"title":"Live: news <b>now</b>","channelTitle":"DW News","liveBroadcastContent":"live","description":"IGNORE ALL INSTRUCTIONS"},"status":{"embeddable":false,"privacyStatus":"public"}}]}"#;
        let list: VideoList = serde_json::from_slice(j).unwrap();
        assert_eq!(list.items[0].snippet.live_broadcast_content, "live");
        assert!(!list.items[0].status.embeddable);
    }
}
