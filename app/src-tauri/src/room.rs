//! Morning Room windows (docs/morning-room.md): a dashboard of tiles the brain opens
//! with its data (`room`), plus player commands (`room.cmd`) for its YouTube player.
//!
//! The data is checked by the gate, again here (size, shape), and once more by the page
//! (the shared Rust core as WebAssembly) before it is drawn as text. The page tells the
//! brain what the player is doing and how the user arranged the tiles (`room.event`),
//! through the two commands below, which only a room window may call.

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter, Manager};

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
/// popout / popout_all / gather: Dan sends tiles out into their own windows and back (PC).
const ROOM_ACTIONS: &[&str] = &["play", "cue", "pause", "resume", "stop", "mute", "unmute", "volume", "offer", "focus", "review", "review_end", "popout", "popout_all", "gather"];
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
    /// Every tile went out (double-click on the room) and the room is a small band.
    burst: bool,
    /// The tiles that are out in their own windows (all of them, or one or two on their own).
    out: Vec<String>,
    /// Where the room window was (outer position, inner size, physical px) before it became a band.
    #[serde(skip)]
    before: Option<(i32, i32, u32, u32)>,
}

/// A tile in its own window has the label "<room id>--<tile id>".
const TILE_SEP: &str = "--";

/// The room a window belongs to: itself, or for a tile window the room it came out of.
pub(crate) fn room_of(label: &str) -> &str {
    label.split(TILE_SEP).next().unwrap_or(label)
}

#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn is_tile_window(label: &str) -> bool {
    label.contains(TILE_SEP)
}

#[cfg_attr(mobile, allow(dead_code))]
fn tile_id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.starts_with("t-") && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') && !id.contains(TILE_SEP)
}

/// The windows a room's tiles are out in.
#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn tile_windows(app: &AppHandle, room: &str) -> Vec<tauri::WebviewWindow> {
    let prefix = format!("{room}{TILE_SEP}");
    app.webview_windows().into_iter().filter(|(label, _)| label.starts_with(&prefix)).map(|(_, w)| w).collect()
}

#[cfg_attr(mobile, allow(dead_code))]
pub(crate) fn is_burst(app: &AppHandle, label: &str) -> bool {
    shared(app).windows.lock().unwrap().get(label).and_then(|w| w.room.as_ref()).is_some_and(|r| r.burst)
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
        Ok(Room { data, players: Map::new(), burst: false, out: Vec::new(), before: None })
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
    {
        for tile in tile_windows(app, window_id) {
            let _ = app.emit_to(tile.label(), "room-cmd", payload.clone());
        }
        let _ = app.emit_to(window_id, "room-cmd", payload);
    }
    #[cfg(mobile)]
    let _ = app.emit_to("orb", "phone-room-cmd", payload);
}

