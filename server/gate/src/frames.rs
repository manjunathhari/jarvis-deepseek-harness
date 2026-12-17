//! Strict checks on every frame that crosses the gate (protocol v1, see
//! docs/relay-protocol.md). Anything not listed here is dropped.

use serde_json::{Map, Value};

pub const MAX_FRAME_BYTES: usize = 64 * 1024;
const MAX_ID: usize = 128;
const MAX_TEXT: usize = 8_000;
const MAX_PERSONA: usize = 8_000;
const MAX_MODEL_ID: usize = 80;
/// Frames from the brain may carry a screenshot for a web window.
pub const MAX_SERVER_FRAME_BYTES: usize = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES: usize = 1_500_000;
const MAX_URL: usize = 2_048;
const WINDOW_KINDS: &[&str] = &["note", "web", "artifact", "morning", "work"];
/// The Work window's views (phase 1: rings).
const WORK_VIEWS: &[&str] = &["rings", "circle", "areas", "links", "timeline", "orbit"];
/// Player commands for a Morning Room window (`room.cmd`).
/// focus lights up a tile, review shows the morning review's bar, review_end hides it.
/// cue shows a video ready to play (a tap starts it) without loading the player.
pub const ROOM_ACTIONS: &[&str] = &["play", "cue", "pause", "resume", "stop", "mute", "unmute", "volume", "offer", "focus", "review", "review_end", "popout", "popout_all", "gather"];
/// The room's YouTube players (tile ids); a command or event without one means the first.
const PLAYER_IDS: &[&str] = &["t-player", "t-player-2", "t-player-3"];
const ROOM_EVENTS: &[&str] = &["ready", "player", "layout", "review", "play", "tiles"];
/// Buttons on the morning review's bar (`room.event` review).
const REVIEW_ACTIONS: &[&str] = &["next", "back", "stop", "more", "play", "start", "pause", "resume"];
const PLAYER_STATES: &[&str] = &["idle", "unstarted", "playing", "paused", "buffering", "cued", "ended", "error"];
const TILE_TYPES: &[&str] = &["weather", "top-story", "headlines", "ticker", "player", "search"];
/// What an artifact can be; the app renders each in a sandboxed frame.
const ARTIFACT_TYPES: &[&str] = &["html", "react", "markdown", "svg", "mermaid", "code"];
const MAX_ARTIFACT_VERSIONS: usize = 100;

/// Files the user attaches in the message box (docs/uploads.md). The relay checks them again.
pub const MAX_UPLOAD_BYTES: u64 = 25 * 1024 * 1024;
/// Files one message may carry.
pub const MAX_UPLOAD_FILES: usize = 10;
/// One chunk's base64 text, inside the 64 KB frame.
const MAX_UPLOAD_CHUNK: usize = 60_000;
/// Chunks one file may take (25 MB at 45,000 bytes a chunk is 583).
const MAX_UPLOAD_SEQ: u64 = 1_000;
const UPLOAD_KINDS: &[&str] = &["image", "pdf", "office", "text", "other"];

/// An upload id: "up-" and 32 lowercase hex digits, made by the app.
pub fn upload_id_ok(s: &str) -> bool {
    s.len() == 35 && s.starts_with("up-") && s[3..].bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn upload_id(obj: &Map<String, Value>) -> Result<(), String> {
    if obj.get("uploadId").and_then(Value::as_str).is_some_and(upload_id_ok) { Ok(()) } else { Err("uploadId must be up- and 32 hex digits".into()) }
}

/// A file's name as the user's device gave it: no folders, no control characters.
fn upload_name_ok(s: &str) -> bool {
    let n = s.chars().count();
    (1..=200).contains(&n) && s.trim() == s && !s.chars().any(|c| c.is_control() || c == '/' || c == '\\') && s != "." && s != ".."
}

fn base64_ok(s: &str) -> bool {
    !s.is_empty() && s.len() % 4 == 0 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=')
}

/// Bytes a base64 text decodes to.
fn base64_len(s: &str) -> usize {
    s.len() / 4 * 3 - s.bytes().rev().take_while(|b| *b == b'=').count()
}

fn check_upload_files(list: &[Value]) -> Result<(), String> {
    if list.is_empty() || list.len() > MAX_UPLOAD_FILES {
        return Err(format!("files must hold 1 to {MAX_UPLOAD_FILES} uploads"));
    }
    Ok(())
}

/// A client frame that passed validation, with the facts the gate acts on.
#[derive(Debug, PartialEq)]
pub enum ClientFrame {
    Say,
    SettingsSet,
    Cancel,
    ApprovalAnswer { approval_id: String },
    WindowAck,
    WindowClosed,
    DeskResult,
    FsResult,
    Ping,
    HelperCancel,
    JeevesSet,
    MorningSet,
    RemindersSet,
    Spoken,
    RoomEvent,
    HistoryGet,
    TrayDo,
    RailOpen,
    AdminJobs,
    ErrorsReport,
    NotifyAck,
    ClientHello,
    PcControl,
    PcResult,
    PhoneControl,
    PhoneResult,
    VoiceState,
    /// A file from the message box (docs/uploads.md): its name and size, then its bytes in chunks.
    UploadStart,
    UploadChunk { bytes: usize },
    UploadCancel,
}

/// The agent-desktop tools the brain may ask the PC to run (`pc.call`). The PC checks
/// each again, with its arguments (app/dan-desk Guard); this list is the same.
pub const PC_TOOLS: &[&str] = &[
    "desktop_list_windows", "desktop_snapshot", "desktop_launch", "desktop_click", "desktop_expand", "desktop_collapse",
    "desktop_toggle", "desktop_set_value", "desktop_type", "desktop_scroll",
];
/// Most `pc.call`s the brain may send one PC in a minute (a loop is a bug, not work). The relay
/// stops at 100 and tells Dan the step was not sent; this is the wall behind it.
pub const PC_CALLS_PER_MINUTE: usize = 120;
/// Longest answer text from the PC (`pc.result`), inside the 64 KB frame.
const MAX_PC_TEXT: usize = 60 * 1024;

/// What the brain may ask the phone's helper to do (`phone.call`, docs/phone-hands.md): list
/// Dan's apps, read the screen of the app in front, bring a folder app to the front (phase 1),
/// and one step in it: tap, type, scroll, back (phase 2). The phone checks each again
/// (DanHands.kt: never a final button, a password or a code); this list is the same.
pub const PHONE_TOOLS: &[&str] = &["apps", "look", "open", "tap", "type", "scroll", "back", "press", "run"];
/// Most steps in one short plan (`run`); each counts as a call against the per-minute limit.
pub const MAX_PLAN_STEPS: usize = 5;

/// How many calls one `phone.call` counts for: a plan counts each of its steps, anything else one.
pub fn phone_call_weight(raw: &str) -> usize {
    serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v.get("args").and_then(|a| a.get("steps")).and_then(Value::as_array).map(|s| s.len().max(1)))
        .unwrap_or(1)
}

/// One line of plain words, 1 to `max` characters.
fn one_line(v: &Value, max: usize) -> bool {
    v.as_str().is_some_and(|t| !t.is_empty() && t.chars().count() <= max && !t.chars().any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}'))
}

/// A short plan's steps: 1 to 5, each tap/type/scroll/back with only its own fields; a number
/// only on the first step; tap and type name their element; type carries one short line.
fn check_plan(steps: &Value) -> Result<(), String> {
    let Some(steps) = steps.as_array() else { return Err("phone.call run steps must be a list".into()) };
    if steps.is_empty() || steps.len() > MAX_PLAN_STEPS {
        return Err("phone.call run takes 1 to 5 steps".into());
    }
    for (i, step) in steps.iter().enumerate() {
        let Some(step) = step.as_object() else { return Err("phone.call run step must be an object".into()) };
        let action = step.get("do").and_then(Value::as_str).unwrap_or_default();
        let allowed: &[&str] = match action {
            "tap" => &["do", "ref", "find", "expect"],
            "type" => &["do", "ref", "find", "text", "expect"],
            "scroll" => &["do", "ref", "find", "dir", "expect"],
            "back" => &["do", "expect"],
            _ => return Err("phone.call run step does tap, type, scroll or back".into()),
        };
        only_keys(step, allowed)?;
        if let Some(r) = step.get("ref") {
            if i > 0 || !r.as_u64().is_some_and(|n| (1..=300).contains(&n)) || step.contains_key("find") {
                return Err("phone.call run ref is an item number on the first step only".into());
            }
        }
        for k in ["find", "expect"] {
            if let Some(v) = step.get(k) {
                if !one_line(v, 80) {
                    return Err("phone.call run find and expect are one short line".into());
                }
            }
        }
        if matches!(action, "tap" | "type") && !step.contains_key("ref") && !step.contains_key("find") {
            return Err("phone.call run tap and type name their item".into());
        }
        if action == "type" && !step.get("text").is_some_and(|t| one_line(t, 200)) {
            return Err("phone.call run type needs one short line of text".into());
        }
        if let Some(d) = step.get("dir") {
            if !d.as_str().is_some_and(|d| d == "up" || d == "down") {
                return Err("phone.call dir must be up or down".into());
            }
        }
    }
    Ok(())
}
/// Most `phone.call`s the brain may send one phone in a minute. The relay stops at 50.
pub const PHONE_CALLS_PER_MINUTE: usize = 60;

/// Jeeves's topics (`jeeves.set`), each switched on or off.
const JEEVES_TOPICS: &[&str] = &["models", "harness", "voice", "memory", "safety"];

/// Window-manager commands the brain may send to the PC (`desk.command`).
pub const DESK_OPS: &[&str] = &["move", "resize", "snap", "state", "focus", "arrange", "list", "screens"];

/// Dan's folder on the PC (`fs.command`). The PC checks every path, approval and limit itself.
pub const FS_OPS: &[&str] = &[
    "list", "read", "search", "info", "write", "append", "save", "move", "copy", "delete", "mkdir",
    // Sync between the PC's and the phone's folders: each device runs these only with its own sync switch on.
    "sync_manifest", "sync_get", "sync_put", "sync_mkdir", "sync_delete", "sync_rename", "sync_base",
];
const FS_SYNC_PREFIX: &str = "sync_";
/// Changes; their approval card carries the exact action.
const FS_CHANGE_OPS: &[&str] = &["write", "append", "save", "move", "copy", "delete", "mkdir"];
fn id(obj: &Map<String, Value>, key: &str) -> Result<String, String> {
    match obj.get(key) {
        Some(Value::String(s)) if !s.is_empty() && s.len() <= MAX_ID => Ok(s.clone()),
        _ => Err(format!("{key} must be a non-empty string of at most {MAX_ID} characters")),
    }
}

fn only_keys(obj: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unexpected field {key}"));
        }
    }
    Ok(())
}

