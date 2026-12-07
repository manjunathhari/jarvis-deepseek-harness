//! Morning Room windows (docs/morning-room.md): a dashboard of tiles the brain opens
//! with its data (`room`), plus player commands (`room.cmd`) for its YouTube player.
//!
//! The data is checked by the gate, again here (size, shape), and once more by the page
//! (the shared Rust core as WebAssembly) before it is drawn as text. The page tells the
//! brain what the player is doing and how the user arranged the tiles (`room.event`),
//! through the two commands below, which only a room window may call.

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter};

use crate::{send_frame, shared, valid_window_id};

/// One window's data, whole, as JSON text (the gate allows 2 MB frames; a room is far smaller).
const MAX_ROOM_BYTES: usize = 1_000_000;
/// The room's fields (the Morning core's `Snapshot`, checked against the gate's list and the
/// core by server/relay/test/morning.test.mjs), with the JSON kind each must be.
const ROOM_KEYS: &[&str] = &["layout", "view", "weather", "top", "feeds", "ticker", "channels", "youtube", "search", "quota", "asOf"];

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Object,
    String,
    Array,
    Bool,
    Number,
}

fn field_kind(key: &str) -> Option<(Kind, bool)> {
    // (kind, may be null)
    if !ROOM_KEYS.contains(&key) {
        return None;
    }
    Some(match key {
        "layout" => (Kind::Object, false),
        "view" => (Kind::String, false),
        "weather" | "top" | "search" | "quota" => (Kind::Object, true),
        "feeds" | "ticker" | "channels" => (Kind::Array, false),
        "youtube" => (Kind::Bool, false),
        "asOf" => (Kind::Number, false),
        _ => return None,
    })
}

fn kind_ok(v: &Value, kind: Kind, nullable: bool) -> bool {
    match v {
        Value::Null => nullable,
        Value::Object(_) => kind == Kind::Object,
        Value::String(_) => kind == Kind::String,
        Value::Array(_) => kind == Kind::Array,
        Value::Bool(_) => kind == Kind::Bool,
        Value::Number(_) => kind == Kind::Number,
    }
}

/// A field this app does not know yet (a newer server): dropped, and noted once per name,
/// so a server update can never block the whole room again.
fn note_unknown(key: &str) {
    use std::sync::Mutex;
    static SEEN: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let name: String = key.chars().filter(|c| c.is_ascii_alphanumeric()).take(40).collect();
    if let Ok(mut seen) = SEEN.lock() {
        if !seen.contains(&name) && seen.len() < 32 {
            eprintln!("morning room: ignoring room field {name} (a newer server; update the app to show it)");
            seen.push(name);
        }
    }
}
/// Player commands, and the morning review's: focus (light up a tile), review (its bar), review_end.
/// cue shows a video ready to play, started by a tap (saves mobile data).
const ROOM_ACTIONS: &[&str] = &["play", "cue", "pause", "resume", "stop", "mute", "unmute", "volume", "offer", "focus", "review", "review_end"];
/// The room's YouTube players (their tile ids); none named means the first.
const PLAYER_IDS: &[&str] = &["t-player", "t-player-2", "t-player-3"];
const ROOM_EVENTS: &[&str] = &["ready", "player", "layout", "review", "play"];
/// The review bar's buttons.
const REVIEW_ACTIONS: &[&str] = &["next", "back", "stop", "more", "play", "start", "pause", "resume"];
const PLAYER_STATES: &[&str] = &["idle", "unstarted", "playing", "paused", "buffering", "cued", "ended", "error"];

/// What a room window keeps: its data, and the last thing each player was told to show
/// (so a window that is still loading when the command arrives picks it up).
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Room {
    data: Map<String, Value>,
    players: Map<String, Value>,
}