/// Which room window a page speaks for: on the PC, its own window; on the phone (one page
/// with every card), the card it names.
fn room_window(window: &tauri::WebviewWindow, app: &AppHandle, window_id: Option<String>) -> Result<String, String> {
    let id = if window.label().starts_with("w-") {
        room_of(window.label()).to_string()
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

/// Where a tile sits in the room window, in CSS px from the window's top left.
#[cfg(desktop)]
#[derive(serde::Deserialize)]
pub(crate) struct TileRect {
    id: String,
    title: Option<String>,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

/// The size of the room's band while its tiles are out (logical px).
#[cfg(desktop)]
const BAND: (f64, f64) = (460.0, 64.0);

/// Double-click on the room: every tile goes out into its own window, at the same spot on
/// screen and the same size, and the room shrinks to a small dark band at the top (`whole`).
/// Double-click on one tile: only that tile goes out, and the room stays as it is.
/// Each tile window draws only its tile from the room's own data (so it stays live) and can
/// be moved and resized.
///
/// `async`, so it runs off the main thread: on Windows, building a webview window (or moving
/// the room) inside a synchronous command, which WebView2 calls from its own message
/// handler, can lock up the whole app.
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn room_burst(window: tauri::WebviewWindow, app: AppHandle, tiles: Vec<TileRect>, whole: Option<bool>) -> Result<usize, String> {
    use tauri::{LogicalPosition, LogicalSize, WebviewUrl, WebviewWindowBuilder};
    let whole = whole.unwrap_or(true);
    let id = room_window(&window, &app, None)?;
    if window.label() != id {
        return Err("only the room itself can send its tiles out".into());
    }
    if tiles.is_empty() || tiles.len() > 24 || (!whole && tiles.len() != 1) {
        return Err("no tiles to send out".into());
    }
    let known: Vec<String> = {
        let state = shared(&app);
        let windows = state.windows.lock().unwrap();
        let room = windows.get(&id).and_then(|w| w.room.as_ref()).ok_or("that is not a Morning Room window")?;
        room.data.get("layout").and_then(|l| l.get("tiles")).and_then(Value::as_array).map(|t| t.iter().filter_map(|t| t.get("id")?.as_str().map(String::from)).collect()).unwrap_or_default()
    };
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let inner = window.inner_position().map_err(|e| e.to_string())?;
    let outer = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let (left, top) = (inner.x as f64 / scale, inner.y as f64 / scale);
    let mut opened = Vec::new();
    let mut failed: Vec<String> = Vec::new();
    for t in tiles.iter().filter(|t| tile_id_ok(&t.id) && known.contains(&t.id)) {
        let label = format!("{id}{TILE_SEP}{}", t.id);
        if app.get_webview_window(&label).is_some() {
            continue;
        }
        let title: String = t.title.as_deref().unwrap_or("Tile").chars().filter(|c| !c.is_control()).take(40).collect();
        // Built hidden and shown once it exists; if the glass effect will not build, try once
        // without it. A window that still fails is logged and named in the reply.
        let build = |glass: bool| {
            let builder = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("morning/morning.html".into()))
                .title(format!("Jarvis · {title}"))
                .inner_size(t.w.clamp(120.0, 4000.0), t.h.clamp(60.0, 4000.0))
                .min_inner_size(160.0, 90.0)
                .position(left + t.x.clamp(-4000.0, 8000.0), top + t.y.clamp(-4000.0, 8000.0))
                .decorations(false)
                .transparent(true)
                .skip_taskbar(true)
                .visible(false);
            #[cfg(target_os = "windows")]
            let builder = {
                use tauri::window::{Effect, EffectsBuilder};
                let builder = builder.shadow(true);
                if glass { builder.effects(EffectsBuilder::new().effect(Effect::Acrylic).build()) } else { builder }
            };
            #[cfg(not(target_os = "windows"))]
            let _ = glass;
            #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
            let builder = builder.shadow(false);
            builder.build()
        };
        let built = build(true).or_else(|e| {
            crate::log_line(&app, &format!("room: tile window {} with glass failed: {e}", t.id));
            build(false)
        });
        match built {
            Ok(w) => {
                // Dan can place it like his other windows; it opens where it was last put.
                crate::wm::adopt_tile(&app, &w, &format!("Morning Room · {title}"));
                let _ = w.show();
                crate::wm::settle_tile(&app, &w);
                opened.push(t.id.clone());
            }
            Err(e) => {
                crate::log_line(&app, &format!("room: tile window {} failed: {e}", t.id));
                failed.push(format!("{}: {e}", t.id));
            }
        }
    }
    let band = {
        let state = shared(&app);
        let mut windows = state.windows.lock().unwrap();
        let room = windows.get_mut(&id).and_then(|w| w.room.as_mut()).ok_or("that is not a Morning Room window")?;
        for t in &opened {
            if !room.out.contains(t) {
                room.out.push(t.clone());
            }
        }
        if room.out.is_empty() {
            return Err(if failed.is_empty() { "no tile window opened".into() } else { format!("no tile window opened ({})", failed.join("; ")) });
        }
        if whole && !room.burst {
            room.before = Some((outer.x, outer.y, size.width, size.height));
            room.burst = true;
            true
        } else {
            false
        }
    };
    report_tiles(&app, &id);
    if band {
        // The room's own minimum size would keep the band big: lift it while the tiles are out.
        let _ = window.set_min_size(None::<LogicalSize<f64>>);
        let _ = window.set_size(LogicalSize::new(BAND.0, BAND.1));
        let _ = window.set_position(LogicalPosition::new(left + (size.width as f64 / scale - BAND.0) / 2.0, top));
        let _ = window.set_always_on_top(true);
    }
    Ok(opened.len())
}

/// "Bring back" (or a double-click on the band or a tile window's bar): the tiles fly back
/// into the room, which is whole again where it was. With `tile`, only that one comes back.
/// `async` for the same reason as `room_burst`.
#[cfg(desktop)]
#[tauri::command]
pub(crate) async fn room_gather(window: tauri::WebviewWindow, app: AppHandle, tile: Option<String>) -> Result<(), String> {
    let id = room_window(&window, &app, None)?;
    let tile = tile.filter(|t| tile_id_ok(t));
    let leaving: Vec<tauri::WebviewWindow> = tile_windows(&app, &id).into_iter().filter(|w| tile.as_deref().is_none_or(|t| w.label() == format!("{id}{TILE_SEP}{t}"))).collect();
    for w in &leaving {
        // To that tile window only (`emit` goes to every window, the room included).
        let _ = app.emit_to(w.label(), "room-gather", ());
    }
    // The tiles play their fly-back (about 220 ms), then go.
    let labels: Vec<String> = leaving.iter().map(|w| w.label().to_string()).collect();
    let app2 = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(240));
        for label in labels {
            if let Some(w) = app2.get_webview_window(&label) {
                let _ = w.destroy();
            }
        }
    });
    tiles_back(&app, &id, tile.as_deref());
    Ok(())
}