/// Validate one frame from the PC. Returns an error message for the PC on refusal.
pub fn check_client(raw: &str) -> Result<ClientFrame, String> {
    if raw.len() > MAX_FRAME_BYTES {
        return Err("frame too large".into());
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| "frame is not JSON".to_string())?;
    let obj = value.as_object().ok_or("frame is not an object")?;
    if obj.get("v") != Some(&Value::from(1)) {
        return Err("unsupported protocol version".into());
    }
    let kind = obj.get("type").and_then(Value::as_str).ok_or("missing type")?;
    match kind {
        "say" => {
            only_keys(obj, &["v", "type", "requestId", "text", "sentAt", "via", "screen", "clock", "where", "files"])?;
            id(obj, "requestId")?;
            // Files the user attached (uploads already sent); with files the words may be empty.
            let files = match obj.get("files") {
                None => 0,
                Some(Value::Array(list)) => {
                    check_upload_files(list)?;
                    let mut seen = std::collections::HashSet::new();
                    for f in list {
                        match f.as_str() {
                            Some(u) if upload_id_ok(u) && seen.insert(u) => {}
                            _ => return Err("files must be distinct upload ids".into()),
                        }
                    }
                    list.len()
                }
                Some(_) => return Err("files must be a list of upload ids".into()),
            };
            match obj.get("text") {
                Some(Value::String(t)) if (files > 0 || !t.trim().is_empty()) && t.chars().count() <= MAX_TEXT => {}
                _ => return Err(format!("text must be 1 to {MAX_TEXT} characters")),
            }
            if let Some(sent) = obj.get("sentAt") {
                if !sent.is_number() {
                    return Err("sentAt must be a number".into());
                }
            }
            if let Some(via) = obj.get("via") {
                if !matches!(via.as_str(), Some("voice") | Some("text")) {
                    return Err("via must be voice or text".into());
                }
            }
            // The asking device's screen (the phone sends it so Dan can fit his replies).
            if let Some(screen) = obj.get("screen") {
                let s = screen.as_object().ok_or("screen must be an object")?;
                only_keys(s, &["width", "height", "orientation"])?;
                for key in ["width", "height"] {
                    match s.get(key).and_then(Value::as_u64) {
                        Some(n) if (1..=20_000).contains(&n) => {}
                        _ => return Err(format!("screen.{key} must be 1 to 20000")),
                    }
                }
                if let Some(o) = s.get("orientation") {
                    if !matches!(o.as_str(), Some("portrait") | Some("landscape")) {
                        return Err("screen.orientation must be portrait or landscape".into());
                    }
                }
            }
            // The device's clock (local time to the minute, IANA zone) and where it is.
            if let Some(clock) = obj.get("clock") {
                let c = clock.as_object().ok_or("clock must be an object")?;
                only_keys(c, &["local", "tz"])?;
                let local = c.get("local").and_then(Value::as_str).unwrap_or("");
                let ok_local = local.len() == 16 && local.char_indices().all(|(i, ch)| match i {
                    4 | 7 => ch == '-',
                    10 => ch == ' ',
                    13 => ch == ':',
                    _ => ch.is_ascii_digit(),
                });
                if !ok_local {
                    return Err("clock.local must be YYYY-MM-DD HH:MM".into());
                }
                let tz = c.get("tz").and_then(Value::as_str).unwrap_or("");
                if tz.is_empty() || tz.len() > 64 || !tz.chars().all(|ch| ch.is_ascii_alphanumeric() || "/_+-".contains(ch)) {
                    return Err("clock.tz must be an IANA time zone name".into());
                }
            }
            if let Some(place) = obj.get("where") {
                let w = place.as_object().ok_or("where must be an object")?;
                match w.get("mode").and_then(Value::as_str) {
                    Some("off") => only_keys(w, &["mode"])?,
                    Some("set") => {
                        only_keys(w, &["mode", "city"])?;
                        match w.get("city").and_then(Value::as_str) {
                            Some(c) if !c.trim().is_empty() && c.chars().count() <= 80 => {}
                            _ => return Err("where.city must be 1 to 80 characters".into()),
                        }
                    }
                    Some("city") | Some("precise") => {
                        only_keys(w, &["mode", "lat", "lon"])?;
                        let lat = w.get("lat").and_then(Value::as_f64).ok_or("where.lat must be a number")?;
                        let lon = w.get("lon").and_then(Value::as_f64).ok_or("where.lon must be a number")?;
                        if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
                            return Err("where.lat/lon out of range".into());
                        }
                    }
                    _ => return Err("where.mode must be off, set, city or precise".into()),
                }
            }
            Ok(ClientFrame::Say)
        }
        "settings.set" => {
            // The brain model per input and the persona prompt (the relay checks the
            // model is on offer). An empty prompt means "back to the default".
            only_keys(obj, &["v", "type", "voiceModel", "textModel", "persona"])?;
            for key in ["voiceModel", "textModel"] {
                if let Some(m) = obj.get(key) {
                    let ok = m.as_str().is_some_and(|s| {
                        !s.is_empty()
                            && s.len() <= MAX_MODEL_ID
                            && s.chars().all(|c| c.is_ascii_alphanumeric() || "._:/-".contains(c))
                    });
                    if !ok {
                        return Err(format!("{key} must be a model id"));
                    }
                }
            }
            if let Some(p) = obj.get("persona") {
                if !p.as_str().is_some_and(|s| s.chars().count() <= MAX_PERSONA) {
                    return Err(format!("persona must be text of at most {MAX_PERSONA} characters"));
                }
            }
            Ok(ClientFrame::SettingsSet)
        }
        "jeeves.set" => {
            // Jeeves's settings from the Settings panel; the relay checks the ranges again.
            only_keys(obj, &["v", "type", "meetingTime", "budgetMinutes", "budgetUsd", "topics", "scorecardDay", "paused", "timeZone"])?;
            if let Some(t) = obj.get("meetingTime") {
                let ok = t.as_str().is_some_and(|s| {
                    let mut parts = s.split(':');
                    let h = parts.next().and_then(|h| (1..=2).contains(&h.len()).then(|| h.parse::<u8>().ok()).flatten());
                    let m = parts.next().and_then(|m| (m.len() == 2).then(|| m.parse::<u8>().ok()).flatten());
                    parts.next().is_none() && h.is_some_and(|h| h < 24) && m.is_some_and(|m| m < 60)
                });
                if !ok {
                    return Err("meetingTime must be HH:MM".into());
                }
            }
            if let Some(n) = obj.get("budgetMinutes") {
                if !n.as_u64().is_some_and(|n| (2..=60).contains(&n)) {
                    return Err("budgetMinutes must be 2 to 60".into());
                }
            }
            if let Some(n) = obj.get("budgetUsd") {
                if !n.as_f64().is_some_and(|n| (0.05..=20.0).contains(&n)) {
                    return Err("budgetUsd must be 0.05 to 20".into());
                }
            }
            if let Some(n) = obj.get("scorecardDay") {
                if !n.as_u64().is_some_and(|n| n <= 6) {
                    return Err("scorecardDay must be 0 to 6".into());
                }
            }
            if let Some(p) = obj.get("paused") {
                if !p.is_boolean() {
                    return Err("paused must be true or false".into());
                }
            }
            if let Some(z) = obj.get("timeZone") {
                let ok = z.as_str().is_some_and(|s| {
                    !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || "/_+-".contains(c))
                });
                if !ok {
                    return Err("timeZone must be an IANA zone or auto".into());
                }
            }
            if let Some(t) = obj.get("topics") {
                let topics = t.as_object().ok_or("topics must be an object")?;
                for (k, v) in topics {
                    if !JEEVES_TOPICS.contains(&k.as_str()) || !v.is_boolean() {
                        return Err(format!("topics.{k} is not a topic switch"));
                    }
                }
            }
            Ok(ClientFrame::JeevesSet)
        }
        // The morning review's schedule from the Settings panel; the relay checks it again.
        "morning.set" => {
            only_keys(obj, &["v", "type", "time", "days", "length", "mode", "device", "removeChannel", "localHelp"])?;
            if obj.get("localHelp").is_some_and(|b| !b.is_boolean()) {
                return Err("localHelp must be true or false".into());
            }
            if let Some(k) = obj.get("removeChannel") {
                let ok = k
                    .as_str()
                    .is_some_and(|s| (1..=32).contains(&s.len()) && s.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b':' || c == b'-'));
                if !ok {
                    return Err("removeChannel must be a channel key".into());
                }
            }
            if let Some(t) = obj.get("time") {
                let ok = t.as_str().is_some_and(|s| {
                    let mut parts = s.split(':');
                    let h = parts.next().and_then(|h| (1..=2).contains(&h.len()).then(|| h.parse::<u8>().ok()).flatten());
                    let m = parts.next().and_then(|m| (m.len() == 2).then(|| m.parse::<u8>().ok()).flatten());
                    parts.next().is_none() && h.is_some_and(|h| h < 24) && m.is_some_and(|m| m < 60)
                });
                if !ok {
                    return Err("time must be HH:MM".into());
                }
            }
            if let Some(d) = obj.get("days") {
                let ok = d.as_array().is_some_and(|a| a.len() <= 7 && a.iter().all(|n| n.as_u64().is_some_and(|n| n <= 6)));
                if !ok {
                    return Err("days must be a list of 0 to 6".into());
                }
            }
            if let Some(n) = obj.get("length") {
                if !n.as_u64().is_some_and(|n| matches!(n, 3 | 5 | 10)) {
                    return Err("length must be 3, 5 or 10".into());
                }
            }
            if let Some(m) = obj.get("mode") {
                if !m.as_str().is_some_and(|m| matches!(m, "speak" | "quiet" | "off")) {
                    return Err("mode must be speak, quiet or off".into());
                }
            }
            if let Some(m) = obj.get("device") {
                if !m.as_str().is_some_and(|m| matches!(m, "auto" | "pc" | "phone")) {
                    return Err("device must be auto, pc or phone".into());
                }
            }
            Ok(ClientFrame::MorningSet)
        }
        // Reminder settings from the Settings panel (quiet hours, device, speak or show); the relay checks them again.
        "reminders.set" => {
            only_keys(obj, &["v", "type", "quietStart", "quietEnd", "device", "mode"])?;
            for key in ["quietStart", "quietEnd"] {
                if obj.get(key).is_some_and(|t| !t.as_str().is_some_and(hhmm_ok)) {
                    return Err(format!("{key} must be HH:MM"));
                }
            }
            if obj.get("device").is_some_and(|m| !m.as_str().is_some_and(|m| matches!(m, "auto" | "pc" | "phone"))) {
                return Err("device must be auto, pc or phone".into());
            }
            if obj.get("mode").is_some_and(|m| !m.as_str().is_some_and(|m| matches!(m, "speak" | "show"))) {
                return Err("mode must be speak or show".into());
            }
            Ok(ClientFrame::RemindersSet)
        }
        // The device finished reading a line of the morning review aloud.
        "spoken" => {
            only_keys(obj, &["v", "type", "requestId"])?;
            id(obj, "requestId")?;
            Ok(ClientFrame::Spoken)
        }
        // The device's chat after the last line it has (it shows them again after being closed).
        "history.get" => {
            only_keys(obj, &["v", "type", "afterSeq", "limit", "conversationId"])?;
            if obj.get("conversationId").is_some_and(|c| !c.as_str().is_some_and(conversation_id_ok)) {
                return Err("conversationId is not a conversation id".into());
            }
            if obj.get("afterSeq").is_some_and(|n| n.as_u64().is_none_or(|n| n > MAX_SAFE_INTEGER)) {
                return Err("afterSeq must be a whole number".into());
            }
            if obj.get("limit").is_some_and(|n| !n.as_u64().is_some_and(|n| (1..=MAX_HISTORY_LINES).contains(&n))) {
                return Err(format!("limit must be 1 to {MAX_HISTORY_LINES}"));
            }
            Ok(ClientFrame::HistoryGet)
        }
        // The artefact tray (docs/conversations.md): what the user tapped. No delete of files,
        // only a mark the server keeps; ids are checked by shape here and by the relay again.
        "tray.do" => {
            only_keys(obj, &["v", "type", "action", "conversationId", "artifactId", "title", "query", "kind", "month", "hours", "topic", "topics"])?;
            let action = obj.get("action").and_then(Value::as_str).ok_or("tray.do needs an action")?;
            if !TRAY_ACTIONS.contains(&action) {
                return Err("tray.do action is not allowed".into());
            }
            if obj.get("conversationId").is_some_and(|c| !c.as_str().is_some_and(conversation_id_ok)) {
                return Err("conversationId is not a conversation id".into());
            }
            if obj.get("artifactId").is_some_and(|a| !a.as_str().is_some_and(tray_item_id_ok)) {
                return Err("artifactId is not an artefact id".into());
            }
            if obj.get("title").is_some_and(|t| !t.as_str().is_some_and(|t| t.chars().count() <= 200)) {
                return Err("title is at most 200 characters".into());
            }
            // Search words, a kind to narrow it to, a month to list, or the quiet gap in hours.
            if obj.get("query").is_some_and(|q| !q.as_str().is_some_and(|q| q.chars().count() <= 200)) {
                return Err("query is at most 200 characters".into());
            }
            if obj.get("kind").is_some_and(|k| !k.as_str().is_some_and(|k| TRAY_KINDS.contains(&k) || k == "note")) {
                return Err("kind is not a tray kind".into());
            }
            if obj.get("month").is_some_and(|m| !m.as_str().is_some_and(month_ok)) {
                return Err("month must be YYYY-MM".into());
            }
            if obj.get("hours").is_some_and(|h| !h.as_u64().is_some_and(|h| h <= 24)) {
                return Err("hours must be a whole number up to 24".into());
            }
            // A topic for one conversation ('' clears it), or the whole topic list.
            if obj.get("topic").is_some_and(|t| !t.as_str().is_some_and(topic_ok)) {
                return Err("topic is one plain line of up to 24 characters".into());
            }
            if obj.get("topics").is_some_and(|l| !l.as_array().is_some_and(|l| !l.is_empty() && l.len() <= MAX_TOPICS && l.iter().all(|t| t.as_str().is_some_and(|t| !t.trim().is_empty() && topic_ok(t))))) {
                return Err("topics is a list of 1 to 12 names of up to 24 characters".into());
            }
            if action == "month" && !obj.contains_key("month") || action == "gap" && !obj.contains_key("hours")
                || action == "topic" && !obj.contains_key("topic") || action == "topics" && !obj.contains_key("topics")
            {
                return Err(format!("tray.do {action} is missing its value"));
            }
            let need_conv = matches!(action, "open" | "rename" | "pin" | "unpin" | "archive" | "unarchive" | "topic");
            let need_art = matches!(action, "delete" | "restore" | "show" | "star" | "unstar");
            if need_conv && !obj.contains_key("conversationId") || need_art && !obj.contains_key("artifactId") || action == "rename" && !obj.contains_key("title") {
                return Err(format!("tray.do {action} is missing its id"));
            }
            Ok(ClientFrame::TrayDo)
        }
        // The quick-access rail (docs/quick-rail.md): the user tapped Morning Room or Jeeves.
        // The board and the Errors panel are never opened by the server, so they are not here.
        "rail.open" => {
            only_keys(obj, &["v", "type", "panel", "job", "open"])?;
            let panel = obj.get("panel").and_then(Value::as_str).filter(|p| RAIL_OPEN_PANELS.contains(p)).ok_or("rail.open panel must be morning, jeeves or admin")?;
            // A past admin job's answer or request (docs/admin-monitor.md, Jobs): the admin panel only.
            if (obj.contains_key("job") || obj.contains_key("open")) && panel != "admin" {
                return Err("rail.open job and open are for the admin panel only".into());
            }
            if obj.get("job").is_some_and(|j| !is_job_id(j)) {
                return Err("rail.open job is not a job id".into());
            }
            if obj.get("open").is_some_and(|o| !o.as_str().is_some_and(|o| o == "answer" || o == "request")) {
                return Err("rail.open open must be answer or request".into());
            }
            Ok(ClientFrame::RailOpen)
        }
        // The shield's Jobs tab: the admin's kept jobs, searched and filtered (names and counts back).
        "admin.jobs" => {
            only_keys(obj, &["v", "type", "query", "filter", "limit"])?;
            if obj.get("query").is_some_and(|q| !q.as_str().is_some_and(|q| q.chars().count() <= 80 && !q.chars().any(char::is_control))) {
                return Err("admin.jobs query must be one short line".into());
            }
            if obj.get("filter").is_some_and(|f| !f.as_str().is_some_and(|f| JOB_FILTERS.contains(&f))) {
                return Err("admin.jobs filter must be answered, failed or week".into());
            }
            if obj.get("limit").is_some_and(|n| !n.as_u64().is_some_and(|n| (1..=200).contains(&n))) {
                return Err("admin.jobs limit must be 1-200".into());
            }
            Ok(ClientFrame::AdminJobs)
        }
        // Errors the device kept (a crash, a failed page, a lost link), sent when the link is up.
        "errors.report" => {
            only_keys(obj, &["v", "type", "entries"])?;
            check_error_entries(obj)?;
            Ok(ClientFrame::ErrorsReport)
        }
        "cancel" => {
            only_keys(obj, &["v", "type", "requestId"])?;
            id(obj, "requestId")?;
            Ok(ClientFrame::Cancel)
        }
        "approval.answer" => {
            only_keys(obj, &["v", "type", "approvalId", "outcome"])?;
            let approval_id = id(obj, "approvalId")?;
            match obj.get("outcome").and_then(Value::as_str) {
                Some("allowed-once") | Some("rejected") => Ok(ClientFrame::ApprovalAnswer { approval_id }),
                _ => Err("outcome must be allowed-once or rejected".into()),
            }
        }
        "window.ack" => {
            only_keys(obj, &["v", "type", "windowId", "ok", "error"])?;
            id(obj, "windowId")?;
            if !obj.get("ok").is_some_and(Value::is_boolean) {
                return Err("ok must be true or false".into());
            }
            if let Some(e) = obj.get("error") {
                if !e.as_str().is_some_and(|s| s.len() <= 500) {
                    return Err("error must be a short string".into());
                }
            }
            Ok(ClientFrame::WindowAck)
        }
        // The app says which build it is and what it can show, once per link (docs/sightglass.md, "ui").
        "client.hello" => {
            only_keys(obj, &["v", "type", "platform", "build", "commit", "windowKinds", "notifyKinds"])?;
            for (key, max) in [("platform", 20), ("build", 40), ("commit", 40)] {
                if !obj.get(key).and_then(Value::as_str).is_some_and(|s| hello_name(s, max)) {
                    return Err(format!("{key} must be 1 to {max} letters, digits, dots, dashes or underscores"));
                }
            }
            for key in ["windowKinds", "notifyKinds"] {
                match obj.get(key) {
                    None if key == "notifyKinds" => {}
                    Some(Value::Array(list)) if list.len() <= 16 && list.iter().all(|k| k.as_str().is_some_and(|k| hello_name(k, 32))) => {}
                    _ => return Err(format!("{key} must be a list of at most 16 short names")),
                }
            }
            Ok(ClientFrame::ClientHello)
        }
        "window.closed" => {
            only_keys(obj, &["v", "type", "windowId"])?;
            id(obj, "windowId")?;
            Ok(ClientFrame::WindowClosed)
        }
        // A file attached in the message box (docs/uploads.md): start, then chunks, the last one marked.
        "upload.start" => {
            only_keys(obj, &["v", "type", "uploadId", "name", "mime", "size"])?;
            upload_id(obj)?;
            if !obj.get("name").and_then(Value::as_str).is_some_and(upload_name_ok) {
                return Err("name must be 1 to 200 characters with no folders".into());
            }
            if !obj.get("mime").and_then(Value::as_str).is_some_and(|m| m.len() <= 100 && m.bytes().all(|b| b.is_ascii_alphanumeric() || b"/.+-_".contains(&b))) {
                return Err("mime must be a short media type".into());
            }
            if !obj.get("size").and_then(Value::as_u64).is_some_and(|n| (1..=MAX_UPLOAD_BYTES).contains(&n)) {
                return Err("size must be 1 byte to 25 MB".into());
            }
            Ok(ClientFrame::UploadStart)
        }
        "upload.chunk" => {
            only_keys(obj, &["v", "type", "uploadId", "seq", "data", "last"])?;
            upload_id(obj)?;
            if !obj.get("seq").and_then(Value::as_u64).is_some_and(|n| n < MAX_UPLOAD_SEQ) {
                return Err("seq must be 0 to 999".into());
            }
            if obj.get("last").is_some_and(|l| !l.is_boolean()) {
                return Err("last must be true or false".into());
            }
            let data = obj.get("data").and_then(Value::as_str).unwrap_or("");
            if data.len() > MAX_UPLOAD_CHUNK || !base64_ok(data) {
                return Err("data must be base64 of at most 60,000 characters".into());
            }
            Ok(ClientFrame::UploadChunk { bytes: base64_len(data) })
        }
        "upload.cancel" => {
            only_keys(obj, &["v", "type", "uploadId"])?;
            upload_id(obj)?;
            Ok(ClientFrame::UploadCancel)
        }
        // The phone app received a notification (docs/notifications.md).
        "notify.ack" => {
            only_keys(obj, &["v", "type", "id"])?;
            id(obj, "id")?;
            Ok(ClientFrame::NotifyAck)
        }
        // The device's listening, asleep or awake (docs/voice-sleep.md), or its answer to voice.listen.
        "voice.state" => {
            check_voice_state(obj)?;
            Ok(ClientFrame::VoiceState)
        }
        "desk.result" | "fs.result" => {
            only_keys(obj, &["v", "type", "requestId", "ok", "error", "data"])?;
            id(obj, "requestId")?;
            if !obj.get("ok").is_some_and(Value::is_boolean) {
                return Err("ok must be true or false".into());
            }
            if let Some(e) = obj.get("error") {
                if !e.as_str().is_some_and(|s| s.len() <= 500) {
                    return Err("error must be a short string".into());
                }
            }
            if let Some(d) = obj.get("data") {
                if !d.is_object() {
                    return Err("data must be an object".into());
                }
            }
            Ok(if kind == "fs.result" { ClientFrame::FsResult } else { ClientFrame::DeskResult })
        }
        "ping" => {
            only_keys(obj, &["v", "type", "at"])?;
            Ok(ClientFrame::Ping)
        }
        // The PC app turned agent-desktop on (with its version) or off (with why)
        // (docs/pc-control.md). Only the PC may send it (main.rs refuses it from a phone).
        "pc.control" => {
            only_keys(obj, &["v", "type", "on", "version", "reason"])?;
            match obj.get("on").and_then(Value::as_bool) {
                Some(false) => {
                    if let Some(r) = obj.get("reason") {
                        if !r.as_str().is_some_and(|s| s.len() <= 200) {
                            return Err("reason must be a short string".into());
                        }
                    }
                }
                Some(true) => {
                    let version = obj.get("version").and_then(Value::as_str).unwrap_or_default();
                    if version.is_empty() || version.len() > 31 || !version.bytes().all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b)) {
                        return Err("pc.control version is not a version".into());
                    }
                    if obj.contains_key("reason") {
                        return Err("pc.control on carries no reason".into());
                    }
                }
                None => return Err("on must be true or false".into()),
            }
            Ok(ClientFrame::PcControl)
        }
        // The answer to one `pc.call`: agent-desktop's answer as the PC trimmed it, or why not.
        "pc.result" => {
            only_keys(obj, &["v", "type", "requestId", "ok", "error", "text"])?;
            id(obj, "requestId")?;
            let Some(ok) = obj.get("ok").and_then(Value::as_bool) else {
                return Err("ok must be true or false".into());
            };
            // A failure says why and carries no answer; a success carries no error.
            if ok == obj.contains_key("error") || (!ok && obj.contains_key("text")) {
                return Err("ok:false needs an error and no text; ok:true has no error".into());
            }
            if let Some(e) = obj.get("error") {
                if !e.as_str().is_some_and(|s| s.len() <= 500) {
                    return Err("error must be a short string".into());
                }
            }
            if let Some(t) = obj.get("text") {
                if !t.as_str().is_some_and(|s| s.len() <= MAX_PC_TEXT) {
                    return Err("text must be a string under 60 KB".into());
                }
            }
            Ok(ClientFrame::PcResult)
        }
        // The phone's helper (DanHands) switched on with the apps in Dan's folder, or off
        // (docs/phone-hands.md). Only a phone may send it (main.rs refuses it from a PC).
        "phone.control" => {
            only_keys(obj, &["v", "type", "on", "apps", "reason"])?;
            match obj.get("on").and_then(Value::as_bool) {
                Some(true) => {
                    if obj.contains_key("reason") {
                        return Err("phone.control on carries no reason".into());
                    }
                    let Some(apps) = obj.get("apps").and_then(Value::as_array) else {
                        return Err("phone.control on needs apps".into());
                    };
                    if apps.len() > 40 || !apps.iter().all(|a| a.as_str().is_some_and(|s| !s.is_empty() && s.chars().count() <= 60)) {
                        return Err("apps must be at most 40 short names".into());
                    }
                }
                Some(false) => {
                    if obj.contains_key("apps") {
                        return Err("phone.control off carries no apps".into());
                    }
                    if let Some(r) = obj.get("reason") {
                        if !r.as_str().is_some_and(|s| s.len() <= 200) {
                            return Err("reason must be a short string".into());
                        }
                    }
                }
                None => return Err("on must be true or false".into()),
            }
            Ok(ClientFrame::PhoneControl)
        }
        // The answer to one `phone.call`: what the helper read, trimmed on the phone, or why not.
        "phone.result" => {
            only_keys(obj, &["v", "type", "requestId", "ok", "error", "text"])?;
            id(obj, "requestId")?;
            let Some(ok) = obj.get("ok").and_then(Value::as_bool) else {
                return Err("ok must be true or false".into());
            };
            if ok == obj.contains_key("error") || (!ok && obj.contains_key("text")) {
                return Err("ok:false needs an error and no text; ok:true has no error".into());
            }
            if let Some(e) = obj.get("error") {
                if !e.as_str().is_some_and(|s| s.len() <= 500) {
                    return Err("error must be a short string".into());
                }
            }
            if let Some(t) = obj.get("text") {
                if !t.as_str().is_some_and(|s| s.len() <= MAX_PC_TEXT) {
                    return Err("text must be a string under 60 KB".into());
                }
            }
            Ok(ClientFrame::PhoneResult)
        }
        // Stop one of Dan's helpers (or all) from its badge on the orb.
        "helper.cancel" => {
            only_keys(obj, &["v", "type", "helperId"])?;
            match obj.get("helperId").and_then(Value::as_str) {
                Some("all") => Ok(ClientFrame::HelperCancel),
                Some(h) if h.len() >= 2 && h.len() <= 7 && h.starts_with('h') && h[1..].bytes().all(|b| b.is_ascii_digit()) => Ok(ClientFrame::HelperCancel),
                _ => Err("helperId must be h1, h2... or all".into()),
            }
        }
        // The Morning Room window: it is ready, the player changed, or the user rearranged tiles.
        "room.event" => {
            only_keys(obj, &["v", "type", "windowId", "event", "state", "videoId", "title", "channel", "volume", "muted", "live", "error", "layout", "action", "player", "out", "band"])?;
            id(obj, "windowId")?;
            let event = obj.get("event").and_then(Value::as_str).filter(|e| ROOM_EVENTS.contains(e)).ok_or("room.event event must be ready, player, layout, review, play or tiles")?;
            // Tiles out in their own windows (PC), and whether the room is a band.
            if event == "tiles" {
                let out = obj.get("out").and_then(Value::as_array).ok_or("room.event tiles needs out")?;
                if out.len() > 24 || !out.iter().all(|t| t.as_str().is_some_and(tile_id_ok)) {
                    return Err("room.event out must be tile ids".into());
                }
                if !obj.get("band").is_some_and(Value::is_boolean) {
                    return Err("room.event tiles needs band".into());
                }
            } else if obj.contains_key("out") || obj.contains_key("band") {
                return Err("only a tiles event carries out and band".into());
            }
            match (event, obj.get("action")) {
                ("review", Some(a)) if a.as_str().is_some_and(|a| REVIEW_ACTIONS.contains(&a)) => {}
                ("review", _) => return Err("room.event review needs a known action".into()),
                (_, Some(_)) => return Err("only a review event carries an action".into()),
                _ => {}
            }
            if let Some(st) = obj.get("state") {
                if !st.as_str().is_some_and(|s| PLAYER_STATES.contains(&s)) {
                    return Err("room.event state is not a player state".into());
                }
            }
            check_player_fields(obj)?;
            if let Some(e) = obj.get("error") {
                if !e.as_u64().is_some_and(|n| n < 1000) {
                    return Err("room.event error must be a player error code".into());
                }
            }
            if let Some(layout) = obj.get("layout") {
                check_layout(layout)?;
            }
            // A tap on a search result or a channel: a video id or a channel key to play.
            if event == "play" && obj.get("videoId").is_none() && !obj.get("channel").and_then(Value::as_str).is_some_and(|c| !c.is_empty()) {
                return Err("room.event play needs a videoId or a channel".into());
            }
            Ok(ClientFrame::RoomEvent)
        }
        _ => Err("unknown frame type".into()),
    }
}