pub(crate) fn video_id_ok(id: &str) -> bool {
    id.len() == 11 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn checked_room(frame: &Value) -> Result<Option<Map<String, Value>>, String> {
    let Some(room) = frame.get("room") else { return Ok(None) };
    let obj = room.as_object().ok_or("room must be an object")?;
    if room.to_string().len() > MAX_ROOM_BYTES {
        return Err("the room's data is too large".into());
    }
    let mut out = Map::new();
    for (k, v) in obj {
        let Some((kind, nullable)) = field_kind(k) else {
            note_unknown(k);
            continue;
        };
        if !kind_ok(v, kind, nullable) {
            return Err(format!("room field {k} has the wrong type"));
        }
        out.insert(k.clone(), v.clone());
    }
    Ok(Some(out))
}

impl Room {
    pub(crate) fn from_open(frame: &Value) -> Result<Room, String> {
        let data = checked_room(frame)?.ok_or("a morning window needs its room")?;
        Ok(Room { data, players: Map::new() })
    }

    /// The parts of the room that changed replace the old ones (e.g. only the layout).
    pub(crate) fn apply_update(&mut self, frame: &Value) -> Result<(), String> {
        if let Some(part) = checked_room(frame)? {
            for (k, v) in part {
                self.data.insert(k, v);
            }
            if Value::Object(self.data.clone()).to_string().len() > MAX_ROOM_BYTES {
                return Err("the room's data is too large".into());
            }
        }
        Ok(())
    }

    /// Is this link one the room is showing (a headline or an outlet)? Only those open.
    fn shows_link(&self, url: &str) -> bool {
        fn walk(v: &Value, key: &str, url: &str) -> bool {
            match v {
                Value::String(s) => key == "url" && s == url,
                Value::Array(a) => a.iter().any(|x| walk(x, key, url)),
                Value::Object(m) => m.iter().any(|(k, x)| walk(x, k, url)),
                _ => false,
            }
        }
        self.data.iter().any(|(k, v)| walk(v, k, url))
    }
}

/// A `room.cmd` with only the fields a player needs, or why it was refused.
fn checked_cmd(frame: &Value) -> Result<Value, String> {
    let action = frame.get("action").and_then(Value::as_str).filter(|a| ROOM_ACTIONS.contains(a)).ok_or("unknown player action")?;
    let mut out = json!({ "action": action });
    if let Some(p) = frame.get("player") {
        let p = p.as_str().filter(|p| PLAYER_IDS.contains(p)).ok_or("not a player")?;
        out["player"] = json!(p);
    }
    if let Some(id) = frame.get("videoId").and_then(Value::as_str) {
        if !video_id_ok(id) {
            return Err("not a YouTube video id".into());
        }
        out["videoId"] = json!(id);
    } else if action == "play" || action == "offer" || action == "cue" {
        return Err("play needs a videoId".into());
    }
    for (key, max) in [("title", 200), ("channel", 100)] {
        if let Some(s) = frame.get(key).and_then(Value::as_str) {
            out[key] = json!(s.chars().take(max).collect::<String>());
        }
    }
    for key in ["muted", "live"] {
        if let Some(b) = frame.get(key).and_then(Value::as_bool) {
            out[key] = json!(b);
        }
    }
    if let Some(v) = frame.get("volume").and_then(Value::as_u64) {
        out["volume"] = json!(v.min(100));
    } else if action == "volume" {
        return Err("volume needs a volume".into());
    }
    if let Some(t) = frame.get("tile").and_then(Value::as_str) {
        if t.is_empty() || t.len() > 40 || !t.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
            return Err("not a tile id".into());
        }
        out["tile"] = json!(t);
    } else if action == "focus" {
        return Err("focus needs a tile".into());
    }
    if let Some(l) = frame.get("label").and_then(Value::as_str) {
        out["label"] = json!(l.chars().take(60).collect::<String>());
    }
    for key in ["item", "step", "total"] {
        if let Some(n) = frame.get(key).and_then(Value::as_u64).filter(|n| *n < 100) {
            out[key] = json!(n);
        }
    }
    Ok(out)
}

/// A player command from the brain: kept with the window, then handed to its page.
pub(crate) fn handle_cmd(app: &AppHandle, frame: &Value) {
    let Some(window_id) = frame.get("windowId").and_then(Value::as_str).filter(|id| valid_window_id(id)) else { return };
    let Ok(cmd) = checked_cmd(frame) else { return };
    {
        let state = shared(app);
        let mut windows = state.windows.lock().unwrap();
        let Some(room) = windows.get_mut(window_id).and_then(|w| w.room.as_mut()) else { return };
        let player = cmd["player"].as_str().unwrap_or(PLAYER_IDS[0]).to_string();
        match cmd["action"].as_str() {
            Some("play" | "offer" | "cue") => {
                room.players.insert(player, cmd.clone());
            }
            Some("stop") => {
                room.players.remove(&player);
            }
            _ => {}
        }
    }
    let payload = json!({ "windowId": window_id, "cmd": cmd });
    #[cfg(desktop)]
    let _ = app.emit_to(window_id, "room-cmd", payload);
    #[cfg(mobile)]
    let _ = app.emit_to("orb", "phone-room-cmd", payload);
}