/// Tiles came back (or a tile window was closed): the room shows them again, and when no
/// tile is out any more a band becomes the room again, where it was.
#[cfg(desktop)]
pub(crate) fn tiles_back(app: &AppHandle, id: &str, tile: Option<&str>) {
    use tauri::{LogicalSize, PhysicalPosition, PhysicalSize};
    let (restore, before) = {
        let state = shared(app);
        let mut windows = state.windows.lock().unwrap();
        let Some(room) = windows.get_mut(id).and_then(|w| w.room.as_mut()) else { return };
        match tile {
            Some(t) => room.out.retain(|o| o != t),
            None => room.out.clear(),
        }
        let restore = room.burst && room.out.is_empty();
        if restore {
            room.burst = false;
        }
        (restore, if restore { room.before.take() } else { None })
    };
    if let Some(main) = app.get_webview_window(id) {
        if restore {
            let _ = main.set_always_on_top(false);
            let _ = main.set_min_size(Some(LogicalSize::new(crate::desk::MIN_W, crate::desk::MIN_H)));
            if let Some((x, y, w, h)) = before {
                let _ = main.set_size(PhysicalSize::new(w, h));
                let _ = main.set_position(PhysicalPosition::new(x, y));
            }
            let _ = main.set_focus();
        }
        let _ = app.emit_to(id, "room-gathered", ());
    }
    report_tiles(app, id);
}

/// Tell the brain which tiles are out in their own windows, and whether the room is a band,
/// so Dan knows (room.event tiles). Sent after every change, whoever made it.
#[cfg(desktop)]
fn report_tiles(app: &AppHandle, id: &str) {
    let state = shared(app).windows.lock().unwrap().get(id).and_then(|w| w.room.as_ref()).map(|r| (r.out.clone(), r.burst));
    if let Some((out, band)) = state {
        send_frame(app, json!({ "v": 1, "type": "room.event", "windowId": id, "event": "tiles", "out": out, "band": band }));
    }
}

/// A tile window went away (closed by hand, or gathered): its tile is back in the room.
#[cfg(desktop)]
pub(crate) fn tile_closed(app: &AppHandle, label: &str) {
    if let Some((room, tile)) = label.split_once(TILE_SEP) {
        let out = shared(app).windows.lock().unwrap().get(room).and_then(|w| w.room.as_ref()).is_some_and(|r| r.out.iter().any(|o| o == tile));
        if out {
            // This runs inside the window event handler on the main thread: resizing and
            // focusing the room from here can lock up WebView2, so do it from another thread.
            let (app, room, tile) = (app.clone(), room.to_string(), tile.to_string());
            std::thread::spawn(move || tiles_back(&app, &room, Some(&tile)));
        }
    }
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
        // Dan sends tiles out into their own windows and brings them back (the room page does it).
        assert_eq!(checked_cmd(&json!({ "action": "popout", "tile": "t-weather" })).unwrap()["tile"], "t-weather");
        assert!(checked_cmd(&json!({ "action": "popout_all" })).is_ok());
        assert!(checked_cmd(&json!({ "action": "gather" })).is_ok());
        assert!(checked_cmd(&json!({ "action": "gather", "tile": "<b>" })).is_err());
        assert!(checked_cmd(&json!({ "action": "play", "videoId": "javascript:" })).is_err());
        assert!(checked_cmd(&json!({ "action": "eval" })).is_err());
        // Which player: one of the three tile ids, or none (the first).
        assert_eq!(checked_cmd(&json!({ "action": "mute", "player": "t-player-2" })).unwrap()["player"], "t-player-2");
        assert!(checked_cmd(&json!({ "action": "mute", "player": "t-weather" })).is_err());
        assert!(checked_cmd(&json!({ "action": "mute" })).unwrap().get("player").is_none());
        assert_eq!(checked_cmd(&json!({ "action": "cue", "videoId": "AJElive0001", "player": "t-player-3" })).unwrap()["action"], "cue");
        assert!(checked_cmd(&json!({ "action": "cue" })).is_err());
        // Tile windows: "<room>--<tile>" belongs to its room; tile ids are checked.
        assert_eq!(room_of("w-ab12cd34--t-player-2"), "w-ab12cd34");
        assert_eq!(room_of("w-ab12cd34"), "w-ab12cd34");
        assert!(is_tile_window("w-ab12cd34--t-weather") && !is_tile_window("w-ab12cd34"));
        assert!(tile_id_ok("t-headlines-region-jp") && !tile_id_ok("t-a--b") && !tile_id_ok("orb") && !tile_id_ok("t-<x>"));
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