/// A tile id: short letters, digits and dashes.
fn tile_id_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 40 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// YouTube ids are 11 characters of letters, digits, - and _.
fn video_id_ok(v: &Value) -> bool {
    v.as_str().is_some_and(|s| s.len() == 11 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'))
}

/// Player fields shared by room.cmd and room.event.
fn check_player_fields(obj: &Map<String, Value>) -> Result<(), String> {
    if let Some(p) = obj.get("player") {
        if !p.as_str().is_some_and(|p| PLAYER_IDS.contains(&p)) {
            return Err("player must be t-player, t-player-2 or t-player-3".into());
        }
    }
    if let Some(v) = obj.get("videoId") {
        if !video_id_ok(v) {
            return Err("videoId must be a YouTube video id".into());
        }
    }
    for (key, max) in [("title", 200), ("channel", 100)] {
        if let Some(t) = obj.get(key) {
            if !t.as_str().is_some_and(|s| s.chars().count() <= max) {
                return Err(format!("{key} must be text of at most {max} characters"));
            }
        }
    }
    if let Some(v) = obj.get("volume") {
        if !v.as_u64().is_some_and(|n| n <= 100) {
            return Err("volume must be 0 to 100".into());
        }
    }
    for key in ["muted", "live"] {
        if obj.get(key).is_some_and(|b| !b.is_boolean()) {
            return Err(format!("{key} must be true or false"));
        }
    }
    Ok(())
}

/// A tile layout: at most 24 tiles of known types, small whole-number positions.
fn check_layout(layout: &Value) -> Result<(), String> {
    let obj = layout.as_object().ok_or("layout must be an object")?;
    only_keys(obj, &["tiles"])?;
    let tiles = obj.get("tiles").and_then(Value::as_array).filter(|t| t.len() <= 24).ok_or("layout.tiles must be a list of at most 24 tiles")?;
    for t in tiles {
        let t = t.as_object().ok_or("a tile must be an object")?;
        only_keys(t, &["id", "type", "title", "scope", "x", "y", "w", "h", "state"])?;
        if !t.get("id").and_then(Value::as_str).is_some_and(|s| !s.is_empty() && s.len() <= 40 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')) {
            return Err("tile id must be letters, digits and -".into());
        }
        if !t.get("type").and_then(Value::as_str).is_some_and(|k| TILE_TYPES.contains(&k)) {
            return Err("tile type is not allowed".into());
        }
        for key in ["x", "y", "w", "h"] {
            if !t.get(key).and_then(Value::as_u64).is_some_and(|n| n <= 200) {
                return Err(format!("tile {key} must be a whole number 0 to 200"));
            }
        }
        for key in ["title", "scope"] {
            if t.get(key).is_some_and(|v| !v.as_str().is_some_and(|s| s.chars().count() <= 40)) {
                return Err(format!("tile {key} must be short text"));
            }
        }
        if let Some(st) = t.get("state") {
            if !matches!(st.as_str(), Some("normal") | Some("expanded") | Some("collapsed")) {
                return Err("tile state must be normal, expanded or collapsed".into());
            }
        }
    }
    Ok(())
}

/// A Morning Room's data: known sections only, short strings, http(s) links,
/// valid video ids, bounded lists and depth. The app cleans it again before drawing.
fn check_room(room: &Value) -> Result<(), String> {
    let obj = room.as_object().ok_or("room must be an object")?;
    only_keys(obj, &["layout", "view", "weather", "top", "feeds", "ticker", "channels", "youtube", "search", "quota", "asOf"])?;
    if let Some(layout) = obj.get("layout") {
        check_layout(layout)?;
    }
    fn walk(v: &Value, key: &str, depth: usize) -> Result<(), String> {
        if depth > 6 {
            return Err("room data is nested too deeply".into());
        }
        match v {
            Value::String(s) => {
                if s.len() > MAX_URL {
                    return Err(format!("room field {key} is too long"));
                }
                if key == "url" && !(s.is_empty() || s.starts_with("https://") || s.starts_with("http://")) {
                    return Err("room links must be http(s) addresses".into());
                }
                if key == "videoId" && !video_id_ok(v) {
                    return Err("room videoId must be a YouTube video id".into());
                }
                Ok(())
            }
            Value::Array(a) => {
                if a.len() > 100 {
                    return Err(format!("room list {key} is too long"));
                }
                a.iter().try_for_each(|x| walk(x, key, depth + 1))
            }
            Value::Object(m) => {
                for (k, x) in m {
                    if k.len() > 40 || !k.chars().all(|c| c.is_ascii_alphanumeric()) {
                        return Err("room field names must be plain words".into());
                    }
                    walk(x, k, depth + 1)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
    walk(room, "room", 0)
}

/// "7:05" or "07:05" (24-hour).
fn hhmm_ok(s: &str) -> bool {
    let mut parts = s.split(':');
    let h = parts.next().and_then(|h| (1..=2).contains(&h.len()).then(|| h.parse::<u8>().ok()).flatten());
    let m = parts.next().and_then(|m| (m.len() == 2).then(|| m.parse::<u8>().ok()).flatten());
    parts.next().is_none() && h.is_some_and(|h| h < 24) && m.is_some_and(|m| m < 60)
}

/// A reminder coming due (`reminder`), for the phone's notification: short plain lines only.
fn check_reminder(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "items"])?;
    let items = obj.get("items").and_then(Value::as_array).ok_or("reminder items must be a list")?;
    if items.is_empty() || items.len() > 10 {
        return Err("reminder has 1 to 10 items".into());
    }
    for item in items {
        let r = item.as_object().ok_or("a reminder item must be an object")?;
        only_keys(r, &["id", "kind", "time", "text", "late"])?;
        if !r.get("id").and_then(Value::as_u64).is_some_and(|n| n <= MAX_SAFE_INTEGER) {
            return Err("a reminder item needs a number".into());
        }
        if !r.get("kind").and_then(Value::as_str).is_some_and(|k| k == "reminder" || k == "todo") {
            return Err("a reminder item is a reminder or a to-do".into());
        }
        if !r.get("time").and_then(Value::as_str).is_some_and(hhmm_ok) {
            return Err("a reminder item's time must be HH:MM".into());
        }
        if !r.get("text").and_then(Value::as_str).is_some_and(|t| !t.is_empty() && t.chars().count() <= 300) {
            return Err("a reminder item's text is 1 to 300 characters".into());
        }
        if r.get("late").is_some_and(|l| !l.as_str().is_some_and(|l| l.chars().count() <= 40)) {
            return Err("a reminder item's late note is short text".into());
        }
    }
    Ok(())
}

/// A phone notification (`notify`, docs/notifications.md): a short title and up to ten plain
/// lines, so nothing but plain text can reach the phone's notification shade.
fn check_notify(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "id", "tag", "kind", "title", "lines", "at", "urgent"])?;
    id(obj, "id")?;
    // The relay's key for it (e.g. "approval:<id>"), so the app can replace or clear it.
    if let Some(tag) = obj.get("tag") {
        if !tag.as_str().is_some_and(|t| !t.trim().is_empty() && t.chars().count() <= 200 && !t.contains('\n')) {
            return Err("a notify tag is one line of 1 to 200 characters".into());
        }
    }
    let kind = obj.get("kind").and_then(Value::as_str).ok_or("notify needs a kind")?;
    if !["approval", "alfred", "jeeves", "helper", "error", "council", "admin"].contains(&kind) {
        return Err("notify kind is not allowed".into());
    }
    if !obj.get("title").and_then(Value::as_str).is_some_and(|t| !t.trim().is_empty() && t.chars().count() <= 60) {
        return Err("a notify title is 1 to 60 characters".into());
    }
    let lines = obj.get("lines").and_then(Value::as_array).ok_or("notify lines must be a list")?;
    if lines.is_empty() || lines.len() > 10 {
        return Err("notify has 1 to 10 lines".into());
    }
    for line in lines {
        match line.as_str() {
            Some(l) if !l.trim().is_empty() && l.chars().count() <= 300 && !l.contains('\n') => {}
            _ => return Err("a notify line is one line of 1 to 300 characters".into()),
        }
    }
    if !obj.get("at").and_then(Value::as_u64).is_some_and(|n| n <= MAX_SAFE_INTEGER) {
        return Err("notify at must be a whole number".into());
    }
    if obj.get("urgent").and_then(Value::as_bool).is_none() {
        return Err("notify urgent must be true or false".into());
    }
    Ok(())
}

/// The Work window's data (relay work.ts): known sections only, plain field names, short
/// strings, bounded lists and depth. Paths are shown as text, never opened by the window.
fn check_work(work: &Value) -> Result<(), String> {
    let obj = work.as_object().ok_or("work must be an object")?;
    only_keys(obj, &["view", "zone", "today", "brain", "status", "next", "waiting", "routines", "activity", "jobs"])?;
    if let Some(v) = obj.get("view") {
        check_work_view(v)?;
    }
    fn walk(v: &Value, key: &str, depth: usize) -> Result<(), String> {
        if depth > 5 {
            return Err("work data is nested too deeply".into());
        }
        match v {
            Value::String(s) if s.len() > MAX_URL => Err(format!("work field {key} is too long")),
            Value::Array(a) => {
                let max = if key == "nodes" || key == "links" { 8_000 } else { 100 };
                if a.len() > max {
                    return Err(format!("work list {key} is too long"));
                }
                a.iter().try_for_each(|x| walk(x, key, depth + 1))
            }
            Value::Object(m) => {
                for (k, x) in m {
                    if k.len() > 40 || !k.chars().all(|c| c.is_ascii_alphanumeric()) {
                        return Err("work field names must be plain words".into());
                    }
                    walk(x, k, depth + 1)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
    walk(work, "work", 0)
}

/// What the Work window is set to show: the view and its filters.
fn check_work_view(v: &Value) -> Result<(), String> {
    let obj = v.as_object().ok_or("work view must be an object")?;
    only_keys(obj, &["view", "area", "kind", "search", "focus", "names", "motion"])?;
    if !obj.get("view").and_then(Value::as_str).is_some_and(|x| WORK_VIEWS.contains(&x)) {
        return Err("work view is not known".into());
    }
    for key in ["area", "kind", "search", "focus"] {
        if obj.get(key).is_some_and(|x| !x.as_str().is_some_and(|s| s.chars().count() <= 300)) {
            return Err(format!("work view {key} must be short text"));
        }
    }
    for key in ["names", "motion"] {
        if obj.get(key).is_some_and(|x| !x.is_boolean()) {
            return Err(format!("work view {key} must be true or false"));
        }
    }
    Ok(())
}

/// What the gate needs to know about a frame coming down from the brain.
#[derive(Debug, PartialEq)]
pub enum ServerFrame {
    ApprovalRequest { approval_id: String, expires_at_ms: u64 },
    ApprovalClosed { approval_id: String },
    /// One step for agent-desktop on the PC: never sent to a phone (main.rs).
    PcCall,
    /// One step for the phone's helper (DanHands): never sent to a PC (main.rs).
    PhoneCall,
    Other,
}

/// The error book (`errors.report` up, `errors.ack` down): at most this many entries a frame.
pub const MAX_ERROR_ENTRIES: usize = 20;
const ERROR_SEVERITIES: &[&str] = &["debug", "info", "warn", "error", "fatal"];
const MAX_ERROR_MESSAGE: usize = 400;
const MAX_ERROR_DETAIL: usize = 1_000;

/// An error kind is a short dotted name: "panic", "page.error", "link.refused".
fn error_kind(k: &str) -> bool {
    !k.is_empty() && k.len() <= 64 && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

fn hello_name(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
}

fn check_error_entries(obj: &Map<String, Value>) -> Result<(), String> {
    let entries = obj.get("entries").and_then(Value::as_array).ok_or("entries must be a list")?;
    if entries.is_empty() || entries.len() > MAX_ERROR_ENTRIES {
        return Err(format!("entries must hold 1 to {MAX_ERROR_ENTRIES} errors"));
    }
    for entry in entries {
        let e = entry.as_object().ok_or("an error entry must be an object")?;
        only_keys(e, &["id", "at", "severity", "kind", "message", "detail", "version"])?;
        id(e, "id")?;
        if !e.get("at").and_then(Value::as_u64).is_some_and(|n| n > 0 && n <= MAX_SAFE_INTEGER) {
            return Err("an error's at must be a time in milliseconds".into());
        }
        if !e.get("severity").and_then(Value::as_str).is_some_and(|s| ERROR_SEVERITIES.contains(&s)) {
            return Err("an error's severity must be debug, info, warn, error or fatal".into());
        }
        if !e.get("kind").and_then(Value::as_str).is_some_and(error_kind) {
            return Err("an error's kind must be a short dotted name".into());
        }
        if !e.get("message").and_then(Value::as_str).is_some_and(|m| !m.trim().is_empty() && m.chars().count() <= MAX_ERROR_MESSAGE) {
            return Err(format!("an error's message must be 1 to {MAX_ERROR_MESSAGE} characters"));
        }
        if e.get("detail").is_some_and(|d| !d.as_str().is_some_and(|d| d.chars().count() <= MAX_ERROR_DETAIL)) {
            return Err(format!("an error's detail must be at most {MAX_ERROR_DETAIL} characters"));
        }
        if e.get("version").is_some_and(|v| !v.as_str().is_some_and(|v| !v.is_empty() && v.len() <= 40)) {
            return Err("an error's version must be a short string".into());
        }
    }
    Ok(())
}

const SERVER_TYPES: &[&str] = &[
    "ready", "turn.start", "text", "turn.end", "approval.request", "approval.closed",
    "window.open", "window.update", "window.close", "desk.command", "fs.command", "pc.call", "phone.call", "busy", "error", "pong", "settings",
    "helpers", "jeeves", "room.cmd", "morning", "history", "work.cmd", "reminders", "reminder", "notify", "errors.ack", "tray",
    "tray.found", "tray.month", "tray.archived", "rail", "rail.opened", "admin.jobs", "actions", "voice.listen",
    "hold", "upload.done",
];

/// The most holding lines in one request (relay hold-line.ts HOLD_DEFAULTS.max, with room).
const MAX_HOLD_LINES: u64 = 10;

/// Who changed a device's listening (`voice.state` by).
const LISTEN_BY: &[&str] = &["phrase", "wake-phrase", "button", "dan", "timer", "start", "voice-off"];
/// The longest timed sleep, in minutes (12 hours).
const MAX_SLEEP_MINUTES: u64 = 720;

/// A listen request id: the relay's "vl-" plus a uuid, or the device's own short id.
fn listen_id(v: &Value) -> bool {
    v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

fn check_voice_state(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "asleep", "voice", "since", "until", "by", "requestId"])?;
    if !obj.get("asleep").is_some_and(Value::is_boolean) {
        return Err("voice.state asleep must be true or false".into());
    }
    if !obj.get("voice").and_then(Value::as_str).is_some_and(|v| v == "on" || v == "off") {
        return Err("voice.state voice must be on or off".into());
    }
    for key in ["since", "until"] {
        if obj.get(key).is_some_and(|t| t.as_u64().is_none()) {
            return Err(format!("voice.state {key} must be a time in ms"));
        }
    }
    if obj.get("by").is_some_and(|b| !b.as_str().is_some_and(|b| LISTEN_BY.contains(&b))) {
        return Err("voice.state by is not a known cause".into());
    }
    if obj.get("requestId").is_some_and(|r| !listen_id(r)) {
        return Err("voice.state requestId is not an id".into());
    }
    Ok(())
}

fn check_voice_listen(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "requestId", "action", "minutes"])?;
    if !obj.get("requestId").is_some_and(listen_id) {
        return Err("voice.listen requestId is not an id".into());
    }
    if !obj.get("action").and_then(Value::as_str).is_some_and(|a| a == "sleep" || a == "wake") {
        return Err("voice.listen action must be sleep or wake".into());
    }
    if let Some(m) = obj.get("minutes") {
        if obj.get("action").and_then(Value::as_str) != Some("sleep") || !m.as_u64().is_some_and(|m| (1..=MAX_SLEEP_MINUTES).contains(&m)) {
            return Err(format!("voice.listen minutes must be 1 to {MAX_SLEEP_MINUTES}, with sleep only"));
        }
    }
    Ok(())
}

const RAIL_OPEN_PANELS: &[&str] = &["morning", "jeeves", "admin"];
const ADMIN_STATES: &[&str] = &["woken", "working", "answered", "failed"];
const MAX_RAIL_CLASSES: usize = 99;
const MAX_RAIL_ADDRESS: usize = 512;

/// An http(s) address with URL-safe characters only (the rail shows it or opens it as one argument).
fn rail_address(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|a| {
        a.len() <= MAX_RAIL_ADDRESS
            && (a.starts_with("https://") || a.starts_with("http://"))
            && a.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~:/?#[]@!$&'()*+,;=%".contains(&b))
    })
}

/// Plain short text: no control characters, at most `max` characters.
fn short_text(v: Option<&Value>, max: usize) -> bool {
    v.and_then(Value::as_str).is_some_and(|t| !t.is_empty() && t.chars().count() <= max && !t.chars().any(char::is_control))
}

/// The Jobs tab's filters (docs/admin-monitor.md).
const JOB_FILTERS: &[&str] = &["answered", "failed", "week"];

/// An admin job's id: aj- and letters, digits or dashes.
fn is_job_id(v: &Value) -> bool {
    v.as_str().is_some_and(|i| i.len() <= 64 && i.starts_with("aj-") && i.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
}

/// A file name in the admin's folders: short, no path, no dotfile.
fn is_admin_file(f: &Value) -> bool {
    short_text(Some(f), 160) && f.as_str().is_some_and(|f| !f.contains('/') && !f.contains('\\') && !f.starts_with('.'))
}

/// The admin monitor's job on the rail (docs/admin-monitor.md): names, times and counts only.
fn check_rail_admin(a: &Value) -> Result<(), String> {
    let a = a.as_object().ok_or("rail admin must be an object")?;
    only_keys(a, &["id", "state", "title", "wokenAt", "startedAt", "endedAt", "steps", "lastTool", "answer", "reason", "waiting", "kept"])?;
    if a.get("kept").is_some_and(|n| !n.as_u64().is_some_and(|n| n <= 999)) {
        return Err("rail admin kept must be 0-999".into());
    }
    check_admin_job_fields(a, "rail admin")?;
    if !a.get("waiting").and_then(Value::as_u64).is_some_and(|n| n <= 99) {
        return Err("rail admin needs steps (0-9999) and waiting (0-99)".into());
    }
    Ok(())
}

/// One kept job in an `admin.jobs` list: the rail's fields (ended only) and its request files' names.
fn check_kept_job(j: &Value) -> Result<(), String> {
    let j = j.as_object().ok_or("admin.jobs job must be an object")?;
    only_keys(j, &["id", "state", "title", "requests", "wokenAt", "startedAt", "endedAt", "steps", "lastTool", "answer", "reason"])?;
    check_admin_job_fields(j, "admin.jobs job")?;
    if !j.get("state").and_then(Value::as_str).is_some_and(|s| s == "answered" || s == "failed") || !j.get("endedAt").is_some_and(|t| t.as_u64().is_some()) {
        return Err("admin.jobs job must have ended".into());
    }
    if !j.get("requests").and_then(Value::as_array).is_some_and(|r| r.len() <= 10 && r.iter().all(is_admin_file)) {
        return Err("admin.jobs job requests must be up to 10 file names".into());
    }
    Ok(())
}

/// The shield's Jobs tab (`admin.jobs`): the query echoed, counts, and up to 200 kept jobs.
fn check_admin_jobs(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "query", "filter", "total", "matched", "jobs"])?;
    if !obj.get("query").and_then(Value::as_str).is_some_and(|q| q.chars().count() <= 80 && !q.chars().any(char::is_control)) {
        return Err("admin.jobs query must be one short line".into());
    }
    if obj.get("filter").is_some_and(|f| !f.as_str().is_some_and(|f| JOB_FILTERS.contains(&f))) {
        return Err("admin.jobs filter must be answered, failed or week".into());
    }
    for key in ["total", "matched"] {
        if !obj.get(key).and_then(Value::as_u64).is_some_and(|n| n <= 9999) {
            return Err(format!("admin.jobs {key} must be 0-9999"));
        }
    }
    let jobs = obj.get("jobs").and_then(Value::as_array).ok_or("admin.jobs needs jobs")?;
    if jobs.len() > 200 {
        return Err("admin.jobs carries at most 200 jobs".into());
    }
    jobs.iter().try_for_each(check_kept_job)
}

/// The fields a job on the rail and a kept job share.
fn check_admin_job_fields(a: &Map<String, Value>, what: &str) -> Result<(), String> {
    if !a.get("id").is_some_and(is_job_id) {
        return Err(format!("{what} id is not a job id"));
    }
    if !a.get("state").and_then(Value::as_str).is_some_and(|s| ADMIN_STATES.contains(&s)) {
        return Err(format!("{what} state is not known"));
    }
    if !short_text(a.get("title"), 80) {
        return Err(format!("{what} title must be short text"));
    }
    if !a.get("wokenAt").is_some_and(|t| t.as_u64().is_some()) {
        return Err(format!("{what} wokenAt must be a time in ms"));
    }
    for key in ["startedAt", "endedAt"] {
        if a.get(key).is_some_and(|t| t.as_u64().is_none()) {
            return Err(format!("{what} {key} must be a time in ms"));
        }
    }
    if !a.get("steps").and_then(Value::as_u64).is_some_and(|n| n <= 9999) {
        return Err(format!("{what} needs steps (0-9999)"));
    }
    if a.get("lastTool").is_some_and(|t| !t.as_str().is_some_and(|t| !t.is_empty() && t.len() <= 64 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b)))) {
        return Err(format!("{what} lastTool is not a tool name"));
    }
    if a.get("answer").is_some_and(|f| !is_admin_file(f)) {
        return Err(format!("{what} answer must be a file name"));
    }
    if a.get("reason").is_some_and(|r| !short_text(Some(r), 200)) {
        return Err(format!("{what} reason must be short text"));
    }
    Ok(())
}