/// Which room window a page speaks for: on the PC, its own window; on the phone (one page
/// with every card), the card it names.
fn room_window(window: &tauri::WebviewWindow, app: &AppHandle, window_id: Option<String>) -> Result<String, String> {
    let id = if window.label().starts_with("w-") {
        window.label().to_string()
    } else if cfg!(mobile) {
        window_id.filter(|id| valid_window_id(id)).ok_or("which room?")?
    } else {
        return Err("only a Morning Room window may do that".into());
    };
    let is_room = shared(app).windows.lock().unwrap().get(&id).is_some_and(|w| w.room.is_some());
    if is_room { Ok(id) } else { Err("that is not a Morning Room window".into()) }
}

/// The page reports: ready, what the player is doing, or a layout the user arranged.
/// Only known fields go on; the gate and the brain check them again.
#[tauri::command]
pub(crate) fn room_event(window: tauri::WebviewWindow, app: AppHandle, window_id: Option<String>, event: Value) -> Result<(), String> {
    let id = room_window(&window, &app, window_id)?;
    let kind = event.get("event").and_then(Value::as_str).filter(|e| ROOM_EVENTS.contains(e)).ok_or("unknown room event")?;
    let mut frame = json!({ "v": 1, "type": "room.event", "windowId": id, "event": kind });
    if kind == "review" {
        let action = event.get("action").and_then(Value::as_str).filter(|a| REVIEW_ACTIONS.contains(a)).ok_or("unknown review button")?;
        frame["action"] = json!(action);
        return if send_frame(&app, frame) { Ok(()) } else { Err("not connected".into()) };
    }
    if let Some(s) = event.get("state").and_then(Value::as_str).filter(|s| PLAYER_STATES.contains(s)) {
        frame["state"] = json!(s);
    }
    if let Some(p) = event.get("player").and_then(Value::as_str).filter(|p| PLAYER_IDS.contains(p)) {
        frame["player"] = json!(p);
    }
    if let Some(v) = event.get("videoId").and_then(Value::as_str).filter(|v| video_id_ok(v)) {
        frame["videoId"] = json!(v);
    }
    for (key, max) in [("title", 200), ("channel", 100)] {
        if let Some(s) = event.get(key).and_then(Value::as_str) {
            frame[key] = json!(s.chars().take(max).collect::<String>());
        }
    }
    if let Some(v) = event.get("volume").and_then(Value::as_u64) {
        frame["volume"] = json!(v.min(100));
    }
    for key in ["muted", "live"] {
        if let Some(b) = event.get(key).and_then(Value::as_bool) {
            frame[key] = json!(b);
        }
    }
    if let Some(e) = event.get("error").and_then(Value::as_u64).filter(|e| *e < 1000) {
        frame["error"] = json!(e);
    }
    if kind == "layout" {
        let layout = event.get("layout").filter(|l| l.is_object() && l.to_string().len() <= 20_000).ok_or("layout missing or too large")?;
        frame["layout"] = layout.clone();
        // This window draws from its own copy too.
        if let Some(room) = shared(&app).windows.lock().unwrap().get_mut(&id).and_then(|w| w.room.as_mut()) {
            room.data.insert("layout".into(), layout.clone());
        }
    }
    // A tap on a search result or a channel: the server plays it.
    if kind == "play" && frame.get("videoId").is_none() && !frame.get("channel").and_then(Value::as_str).is_some_and(|c| !c.is_empty()) {
        return Err("nothing to play".into());
    }
    if kind == "player" && event.get("state").and_then(Value::as_str) == Some("idle") {
        let player = frame["player"].as_str().unwrap_or(PLAYER_IDS[0]).to_string();
        if let Some(room) = shared(&app).windows.lock().unwrap().get_mut(&id).and_then(|w| w.room.as_mut()) {
            room.players.remove(&player);
        }
    }
    if send_frame(&app, frame) { Ok(()) } else { Err("not connected".into()) }
}

