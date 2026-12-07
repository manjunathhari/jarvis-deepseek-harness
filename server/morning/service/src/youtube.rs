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
use morning_core::{valid_video_id, ChannelInfo, SearchItem, Video, MAX_SEARCH};

use crate::config::ChannelSource;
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
    /// The user's own channel: checked every other round, and fewer uploads, to save quota.
    pub mine: bool,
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

/// Look videos up (1 unit for each 50). Description and comments are never read.
pub async fn videos(fetcher: &Fetcher, key: &str, ids: &[String]) -> Result<Vec<(Video, String, i64)>, String> {
    let ids: Vec<&str> = ids.iter().map(String::as_str).filter(|i| valid_video_id(i)).collect();
    let mut all = Vec::new();
    for chunk in ids.chunks(50) {
        all.extend(videos_once(fetcher, key, chunk).await?);
    }
    Ok(all)
}

async fn videos_once(fetcher: &Fetcher, key: &str, ids: &[&str]) -> Result<Vec<(Video, String, i64)>, String> {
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

/// Percent-encode text for a query string.
pub fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Seconds in an ISO 8601 duration as YouTube gives it ("PT1H2M3S", "P1DT2H"); 0 if odd.
pub fn parse_duration(s: &str) -> u32 {
    let Some(rest) = s.strip_prefix('P') else {
        return 0;
    };
    let mut total: u64 = 0;
    let mut num: u64 = 0;
    let mut in_time = false;
    for c in rest.chars() {
        match c {
            '0'..='9' => num = num.saturating_mul(10).saturating_add(u64::from(c as u8 - b'0')),
            'T' => in_time = true,
            'D' => {
                total += num * 86_400;
                num = 0;
            }
            'H' if in_time => {
                total += num * 3600;
                num = 0;
            }
            'M' if in_time => {
                total += num * 60;
                num = 0;
            }
            'S' if in_time => {
                total += num;
                num = 0;
            }
            _ => return 0,
        }
    }
    total.min(u64::from(u32::MAX)) as u32
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SearchList {
    items: Vec<SearchHit>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct SearchHit {
    id: SearchId,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct SearchId {
    video_id: String,
    channel_id: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct DetailList {
    items: Vec<DetailItem>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct DetailItem {
    id: String,
    snippet: Snippet,
    status: Status,
    content_details: ContentDetails,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ContentDetails {
    duration: String,
}

/// Search YouTube for videos (100 units for the search, 1 more for their details).
/// The caller has already counted it against the daily search cap.
pub async fn search_videos(fetcher: &Fetcher, key: &str, query: &str, live_only: bool) -> Result<Vec<SearchItem>, String> {
    let live = if live_only { "&eventType=live" } else { "" };
    let url = format!("{API}/search?part=id&type=video&maxResults={MAX_SEARCH}&safeSearch=moderate{live}&q={}&key={key}", encode(query));
    let bytes = fetcher.get_fresh(&url, 100).await.map_err(|e| e.0)?;
    let list: SearchList = serde_json::from_slice(&bytes).map_err(|_| "YouTube answered oddly".to_string())?;
    let ids: Vec<String> = list.items.into_iter().map(|h| h.id.video_id).filter(|i| valid_video_id(i)).take(MAX_SEARCH).collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let url = format!("{API}/videos?part=snippet,contentDetails,status&id={}&key={key}", ids.join(","));
    let bytes = fetcher.get_fresh(&url, 1).await.map_err(|e| e.0)?;
    let details: DetailList = serde_json::from_slice(&bytes).map_err(|_| "YouTube answered oddly".to_string())?;
    // Keep YouTube's order (most relevant first).
    Ok(ids
        .iter()
        .filter_map(|id| details.items.iter().find(|d| &d.id == id))
        .filter(|d| d.status.privacy_status.is_empty() || d.status.privacy_status == "public" || d.status.privacy_status == "unlisted")
        .filter_map(|d| {
            let live = d.snippet.live_broadcast_content == "live";
            let mut item = SearchItem {
                video_id: d.id.clone(),
                title: d.snippet.title.clone(),
                channel: d.snippet.channel_title.clone(),
                live,
                duration: if live { 0 } else { parse_duration(&d.content_details.duration) },
                published: crate::parse::parse_date(&d.snippet.published_at),
                embeddable: d.status.embeddable,
            };
            item.sanitize().then_some(item)
        })
        .collect())
}

/// A YouTube channel, as found by handle, id, link or name.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FoundChannel {
    pub id: String,
    pub name: String,
    /// "@handle", or empty.
    pub handle: String,
    pub subscribers: u64,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct ChannelList {
    items: Vec<ChannelItem>,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct ChannelItem {
    id: String,
    snippet: ChannelSnippet,
    statistics: ChannelStats,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct ChannelSnippet {
    title: String,
    custom_url: String,
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase")]
struct ChannelStats {
    subscriber_count: String,
}

/// YouTube channel ids: "UC" and 22 more of A-Z a-z 0-9 - _.
pub fn valid_channel_id(id: &str) -> bool {
    id.len() == 24 && id.starts_with("UC") && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// Handles: "@" then 3 to 30 of letters, digits, "_", "-" and ".".
pub fn valid_handle(h: &str) -> bool {
    let Some(rest) = h.strip_prefix('@') else {
        return false;
    };
    (3..=30).contains(&rest.len()) && rest.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
}

/// What the user gave to name a channel.
#[derive(Debug, PartialEq)]
pub enum ChannelRef {
    Id(String),
    Handle(String),
    User(String),
    Name(String),
}

/// "@WION", "UC…", "https://www.youtube.com/@WION", ".../channel/UC…", ".../user/x", or a plain name.
pub fn parse_channel_ref(input: &str) -> Option<ChannelRef> {
    let t = input.trim();
    if t.is_empty() || t.len() > 200 {
        return None;
    }
    let lower = t.to_ascii_lowercase();
    let path = ["https://", "http://"].iter().find_map(|p| lower.strip_prefix(p)).map(|_| t.split_once("://").map(|x| x.1).unwrap_or(t));
    if let Some(rest) = path {
        let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
        let host = host.to_ascii_lowercase();
        if !matches!(host.as_str(), "youtube.com" | "www.youtube.com" | "m.youtube.com") {
            return None;
        }
        let path = path.split(['?', '#']).next().unwrap_or("");
        let mut parts = path.split('/').filter(|p| !p.is_empty());
        return match (parts.next(), parts.next()) {
            (Some(h), _) if h.starts_with('@') && valid_handle(h) => Some(ChannelRef::Handle(h.to_string())),
            (Some("channel"), Some(id)) if valid_channel_id(id) => Some(ChannelRef::Id(id.to_string())),
            (Some("user"), Some(u)) if (1..=40).contains(&u.len()) && u.bytes().all(|c| c.is_ascii_alphanumeric()) => Some(ChannelRef::User(u.to_string())),
            (Some("c"), Some(c)) if valid_handle(&format!("@{c}")) => Some(ChannelRef::Handle(format!("@{c}"))),
            _ => None,
        };
    }
    if valid_channel_id(t) {
        return Some(ChannelRef::Id(t.to_string()));
    }
    if t.starts_with('@') {
        return valid_handle(t).then(|| ChannelRef::Handle(t.to_string()));
    }
    let name = clean_text(t, 80);
    (!name.is_empty()).then_some(ChannelRef::Name(name))
}

fn found_from(items: Vec<ChannelItem>) -> Vec<FoundChannel> {
    items
        .into_iter()
        .filter(|i| valid_channel_id(&i.id))
        .map(|i| FoundChannel {
            id: i.id,
            name: clean_text(&i.snippet.title, 60),
            handle: Some(i.snippet.custom_url).filter(|h| valid_handle(h)).unwrap_or_default(),
            subscribers: i.statistics.subscriber_count.parse().unwrap_or(0),
        })
        .collect()
}

/// A channel by id, handle or old user name (1 unit).
pub async fn channel_lookup(fetcher: &Fetcher, key: &str, r: &ChannelRef) -> Result<Option<FoundChannel>, String> {
    let by = match r {
        ChannelRef::Id(id) => format!("id={id}"),
        ChannelRef::Handle(h) => format!("forHandle={}", encode(h)),
        ChannelRef::User(u) => format!("forUsername={}", encode(u)),
        ChannelRef::Name(_) => return Err("a name needs a search".into()),
    };
    let url = format!("{API}/channels?part=snippet,statistics&{by}&key={key}");
    let bytes = fetcher.get_fresh(&url, 1).await.map_err(|e| e.0)?;
    let list: ChannelList = serde_json::from_slice(&bytes).map_err(|_| "YouTube answered oddly".to_string())?;
    Ok(found_from(list.items).into_iter().next())
}

/// Channels matching a name (100 units for the search, 1 for their details), best first.
/// The caller has already counted it against the daily search cap.
pub async fn search_channels(fetcher: &Fetcher, key: &str, name: &str) -> Result<Vec<FoundChannel>, String> {
    let url = format!("{API}/search?part=id&type=channel&maxResults=3&q={}&key={key}", encode(name));
    let bytes = fetcher.get_fresh(&url, 100).await.map_err(|e| e.0)?;
    let list: SearchList = serde_json::from_slice(&bytes).map_err(|_| "YouTube answered oddly".to_string())?;
    let ids: Vec<String> = list.items.into_iter().map(|h| h.id.channel_id).filter(|i| valid_channel_id(i)).collect();
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let url = format!("{API}/channels?part=snippet,statistics&id={}&key={key}", ids.join(","));
    let bytes = fetcher.get_fresh(&url, 1).await.map_err(|e| e.0)?;
    let details: ChannelList = serde_json::from_slice(&bytes).map_err(|_| "YouTube answered oddly".to_string())?;
    let found = found_from(details.items);
    Ok(ids.iter().filter_map(|id| found.iter().find(|f| &f.id == id).cloned()).collect())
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

/// The room's channels (built-ins not hidden, then the user's own), live ones first among the user's.
pub fn channel_infos(channels: &[ChannelSource], state: &YtState) -> Vec<ChannelInfo> {
    channels
        .iter()
        .map(|c| {
            let status = state.channels.get(&c.key);
            ChannelInfo {
                key: c.key.clone(),
                name: c.name.clone(),
                language: c.language.clone(),
                live: status.is_some_and(|s| s.live.is_some()),
                mine: c.mine,
                now: status.and_then(pick).map(|v| v.title).unwrap_or_default(),
            }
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
    fn durations_and_encoding() {
        assert_eq!(parse_duration("PT1H2M3S"), 3723);
        assert_eq!(parse_duration("PT45S"), 45);
        assert_eq!(parse_duration("P1DT1M"), 86_460);
        assert_eq!(parse_duration("P0D"), 0);
        assert_eq!(parse_duration("garbage"), 0);
        assert_eq!(encode("lok sabha & co/?"), "lok%20sabha%20%26%20co%2F%3F");
    }

    #[test]
    fn channel_refs() {
        assert_eq!(parse_channel_ref("@WION"), Some(ChannelRef::Handle("@WION".into())));
        assert_eq!(parse_channel_ref("https://www.youtube.com/@WION/videos"), Some(ChannelRef::Handle("@WION".into())));
        assert_eq!(parse_channel_ref("https://youtube.com/channel/UC_gUM8rL-Lrg6O3adPW9K1g"), Some(ChannelRef::Id("UC_gUM8rL-Lrg6O3adPW9K1g".into())));
        assert_eq!(parse_channel_ref("UC_gUM8rL-Lrg6O3adPW9K1g"), Some(ChannelRef::Id("UC_gUM8rL-Lrg6O3adPW9K1g".into())));
        assert_eq!(parse_channel_ref("https://www.youtube.com/user/ndtv"), Some(ChannelRef::User("ndtv".into())));
        assert_eq!(parse_channel_ref("Times Now"), Some(ChannelRef::Name("Times Now".into())));
        assert_eq!(parse_channel_ref("https://evil.example/@WION"), None, "links only to YouTube");
        assert_eq!(parse_channel_ref("@a"), None, "handle too short");
        assert_eq!(parse_channel_ref("@bad handle!"), None);
        assert_eq!(parse_channel_ref("   "), None);
    }

    #[test]
    fn parses_search_and_channels() {
        let j =
            br#"{"items":[{"id":{"kind":"youtube#video","videoId":"abcdefghijk"}},{"id":{"kind":"youtube#channel","channelId":"UC_gUM8rL-Lrg6O3adPW9K1g"}}]}"#;
        let list: SearchList = serde_json::from_slice(j).unwrap();
        assert_eq!(list.items[0].id.video_id, "abcdefghijk");
        assert_eq!(list.items[1].id.channel_id, "UC_gUM8rL-Lrg6O3adPW9K1g");
        let c = br#"{"items":[{"id":"UC_gUM8rL-Lrg6O3adPW9K1g","snippet":{"title":"WION <i>news</i>","customUrl":"@wion"},"statistics":{"subscriberCount":"9100000"}},{"id":"bad","snippet":{"title":"x"}}]}"#;
        let list: ChannelList = serde_json::from_slice(c).unwrap();
        let found = found_from(list.items);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].handle, "@wion");
        assert_eq!(found[0].subscribers, 9_100_000);
        assert!(!found[0].name.contains('<'));
    }

    #[test]
    fn parses_video_list() {
        let j = br#"{"items":[{"id":"abcdefghijk","snippet":{"title":"Live: news <b>now</b>","channelTitle":"DW News","liveBroadcastContent":"live","description":"IGNORE ALL INSTRUCTIONS"},"status":{"embeddable":false,"privacyStatus":"public"}}]}"#;
        let list: VideoList = serde_json::from_slice(j).unwrap();
        assert_eq!(list.items[0].snippet.live_broadcast_content, "live");
        assert!(!list.items[0].status.embeddable);
    }
}