/// The rail (`rail`): two addresses, class keys, a count and the admin job. Never content.
fn check_rail(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "board", "errors", "errorClasses", "jeeves", "admin"])?;
    if let Some(a) = obj.get("admin") {
        check_rail_admin(a)?;
    }
    for key in ["board", "errors"] {
        if obj.contains_key(key) && !rail_address(obj.get(key)) {
            return Err(format!("rail {key} must be an http(s) address"));
        }
    }
    let keys = obj.get("errorClasses").and_then(Value::as_array).ok_or("rail errorClasses must be a list")?;
    if keys.len() > MAX_RAIL_CLASSES || keys.iter().any(|k| !k.as_str().is_some_and(|k| !k.is_empty() && k.len() <= 32 && k.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))) {
        return Err("rail errorClasses must be class keys".into());
    }
    if let Some(j) = obj.get("jeeves") {
        let j = j.as_object().ok_or("rail jeeves must be an object")?;
        only_keys(j, &["undecided", "brief"])?;
        if !j.get("undecided").and_then(Value::as_u64).is_some_and(|n| n <= 999) || !j.get("brief").is_some_and(Value::is_boolean) {
            return Err("rail jeeves needs undecided (0-999) and brief".into());
        }
    }
    Ok(())
}

/// The answer to a rail.open: which window it opened, or a short reason.
fn check_rail_opened(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "panel", "ok", "windowId", "message"])?;
    obj.get("panel").and_then(Value::as_str).filter(|p| RAIL_OPEN_PANELS.contains(p)).ok_or("rail.opened panel must be morning, jeeves or admin")?;
    if !obj.get("ok").is_some_and(Value::is_boolean) {
        return Err("rail.opened needs ok".into());
    }
    if obj.get("windowId").is_some_and(|w| !w.as_str().is_some_and(|w| w.starts_with("w-") && w.len() <= 64 && w.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))) {
        return Err("rail.opened windowId is not a window id".into());
    }
    if obj.get("message").is_some_and(|m| !m.as_str().is_some_and(|m| m.chars().count() <= 240)) {
        return Err("rail.opened message is at most 240 characters".into());
    }
    Ok(())
}

const MAX_HISTORY_LINES: u64 = 300;
const TRAY_ACTIONS: &[&str] = &[
    "get", "new", "open", "rename", "delete", "restore", "show", "search", "month", "gap",
    "pin", "unpin", "archive", "unarchive", "archived", "topic", "topics", "star", "unstar",
];
/// The user's topics (relay conversations.ts): at most 12, each one plain line of up to 24 characters.
const MAX_TOPICS: usize = 12;
const MAX_TOPIC_CHARS: usize = 24;
/// The Archive's conversations (`tray.archived`), at most.
const MAX_ARCHIVE_ROWS: usize = 500;

fn topic_ok(t: &str) -> bool {
    t.chars().count() <= MAX_TOPIC_CHARS && !t.chars().any(char::is_control)
}

/// An optional `true` flag.
fn flag_ok(v: Option<&Value>) -> bool {
    v.is_none_or(|v| v == &Value::Bool(true))
}

/// An optional topic name (never empty in a frame from the server).
fn topic_field_ok(v: Option<&Value>) -> bool {
    v.is_none_or(|t| t.as_str().is_some_and(|t| !t.is_empty() && topic_ok(t)))
}
const TRAY_KINDS: &[&str] = &["app", "document", "picture", "diagram", "code"];
const MAX_TRAY_ITEMS: usize = 500;
const MAX_TRAY_UPDATED_BY: usize = 5;
const MAX_TRAY_CONVERSATIONS: usize = 300;
/// One month's conversations (`tray.month`), and the months counted in a tray frame.
const MAX_TRAY_MONTH_ROWS: usize = 500;
const MAX_TRAY_MONTHS: usize = 600;
/// What the tray's search sends back (`tray.found`), at most.
const MAX_FOUND_ARTIFACTS: usize = 120;
const MAX_FOUND_CONVERSATIONS: usize = 25;
const MAX_FOUND_LINES: usize = 25;
const MAX_SNIPPET: usize = 300;
/// Who started a conversation the user has not spoken in yet (relay conversations.ts).
const CONVERSATION_SOURCES: &[&str] = &["reminder", "alfred", "helper"];

/// "YYYY-MM", month 01 to 12.
fn month_ok(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 7 && b[..4].iter().all(u8::is_ascii_digit) && b[4] == b'-' && b[5..].iter().all(u8::is_ascii_digit)
        && matches!(s[5..].parse::<u8>(), Ok(1..=12))
}

/// One earlier conversation as the tray lists it: id, title, times, artefact count, and maybe a source.
fn check_tray_conversation(item: &Value) -> Result<(), String> {
    let c = item.as_object().ok_or("a tray conversation must be an object")?;
    only_keys(c, &["id", "title", "created", "updated", "count", "source", "topic", "pinned", "archived"])?;
    if !c.get("id").and_then(Value::as_str).is_some_and(conversation_id_ok) || !short_title(c.get("title"))
        || !whole(c.get("created")) || !whole(c.get("updated")) || !whole(c.get("count"))
    {
        return Err("a tray conversation needs an id, a title, times and a count".into());
    }
    if c.get("source").is_some_and(|s| !s.as_str().is_some_and(|s| CONVERSATION_SOURCES.contains(&s))) {
        return Err("a tray conversation's source is not allowed".into());
    }
    if !topic_field_ok(c.get("topic")) || !flag_ok(c.get("pinned")) || !flag_ok(c.get("archived")) {
        return Err("a tray conversation's topic, pin or archive mark is not allowed".into());
    }
    Ok(())
}

/// The Archive's conversations (`tray.archived`).
fn check_tray_archived(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "conversations"])?;
    let convs = obj.get("conversations").and_then(Value::as_array).ok_or("tray.archived conversations must be a list")?;
    if convs.len() > MAX_ARCHIVE_ROWS {
        return Err("tray.archived has too many conversations".into());
    }
    convs.iter().try_for_each(check_tray_conversation)
}

/// A short plain line of found text (a snippet): no control characters.
fn snippet_ok(v: &Value) -> bool {
    v.as_str().is_some_and(|s| s.chars().count() <= MAX_SNIPPET && !s.chars().any(char::is_control))
}

/// What the tray's search found (`tray.found`): titles, ids, times and short snippets, never content.
fn check_tray_found(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "query", "kind", "artifacts", "conversations", "lines", "counts"])?;
    if !obj.get("query").and_then(Value::as_str).is_some_and(|q| q.chars().count() <= 200) {
        return Err("tray.found needs its query".into());
    }
    if obj.get("kind").is_some_and(|k| !k.as_str().is_some_and(|k| TRAY_KINDS.contains(&k) || k == "note")) {
        return Err("tray.found kind is not a tray kind".into());
    }
    let arts = obj.get("artifacts").and_then(Value::as_array).ok_or("tray.found artifacts must be a list")?;
    if arts.len() > MAX_FOUND_ARTIFACTS {
        return Err("tray.found has too many artefacts".into());
    }
    for item in arts {
        let a = item.as_object().ok_or("a found artefact must be an object")?;
        only_keys(a, &["artifactId", "title", "type", "kind", "version", "updated", "conversationId", "conversationTitle", "snippet", "deletedAt", "starred"])?;
        let item_id = a.get("artifactId").and_then(Value::as_str).unwrap_or("");
        if !tray_item_id_ok(item_id) || !short_title(a.get("title")) || !whole(a.get("version")) || !whole(a.get("updated")) {
            return Err("a found artefact needs an id, a title, a version and a time".into());
        }
        let note = note_id_ok(item_id);
        let type_ok = a.get("type").and_then(Value::as_str).is_some_and(|t| if note { t == "note" } else { ARTIFACT_TYPES.contains(&t) });
        let kind_ok = a.get("kind").and_then(Value::as_str).is_some_and(|k| if note { k == "note" } else { TRAY_KINDS.contains(&k) });
        if !type_ok || !kind_ok {
            return Err("a found artefact's type or kind is not allowed".into());
        }
        if a.get("conversationId").is_some_and(|c| !c.as_str().is_some_and(conversation_id_ok)) || a.get("conversationTitle").is_some_and(|t| !short_title(Some(t)))
            || a.get("snippet").is_some_and(|t| !snippet_ok(t)) || a.get("deletedAt").is_some_and(|d| !whole(Some(d))) || !flag_ok(a.get("starred"))
        {
            return Err("a found artefact's conversation, snippet or deleted time is not allowed".into());
        }
    }
    let convs = obj.get("conversations").and_then(Value::as_array).ok_or("tray.found conversations must be a list")?;
    if convs.len() > MAX_FOUND_CONVERSATIONS {
        return Err("tray.found has too many conversations".into());
    }
    for item in convs {
        let c = item.as_object().ok_or("a found conversation must be an object")?;
        only_keys(c, &["id", "title", "updated", "count", "source", "current", "topic", "pinned", "archived"])?;
        if !c.get("id").and_then(Value::as_str).is_some_and(conversation_id_ok) || !short_title(c.get("title")) || !whole(c.get("updated")) || !whole(c.get("count")) {
            return Err("a found conversation needs an id, a title, a time and a count".into());
        }
        if c.get("source").is_some_and(|s| !s.as_str().is_some_and(|s| CONVERSATION_SOURCES.contains(&s))) || !flag_ok(c.get("current"))
            || !topic_field_ok(c.get("topic")) || !flag_ok(c.get("pinned")) || !flag_ok(c.get("archived"))
        {
            return Err("a found conversation's source is not allowed".into());
        }
    }
    let lines = obj.get("lines").and_then(Value::as_array).ok_or("tray.found lines must be a list")?;
    if lines.len() > MAX_FOUND_LINES {
        return Err("tray.found has too many lines".into());
    }
    for item in lines {
        let l = item.as_object().ok_or("a found line must be an object")?;
        only_keys(l, &["conversationId", "conversationTitle", "lineId", "who", "at", "snippet"])?;
        let who_ok = l.get("who").and_then(Value::as_str).is_some_and(|w| w == "me" || w == "dan");
        let line_ok = l.get("lineId").and_then(Value::as_str).is_some_and(|s| !s.is_empty() && s.len() <= MAX_ID);
        if !l.get("conversationId").and_then(Value::as_str).is_some_and(conversation_id_ok) || !short_title(l.get("conversationTitle"))
            || !line_ok || !who_ok || !whole(l.get("at")) || !l.get("snippet").is_some_and(snippet_ok)
        {
            return Err("a found line needs its conversation, id, speaker, time and snippet".into());
        }
    }
    let counts = obj.get("counts").and_then(Value::as_object).ok_or("tray.found counts must be an object")?;
    for (k, v) in counts {
        if !(TRAY_KINDS.contains(&k.as_str()) || k == "note") || !whole(Some(v)) {
            return Err("tray.found counts are per kind".into());
        }
    }
    Ok(())
}

/// One month's earlier conversations (`tray.month`).
fn check_tray_month(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "month", "conversations"])?;
    if !obj.get("month").and_then(Value::as_str).is_some_and(month_ok) {
        return Err("tray.month needs its month".into());
    }
    let convs = obj.get("conversations").and_then(Value::as_array).ok_or("tray.month conversations must be a list")?;
    if convs.len() > MAX_TRAY_MONTH_ROWS {
        return Err("tray.month has too many conversations".into());
    }
    convs.iter().try_for_each(check_tray_conversation)
}