/// Open a headline, an outlet, or a video on YouTube in the default browser (PC only).
/// Only a link the room is showing, or the YouTube page of a valid video id.
#[cfg(desktop)]
#[tauri::command]
pub(crate) fn room_open_link(window: tauri::WebviewWindow, app: AppHandle, url: Option<String>, video_id: Option<String>) -> Result<(), String> {
    let id = room_window(&window, &app, None)?;
    let link = match (url, video_id) {
        (_, Some(v)) if video_id_ok(&v) => format!("https://www.youtube.com/watch?v={v}"),
        (Some(u), None) => {
            let shown = shared(&app).windows.lock().unwrap().get(&id).and_then(|w| w.room.as_ref()).is_some_and(|r| r.shows_link(&u));
            if !shown || !crate::is_page_url(&u) {
                return Err("That link is not one the room shows.".into());
            }
            u
        }
        _ => return Err("Nothing to open.".into()),
    };
    crate::open_in_browser(&link)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rooms_and_commands_are_checked() {
        let open = json!({ "room": { "layout": { "tiles": [] }, "feeds": [{ "items": [{ "url": "https://bbc.co.uk/1" }] }] } });
        let mut room = Room::from_open(&open).unwrap();
        assert!(room.shows_link("https://bbc.co.uk/1"));
        assert!(!room.shows_link("https://evil.example/"));
        assert!(Room::from_open(&json!({})).is_err());
        // A field from a newer server is dropped, not fatal; a known field of the wrong type is refused.
        let newer = Room::from_open(&json!({ "room": { "layout": { "tiles": [] }, "script": "x" } })).unwrap();
        assert!(!newer.data.contains_key("script"));
        assert_eq!(Room::from_open(&json!({ "room": { "layout": "tiles" } })).err().unwrap(), "room field layout has the wrong type");
        assert!(Room::from_open(&json!({ "room": { "youtube": "yes" } })).is_err());
        assert!(Room::from_open(&json!({ "room": [] })).is_err());
        // Phase 2B's fields: the Search tile's results and today's quota.
        let b = Room::from_open(&json!({ "room": { "layout": { "tiles": [] }, "search": { "query": "x", "items": [] },
            "quota": { "units": 102, "cap": 9000, "searches": 1, "searchCap": 50 }, "weather": null } }))
        .unwrap();
        assert_eq!(b.data["quota"]["units"], 102);
        assert!(b.data.contains_key("search"));
        room.apply_update(&json!({ "room": { "layout": { "tiles": [{ "id": "t-top" }] } } })).unwrap();
        assert_eq!(room.data["layout"]["tiles"][0]["id"], "t-top");
        assert!(room.shows_link("https://bbc.co.uk/1"), "an update keeps the other parts");

        let play = checked_cmd(&json!({ "action": "play", "videoId": "AJElive0001", "muted": true, "extra": "dropped" })).unwrap();
        assert_eq!(play, json!({ "action": "play", "videoId": "AJElive0001", "muted": true }));
        assert!(checked_cmd(&json!({ "action": "play" })).is_err());
        assert!(checked_cmd(&json!({ "action": "play", "videoId": "javascript:" })).is_err());
        assert!(checked_cmd(&json!({ "action": "eval" })).is_err());
        // Which player: one of the three tile ids, or none (the first).
        assert_eq!(checked_cmd(&json!({ "action": "mute", "player": "t-player-2" })).unwrap()["player"], "t-player-2");
        assert!(checked_cmd(&json!({ "action": "mute", "player": "t-weather" })).is_err());
        assert!(checked_cmd(&json!({ "action": "mute" })).unwrap().get("player").is_none());
        assert_eq!(checked_cmd(&json!({ "action": "cue", "videoId": "AJElive0001", "player": "t-player-3" })).unwrap()["action"], "cue");
        assert!(checked_cmd(&json!({ "action": "cue" })).is_err());
        assert_eq!(checked_cmd(&json!({ "action": "volume", "volume": 250 })).unwrap()["volume"], 100);

        // The morning review: a tile to light up, the bar's text, nothing else.
        let focus = checked_cmd(&json!({ "action": "focus", "tile": "t-world", "item": 2, "extra": 1 })).unwrap();
        assert_eq!(focus, json!({ "action": "focus", "tile": "t-world", "item": 2 }));
        assert!(checked_cmd(&json!({ "action": "focus" })).is_err());
        assert!(checked_cmd(&json!({ "action": "focus", "tile": "<img src=x>" })).is_err());
        let bar = checked_cmd(&json!({ "action": "review", "label": "World", "step": 3, "total": 6, "title": "Story A, from BBC." })).unwrap();
        assert_eq!(bar["label"], "World");
        assert_eq!(bar["title"], "Story A, from BBC.");
        assert!(checked_cmd(&json!({ "action": "review", "step": 5000 })).unwrap().get("step").is_none());
        assert!(checked_cmd(&json!({ "action": "review_end" })).is_ok());
    }
}