/// c-YYYYMMDD-<1..16 lowercase letters or digits>
fn conversation_id_ok(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 12 && b.len() <= 27 && s.starts_with("c-") && b[2..10].iter().all(u8::is_ascii_digit) && b[10] == b'-'
        && b[11..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// art-<1..40 lowercase letters or digits>
fn artifact_id_ok(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() > 4 && b.len() <= 44 && s.starts_with("art-") && b[4..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// One of Dan's kept notes (relay notes.ts): listed in the tray beside the artefacts.
fn note_id_ok(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() > 5 && b.len() <= 45 && s.starts_with("note-") && b[5..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// What the tray lists and the user can tap: an artefact or a kept note.
fn tray_item_id_ok(s: &str) -> bool {
    artifact_id_ok(s) || note_id_ok(s)
}

fn short_title(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str).is_some_and(|t| !t.is_empty() && t.chars().count() <= 80)
}

fn whole(v: Option<&Value>) -> bool {
    v.and_then(Value::as_u64).is_some_and(|n| n <= MAX_SAFE_INTEGER)
}

/// The tray (`tray`): titles, kinds, versions and times only, never content.
fn check_tray(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "conversation", "artifacts", "conversations", "older", "gapHours", "topic", "topics", "pinned", "archivedCount"])?;
    if obj.get("gapHours").is_some_and(|h| !h.as_u64().is_some_and(|h| h <= 24)) {
        return Err("tray gapHours must be a whole number up to 24".into());
    }
    if !topic_field_ok(obj.get("topic")) || obj.get("archivedCount").is_some_and(|n| !whole(Some(n))) {
        return Err("tray topic or archive count is not allowed".into());
    }
    if let Some(topics) = obj.get("topics") {
        let l = topics.as_array().ok_or("tray topics must be a list")?;
        if l.len() > MAX_TOPICS || !l.iter().all(|t| t.as_str().is_some_and(|t| !t.is_empty() && topic_ok(t))) {
            return Err("tray topics are up to 12 short names".into());
        }
    }
    if let Some(pinned) = obj.get("pinned") {
        let l = pinned.as_array().ok_or("tray pinned must be a list")?;
        if l.len() > MAX_TRAY_CONVERSATIONS {
            return Err("tray has too many pinned conversations".into());
        }
        l.iter().try_for_each(check_tray_conversation)?;
    }
    if let Some(older) = obj.get("older") {
        let months = older.as_array().ok_or("tray older must be a list")?;
        if months.len() > MAX_TRAY_MONTHS {
            return Err("tray has too many months".into());
        }
        for m in months {
            let m = m.as_object().ok_or("a tray month must be an object")?;
            only_keys(m, &["month", "count"])?;
            if !m.get("month").and_then(Value::as_str).is_some_and(month_ok) || !whole(m.get("count")) {
                return Err("a tray month needs its month and a count".into());
            }
        }
    }
    let c = obj.get("conversation").and_then(Value::as_object).ok_or("tray needs its conversation")?;
    only_keys(c, &["id", "title", "created"])?;
    if !c.get("id").and_then(Value::as_str).is_some_and(conversation_id_ok) || !short_title(c.get("title")) || !whole(c.get("created")) {
        return Err("tray conversation needs an id, a title and a time".into());
    }
    let items = obj.get("artifacts").and_then(Value::as_array).ok_or("tray artifacts must be a list")?;
    if items.len() > MAX_TRAY_ITEMS {
        return Err("tray has too many artefacts".into());
    }
    for item in items {
        let a = item.as_object().ok_or("a tray artefact must be an object")?;
        only_keys(a, &["artifactId", "title", "type", "kind", "version", "versions", "created", "updated", "parentId", "deletedAt", "requestId", "request", "updatedBy", "starred"])?;
        let item_id = a.get("artifactId").and_then(Value::as_str).unwrap_or("");
        if !tray_item_id_ok(item_id) || !short_title(a.get("title")) {
            return Err("a tray artefact needs an id and a title".into());
        }
        // A note is type and kind "note", and only a note is.
        let note = note_id_ok(item_id);
        let type_ok = a.get("type").and_then(Value::as_str).is_some_and(|t| if note { t == "note" } else { ARTIFACT_TYPES.contains(&t) });
        let kind_ok = a.get("kind").and_then(Value::as_str).is_some_and(|k| if note { k == "note" } else { TRAY_KINDS.contains(&k) });
        if !type_ok || !kind_ok {
            return Err("a tray artefact's type or kind is not allowed".into());
        }
        if !whole(a.get("version")) || !whole(a.get("versions")) || !whole(a.get("created")) || !whole(a.get("updated")) {
            return Err("a tray artefact needs its versions and times".into());
        }
        if a.get("parentId").is_some_and(|p| !p.as_str().is_some_and(artifact_id_ok)) || a.get("deletedAt").is_some_and(|d| !whole(Some(d))) || !flag_ok(a.get("starred")) {
            return Err("a tray artefact's parent or deleted time is not allowed".into());
        }
        // Which request made or changed it (chat ids), and that request's words, shortened.
        let req_ok = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= MAX_ID);
        let by_ok = |v: &Value| v.as_array().is_some_and(|l| l.len() <= MAX_TRAY_UPDATED_BY && l.iter().all(req_ok));
        if a.get("requestId").is_some_and(|r| !req_ok(r)) || a.get("request").is_some_and(|t| !short_title(Some(t))) || a.get("updatedBy").is_some_and(|u| !by_ok(u)) {
            return Err("a tray artefact's request is not allowed".into());
        }
    }
    let convs = obj.get("conversations").and_then(Value::as_array).ok_or("tray conversations must be a list")?;
    if convs.len() > MAX_TRAY_CONVERSATIONS {
        return Err("tray has too many conversations".into());
    }
    convs.iter().try_for_each(check_tray_conversation)
}
const MAX_PENDING_ITEMS: usize = 20;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// The chat lines a device shows again (`history`): plain text with ids, nothing else.
const ACTION_KINDS: &[&str] = &["web", "search", "note", "file", "document", "room", "work", "video", "reminder", "todo"];
const MAX_ACTIONS: usize = 8;
const MAX_ACTION_LABEL: usize = 60;

/// A reply's action chips (relay actions.ts): a known kind and one short plain line each.
fn check_actions(v: Option<&Value>) -> Result<(), String> {
    let list = v.and_then(Value::as_array).ok_or("actions must be a list")?;
    if list.len() > MAX_ACTIONS {
        return Err("too many actions".into());
    }
    for item in list {
        let a = item.as_object().ok_or("an action must be an object")?;
        only_keys(a, &["kind", "label"])?;
        if !a.get("kind").and_then(Value::as_str).is_some_and(|k| ACTION_KINDS.contains(&k)) {
            return Err("an action's kind is not allowed".into());
        }
        let ok = a.get("label").and_then(Value::as_str).is_some_and(|l| {
            !l.trim().is_empty() && l.chars().count() <= MAX_ACTION_LABEL && !l.chars().any(char::is_control)
        });
        if !ok {
            return Err("an action's label must be one short line".into());
        }
    }
    Ok(())
}

/// The files a chat line carries (the user's attachments): id, name and kind, no bytes.
fn check_file_chips(files: &Value) -> Result<(), String> {
    let list = files.as_array().ok_or("a history line's files must be a list")?;
    check_upload_files(list)?;
    for f in list {
        let f = f.as_object().ok_or("a file chip must be an object")?;
        only_keys(f, &["id", "name", "kind"])?;
        if !f.get("id").and_then(Value::as_str).is_some_and(upload_id_ok) {
            return Err("a file chip's id is an upload id".into());
        }
        if !f.get("name").and_then(Value::as_str).is_some_and(upload_name_ok) {
            return Err("a file chip's name is 1 to 200 characters".into());
        }
        if !f.get("kind").and_then(Value::as_str).is_some_and(|k| UPLOAD_KINDS.contains(&k)) {
            return Err("a file chip's kind is image, pdf, office, text or other".into());
        }
    }
    Ok(())
}

fn check_history(obj: &Map<String, Value>) -> Result<(), String> {
    only_keys(obj, &["v", "type", "lines", "latestSeq", "reset", "pending", "conversationId"])?;
    if obj.get("conversationId").is_some_and(|c| !c.as_str().is_some_and(conversation_id_ok)) {
        return Err("history conversationId is not a conversation id".into());
    }
    if !obj.get("latestSeq").and_then(Value::as_u64).is_some_and(|n| n <= MAX_SAFE_INTEGER) {
        return Err("history latestSeq must be a whole number".into());
    }
    if !obj.get("reset").is_some_and(Value::is_boolean) {
        return Err("history reset must be true or false".into());
    }
    let lines = obj.get("lines").and_then(Value::as_array).ok_or("history lines must be a list")?;
    if lines.len() as u64 > MAX_HISTORY_LINES {
        return Err("history has too many lines".into());
    }
    for line in lines {
        let l = line.as_object().ok_or("a history line must be an object")?;
        only_keys(l, &["seq", "id", "who", "text", "at", "device", "status", "origin", "actions", "files"])?;
        if l.contains_key("actions") {
            check_actions(l.get("actions"))?;
        }
        if let Some(files) = l.get("files") {
            check_file_chips(files)?;
        }
        id(l, "id")?;
        if !l.get("seq").and_then(Value::as_u64).is_some_and(|n| n <= MAX_SAFE_INTEGER) || !l.get("at").is_some_and(|n| n.as_u64().is_some()) {
            return Err("a history line needs seq and at".into());
        }
        if !l.get("who").and_then(Value::as_str).is_some_and(|w| w == "me" || w == "dan") {
            return Err("a history line is from me or dan".into());
        }
        if !l.get("text").and_then(Value::as_str).is_some_and(|t| t.chars().count() <= 20_000) {
            return Err("a history line's text is at most 20,000 characters".into());
        }
        if !l.get("device").and_then(Value::as_str).is_some_and(|d| !d.is_empty() && d.len() <= 64) {
            return Err("a history line names its device".into());
        }
        if l.get("status").is_some_and(|s| !s.as_str().is_some_and(|s| s == "cancelled" || s == "failed")) {
            return Err("a history line's status is cancelled or failed".into());
        }
        if l.get("origin").is_some_and(|o| o.as_str() != Some("helper")) {
            return Err("a history line's origin is helper".into());
        }
    }
    let pending = obj.get("pending").and_then(Value::as_array).ok_or("history pending must be a list")?;
    if pending.len() > MAX_PENDING_ITEMS {
        return Err("history has too many pending items".into());
    }
    for item in pending {
        let p = item.as_object().ok_or("a pending item must be an object")?;
        match p.get("kind").and_then(Value::as_str) {
            Some("reply") => { only_keys(p, &["kind", "requestId", "text"])?; id(p, "requestId")?; }
            Some("alfred") => { only_keys(p, &["kind", "id", "text"])?; id(p, "id")?; }
            _ => return Err("a pending item is a reply or an Alfred job".into()),
        }
        if !p.get("text").and_then(Value::as_str).is_some_and(|t| t.chars().count() <= 20_000) {
            return Err("a pending item's text is at most 20,000 characters".into());
        }
    }
    Ok(())
}

/// Check a frame from the brain before it goes to the PC. Unknown types are dropped.
pub fn check_server(raw: &str) -> Result<ServerFrame, String> {
    if raw.len() > MAX_SERVER_FRAME_BYTES {
        return Err("upstream frame too large".into());
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| "upstream frame is not JSON".to_string())?;
    let obj = value.as_object().ok_or("upstream frame is not an object")?;
    let kind = obj.get("type").and_then(Value::as_str).ok_or("upstream frame has no type")?;
    if !SERVER_TYPES.contains(&kind) {
        return Err(format!("upstream frame type {kind} is not allowed"));
    }
    match kind {
        "approval.request" => {
            if let Some(action) = obj.get("action") {
                check_file_action(action)?;
            }
            Ok(ServerFrame::ApprovalRequest {
            approval_id: id(obj, "approvalId")?,
            expires_at_ms: obj.get("expiresAt").and_then(Value::as_u64).ok_or("approval.request needs expiresAt")?,
            })
        }
        "pc.call" => {
            only_keys(obj, &["v", "type", "requestId", "tool", "args"])?;
            id(obj, "requestId")?;
            if !obj.get("tool").and_then(Value::as_str).is_some_and(|t| PC_TOOLS.contains(&t)) {
                return Err("pc.call tool is not allowed".into());
            }
            if !obj.get("args").is_some_and(Value::is_object) {
                return Err("pc.call args must be an object".into());
            }
            Ok(ServerFrame::PcCall)
        }
        "phone.call" => {
            only_keys(obj, &["v", "type", "requestId", "tool", "args"])?;
            id(obj, "requestId")?;
            if !obj.get("tool").and_then(Value::as_str).is_some_and(|t| PHONE_TOOLS.contains(&t)) {
                return Err("phone.call tool is not allowed".into());
            }
            let Some(args) = obj.get("args").and_then(Value::as_object) else {
                return Err("phone.call args must be an object".into());
            };
            let tool = obj.get("tool").and_then(Value::as_str).unwrap_or_default();
            // Each tool takes only its own args: an app name (look, open), an item number from
            // the last look (tap, type, scroll, press), one short line to type, a scroll direction,
            // and for press one short line of Dan's for the phone's own yes box.
            // `base` is the screen fingerprint a step was planned against (Phase A, docs/phone-hands.md):
            // the phone refuses the step if the screen is not that any more. It carries no screen text.
            let allowed: &[&str] = match tool {
                "look" | "open" => &["app"],
                "tap" => &["ref", "base"],
                "type" => &["ref", "text", "base"],
                "scroll" => &["ref", "dir", "base"],
                "back" => &["base"],
                "press" => &["ref", "note", "base"],
                "run" => &["steps", "base"],
                _ => &[],
            };
            only_keys(args, allowed)?;
            if tool == "run" {
                check_plan(args.get("steps").unwrap_or(&Value::Null))?;
            }
            if let Some(app) = args.get("app") {
                if !app.as_str().is_some_and(|s| !s.is_empty() && s.chars().count() <= 60) {
                    return Err("phone.call app must be a short name".into());
                }
            }
            if let Some(r) = args.get("ref") {
                if !r.as_u64().is_some_and(|n| (1..=300).contains(&n)) {
                    return Err("phone.call ref must be an item number from 1 to 300".into());
                }
            } else if matches!(tool, "tap" | "type" | "press") {
                return Err("phone.call tap, type and press need ref".into());
            }
            if let Some(n) = args.get("note") {
                if !n.as_str().is_some_and(|t| t.chars().count() <= 160 && !t.chars().any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}')) {
                    return Err("phone.call note must be one short line".into());
                }
            }
            if tool == "type" {
                let ok = args.get("text").and_then(Value::as_str).is_some_and(|t| {
                    !t.is_empty() && t.chars().count() <= 200 && !t.chars().any(|c| c.is_control() || c == '\u{2028}' || c == '\u{2029}')
                });
                if !ok {
                    return Err("phone.call type needs one short line of text".into());
                }
            }
            if let Some(d) = args.get("dir") {
                if !d.as_str().is_some_and(|d| d == "up" || d == "down") {
                    return Err("phone.call dir must be up or down".into());
                }
            }
            if let Some(b) = args.get("base") {
                if !b.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|c| c.is_ascii_hexdigit())) {
                    return Err("phone.call base must be a short hex fingerprint".into());
                }
            }
            Ok(ServerFrame::PhoneCall)
        }
        "fs.command" => {
            only_keys(obj, &["v", "type", "requestId", "op", "args", "approvalId", "actor"])?;
            id(obj, "requestId")?;
            // A helper's command names it ("Helper h1 (files)") for the PC's audit log.
            if let Some(actor) = obj.get("actor") {
                let ok = actor.as_str().is_some_and(|a| {
                    !a.is_empty() && a.len() <= 40 && a.chars().all(|c| c.is_ascii_alphanumeric() || " ()-".contains(c))
                });
                if !ok {
                    return Err("fs.command actor must be a short plain label".into());
                }
            }
            if !obj.get("op").and_then(Value::as_str).is_some_and(|op| FS_OPS.contains(&op)) {
                return Err("fs.command op is not allowed".into());
            }
            if !obj.get("args").is_some_and(Value::is_object) {
                return Err("fs.command args must be an object".into());
            }
            if obj.contains_key("approvalId") {
                id(obj, "approvalId")?;
            }
            // Sync steps are the relay's own: never with a card's id or a helper's name.
            if obj.get("op").and_then(Value::as_str).is_some_and(|op| op.starts_with(FS_SYNC_PREFIX))
                && (obj.contains_key("approvalId") || obj.contains_key("actor"))
            {
                return Err("fs.command sync steps carry no approval or actor".into());
            }
            Ok(ServerFrame::Other)
        }
        // The relay kept (or refused) a file the device sent (docs/uploads.md).
        "upload.done" => {
            only_keys(obj, &["v", "type", "uploadId", "ok", "error", "kind", "docId"])?;
            upload_id(obj)?;
            if !obj.get("ok").is_some_and(Value::is_boolean) {
                return Err("ok must be true or false".into());
            }
            if obj.get("error").is_some_and(|e| !e.as_str().is_some_and(|e| e.chars().count() <= 300)) {
                return Err("error must be at most 300 characters".into());
            }
            if obj.get("kind").is_some_and(|k| !k.as_str().is_some_and(|k| UPLOAD_KINDS.contains(&k))) {
                return Err("kind must be image, pdf, office, text or other".into());
            }
            if obj.get("docId").is_some_and(|d| !d.as_str().is_some_and(|d| d.len() == 16 && d.bytes().all(|b| b.is_ascii_hexdigit()))) {
                return Err("docId must be 16 hex digits".into());
            }
            Ok(ServerFrame::Other)
        }
        "history" => {
            check_history(obj)?;
            Ok(ServerFrame::Other)
        }
        "tray" => {
            check_tray(obj)?;
            Ok(ServerFrame::Other)
        }
        "tray.found" => {
            check_tray_found(obj)?;
            Ok(ServerFrame::Other)
        }
        "tray.month" => {
            check_tray_month(obj)?;
            Ok(ServerFrame::Other)
        }
        "tray.archived" => {
            check_tray_archived(obj)?;
            Ok(ServerFrame::Other)
        }
        "actions" => {
            only_keys(obj, &["v", "type", "requestId", "actions"])?;
            id(obj, "requestId")?;
            check_actions(obj.get("actions"))?;
            Ok(ServerFrame::Other)
        }
        "rail" => {
            check_rail(obj)?;
            Ok(ServerFrame::Other)
        }
        "rail.opened" => {
            check_rail_opened(obj)?;
            Ok(ServerFrame::Other)
        }
        "admin.jobs" => {
            check_admin_jobs(obj)?;
            Ok(ServerFrame::Other)
        }
        "voice.listen" => {
            check_voice_listen(obj)?;
            Ok(ServerFrame::Other)
        }
        // A holding line is due (docs/hold-line.md): only the request and its number, no words.
        "hold" => {
            only_keys(obj, &["v", "type", "requestId", "n"])?;
            id(obj, "requestId")?;
            if !obj.get("n").and_then(Value::as_u64).is_some_and(|n| (1..=MAX_HOLD_LINES).contains(&n)) {
                return Err(format!("hold n must be 1 to {MAX_HOLD_LINES}"));
            }
            Ok(ServerFrame::Other)
        }
        // The brain kept these errors: the device may forget them.
        "errors.ack" => {
            only_keys(obj, &["v", "type", "ids"])?;
            let ids = obj.get("ids").and_then(Value::as_array).ok_or("errors.ack ids must be a list")?;
            if ids.len() > MAX_ERROR_ENTRIES || ids.iter().any(|i| !i.as_str().is_some_and(|s| !s.is_empty() && s.len() <= MAX_ID)) {
                return Err("errors.ack ids must be error ids".into());
            }
            Ok(ServerFrame::Other)
        }
        "approval.closed" => Ok(ServerFrame::ApprovalClosed { approval_id: id(obj, "approvalId")? }),
        "desk.command" => {
            only_keys(obj, &["v", "type", "requestId", "op", "args"])?;
            id(obj, "requestId")?;
            if !obj.get("op").and_then(Value::as_str).is_some_and(|op| DESK_OPS.contains(&op)) {
                return Err("desk.command op is not allowed".into());
            }
            if !obj.get("args").is_none_or(Value::is_object) {
                return Err("desk.command args must be an object".into());
            }
            Ok(ServerFrame::Other)
        }
        "window.open" | "window.update" => {
            let window_kind = obj.get("kind").and_then(Value::as_str);
            if kind == "window.open" && !window_kind.is_some_and(|k| WINDOW_KINDS.contains(&k)) {
                return Err("window kind is not allowed".into());
            }
            check_window_extras(obj)?;
            match (kind, window_kind, obj.get("room")) {
                ("window.open", Some("morning"), Some(r)) => check_room(r)?,
                ("window.open", Some("morning"), None) => {
                    return Err("a Morning Room window needs its room data".into());
                }
                ("window.open", _, Some(_)) => {
                    return Err("only Morning Room windows carry room data".into());
                }
                ("window.update", _, Some(r)) => check_room(r)?,
                _ => {}
            }
            match (kind, window_kind, obj.get("work")) {
                ("window.open", Some("work"), Some(w)) => check_work(w)?,
                ("window.open", Some("work"), None) => {
                    return Err("a Work window needs its data".into());
                }
                ("window.open", _, Some(_)) => {
                    return Err("only Work windows carry work data".into());
                }
                ("window.update", _, Some(w)) => check_work(w)?,
                _ => {}
            }
            match (kind, window_kind, obj.get("artifact")) {
                ("window.open", Some("artifact"), Some(a)) => check_artifact_open(a)?,
                ("window.open", Some("artifact"), None) => {
                    return Err("an artifact window needs its artifact details".into());
                }
                ("window.open", _, Some(_)) => {
                    return Err("only artifact windows carry artifact details".into());
                }
                ("window.update", _, Some(a)) => check_artifact_update(a)?,
                _ => {}
            }
            Ok(ServerFrame::Other)
        }
        "reminder" => {
            check_reminder(obj)?;
            Ok(ServerFrame::Other)
        }
        // A buzz for the phone (docs/notifications.md).
        "notify" => {
            check_notify(obj)?;
            Ok(ServerFrame::Other)
        }
        // Reminder settings, for the Settings panel.
        "reminders" => {
            only_keys(obj, &["v", "type", "quietStart", "quietEnd", "device", "mode", "zone"])?;
            Ok(ServerFrame::Other)
        }
        // Player commands for a Morning Room window.
        "room.cmd" => {
            only_keys(obj, &["v", "type", "windowId", "action", "videoId", "title", "channel", "live", "volume", "muted", "tile", "item", "label", "step", "total", "player"])?;
            id(obj, "windowId")?;
            let action = obj.get("action").and_then(Value::as_str).filter(|a| ROOM_ACTIONS.contains(a)).ok_or("room.cmd action is not allowed")?;
            check_player_fields(obj)?;
            if let Some(t) = obj.get("tile") {
                if !t.as_str().is_some_and(tile_id_ok) {
                    return Err("room.cmd tile must be a tile id".into());
                }
            }
            if action == "popout" && !obj.contains_key("tile") {
                return Err("room.cmd popout needs a tile".into());
            }
            if let Some(l) = obj.get("label") {
                if !l.as_str().is_some_and(|s| s.chars().count() <= 60) {
                    return Err("room.cmd label must be short text".into());
                }
            }
            for key in ["item", "step", "total"] {
                if obj.get(key).is_some_and(|n| !n.as_u64().is_some_and(|n| n < 100)) {
                    return Err(format!("room.cmd {key} must be a small number"));
                }
            }
            if action == "focus" && !obj.contains_key("tile") {
                return Err("room.cmd focus needs a tile".into());
            }
            if (action == "play" || action == "offer" || action == "cue") && !obj.contains_key("videoId") {
                return Err(format!("room.cmd {action} needs a videoId"));
            }
            if action == "volume" && !obj.contains_key("volume") {
                return Err("room.cmd volume needs a volume".into());
            }
            Ok(ServerFrame::Other)
        }
        // What the Work window shows (Dan's work_view).
        "work.cmd" => {
            only_keys(obj, &["v", "type", "windowId", "action", "view", "fit"])?;
            id(obj, "windowId")?;
            if obj.get("action").and_then(Value::as_str) != Some("view") {
                return Err("work.cmd action is not allowed".into());
            }
            check_work_view(obj.get("view").ok_or("work.cmd needs a view")?)?;
            if obj.get("fit").is_some_and(|x| !x.is_boolean()) {
                return Err("work.cmd fit must be true or false".into());
            }
            Ok(ServerFrame::Other)
        }
        _ => Ok(ServerFrame::Other),
    }
}

/// The file change shown on an approval card: a known change, text paths, optional text content.
fn check_file_action(action: &Value) -> Result<(), String> {
    let obj = action.as_object().ok_or("approval action must be an object")?;
    // `save` (a whole file from bytes) carries the bytes' fingerprint and size, never the bytes.
    only_keys(obj, &["op", "path", "dst", "content", "sha256", "bytes"])?;
    if !obj.get("op").and_then(Value::as_str).is_some_and(|op| FS_CHANGE_OPS.contains(&op)) {
        return Err("approval action op is not allowed".into());
    }
    for key in ["path", "dst"] {
        match obj.get(key) {
            None if key == "dst" => {}
            Some(Value::String(p)) if !p.is_empty() && p.len() <= 1_024 => {}
            _ => return Err(format!("approval action {key} must be a path")),
        }
    }
    if !obj.get("content").is_none_or(Value::is_string) {
        return Err("approval action content must be text".into());
    }
    if !obj.get("sha256").is_none_or(|v| v.as_str().is_some_and(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))) {
        return Err("approval action sha256 must be 64 hex characters".into());
    }
    if !obj.get("bytes").is_none_or(|v| v.as_u64().is_some_and(|n| n <= 2 * 1024 * 1024)) {
        return Err("approval action bytes must be a size".into());
    }
    Ok(())
}

fn artifact_version(obj: &Map<String, Value>) -> Result<(), String> {
    match obj.get("version").and_then(Value::as_u64) {
        Some(n) if (1..=10_000).contains(&n) => Ok(()),
        _ => Err("artifact version must be 1 to 10000".into()),
    }
}

/// An artifact window's details: a known type, a plain id and language, versions as numbers,
/// earlier versions as text only. The content itself is shown in the app's sandboxed frame.
fn check_artifact_open(a: &Value) -> Result<(), String> {
    let obj = a.as_object().ok_or("artifact must be an object")?;
    only_keys(obj, &["artifactId", "type", "version", "language", "older"])?;
    match obj.get("artifactId").and_then(Value::as_str) {
        Some(id) if id.starts_with("art-") && id.len() <= 48 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') => {}
        _ => return Err("artifactId must look like art-1a2b3c".into()),
    }
    if !obj.get("type").and_then(Value::as_str).is_some_and(|t| ARTIFACT_TYPES.contains(&t)) {
        return Err("artifact type is not allowed".into());
    }
    artifact_version(obj)?;
    if let Some(l) = obj.get("language") {
        if !l.as_str().is_some_and(|l| !l.is_empty() && l.len() <= 32 && l.chars().all(|c| c.is_ascii_alphanumeric() || "+#._-".contains(c))) {
            return Err("artifact language must be a plain name".into());
        }
    }
    if let Some(older) = obj.get("older") {
        let list = older.as_array().filter(|l| l.len() <= MAX_ARTIFACT_VERSIONS).ok_or("artifact older must be a short list")?;
        for v in list {
            let v = v.as_object().ok_or("each older version must be an object")?;
            only_keys(v, &["version", "content"])?;
            artifact_version(v)?;
            if !v.get("content").is_some_and(Value::is_string) {
                return Err("an older version's content must be text".into());
            }
        }
    }
    Ok(())
}

fn check_artifact_update(a: &Value) -> Result<(), String> {
    let obj = a.as_object().ok_or("artifact must be an object")?;
    only_keys(obj, &["version"])?;
    artifact_version(obj)
}

/// A web window's address and screenshot: only http(s) addresses, and only a
/// JPEG or PNG data URL, so the PC never fetches anything on the brain's say-so.
fn check_window_extras(obj: &Map<String, Value>) -> Result<(), String> {
    match obj.get("url") {
        None => {}
        Some(Value::String(u)) if u.len() <= MAX_URL && (u.starts_with("https://") || u.starts_with("http://")) => {}
        _ => return Err("window url must be an http(s) address".into()),
    }
    match obj.get("image") {
        None => Ok(()),
        Some(Value::String(i))
            if i.len() <= MAX_IMAGE_BYTES
                && ["data:image/jpeg;base64,", "data:image/png;base64,"].iter().any(|p| {
                    i.strip_prefix(p).is_some_and(|b| b.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/' || c == b'='))
                }) =>
        {
            Ok(())
        }
        _ => Err("window image must be a JPEG or PNG data URL".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const UP: &str = "up-0123456789abcdef0123456789abcdef";

    #[test]
    fn say_carries_upload_ids_and_may_be_wordless() {
        let ok = format!(r#"{{"v":1,"type":"say","requestId":"r1","text":"","files":["{UP}"]}}"#);
        assert_eq!(check_client(&ok), Ok(ClientFrame::Say));
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":" "}"#).is_err());
        let twice = format!(r#"{{"v":1,"type":"say","requestId":"r1","text":"hi","files":["{UP}","{UP}"]}}"#);
        assert!(check_client(&twice).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","files":["../etc"]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","files":[]}"#).is_err());
        let many: Vec<String> = (0..11).map(|i| format!("\"up-{i:032x}\"")).collect();
        let eleven = format!(r#"{{"v":1,"type":"say","requestId":"r1","text":"hi","files":[{}]}}"#, many.join(","));
        assert!(check_client(&eleven).is_err());
    }

    #[test]
    fn upload_frames_are_checked() {
        let start = format!(r#"{{"v":1,"type":"upload.start","uploadId":"{UP}","name":"bill march.pdf","mime":"application/pdf","size":1234}}"#);
        assert_eq!(check_client(&start), Ok(ClientFrame::UploadStart));
        for bad in [
            format!(r#"{{"v":1,"type":"upload.start","uploadId":"{UP}","name":"../x.pdf","mime":"application/pdf","size":1}}"#),
            format!(r#"{{"v":1,"type":"upload.start","uploadId":"{UP}","name":"x.pdf","mime":"application/pdf","size":0}}"#),
            format!(r#"{{"v":1,"type":"upload.start","uploadId":"{UP}","name":"x.pdf","mime":"application/pdf","size":26214401}}"#),
            r#"{"v":1,"type":"upload.start","uploadId":"up-XYZ","name":"x.pdf","mime":"a/b","size":1}"#.to_string(),
        ] {
            assert!(check_client(&bad).is_err(), "{bad}");
        }
        let chunk = format!(r#"{{"v":1,"type":"upload.chunk","uploadId":"{UP}","seq":0,"data":"aGVsbG8=","last":true}}"#);
        assert_eq!(check_client(&chunk), Ok(ClientFrame::UploadChunk { bytes: 5 }));
        let not64 = format!(r#"{{"v":1,"type":"upload.chunk","uploadId":"{UP}","seq":0,"data":"<script>"}}"#);
        assert!(check_client(&not64).is_err());
        let late = format!(r#"{{"v":1,"type":"upload.chunk","uploadId":"{UP}","seq":1000,"data":"aGVsbG8="}}"#);
        assert!(check_client(&late).is_err());
        let cancel = format!(r#"{{"v":1,"type":"upload.cancel","uploadId":"{UP}"}}"#);
        assert_eq!(check_client(&cancel), Ok(ClientFrame::UploadCancel));
    }

    #[test]
    fn upload_done_and_history_file_chips() {
        let done = format!(r#"{{"v":1,"type":"upload.done","uploadId":"{UP}","ok":true,"kind":"pdf","docId":"0123456789abcdef"}}"#);
        assert!(check_server(&done).is_ok());
        let bad = format!(r#"{{"v":1,"type":"upload.done","uploadId":"{UP}","ok":true,"kind":"exe"}}"#);
        assert!(check_server(&bad).is_err());
        let line = |files: &str| format!(r#"{{"v":1,"type":"history","lines":[{{"seq":1,"id":"r:me","who":"me","text":"","at":1,"device":"pc","files":{files}}}],"latestSeq":1,"reset":true,"pending":[]}}"#);
        assert!(check_server(&line(&format!(r#"[{{"id":"{UP}","name":"a.png","kind":"image"}}]"#))).is_ok());
        assert!(check_server(&line(&format!(r#"[{{"id":"{UP}","name":"a.png","kind":"image","data":"x"}}]"#))).is_err());
    }

    #[test]
    fn accepts_a_valid_say() {
        let f = check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hello","sentAt":1}"#);
        assert_eq!(f, Ok(ClientFrame::Say));
    }

    #[test]
    fn refuses_extra_fields_and_bad_types() {
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","admin":true}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"","text":"hi"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r","text":"   "}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r","text":"hi","via":"telepathy"}"#).is_err());
        assert!(check_client(r#"{"v":2,"type":"ping"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"shell","cmd":"rm -rf /"}"#).is_err());
        assert!(check_client("not json").is_err());
        assert!(check_client(r#"{"v":1,"type":"approval.answer","approvalId":"a","outcome":"allowed-always"}"#).is_err());
    }

    #[test]
    fn reads_approval_ids() {
        assert_eq!(
            check_client(r#"{"v":1,"type":"approval.answer","approvalId":"a1","outcome":"rejected"}"#),
            Ok(ClientFrame::ApprovalAnswer { approval_id: "a1".into() })
        );
        assert_eq!(
            check_server(r#"{"v":1,"type":"approval.request","approvalId":"a1","toolName":"t","reason":"r","expiresAt":5}"#),
            Ok(ServerFrame::ApprovalRequest { approval_id: "a1".into(), expires_at_ms: 5 })
        );
    }

    #[test]
    fn web_windows_carry_only_safe_images_and_addresses() {
        let ok = r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"web","title":"t","content":"c","url":"https://a.example/","image":"data:image/jpeg;base64,/9j/4AAQ=="}"#;
        assert_eq!(check_server(ok), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"note","title":"t","content":"c"}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"shell","title":"t","content":"c"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","image":"https://evil.example/x.png"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","image":"data:text/html;base64,PGI+"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","image":"data:image/png;base64,AA"><script>"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","url":"file:///etc/passwd"}"#).is_err());
        let big = format!(r#"{{"v":1,"type":"window.update","windowId":"w-1","image":"data:image/png;base64,{}"}}"#, "A".repeat(MAX_IMAGE_BYTES));
        assert!(check_server(&big).is_err());
    }

    #[test]
    fn morning_room_frames() {
        let open = r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"morning","title":"Morning Room","content":"","room":{"view":"home","layout":{"tiles":[{"id":"t-weather","type":"weather","title":"Weather","scope":"","x":0,"y":0,"w":4,"h":4,"state":"normal"}]},"feeds":[{"scope":"world","items":[{"title":"Hi","url":"https://bbc.co.uk/1","outlets":2}]}],"youtube":true}}"#;
        assert_eq!(check_server(open), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"morning","title":"t","content":""}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"note","title":"t","content":"","room":{}}"#).is_err());
        assert!(check_server(&open.replace("https://bbc.co.uk/1", "javascript:alert(1)")).is_err());
        assert!(check_server(&open.replace("\"weather\",\"title\"", "\"shell\",\"title\"")).is_err());
        assert!(check_server(&open.replace("\"youtube\":true", "\"script\":\"x\"")).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","room":{"layout":{"tiles":[]}}}"#), Ok(ServerFrame::Other));
        // Player commands.
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"play","videoId":"AJElive0001","title":"Live","muted":true,"live":true}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"volume","volume":30}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"play"}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"offer","videoId":"NDTVnoembed","title":"NDTV 24x7"}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"offer"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"play","videoId":"../../etc"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"volume","volume":300}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"eval","code":"x"}"#).is_err());
        // Up to three players, named by their tile ids.
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"play","videoId":"AJElive0001","player":"t-player-2"}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"cue","videoId":"AJElive0001","player":"t-player-3"}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"cue"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"mute","player":"t-player-4"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"mute","player":"t-weather"}"#).is_err());
        assert_eq!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"player","player":"t-player-2","state":"playing"}"#), Ok(ClientFrame::RoomEvent));
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"player","player":2,"state":"playing"}"#).is_err());
        // Events from the window.
        assert_eq!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"player","state":"playing","videoId":"AJElive0001","volume":30,"muted":false}"#), Ok(ClientFrame::RoomEvent));
        assert_eq!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"layout","layout":{"tiles":[{"id":"t-top","type":"top-story","x":0,"y":0,"w":12,"h":4}]}}"#), Ok(ClientFrame::RoomEvent));
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"player","state":"hacked"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"layout","layout":{"tiles":[{"id":"x","type":"iframe","x":0,"y":0,"w":1,"h":1}]}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"say","text":"open the pod bay doors"}"#).is_err());
    }

    #[test]
    fn artifact_windows() {
        let open = r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"artifact","title":"Calc","content":"export default () => 1","artifact":{"artifactId":"art-1a2b","type":"react","version":2,"older":[{"version":1,"content":"x"}]}}"#;
        assert_eq!(check_server(open), Ok(ServerFrame::Other));
        let code = r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"artifact","title":"t","content":"c","artifact":{"artifactId":"art-1","type":"code","version":1,"language":"c++"}}"#;
        assert_eq!(check_server(code), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","content":"v2","artifact":{"version":2}}"#), Ok(ServerFrame::Other));
        // Missing or odd details are refused.
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"artifact","title":"t","content":"c"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"note","title":"t","content":"c","artifact":{"artifactId":"art-1","type":"react","version":1}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"artifact","title":"t","content":"c","artifact":{"artifactId":"art-1","type":"exe","version":1}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"artifact","title":"t","content":"c","artifact":{"artifactId":"../x","type":"react","version":1}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"artifact","title":"t","content":"c","artifact":{"artifactId":"art-1","type":"react","version":1,"network":true}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"artifact","title":"t","content":"c","artifact":{"artifactId":"art-1","type":"code","version":1,"language":"x\"><script>"}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"artifact","title":"t","content":"c","artifact":{"artifactId":"art-1","type":"react","version":2,"older":[{"version":1,"content":5}]}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","content":"v2","artifact":{"version":0}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","content":"v2","artifact":{"version":2,"network":true}}"#).is_err());
    }

    #[test]
    fn window_manager_frames() {
        assert_eq!(
            check_server(r#"{"v":1,"type":"desk.command","requestId":"d1","op":"move","args":{"windowId":"w-1","position":"top-right"}}"#),
            Ok(ServerFrame::Other)
        );
        assert!(check_server(r#"{"v":1,"type":"desk.command","requestId":"d1","op":"kill-process","args":{}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"desk.command","requestId":"d1","op":"list","args":[1]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"desk.command","requestId":"d1","op":"list","cmd":"x"}"#).is_err());
        assert_eq!(
            check_client(r#"{"v":1,"type":"desk.result","requestId":"d1","ok":true,"data":{"windows":[]}}"#),
            Ok(ClientFrame::DeskResult)
        );
        assert_eq!(check_client(r#"{"v":1,"type":"desk.result","requestId":"d1","ok":false,"error":"no Jarvis window w-1"}"#), Ok(ClientFrame::DeskResult));
        assert!(check_client(r#"{"v":1,"type":"desk.result","requestId":"d1","ok":true,"data":"x"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"desk.result","requestId":"d1","ok":"yes"}"#).is_err());
    }

    #[test]
    fn file_frames() {
        assert_eq!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"list","args":{"path":"."}}"#), Ok(ServerFrame::Other));
        assert_eq!(
            check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"write","args":{"path":"a.md","content":"x"},"approvalId":"a1"}"#),
            Ok(ServerFrame::Other)
        );
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"run","args":{}}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"sync_manifest","args":{"from":0}}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"sync_put","args":{},"approvalId":"a1"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"sync_delete","args":{},"actor":"Helper h1"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"sync_everything","args":{}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"list"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"list","args":{},"shell":"x"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"list","args":{},"approvalId":""}"#).is_err());
        // A helper's command names it; anything else in that field is refused.
        assert_eq!(
            check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"list","args":{},"actor":"Helper h1 (files)"}"#),
            Ok(ServerFrame::Other)
        );
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"list","args":{},"actor":"x\nbad"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f1","op":"list","args":{},"actor":7}"#).is_err());
        assert_eq!(check_client(r#"{"v":1,"type":"fs.result","requestId":"f1","ok":true,"data":{"entries":[]}}"#), Ok(ClientFrame::FsResult));
        assert!(check_client(r#"{"v":1,"type":"fs.result","requestId":"f1","ok":true,"data":[1]}"#).is_err());
    }

    #[test]
    fn pc_control_frames_are_checked() {
        let on = r#"{"v":1,"type":"pc.control","on":true,"version":"1.4.1"}"#;
        assert_eq!(check_client(on), Ok(ClientFrame::PcControl));
        assert_eq!(check_client(r#"{"v":1,"type":"pc.control","on":false,"reason":"switched off"}"#), Ok(ClientFrame::PcControl));
        for bad in [
            on.replace("1.4.1", "<b>"),
            on.replace("1.4.1", ""),
            on.replace(r#""on":true"#, r#""on":"yes""#),
            on.replace(r#""version""#, r#""url":"http://100.1.1.1:1/mcp","version""#),
            on.replace(r#""version""#, r#""key":"aa","version""#),
            on.replace(r#""version""#, r#""reason":"x","version""#),
        ] {
            assert!(check_client(&bad).is_err(), "{bad}");
        }
        assert!(check_client(&format!(r#"{{"v":1,"type":"pc.control","on":false,"reason":"{}"}}"#, "x".repeat(201))).is_err());
        // pc.result: a short error or the trimmed text, nothing else.
        assert_eq!(check_client(r#"{"v":1,"type":"pc.result","requestId":"p1","ok":true,"text":"{\"ok\":true}"}"#), Ok(ClientFrame::PcResult));
        assert_eq!(check_client(r#"{"v":1,"type":"pc.result","requestId":"p1","ok":false,"error":"refused on the PC"}"#), Ok(ClientFrame::PcResult));
        assert!(check_client(r#"{"v":1,"type":"pc.result","requestId":"p1","ok":true,"data":{}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"pc.result","requestId":"p1","ok":"yes"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"pc.result","requestId":"p1","ok":true,"text":7}"#).is_err());
        // A failure can't pass as an answer, and a success can't hide an error.
        assert!(check_client(r#"{"v":1,"type":"pc.result","requestId":"p1","ok":false}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"pc.result","requestId":"p1","ok":false,"error":"x","text":"{\"ok\":true}"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"pc.result","requestId":"p1","ok":true,"error":"x"}"#).is_err());
        // close_app and the other dropped tools are gone.
        for gone in ["desktop_close_app", "desktop_double_click", "desktop_check", "desktop_uncheck", "desktop_clear", "desktop_version"] {
            assert!(check_server(&format!(r#"{{"v":1,"type":"pc.call","requestId":"p1","tool":"{gone}","args":{{}}}}"#)).is_err(), "{gone}");
        }
        // pc.call: only the listed tools, args an object.
        assert_eq!(check_server(r#"{"v":1,"type":"pc.call","requestId":"p1","tool":"desktop_snapshot","args":{"window_id":"w-1"}}"#), Ok(ServerFrame::PcCall));
        for bad in [
            r#"{"v":1,"type":"pc.call","requestId":"p1","tool":"desktop_clipboard_get","args":{}}"#,
            r#"{"v":1,"type":"pc.call","requestId":"p1","tool":"desktop_press","args":{"combo":"win+r"}}"#,
            r#"{"v":1,"type":"pc.call","requestId":"p1","tool":"desktop_sandbox_exec","args":{}}"#,
            r#"{"v":1,"type":"pc.call","requestId":"p1","tool":"desktop_launch","args":"notepad"}"#,
            r#"{"v":1,"type":"pc.call","requestId":"p1","tool":"desktop_launch"}"#,
            r#"{"v":1,"type":"pc.call","requestId":"p1","tool":"desktop_launch","args":{},"headed":true}"#,
        ] {
            assert!(check_server(bad).is_err(), "{bad}");
        }
        // phone.control: on with the folder's app names, off with a reason, nothing else.
        assert_eq!(check_client(r#"{"v":1,"type":"phone.control","on":true,"apps":["Rapido","Uber"]}"#), Ok(ClientFrame::PhoneControl));
        assert_eq!(check_client(r#"{"v":1,"type":"phone.control","on":true,"apps":[]}"#), Ok(ClientFrame::PhoneControl));
        assert_eq!(check_client(r#"{"v":1,"type":"phone.control","on":false,"reason":"stopped on the phone"}"#), Ok(ClientFrame::PhoneControl));
        for bad in [
            r#"{"v":1,"type":"phone.control","on":true}"#,
            r#"{"v":1,"type":"phone.control","on":true,"apps":["Rapido"],"reason":"x"}"#,
            r#"{"v":1,"type":"phone.control","on":false,"apps":["Rapido"]}"#,
            r#"{"v":1,"type":"phone.control","on":true,"apps":[7]}"#,
            r#"{"v":1,"type":"phone.control","on":true,"apps":[""]}"#,
            r#"{"v":1,"type":"phone.control","on":"yes","apps":[]}"#,
            r#"{"v":1,"type":"phone.control","on":true,"apps":[],"packages":["com.x"]}"#,
        ] {
            assert!(check_client(bad).is_err(), "{bad}");
        }
        let many = format!(r#"{{"v":1,"type":"phone.control","on":true,"apps":[{}]}}"#, vec![r#""a""#; 41].join(","));
        assert!(check_client(&many).is_err());
        // phone.result: like pc.result.
        assert_eq!(check_client(r#"{"v":1,"type":"phone.result","requestId":"p1","ok":true,"text":"{}"}"#), Ok(ClientFrame::PhoneResult));
        assert_eq!(check_client(r#"{"v":1,"type":"phone.result","requestId":"p1","ok":false,"error":"LOCKED"}"#), Ok(ClientFrame::PhoneResult));
        assert!(check_client(r#"{"v":1,"type":"phone.result","requestId":"p1","ok":false}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"phone.result","requestId":"p1","ok":true,"error":"x"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"phone.result","requestId":"p1","ok":false,"error":"x","text":"{}"}"#).is_err());
        // phone.call: known tools, each with only its own args.
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"look","args":{}}"#), Ok(ServerFrame::PhoneCall));
        // run: a short plan of 1 to 5 steps, each with only its own fields.
        let plan = r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"tap","ref":3,"expect":"Drop"},{"do":"type","find":"Where to?","text":"MG Road Metro"},{"do":"tap","find":"MG Road Metro Station"},{"do":"scroll","dir":"down"},{"do":"back"}]}}"#;
        assert_eq!(check_server(plan), Ok(ServerFrame::PhoneCall));
        assert_eq!(phone_call_weight(plan), 5);
        assert_eq!(phone_call_weight(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"look","args":{}}"#), 1);
        for bad in [
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"press","ref":1}]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"tap"}]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"back"},{"do":"tap","ref":2}]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"tap","ref":2,"find":"x"}]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"type","find":"x"}]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"tap","find":"x","text":"y"}]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"tap","find":"x\ny"}]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"back","x":1}]}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"back"}],"ref":1}}"#,
        ] {
            assert!(check_server(bad).is_err(), "{bad}");
        }
        let six = format!(r#"{{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{{"steps":[{}]}}}}"#, vec![r#"{"do":"back"}"#; 6].join(","));
        assert!(check_server(&six).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"open","args":{"app":"Rapido"}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":3}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"type","args":{"ref":1,"text":"MG Road"}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"scroll","args":{"dir":"down"}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"scroll","args":{"ref":4,"dir":"up"}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"back","args":{}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{"ref":7}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{"ref":7,"note":"Bike to MG Road, ₹62"}}"#), Ok(ServerFrame::PhoneCall));
        // Phase A: a step may carry `base`, the screen fingerprint it was planned against (short hex).
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":3,"base":"9f3a1c"}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"back","args":{"base":"9f3a1c"}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"scroll","args":{"dir":"down","base":"deadbeef"}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{"ref":7,"base":"abc123"}}"#), Ok(ServerFrame::PhoneCall));
        assert_eq!(check_server(r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"run","args":{"steps":[{"do":"back"}],"base":"abc123"}}"#), Ok(ServerFrame::PhoneCall));
        for bad in [
            // base is hex only, non-empty, at most 32 chars, and never on look or open.
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":3,"base":"nothex!"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":3,"base":""}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":3,"base":"000000000000000000000000000000000"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":3,"base":123}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"look","args":{"base":"abc123"}}"#,
        ] {
            assert!(check_server(bad).is_err(), "{bad}");
        }
        for bad in [
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{"note":"x"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{"ref":7,"note":"a\nb"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{"ref":7,"note":7}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{"ref":7,"text":"x"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":7,"note":"x"}}"#,
        ] {
            assert!(check_server(bad).is_err(), "{bad}");
        }
        let long_note = format!(r#"{{"v":1,"type":"phone.call","requestId":"p1","tool":"press","args":{{"ref":1,"note":"{}"}}}}"#, "a".repeat(161));
        assert!(check_server(&long_note).is_err());
        for bad in [
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":0}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":301}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":"3"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":3,"text":"x"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"tap","args":{"ref":3,"app":"Rapido"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"type","args":{"ref":1}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"type","args":{"ref":1,"text":""}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"type","args":{"ref":1,"text":"a\nb"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"scroll","args":{"dir":"left"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"back","args":{"ref":1}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"apps","args":{"app":"Rapido"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"swipe","args":{}}"#,
        ] {
            assert!(check_server(bad).is_err(), "{bad}");
        }
        let long = format!(r#"{{"v":1,"type":"phone.call","requestId":"p1","tool":"type","args":{{"ref":1,"text":"{}"}}}}"#, "a".repeat(201));
        assert!(check_server(&long).is_err());
        for bad in [
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"pay","args":{}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"look","args":{"package":"com.x"}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"open","args":{"app":7}}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"look"}"#,
            r#"{"v":1,"type":"phone.call","requestId":"p1","tool":"look","args":{},"text":"x"}"#,
        ] {
            assert!(check_server(bad).is_err(), "{bad}");
        }
        let card = r#"{"v":1,"type":"approval.request","approvalId":"a1","toolName":"fs_write","reason":"r","expiresAt":5,"action":{"op":"write","path":"a.md","content":"x"}}"#;
        assert_eq!(check_server(card), Ok(ServerFrame::ApprovalRequest { approval_id: "a1".into(), expires_at_ms: 5 }));
        assert!(check_server(r#"{"v":1,"type":"approval.request","approvalId":"a1","toolName":"t","reason":"r","expiresAt":5,"action":{"op":"list","path":"."}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"approval.request","approvalId":"a1","toolName":"t","reason":"r","expiresAt":5,"action":{"op":"move","path":"a","dst":7}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"approval.request","approvalId":"a1","toolName":"t","reason":"r","expiresAt":5,"action":{"op":"delete","path":"a","run":"x"}}"#).is_err());
        // save: the card carries the bytes' fingerprint and size, the command the bytes.
        let save = r#"{"v":1,"type":"approval.request","approvalId":"a2","toolName":"evidence_save_pdf","reason":"r","expiresAt":5,"action":{"op":"save","path":"PubMed Ai/x.pdf","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":47385}}"#;
        assert_eq!(check_server(save), Ok(ServerFrame::ApprovalRequest { approval_id: "a2".into(), expires_at_ms: 5 }));
        assert!(check_server(&save.replace("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "zz")).is_err());
        assert!(check_server(&save.replace("47385", "\"big\"")).is_err());
        assert!(check_server(&save.replace("47385", "99999999")).is_err());
        assert!(check_server(r#"{"v":1,"type":"fs.command","requestId":"f2","op":"save","args":{"path":"PubMed Ai/x.pdf","data":"JVBERg=="},"approvalId":"a2"}"#).is_ok());
    }

    #[test]
    fn drops_unknown_server_frames() {
        assert!(check_server(r#"{"v":1,"type":"exec","cmd":"x"}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"text","requestId":"r","delta":"hi"}"#), Ok(ServerFrame::Other));
    }

    #[test]
    fn work_window_frames() {
        let open = r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"work","title":"Work","content":"Work","work":{"view":{"view":"rings","names":false,"motion":true},"today":"2026-12-08","brain":{"nodes":[{"id":"root","kind":"root","label":"MAP.md","area":"","layer":"core","path":"","note":"","changed":0,"links":1}],"links":[{"s":0,"t":1}],"areas":[],"dropped":0},"next":{"items":[{"id":1,"text":"x","due":"2026-12-08","overdue":false}],"asOf":1}}}"#;
        assert_eq!(check_server(open), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"work","title":"t","content":""}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"note","title":"t","content":"","work":{}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"work","title":"t","content":"","work":{"script":"x"}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.open","windowId":"w-1","kind":"work","title":"t","content":"","work":{"brain":{"nodes":[{"bad-key":1}]}}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","work":{"view":{"view":"spiral"}}}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"window.update","windowId":"w-1","work":{"next":{"items":[]}}}"#), Ok(ServerFrame::Other));
        assert_eq!(
            check_server(r#"{"v":1,"type":"work.cmd","windowId":"w-1","action":"view","view":{"view":"rings","area":"clinic","kind":"file","search":"reg","focus":"clinic:4","names":true,"motion":false},"fit":true}"#),
            Ok(ServerFrame::Other)
        );
        // Alfred's jobs, alone in an update: steps and their states as flat lists (five levels deep at most).
        let jobs = r#"{"v":1,"type":"window.update","windowId":"w-1","work":{"jobs":{"items":[{"id":"j13","what":"sports feed","state":"building","section":"running","steps":["Plan","Write the tile"],"stepState":["d","r"],"action":"cargo test","tests":{"passed":3,"failed":1,"last":"npm test","lastPass":false},"failure":{"step":"e2e","error":"boom","log":"a\\nb"},"spent":1.2,"budget":25,"at":1}],"asOf":1}}}"#;
        assert_eq!(check_server(jobs), Ok(ServerFrame::Other));
        assert!(check_server(&jobs.replace(r#""steps":["Plan","Write the tile"]"#, r#""steps":[{"text":{"deep":["x"]}}]"#)).is_err(), "too deep");
        assert!(check_server(r#"{"v":1,"type":"work.cmd","windowId":"w-1","action":"open","view":{"view":"rings"}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"work.cmd","windowId":"w-1","action":"view"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"work.cmd","windowId":"w-1","action":"view","view":{"view":"rings","names":"yes"}}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"work.cmd","windowId":"w-1","action":"view","view":{"view":"rings"},"js":"x"}"#).is_err());
    }

    #[test]
    fn morning_review_frames() {
        assert_eq!(check_client(r#"{"v":1,"type":"spoken","requestId":"room-1"}"#), Ok(ClientFrame::Spoken));
        assert!(check_client(r#"{"v":1,"type":"spoken","requestId":"room-1","text":"x"}"#).is_err());
        assert_eq!(
            check_client(r#"{"v":1,"type":"morning.set","time":"07:30","days":[1,2,3,4,5],"length":10,"mode":"speak","device":"auto"}"#),
            Ok(ClientFrame::MorningSet)
        );
        assert!(check_client(r#"{"v":1,"type":"morning.set","time":"7:3"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"morning.set","days":[7]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"morning.set","length":4}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"morning.set","mode":"loud"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"morning.set","script":"x"}"#).is_err());
        assert_eq!(check_client(r#"{"v":1,"type":"morning.set","removeChannel":"timestest"}"#), Ok(ClientFrame::MorningSet));
        // Local LLM help switch (Settings > Morning review).
        assert_eq!(check_client(r#"{"v":1,"type":"morning.set","localHelp":false}"#), Ok(ClientFrame::MorningSet));
        assert!(check_client(r#"{"v":1,"type":"morning.set","localHelp":"off"}"#).is_err());
    }

    #[test]
    fn reminder_frames() {
        assert_eq!(
            check_client(r#"{"v":1,"type":"reminders.set","quietStart":"23:00","quietEnd":"7:00","device":"phone","mode":"show"}"#),
            Ok(ClientFrame::RemindersSet)
        );
        assert!(check_client(r#"{"v":1,"type":"reminders.set","quietStart":"24:00"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"reminders.set","mode":"shout"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"reminders.set","extra":1}"#).is_err());
        let ok = r#"{"v":1,"type":"reminder","items":[{"id":1,"kind":"reminder","time":"19:00","text":"take the tablets"},{"id":3,"kind":"todo","time":"18:30","text":"buy milk","late":"1 h 20 min"}]}"#;
        assert_eq!(check_server(ok), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"reminder","items":[]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"reminder","items":[{"id":1,"kind":"reminder","time":"19:00","text":"x","url":"https://a"}]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"reminder","items":[{"id":1,"kind":"alarm","time":"19:00","text":"x"}]}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"reminders","quietStart":"23:00","quietEnd":"07:00","device":"auto","mode":"speak","zone":"Asia/Kolkata"}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"reminders","html":"<b>"}"#).is_err());
        // A phone notification (docs/notifications.md): plain short lines, known kinds only.
        let notify = r#"{"v":1,"type":"notify","id":"n-1","kind":"approval","title":"Dan is waiting for your yes","lines":["Dan wants to run fs_write."],"at":1765281600000,"urgent":false}"#;
        assert_eq!(check_server(notify), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"notify","id":"n-1","tag":"approval:a1","kind":"approval","title":"x","lines":["y"],"at":1,"urgent":false}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"notify","id":"n-1","tag":"","kind":"approval","title":"x","lines":["y"],"at":1,"urgent":false}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"notify","id":"n-1","tag":5,"kind":"approval","title":"x","lines":["y"],"at":1,"urgent":false}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"notify","id":"n-1","kind":"alarm","title":"x","lines":["y"],"at":1,"urgent":false}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"notify","id":"n-1","tag":"council:Claude Council:2026-12-20.md","kind":"council","title":"Claude Council brief is ready","lines":["y"],"at":1,"urgent":false}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"notify","id":"n-1","kind":"approval","title":"x","lines":[],"at":1,"urgent":false}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"notify","id":"n-1","kind":"approval","title":"x","lines":["a\nb"],"at":1,"urgent":false}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"notify","id":"n-1","kind":"approval","title":"x","lines":["y"],"at":1,"urgent":false,"html":"<b>"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"notify","id":"n-1","kind":"approval","title":"x","lines":["y"],"at":1}"#).is_err());
        // An emoji counts as one character: a 300-emoji line passes.
        let emoji = format!(r#"{{"v":1,"type":"notify","id":"n-1","kind":"helper","title":"x","lines":["{}"],"at":1,"urgent":false}}"#, "\u{1F600}".repeat(300));
        assert_eq!(check_server(&emoji), Ok(ServerFrame::Other));
        assert_eq!(check_client(r#"{"v":1,"type":"notify.ack","id":"n-1"}"#), Ok(ClientFrame::NotifyAck));
        assert_eq!(check_client(r#"{"v":1,"type":"client.hello","platform":"windows","build":"281","commit":"abc1234","windowKinds":["note","web","work"]}"#), Ok(ClientFrame::ClientHello));
        assert_eq!(check_client(r#"{"v":1,"type":"client.hello","platform":"android","build":"local","commit":"unknown","windowKinds":[],"notifyKinds":["approval"]}"#), Ok(ClientFrame::ClientHello));
        assert!(check_client(r#"{"v":1,"type":"client.hello","platform":"win dows","build":"1","commit":"a","windowKinds":[]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"client.hello","platform":"windows","build":"1","commit":"a"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"client.hello","platform":"windows","build":"1","commit":"a","windowKinds":["<b>"]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"client.hello","platform":"windows","build":"1","commit":"a","windowKinds":[],"secret":"x"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"notify.ack","id":""}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"notify.ack","id":"n-1","x":1}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"morning.set","removeChannel":"Bad Key"}"#).is_err());
        assert_eq!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"play","videoId":"LokSabha002"}"#), Ok(ClientFrame::RoomEvent));
        assert_eq!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"play","channel":"timestest"}"#), Ok(ClientFrame::RoomEvent));
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"play"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"play","videoId":"x"}"#).is_err());
        let search = r#"{"v":1,"type":"window.update","windowId":"w-1","room":{"layout":{"tiles":[{"id":"t-search","type":"search","title":"YouTube search","scope":"","x":0,"y":0,"w":4,"h":5,"state":"normal"}]},"search":{"query":"lok sabha","liveOnly":false,"cached":false,"asOf":1,"items":[{"videoId":"LokSabha001","title":"Live","channel":"Sansad TV","live":true,"duration":0,"published":1,"embeddable":true}]},"quota":{"units":9,"cap":9000,"searches":1,"searchCap":50}}}"#;
        assert_eq!(check_server(search), Ok(ServerFrame::Other));
        assert_eq!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"review","action":"more"}"#), Ok(ClientFrame::RoomEvent));
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"review"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"review","action":"delete"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"player","action":"next"}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"focus","tile":"t-world","item":2}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"review","label":"World","step":3,"total":6,"title":"Story A, from BBC."}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"review_end"}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"focus"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"focus","tile":"<b>"}"#).is_err());
        // Dan sends tiles out into their own windows and brings them back.
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"popout","tile":"t-weather"}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"popout"}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"popout_all"}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"gather"}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"gather","tile":"t-player-2"}"#), Ok(ServerFrame::Other));
        assert_eq!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"tiles","out":["t-weather","t-player"],"band":false}"#), Ok(ClientFrame::RoomEvent));
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"tiles","out":["<b>"],"band":false}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"tiles","out":[]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"room.event","windowId":"w-1","event":"ready","out":[],"band":true}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"room.cmd","windowId":"w-1","action":"review","step":1000}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"morning","time":"07:30","days":[1],"length":10,"mode":"speak","device":"auto","zone":"Asia/Kolkata","active":false}"#), Ok(ServerFrame::Other));
    }

    #[test]
    fn jeeves_frames() {
        assert_eq!(
            check_client(r#"{"v":1,"type":"jeeves.set","meetingTime":"12:00","budgetMinutes":10,"budgetUsd":1.5,"topics":{"voice":false},"scorecardDay":0,"paused":true,"timeZone":"Asia/Kolkata"}"#),
            Ok(ClientFrame::JeevesSet)
        );
        assert_eq!(check_client(r#"{"v":1,"type":"jeeves.set","timeZone":"auto"}"#), Ok(ClientFrame::JeevesSet));
        assert!(check_client(r#"{"v":1,"type":"jeeves.set","meetingTime":"24:00"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"jeeves.set","meetingTime":"12:5"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"jeeves.set","budgetMinutes":0}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"jeeves.set","budgetUsd":100}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"jeeves.set","topics":{"crypto":true}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"jeeves.set","topics":{"voice":"yes"}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"jeeves.set","timeZone":"x; rm -rf /"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"jeeves.set","installPlugin":"x"}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"jeeves","meetingTime":"12:00","budgetMinutes":10,"budgetUsd":1,"topics":{},"scorecardDay":0,"paused":false,"timeZone":"auto","zone":"Asia/Kolkata"}"#), Ok(ServerFrame::Other));
    }

    #[test]
    fn settings_frames() {
        assert_eq!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","via":"voice"}"#), Ok(ClientFrame::Say));
        assert_eq!(
            check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","screen":{"width":412,"height":915,"orientation":"portrait"}}"#),
            Ok(ClientFrame::Say)
        );
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","screen":{"width":0,"height":915}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","screen":{"width":4,"height":9,"extra":1}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","screen":"big"}"#).is_err());
        assert_eq!(
            check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","clock":{"local":"2026-12-06 07:30","tz":"Asia/Kolkata"},"where":{"mode":"city","lat":13.0,"lon":77.6}}"#),
            Ok(ClientFrame::Say)
        );
        assert_eq!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","where":{"mode":"off"}}"#), Ok(ClientFrame::Say));
        assert_eq!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","where":{"mode":"set","city":"Mysuru"}}"#), Ok(ClientFrame::Say));
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","clock":{"local":"07:30","tz":"Asia/Kolkata"}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","clock":{"local":"2026-12-06 07:30","tz":"../etc/passwd x"}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","where":{"mode":"city","lat":91,"lon":0}}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"say","requestId":"r1","text":"hi","where":{"mode":"gps","lat":1,"lon":0}}"#).is_err());
        assert_eq!(
            check_client(r#"{"v":1,"type":"settings.set","voiceModel":"claude-haiku-5-5","persona":"You are Dan."}"#),
            Ok(ClientFrame::SettingsSet)
        );
        assert_eq!(check_client(r#"{"v":1,"type":"settings.set","persona":""}"#), Ok(ClientFrame::SettingsSet));
        assert!(check_client(r#"{"v":1,"type":"settings.set","textModel":"x; rm -rf"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"settings.set","textModel":""}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"settings.set","apiKey":"sk-x"}"#).is_err());
        let long = format!(r#"{{"v":1,"type":"settings.set","persona":"{}"}}"#, "x".repeat(8_001));
        assert!(check_client(&long).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"settings","voiceModel":"a","textModel":"b","persona":"p","personaIsDefault":true,"models":[]}"#), Ok(ServerFrame::Other));
    }

    #[test]
    fn helper_badges_and_cancels_pass_checked() {
        assert_eq!(check_server(r#"{"v":1,"type":"helpers","helpers":[]}"#), Ok(ServerFrame::Other));
        assert_eq!(check_client(r#"{"v":1,"type":"helper.cancel","helperId":"h12"}"#), Ok(ClientFrame::HelperCancel));
        assert_eq!(check_client(r#"{"v":1,"type":"helper.cancel","helperId":"all"}"#), Ok(ClientFrame::HelperCancel));
        assert!(check_client(r#"{"v":1,"type":"helper.cancel","helperId":"h"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"helper.cancel","helperId":"rm -rf"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"helper.cancel","helperId":"h1","x":1}"#).is_err());
    }

    #[test]
    fn history_frames() {
        assert_eq!(check_client(r#"{"v":1,"type":"history.get"}"#), Ok(ClientFrame::HistoryGet));
        assert_eq!(check_client(r#"{"v":1,"type":"history.get","afterSeq":12,"limit":200}"#), Ok(ClientFrame::HistoryGet));
        assert!(check_client(r#"{"v":1,"type":"history.get","limit":0}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"history.get","limit":301}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"history.get","afterSeq":-1}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"history.get","device":"pc"}"#).is_err());
        let ok = r#"{"v":1,"type":"history","latestSeq":3,"reset":false,"lines":[{"seq":2,"id":"r1:me","who":"me","text":"hi","at":1,"device":"phone"},{"seq":3,"id":"r1:dan","who":"dan","text":"","at":2,"device":"phone","status":"cancelled"}],"pending":[{"kind":"reply","requestId":"r2","text":"Half"},{"kind":"alfred","id":"j1","text":"Alfred asks"}]}"#;
        assert_eq!(check_server(ok), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"history","latestSeq":1,"reset":false,"lines":[{"seq":1,"id":"a","who":"system","text":"x","at":1,"device":"pc"}],"pending":[]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"history","latestSeq":1,"reset":false,"lines":[{"seq":1,"id":"a","who":"me","text":"x","at":1,"device":"pc","html":"<b>"}],"pending":[]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"history","latestSeq":1,"reset":false,"lines":[],"pending":[{"kind":"approval","id":"a","text":"x"}]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"history","latestSeq":1,"lines":[],"pending":[]}"#).is_err());
    }
    #[test]
    fn error_reports_are_checked() {
        let ok = r#"{"v":1,"type":"errors.report","entries":[{"id":"e1","at":1796750806000,"severity":"fatal","kind":"panic","message":"index out of bounds","detail":"src/room.rs:12","version":"0.1.0"}]}"#;
        assert_eq!(check_client(ok), Ok(ClientFrame::ErrorsReport));
        assert!(check_client(r#"{"v":1,"type":"errors.report","entries":[]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"errors.report","entries":[{"id":"e1","at":1,"severity":"panic","kind":"panic","message":"x"}]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"errors.report","entries":[{"id":"e1","at":1,"severity":"error","kind":"Not A Kind","message":"x"}]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"errors.report","entries":[{"id":"e1","at":1,"severity":"error","kind":"x","message":"x","device":"pc"}]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"errors.report","entries":[{"id":"e1","at":1,"severity":"error","kind":"x","message":"  "}]}"#).is_err());
        let long = format!(r#"{{"v":1,"type":"errors.report","entries":[{{"id":"e1","at":1,"severity":"error","kind":"x","message":"{}"}}]}}"#, "a".repeat(401));
        assert!(check_client(&long).is_err());
        let many: Vec<String> = (0..21).map(|i| format!(r#"{{"id":"e{i}","at":1,"severity":"error","kind":"x","message":"m"}}"#)).collect();
        assert!(check_client(&format!(r#"{{"v":1,"type":"errors.report","entries":[{}]}}"#, many.join(","))).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"errors.ack","ids":["e1","e2"]}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"errors.ack","ids":[1]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"errors.ack","ids":["e1"],"text":"x"}"#).is_err());
    }

    #[test]
    fn rail_frames() {
        assert_eq!(check_client(r#"{"v":1,"type":"rail.open","panel":"morning"}"#), Ok(ClientFrame::RailOpen));
        assert_eq!(check_client(r#"{"v":1,"type":"rail.open","panel":"jeeves"}"#), Ok(ClientFrame::RailOpen));
        // The board and the Errors panel are never opened by the server.
        assert_eq!(check_client(r#"{"v":1,"type":"rail.open","panel":"admin"}"#), Ok(ClientFrame::RailOpen));
        assert!(check_client(r#"{"v":1,"type":"rail.open","panel":"board"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"rail.open","panel":"errors"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"rail.open","panel":"morning","url":"https://x"}"#).is_err());
    }

    #[test]
    fn voice_sleep_frames() {
        assert_eq!(check_client(r#"{"v":1,"type":"voice.state","asleep":true,"voice":"on","since":1765700000000,"until":1765700600000,"by":"phrase"}"#), Ok(ClientFrame::VoiceState));
        assert_eq!(check_client(r#"{"v":1,"type":"voice.state","asleep":false,"voice":"on","since":1765700000000,"by":"wake-phrase"}"#), Ok(ClientFrame::VoiceState));
        assert_eq!(check_client(r#"{"v":1,"type":"voice.state","asleep":false,"voice":"on","by":"start"}"#), Ok(ClientFrame::VoiceState));
        assert_eq!(check_client(r#"{"v":1,"type":"voice.state","asleep":false,"voice":"off","requestId":"vl-1b2c3d4e-0000-4000-8000-000000000000"}"#), Ok(ClientFrame::VoiceState));
        assert!(check_client(r#"{"v":1,"type":"voice.state","asleep":"yes","voice":"on"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"voice.state","asleep":true}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"voice.state","asleep":true,"voice":"on","by":"tv"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"voice.state","asleep":true,"voice":"on","since":-1}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"voice.state","asleep":true,"voice":"on","audio":"x"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"voice.state","asleep":true,"voice":"on","requestId":"a/b"}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"voice.listen","requestId":"vl-1","action":"sleep","minutes":10}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"voice.listen","requestId":"vl-1","action":"wake"}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"hold","requestId":"r1","n":1}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"hold","requestId":"r1","n":0}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"hold","requestId":"r1","n":1,"text":"done, sir"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"voice.listen","requestId":"vl-1","action":"wake","minutes":5}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"voice.listen","requestId":"vl-1","action":"sleep","minutes":0}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"voice.listen","requestId":"vl-1","action":"sleep","minutes":721}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"voice.listen","requestId":"vl-1","action":"record"}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"voice.listen","action":"sleep"}"#).is_err());
        let ok = r#"{"v":1,"type":"rail","board":"https://b.tail1.ts.net/jarvis-sightglass/","errors":"https://b.tail1.ts.net/jarvis-errors/panel","errorClasses":["a1b2c3d4e5f6"],"jeeves":{"undecided":2,"brief":true}}"#;
        assert_eq!(check_server(ok), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"rail","errorClasses":[]}"#), Ok(ServerFrame::Other));
        assert!(check_server(&ok.replace("https://b.tail1.ts.net/jarvis-sightglass/", "javascript:alert(1)")).is_err());
        assert!(check_server(&ok.replace("a1b2c3d4e5f6", "<b>")).is_err());
        assert!(check_server(&ok.replace("\"undecided\":2", "\"undecided\":2000")).is_err());
        assert!(check_server(r#"{"v":1,"type":"rail","errorClasses":[],"content":"x"}"#).is_err());
        let admin = r#"{"v":1,"type":"rail","errorClasses":[],"admin":{"id":"aj-mj3k-1","state":"answered","title":"Wake test","wokenAt":1765800000000,"startedAt":1765800001000,"endedAt":1765800100000,"steps":14,"lastTool":"documents_find","answer":"2026-12-15-wake-test.md","waiting":0}}"#;
        assert_eq!(check_server(admin), Ok(ServerFrame::Other));
        assert!(check_server(&admin.replace("answered", "done")).is_err());
        assert!(check_server(&admin.replace("2026-12-15-wake-test.md", "../etc/passwd")).is_err());
        assert!(check_server(&admin.replace("\"waiting\":0", "\"waiting\":0,\"body\":\"x\"")).is_err());
        assert!(check_server(&admin.replace("documents_find", "rm -rf")).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"rail.opened","panel":"admin","ok":false,"message":"The admin has not written an answer yet."}"#), Ok(ServerFrame::Other));
        // The shield's Jobs tab (docs/admin-monitor.md): a kept job's answer or request, and the list.
        assert!(check_server(&admin.replace("\"waiting\":0", "\"waiting\":0,\"kept\":12")).is_ok());
        assert!(check_server(&admin.replace("\"waiting\":0", "\"waiting\":0,\"kept\":1000")).is_err());
        assert_eq!(check_client(r#"{"v":1,"type":"rail.open","panel":"admin","job":"aj-mj3k-1","open":"request"}"#), Ok(ClientFrame::RailOpen));
        assert!(check_client(r#"{"v":1,"type":"rail.open","panel":"jeeves","job":"aj-mj3k-1"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"rail.open","panel":"admin","job":"../x"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"rail.open","panel":"admin","open":"delete"}"#).is_err());
        assert_eq!(check_client(r#"{"v":1,"type":"admin.jobs","query":"disk","filter":"week","limit":200}"#), Ok(ClientFrame::AdminJobs));
        assert_eq!(check_client(r#"{"v":1,"type":"admin.jobs"}"#), Ok(ClientFrame::AdminJobs));
        assert!(check_client(r#"{"v":1,"type":"admin.jobs","limit":0}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"admin.jobs","filter":"all"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"admin.jobs","query":"a\nb"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"admin.jobs","delete":true}"#).is_err());
        let jobs = r#"{"v":1,"type":"admin.jobs","query":"","total":2,"matched":2,"jobs":[{"id":"aj-mj3k-1","state":"answered","title":"Wake test","requests":["2026-12-15-wake-test.md"],"wokenAt":1765800000000,"startedAt":1765800001000,"endedAt":1765800100000,"steps":14,"lastTool":"documents_find","answer":"answer.md"},{"id":"aj-mj3k-2","state":"failed","title":"Wake test 2","requests":[],"wokenAt":1765800000000,"endedAt":1765800100000,"steps":0,"reason":"no run started"}]}"#;
        assert_eq!(check_server(jobs), Ok(ServerFrame::Other));
        assert!(check_server(&jobs.replace("\"answered\"", "\"working\"")).is_err(), "only ended jobs");
        assert!(check_server(&jobs.replace("2026-12-15-wake-test.md", "../secret.md")).is_err());
        assert!(check_server(&jobs.replace("\"steps\":0", "\"steps\":0,\"text\":\"the answer\"")).is_err(), "no words of a file");
        assert!(check_server(&jobs.replace("\"query\":\"\"", "\"query\":\"\",\"body\":1")).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"rail.opened","panel":"jeeves","ok":true,"windowId":"w-ab12cd34"}"#), Ok(ServerFrame::Other));
        assert_eq!(check_server(r#"{"v":1,"type":"rail.opened","panel":"morning","ok":false,"message":"The Morning Room did not open."}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"rail.opened","panel":"board","ok":true}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"rail.opened","panel":"jeeves","ok":true,"windowId":"x/../y"}"#).is_err());
    }

    #[test]
    fn tray_frames() {
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"get"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"new"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"open","conversationId":"c-20261211-ab12cd34"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"rename","conversationId":"c-20261211-ab12cd34","title":"Hernia"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"delete","artifactId":"art-0123456789ab"}"#), Ok(ClientFrame::TrayDo));
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"purge"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"open"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"rename","conversationId":"c-20261211-ab12cd34"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"show","artifactId":"../etc"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"open","conversationId":"c-2026-1211-x"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"get","extra":1}"#).is_err());
        assert_eq!(check_client(r#"{"v":1,"type":"history.get","conversationId":"c-20261211-ab12cd34"}"#), Ok(ClientFrame::HistoryGet));
        assert!(check_client(r#"{"v":1,"type":"history.get","conversationId":"x"}"#).is_err());
        let ok = r#"{"v":1,"type":"tray","conversation":{"id":"c-20261211-ab12cd34","title":"Hernia case report","created":1},"artifacts":[{"artifactId":"art-1","title":"Draft","type":"markdown","kind":"document","version":3,"versions":3,"created":1,"updated":2},{"artifactId":"art-2","title":"List","type":"markdown","kind":"document","version":1,"versions":1,"created":1,"updated":2,"parentId":"art-1","deletedAt":5,"requestId":"r-1","request":"make me a list","updatedBy":["r-2"]}],"conversations":[{"id":"c-20261210-ff","title":"Morning room tiles","created":1,"updated":2,"count":1}]}"#;
        assert_eq!(check_server(ok), Ok(ServerFrame::Other));
        assert!(check_server(&ok.replace(r#""kind":"document","version":3"#, r#""kind":"document","version":3,"content":"<b>""#)).is_err(), "no content in the tray");
        assert!(check_server(&ok.replace("\"kind\":\"document\",\"version\":3", "\"kind\":\"virus\",\"version\":3")).is_err());
        assert!(check_server(&ok.replace("c-20261210-ff", "bad")).is_err());
        assert!(check_server(&ok.replace(r#""updatedBy":["r-2"]"#, r#""updatedBy":["a","b","c","d","e","f"]"#)).is_err(), "at most five later requests");
        assert!(check_server(&ok.replace(r#""request":"make me a list""#, &format!(r#""request":"{}""#, "x".repeat(81)))).is_err(), "the request is shortened");
        assert!(check_server(&ok.replace(r#""requestId":"r-1""#, r#""requestId":7"#)).is_err());
        assert!(check_server(r#"{"v":1,"type":"history","latestSeq":1,"reset":false,"lines":[],"pending":[],"conversationId":"c-20261211-ab12cd34"}"#).is_ok());
        // Dan's kept notes (relay notes.ts): listed and tappable, but only as type and kind "note".
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"show","artifactId":"note-0123456789ab"}"#), Ok(ClientFrame::TrayDo));
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"show","artifactId":"note-../x"}"#).is_err());
        let note = ok.replace(r#""artifactId":"art-1","title":"Draft","type":"markdown","kind":"document""#, r#""artifactId":"note-1","title":"Draft","type":"note","kind":"note""#);
        assert_eq!(check_server(&note), Ok(ServerFrame::Other));
        assert!(check_server(&ok.replace(r#""artifactId":"art-1","title":"Draft","type":"markdown","kind":"document""#, r#""artifactId":"note-1","title":"Draft","type":"html","kind":"app""#)).is_err(), "a note is never an app");
        assert!(check_server(&ok.replace(r#""type":"markdown","kind":"document","version":3"#, r#""type":"note","kind":"note","version":3"#)).is_err(), "an artefact is never a note");
        // Action chips: live and in history; kinds and labels checked.
        assert!(check_server(r#"{"v":1,"type":"actions","requestId":"r1","actions":[{"kind":"web","label":"read bbc.co.uk"},{"kind":"file","label":"saved report.pdf"}]}"#).is_ok());
        assert!(check_server(r#"{"v":1,"type":"actions","requestId":"r1","actions":[{"kind":"shell","label":"ran rm"}]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"actions","requestId":"r1","actions":[{"kind":"web","label":"a\nb"}]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"actions","requestId":"r1","actions":[{"kind":"web","label":"x","url":"https://x"}]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"history","latestSeq":1,"reset":false,"lines":[{"seq":1,"id":"r1:dan","who":"dan","text":"ok","at":1,"device":"pc","actions":[{"kind":"note","label":"note: list"}]}],"pending":[]}"#).is_ok());
        assert!(check_server(r#"{"v":1,"type":"history","latestSeq":1,"reset":false,"lines":[{"seq":1,"id":"r1:dan","who":"dan","text":"ok","at":1,"device":"pc","actions":"x"}],"pending":[]}"#).is_err());
    }

    #[test]
    fn tray_search_months_and_gap() {
        // The user's search, a month to list, and the quiet gap.
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"search","query":"ev charger","kind":"document"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"search","kind":"note"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"month","month":"2026-11"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"gap","hours":3}"#), Ok(ClientFrame::TrayDo));
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"month"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"month","month":"2026-13"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"month","month":"26-11"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"gap"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"gap","hours":-1}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"gap","hours":48}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"search","kind":"video"}"#).is_err());
        assert!(check_client(&format!(r#"{{"v":1,"type":"tray.do","action":"search","query":"{}"}}"#, "x".repeat(201))).is_err());
        // The tray frame: older months, the gap, and a source on a row.
        let tray = r#"{"v":1,"type":"tray","conversation":{"id":"c-20261211-ab12cd34","title":"Hernia","created":1},"artifacts":[],"conversations":[{"id":"c-20261210-ff","title":"Reminders","created":1,"updated":2,"count":0,"source":"reminder"}],"older":[{"month":"2026-10","count":12}],"gapHours":3}"#;
        assert_eq!(check_server(tray), Ok(ServerFrame::Other));
        assert!(check_server(&tray.replace(r#""source":"reminder""#, r#""source":"anyone""#)).is_err());
        assert!(check_server(&tray.replace("2026-10", "2026-1x")).is_err());
        assert!(check_server(&tray.replace(r#""gapHours":3"#, r#""gapHours":99"#)).is_err());
        // One month's rows.
        assert_eq!(check_server(r#"{"v":1,"type":"tray.month","month":"2026-10","conversations":[{"id":"c-20261010-aa","title":"Old","created":1,"updated":2,"count":1}]}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"tray.month","month":"x","conversations":[]}"#).is_err());
        // Phase 2: topics, pins, stars, the Archive.
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"pin","conversationId":"c-20261215-aa"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"topic","conversationId":"c-20261215-aa","topic":""}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"topics","topics":["Work","Home"]}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"star","artifactId":"art-abc"}"#), Ok(ClientFrame::TrayDo));
        assert_eq!(check_client(r#"{"v":1,"type":"tray.do","action":"archived"}"#), Ok(ClientFrame::TrayDo));
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"pin"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"topic","conversationId":"c-20261215-aa"}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"topics","topics":[]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"topics","topics":["a\nb"]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"topics","topics":["abcdefghijklmnopqrstuvwxyz"]}"#).is_err());
        assert!(check_client(r#"{"v":1,"type":"tray.do","action":"star"}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"tray","conversation":{"id":"c-20261215-aa","title":"Now","created":1},"artifacts":[{"artifactId":"art-a1","title":"A","type":"markdown","kind":"document","version":1,"versions":1,"created":1,"updated":1,"starred":true}],"conversations":[{"id":"c-20261210-bb","title":"Old","created":1,"updated":2,"count":0,"topic":"Work"}],"older":[],"gapHours":3,"topic":"Home","topics":["Work","Home"],"pinned":[{"id":"c-20261210-cc","title":"Pinned","created":1,"updated":2,"count":1,"pinned":true}],"archivedCount":4}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"tray","conversation":{"id":"c-20261215-aa","title":"Now","created":1},"artifacts":[],"conversations":[{"id":"c-20261210-bb","title":"Old","created":1,"updated":2,"count":0,"pinned":false}]}"#).is_err());
        assert!(check_server(r#"{"v":1,"type":"tray","conversation":{"id":"c-20261215-aa","title":"Now","created":1},"artifacts":[],"conversations":[],"topics":["a\u0007"]}"#).is_err());
        assert_eq!(check_server(r#"{"v":1,"type":"tray.archived","conversations":[{"id":"c-20260910-bb","title":"Old","created":1,"updated":2,"count":0,"archived":true}]}"#), Ok(ServerFrame::Other));
        assert!(check_server(r#"{"v":1,"type":"tray.archived","conversations":[{"id":"x","title":"Old","created":1,"updated":2,"count":0}]}"#).is_err());
        // What the search found: ids, titles, times and short snippets only.
        let found = r#"{"v":1,"type":"tray.found","query":"ev charg","artifacts":[{"artifactId":"art-1","title":"EV charger quotes","type":"markdown","kind":"document","version":3,"updated":2,"conversationId":"c-20261210-ff","conversationTitle":"EV charger quotes"},{"artifactId":"note-1","title":"Budget","type":"note","kind":"note","version":1,"updated":2,"snippet":"…the 7 kW EV charger adds…","deletedAt":3}],"conversations":[{"id":"c-20261210-ff","title":"EV charger quotes","updated":2,"count":1,"current":true}],"lines":[{"conversationId":"c-20261210-ff","conversationTitle":"EV charger quotes","lineId":"q1:me","who":"me","at":1,"snippet":"get three quotes for the EV charger"}],"counts":{"document":4,"note":2}}"#;
        assert_eq!(check_server(found), Ok(ServerFrame::Other));
        assert!(check_server(&found.replace(r#""snippet":"get three quotes for the EV charger""#, &format!(r#""snippet":"{}""#, "x".repeat(301)))).is_err(), "snippets are short");
        assert!(check_server(&found.replace(r#""snippet":"get three"#, r#""snippet":"a
get three"#)).is_err(), "one line");
        assert!(check_server(&found.replace(r#""who":"me""#, r#""who":"system""#)).is_err());
        assert!(check_server(&found.replace(r#""counts":{"document":4"#, r#""counts":{"virus":4"#)).is_err());
        assert!(check_server(&found.replace(r#""version":3,"updated":2,"conversationId""#, r#""version":3,"updated":2,"content":"x","conversationId""#)).is_err(), "no content");
        assert!(check_server(&found.replace(r#""current":true"#, r#""current":false"#)).is_err());
    }
}
