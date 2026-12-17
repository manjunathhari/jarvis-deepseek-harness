//! Jarvis app: the orb, the link to the brain, and the task windows.
//!
//! All network traffic and the device token live here in Rust. The orb page
//! only calls a few commands (say, cancel, answer an approval, save settings)
//! and listens for events. Task windows can only read their own content.
//!
//! The same core builds for Windows (the floating orb, `desktop`) and for an
//! Android phone (`mobile`): one full-screen page, notes as full-screen sheets.

mod artifact;
mod errlog;
#[cfg(desktop)]
mod desk;
mod files;
mod hands;
mod link_rules;
#[cfg(desktop)]
mod orb;
#[cfg(desktop)]
mod pc_control;
#[cfg(mobile)]
mod phone;
mod place;
mod room;
mod settings;
mod uploads;
mod voice;
mod work;
#[cfg(desktop)]
mod wm;

use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
#[cfg(desktop)]
use tauri::{WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tokio::sync::{mpsc, Notify};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

use settings::Settings;

const MAX_WINDOW_TEXT: usize = 20_000;
/// Screenshots from Dan's browser (a JPEG or PNG data URL); the gate checks the same.
const MAX_WINDOW_IMAGE: usize = 1_500_000;
const MAX_WINDOW_URL: usize = 2_048;
const WINDOW_KINDS: &[&str] = &["note", "web", "artifact", "morning", "work"];
/// Phone notifications with their own handling (DanNotifications.kt: approval and alfred are loud);
/// any other kind still shows, quietly.
const NOTIFY_KINDS: &[&str] = &["approval", "alfred", "jeeves", "helper", "error"];

/// Short names only (the gate checks the same): letters, digits, dots, dashes, underscores.
fn hello_name(s: &str, max: usize) -> Option<&str> {
    if !s.is_ascii() {
        return None;
    }
    let s = &s[..s.len().min(max)];
    (!s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')).then_some(s)
}

/// Who this app is, sent once per link for Sightglass's "ui" question: the build CI stamped in
/// (DAN_BUILD = the workflow run number, DAN_COMMIT), the window kinds it shows (the phone shows
/// them as cards; the Work window is the PC's only) and, on the phone, its notification kinds.
fn hello_frame(build: Option<&str>, commit: Option<&str>, desktop: bool) -> Value {
    let kinds: Vec<&str> = WINDOW_KINDS.iter().copied().filter(|k| desktop || *k != "work").collect();
    let notify: &[&str] = if desktop { &[] } else { NOTIFY_KINDS };
    json!({
        "v": 1, "type": "client.hello",
        "platform": hello_name(std::env::consts::OS, 20).unwrap_or("unknown"),
        "build": build.and_then(|b| hello_name(b, 40)).unwrap_or("local"),
        "commit": commit.and_then(|c| hello_name(c, 7)).unwrap_or("unknown"),
        "windowKinds": kinds,
        "notifyKinds": notify,
    })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowContent {
    title: String,
    content: String,
    kind: String,
    style: NoteStyle,
    /// Web windows: the page's address, shown as text only (never opened or fetched).
    url: Option<String>,
    /// Web windows: a screenshot as a data:image/jpeg or data:image/png URL.
    image: Option<String>,
    /// Artifact windows: the type and every version this device has (artifact.rs).
    artifact: Option<artifact::Artifact>,
    /// Morning Room windows: the room's data and its player's last command (room.rs).
    room: Option<room::Room>,
    /// The Work window: brain, view and panels (work.rs).
    work: Option<work::Work>,
}

/// Only an http(s) address, for display.
fn url_field(frame: &Value) -> Option<String> {
    frame
        .get("url")
        .and_then(Value::as_str)
        .filter(|u| u.len() <= MAX_WINDOW_URL && (u.starts_with("https://") || u.starts_with("http://")))
        .map(str::to_string)
}

/// Only a JPEG or PNG data URL of plain base64, so the page never loads anything from elsewhere.
fn image_field(frame: &Value) -> Option<String> {
    let image = frame.get("image").and_then(Value::as_str)?;
    if image.len() > MAX_WINDOW_IMAGE {
        return None;
    }
    let data = image.strip_prefix("data:image/jpeg;base64,").or_else(|| image.strip_prefix("data:image/png;base64,"))?;
    data.bytes()
        .all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/' || c == b'=')
        .then(|| image.to_string())
}

/// Text styling for a note window.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NoteStyle {
    font_size: u32,
    monospace: bool,
    wrap: bool,
}

impl Default for NoteStyle {
    fn default() -> Self {
        NoteStyle { font_size: 15, monospace: false, wrap: true }
    }
}

impl NoteStyle {
    /// Apply the optional `style` object of a window frame.
    fn merge(&mut self, frame: &Value) {
        let Some(style) = frame.get("style") else { return };
        if let Some(size) = style.get("fontSize").and_then(Value::as_u64) {
            self.font_size = size.clamp(10, 40) as u32;
        }
        if let Some(mono) = style.get("monospace").and_then(Value::as_bool) {
            self.monospace = mono;
        }
        if let Some(wrap) = style.get("wrap").and_then(Value::as_bool) {
            self.wrap = wrap;
        }
    }
}

struct Timing {
    sent_at: u64,
    first_word_at: Option<u64>,
}

#[derive(Default)]
pub(crate) struct Shared {
    pub(crate) settings: Mutex<Settings>,
    settings_path: Mutex<PathBuf>,
    log_path: Mutex<PathBuf>,
    status: Mutex<String>,
    outbox: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pub(crate) windows: Mutex<HashMap<String, WindowContent>>,
    closing: Mutex<HashSet<String>>,
    timings: Mutex<HashMap<String, Timing>>,
    settings_changed: Notify,
    /// The phone's network came back or the app came back on screen: retry or probe now.
    link_kick: Notify,
    /// The admin screen's current login link, as the server last sent it.
    admin_url: Mutex<Option<String>>,
    /// The Errors panel's address, as the server last sent it in the `rail` frame. The page
    /// only learns that there is one; the quick-access rail asks the app to open it.
    errors_url: Mutex<Option<String>>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub(crate) fn shared(app: &AppHandle) -> State<'_, Shared> {
    app.state::<Shared>()
}

fn set_status(app: &AppHandle, status: &str) {
    *shared(app).status.lock().unwrap() = status.to_string();
    let _ = app.emit_to("orb", "jarvis-status", status);
}

pub(crate) fn send_frame(app: &AppHandle, frame: Value) -> bool {
    match shared(app).outbox.lock().unwrap().as_ref() {
        Some(tx) => tx.send(frame.to_string()).is_ok(),
        None => false,
    }
}

pub(crate) fn log_line(app: &AppHandle, line: &str) {
    let path = shared(app).log_path.lock().unwrap().clone();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{} {}", now_ms(), line);
    }
}

// ── commands the orb may call ─────────────────────────────────────────────

/// The asking device's screen in CSS px, sent by the phone with each request so Dan can
/// fit replies and windows to it. Odd values are dropped, never sent.
#[derive(serde::Deserialize)]
struct Screen { width: u32, height: u32, orientation: Option<String> }

fn screen_json(screen: Option<Screen>) -> Option<serde_json::Value> {
    let s = screen?;
    if s.width == 0 || s.height == 0 || s.width > 20_000 || s.height > 20_000 { return None; }
    let orientation = match s.orientation.as_deref() {
        Some("landscape") => "landscape",
        Some("portrait") => "portrait",
        _ if s.width > s.height => "landscape",
        _ => "portrait",
    };
    Some(json!({ "width": s.width, "height": s.height, "orientation": orientation }))
}

#[tauri::command]
fn say(app: AppHandle, text: String, via: Option<String>, screen: Option<Screen>, clock: Option<place::Clock>, place: Option<place::Place>, files: Option<Vec<String>>) -> Result<String, String> {
    let text = text.trim().to_string();
    // Files already sent with upload_file (docs/uploads.md); with files the words may be empty.
    let files = files.unwrap_or_default();
    if files.len() > uploads::MAX_FILES || files.iter().any(|f| !uploads::id_ok(f)) {
        return Err(format!("A message can carry at most {} files.", uploads::MAX_FILES));
    }
    if (text.is_empty() && files.is_empty()) || text.chars().count() > 8_000 {
        return Err("Say something between 1 and 8,000 characters.".into());
    }
    let request_id = uuid::Uuid::new_v4().to_string();
    let sent_at = now_ms();
    // "voice" or "text": the brain answers each with the model picked for it in Settings.
    let via = if via.as_deref() == Some("voice") { "voice" } else { "text" };
    let mut frame = json!({ "v": 1, "type": "say", "requestId": request_id, "text": text, "sentAt": sent_at, "via": via });
    if let Some(screen) = screen_json(screen) { frame["screen"] = screen; }
    if let Some(clock) = place::clock_json(clock) { frame["clock"] = clock; }
    if let Some(place) = place::place_json(place) { frame["where"] = place; }
    if !files.is_empty() { frame["files"] = json!(files); }
    if !send_frame(&app, frame) {
        return Err("I can't reach the server right now.".into());
    }
    shared(&app).timings.lock().unwrap().insert(request_id.clone(), Timing { sent_at, first_word_at: None });
    Ok(request_id)
}

/// Send one file from the message box to the server (docs/uploads.md): its name and size, then
/// its bytes in chunks over the link. Returns the upload id the message names; the server
/// answers with `upload.done` once it has kept the file.
#[tauri::command]
async fn upload_file(app: AppHandle, name: String, mime: String, data: String) -> Result<String, String> {
    let frames = uploads::frames(&name, &mime, &data)?;
    let id = frames[0]["uploadId"].as_str().unwrap_or_default().to_string();
    for frame in frames {
        if !send_frame(&app, frame) {
            return Err("I can't reach the server right now.".into());
        }
    }
    Ok(id)
}

/// The user removed a file before it finished sending.
#[tauri::command]
fn upload_cancel(app: AppHandle, upload_id: String) -> Result<(), String> {
    if !uploads::id_ok(&upload_id) {
        return Err("That is not an upload.".into());
    }
    send_frame(&app, json!({ "v": 1, "type": "upload.cancel", "uploadId": upload_id }));
    Ok(())
}

/// Change the brain settings on the server: the model for spoken and for typed
/// requests, and the persona prompt (empty = back to the default).
#[tauri::command]
fn brain_settings(app: AppHandle, voice_model: Option<String>, text_model: Option<String>, persona: Option<String>) -> Result<(), String> {
    let mut frame = json!({ "v": 1, "type": "settings.set" });
    for (key, value) in [("voiceModel", voice_model), ("textModel", text_model)] {
        if let Some(id) = value {
            if id.is_empty() || id.len() > 80 {
                return Err("That is not a model name.".into());
            }
            frame[key] = json!(id);
        }
    }
    if let Some(p) = persona {
        if p.chars().count() > 8_000 {
            return Err("The prompt can be at most 8,000 characters.".into());
        }
        frame["persona"] = json!(p);
    }
    if !send_frame(&app, frame) {
        return Err("I can't reach the server right now.".into());
    }
    Ok(())
}

/// Jeeves's settings from the Settings panel: only these keys go up as a `jeeves.set`
/// frame; the gate and the relay check every value again.
#[tauri::command]
fn jeeves_settings(app: AppHandle, change: Value) -> Result<(), String> {
    let frame = jeeves_frame(&change)?;
    if !send_frame(&app, frame) {
        return Err("I can't reach the server right now.".into());
    }
    Ok(())
}

pub(crate) fn jeeves_frame(change: &Value) -> Result<Value, String> {
    const KEYS: &[&str] = &["meetingTime", "budgetMinutes", "budgetUsd", "topics", "scorecardDay", "paused", "timeZone"];
    let obj = change.as_object().ok_or("That is not a settings change.")?;
    let mut frame = json!({ "v": 1, "type": "jeeves.set" });
    for (k, v) in obj {
        if !KEYS.contains(&k.as_str()) {
            return Err(format!("{k} is not one of Jeeves's settings."));
        }
        frame[k] = v.clone();
    }
    Ok(frame)
}

/// The morning review's schedule from the Settings panel: only these keys go up as a
/// `morning.set` frame; the gate and the relay check every value again.
#[tauri::command]
fn morning_settings(app: AppHandle, change: Value) -> Result<(), String> {
    let frame = morning_frame(&change)?;
    if !send_frame(&app, frame) {
        return Err("I can't reach the server right now.".into());
    }
    Ok(())
}

pub(crate) fn morning_frame(change: &Value) -> Result<Value, String> {
    const KEYS: &[&str] = &["time", "days", "length", "mode", "device", "removeChannel", "localHelp"];
    let obj = change.as_object().ok_or("That is not a settings change.")?;
    let mut frame = json!({ "v": 1, "type": "morning.set" });
    for (k, v) in obj {
        if !KEYS.contains(&k.as_str()) {
            return Err(format!("{k} is not one of the morning review's settings."));
        }
        frame[k] = v.clone();
    }
    Ok(frame)
}

/// Reminder settings from the Settings panel (quiet hours, device, speak or show): only these
/// keys go up as a `reminders.set` frame; the gate and the relay check every value again.
#[tauri::command]
fn reminder_settings(app: AppHandle, change: Value) -> Result<(), String> {
    let frame = reminders_frame(&change)?;
    if !send_frame(&app, frame) {
        return Err("I can't reach the server right now.".into());
    }
    Ok(())
}

pub(crate) fn reminders_frame(change: &Value) -> Result<Value, String> {
    const KEYS: &[&str] = &["quietStart", "quietEnd", "device", "mode"];
    let obj = change.as_object().ok_or("That is not a settings change.")?;
    let mut frame = json!({ "v": 1, "type": "reminders.set" });
    for (k, v) in obj {
        if !KEYS.contains(&k.as_str()) {
            return Err(format!("{k} is not one of the reminder settings."));
        }
        frame[k] = v.clone();
    }
    Ok(frame)
}

/// The voice finished reading a line of the morning review, so the server reads the next.
/// Only review lines ("room-..." requests) are reported.
#[tauri::command]
fn review_spoken(app: AppHandle, request_id: String) -> Result<(), String> {
    if !review_line_id(&request_id) {
        return Err("not a review line".into());
    }
    send_frame(&app, json!({ "v": 1, "type": "spoken", "requestId": request_id }));
    Ok(())
}

/// Ask the server for this device's chat after the last line the page already has
/// (`afterSeq`), so a reopened app shows the conversation again. Answered by a `history` frame.
#[tauri::command]
fn chat_history(app: AppHandle, after_seq: Option<u64>, limit: Option<u64>, conversation_id: Option<String>) -> Result<(), String> {
    let mut frame = json!({ "v": 1, "type": "history.get" });
    if let Some(c) = conversation_id.filter(|c| conversation_id_ok(c)) { frame["conversationId"] = json!(c); }
    if let Some(n) = after_seq.filter(|n| *n <= 9_007_199_254_740_991) { frame["afterSeq"] = json!(n); }
    if let Some(n) = limit { frame["limit"] = json!(n.clamp(1, 300)); }
    if !send_frame(&app, frame) {
        return Err("I can't reach the server right now.".into());
    }
    Ok(())
}

/// c-YYYYMMDD-<1..16 lowercase letters or digits> (the gate checks the same).
fn conversation_id_ok(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 12 && b.len() <= 27 && s.starts_with("c-") && b[2..10].iter().all(u8::is_ascii_digit) && b[10] == b'-'
        && b[11..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
}

/// What the tray lists: an artefact (`art-…`) or one of Dan's kept notes (`note-…`).
fn artifact_id_ok(s: &str) -> bool {
    let id_ok = |prefix: &str| {
        let b = s.as_bytes();
        b.len() > prefix.len() && b.len() <= prefix.len() + 40 && s.starts_with(prefix) && b[prefix.len()..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    };
    id_ok("art-") || id_ok("note-")
}

/// The artefact tray (docs/conversations.md): what the user tapped, sent as one `tray.do` frame.
/// Answered by a `tray` frame (and, for show, a window.open for this device; for search a
/// `tray.found`, for month a `tray.month`).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn tray_action(
    app: AppHandle, action: String, conversation_id: Option<String>, artifact_id: Option<String>, title: Option<String>,
    query: Option<String>, kind: Option<String>, month: Option<String>, hours: Option<u64>,
    topic: Option<String>, topics: Option<Vec<String>>,
) -> Result<(), String> {
    const ACTIONS: &[&str] = &[
        "get", "new", "open", "rename", "delete", "restore", "show", "search", "month", "gap",
        "pin", "unpin", "archive", "unarchive", "archived", "topic", "topics", "star", "unstar",
    ];
    // A topic name: short, no control characters ('' clears a conversation's topic).
    let topic_ok = |t: &str| t.chars().count() <= 24 && !t.chars().any(char::is_control);
    const KINDS: &[&str] = &["app", "document", "picture", "diagram", "code", "note"];
    if !ACTIONS.contains(&action.as_str()) {
        return Err("not a tray action".into());
    }
    let mut frame = json!({ "v": 1, "type": "tray.do", "action": action });
    if let Some(c) = conversation_id {
        if !conversation_id_ok(&c) { return Err("not a conversation".into()); }
        frame["conversationId"] = json!(c);
    }
    if let Some(a) = artifact_id {
        if !artifact_id_ok(&a) { return Err("not an artefact".into()); }
        frame["artifactId"] = json!(a);
    }
    if let Some(t) = title {
        frame["title"] = json!(t.chars().take(200).collect::<String>());
    }
    if let Some(q) = query {
        frame["query"] = json!(q.chars().filter(|c| !c.is_control()).take(200).collect::<String>());
    }
    if let Some(k) = kind {
        if !KINDS.contains(&k.as_str()) { return Err("not a kind of artefact".into()); }
        frame["kind"] = json!(k);
    }
    if let Some(m) = month {
        let b = m.as_bytes();
        let ok = b.len() == 7 && b[..4].iter().all(u8::is_ascii_digit) && b[4] == b'-' && matches!(m[5..].parse::<u8>(), Ok(1..=12));
        if !ok { return Err("not a month".into()); }
        frame["month"] = json!(m);
    }
    if let Some(h) = hours {
        if h > 24 { return Err("not a number of hours".into()); }
        frame["hours"] = json!(h);
    }
    if let Some(t) = topic {
        let t = t.trim().to_string();
        if !topic_ok(&t) { return Err("not a topic".into()); }
        frame["topic"] = json!(t);
    }
    if let Some(list) = topics {
        let list: Vec<String> = list.iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
        if list.is_empty() || list.len() > 12 || !list.iter().all(|t| topic_ok(t)) { return Err("not a list of topics".into()); }
        frame["topics"] = json!(list);
    }
    if !send_frame(&app, frame) {
        return Err("I can't reach the server right now.".into());
    }
    Ok(())
}

pub(crate) fn review_line_id(id: &str) -> bool {
    id.len() <= 64 && id.starts_with("room-") && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// An https link with only URL-safe characters, so it can go to the browser as one argument.
fn is_admin_url(url: &str) -> bool {
    url.len() <= 512
        && url.starts_with("https://")
        && url.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~:/?#[]@!$&'()*+,;=%".contains(&b))
}

/// Open the server's admin screen in the default browser, signed in with the
/// login link the server sent (it changes on every server restart).
#[cfg(desktop)]
#[tauri::command]
fn open_admin(app: AppHandle) -> Result<(), String> {
    let url = shared(&app).admin_url.lock().unwrap().clone()
        .ok_or_else(|| "Connect to the server first.".to_string())?;
    open_in_browser(&url)
}

/// Open a web window's own page address in the default browser, when the user
/// clicks it. The address comes from what the app stored for that window (an
/// http(s) link the gate and the app both checked), never from the page itself.
#[cfg(desktop)]
#[tauri::command]
fn open_window_url(window: tauri::WebviewWindow, app: AppHandle) -> Result<(), String> {
    let url = shared(&app).windows.lock().unwrap().get(window.label()).and_then(|w| w.url.clone())
        .ok_or_else(|| "This window has no address.".to_string())?;
    if !is_page_url(&url) {
        return Err("That address can't be opened.".into());
    }
    open_in_browser(&url)
}

#[cfg(desktop)]
/// An http(s) link with only URL-safe characters, so it goes to the browser as one argument.
fn is_page_url(url: &str) -> bool {
    url.len() <= MAX_WINDOW_URL
        && (url.starts_with("https://") || url.starts_with("http://"))
        && url.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~:/?#[]@!$&'()*+,;=%".contains(&b))
}

#[cfg(desktop)]
fn open_in_browser(url: &str) -> Result<(), String> {
    // explorer.exe opens Documents instead of a link with a query string, so hand the
    // link to Windows' URL handler, which starts the default browser (no shell involved).
    #[cfg(target_os = "windows")]
    let result = std::process::Command::new("rundll32.exe").args(["url.dll,FileProtocolHandler", url]).spawn();
    #[cfg(target_os = "macos")]
    let result = std::process::Command::new("open").arg(url).spawn();
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let result = std::process::Command::new("xdg-open").arg(url).spawn();
    result.map(|_| ()).map_err(|e| format!("I couldn't open the browser: {e}"))
}

/// Open the server's admin screen in the phone's browser (Chrome), signed in with the
/// login link the server sent. The link stays here, never in the page, and only a
/// Tailscale address (*.ts.net) is opened, so it never leaves the tailnet.
#[cfg(mobile)]
#[tauri::command]
fn open_admin(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let url = shared(&app).admin_url.lock().unwrap().clone()
        .ok_or_else(|| "Connect to Dan first.".to_string())?;
    if !is_tailnet_url(&url) {
        return Err("The admin screen isn't on a Tailscale address, so I won't open it on the phone.".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| format!("I couldn't open the browser: {e}"))
}

/// An http(s) link with only URL-safe characters (the rail's addresses), at most 512 long.
fn is_rail_url(url: &str) -> bool {
    url.len() <= 512
        && (url.starts_with("https://") || url.starts_with("http://"))
        && url.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~:/?#[]@!$&'()*+,;=%".contains(&b))
}

/// The quick-access rail (docs/quick-rail.md): Morning Room, Jeeves and the admin's answer ask the server to open
/// what already exists on this device (answered by `rail.opened`); Errors opens the Errors
/// panel's address in the browser, the address the server last sent, never one from the page.
/// There is no Board here: the board is only ever opened by the user, from its address.
///
/// The admin shield's Jobs tab (docs/admin-monitor.md) uses the same command: `job` + `open`
/// opens a kept job's answer or request; `list` asks for the kept jobs (`admin.jobs`), with an
/// optional search, filter and count. Names and counts come back; never a file's words.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn rail_open(
    app: AppHandle, panel: String, job: Option<String>, open: Option<String>,
    list: Option<bool>, query: Option<String>, filter: Option<String>, limit: Option<u64>,
) -> Result<(), String> {
    let unreachable = || Err("I can't reach the server right now.".to_string());
    if list == Some(true) {
        if panel != "admin" { return Err("not a list".into()); }
        let mut frame = json!({ "v": 1, "type": "admin.jobs" });
        if let Some(q) = query {
            let q: String = q.chars().filter(|c| !c.is_control()).take(80).collect();
            if !q.trim().is_empty() { frame["query"] = json!(q.trim()); }
        }
        if let Some(f) = filter {
            if !["answered", "failed", "week"].contains(&f.as_str()) { return Err("not a filter".into()); }
            frame["filter"] = json!(f);
        }
        if let Some(n) = limit { frame["limit"] = json!(n.clamp(1, 200)); }
        return if send_frame(&app, frame) { Ok(()) } else { unreachable() };
    }
    match panel.as_str() {
        // admin: the admin job's answer file, opened by the server as an artefact here.
        "morning" | "jeeves" | "admin" => {
            let mut frame = json!({ "v": 1, "type": "rail.open", "panel": panel });
            if panel == "admin" {
                if let Some(j) = job {
                    if !(j.len() <= 64 && j.starts_with("aj-") && j.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) {
                        return Err("not an admin job".into());
                    }
                    frame["job"] = json!(j);
                }
                if let Some(o) = open {
                    if o != "answer" && o != "request" { return Err("open must be answer or request".into()); }
                    frame["open"] = json!(o);
                }
            }
            if !send_frame(&app, frame) {
                return unreachable();
            }
            Ok(())
        }
        "errors" => {
            let url = shared(&app).errors_url.lock().unwrap().clone()
                .ok_or_else(|| "The Errors panel isn't being served right now.".to_string())?;
            open_errors_panel(&app, &url)
        }
        _ => Err("not a rail button".into()),
    }
}

#[cfg(desktop)]
fn open_errors_panel(_app: &AppHandle, url: &str) -> Result<(), String> {
    if !is_rail_url(url) { return Err("That address can't be opened.".into()) }
    open_in_browser(url)
}

/// On the phone, like the admin screen: only a Tailscale address, in the phone's browser.
#[cfg(mobile)]
fn open_errors_panel(app: &AppHandle, url: &str) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    if !is_tailnet_url(url) {
        return Err("The Errors panel isn't on a Tailscale address, so I won't open it on the phone.".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| format!("I couldn't open the browser: {e}"))
}

/// The host of an https link ends in .ts.net (Tailscale's MagicDNS names).
#[cfg_attr(not(mobile), allow(dead_code))]
fn is_tailnet_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') { return false }
    let host = authority.rsplit_once(':').map_or(authority, |(h, port)| {
        if port.bytes().all(|b| b.is_ascii_digit()) { h } else { authority }
    });
    host.len() > ".ts.net".len() && host.to_ascii_lowercase().ends_with(".ts.net")
}

#[tauri::command]
fn cancel(app: AppHandle, request_id: String) {
    send_frame(&app, json!({ "v": 1, "type": "cancel", "requestId": request_id }));
}

/// Stop one of Dan's helpers ("h2") or all of them, from its badge on the orb.
#[tauri::command]
fn cancel_helper(app: AppHandle, helper_id: String) -> Result<(), String> {
    let ok = helper_id == "all"
        || (helper_id.len() >= 2 && helper_id.len() <= 7 && helper_id.starts_with('h') && helper_id[1..].bytes().all(|b| b.is_ascii_digit()));
    if !ok {
        return Err("not a helper id".into());
    }
    send_frame(&app, json!({ "v": 1, "type": "helper.cancel", "helperId": helper_id }));
    Ok(())
}

#[tauri::command]
fn answer_approval(app: AppHandle, approval_id: String, approve: bool) {
    let outcome = if approve { "allowed-once" } else { "rejected" };
    // A card the PC raised itself (saving an artifact in Dan's folder) is answered here,
    // never sent to the server.
    #[cfg(desktop)]
    if files::is_local_approval(&approval_id) {
        files::on_local_answer(&app, &approval_id, approve);
        return;
    }
    // A yes on a file action is what lets this device carry it out (dan-files checks it).
    files::on_approval_answer(&app, &approval_id, approve);
    send_frame(&app, json!({ "v": 1, "type": "approval.answer", "approvalId": approval_id, "outcome": outcome }));
}

/// The page showed a phone notification (or its card is already on screen): the relay stops
/// holding it for a resend (docs/notifications.md). Acked by the page, not on receipt, so a
/// frame that arrives before the page listens, or that Android refuses, is sent again.
#[tauri::command]
fn notify_ack(app: AppHandle, id: String) -> Result<(), String> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err("not a notification id".into());
    }
    send_frame(&app, json!({ "v": 1, "type": "notify.ack", "id": id }));
    Ok(())
}

/// The page's listening changed, asleep or awake, or it answers Dan's voice.listen
/// (docs/voice-sleep.md). Sleep itself lives in the page and needs no network: this only tells
/// the server, so health can say "asleep since 19:20". Dropped quietly when the link is down;
/// the page says it again when the link comes back.
#[tauri::command]
fn voice_state(app: AppHandle, asleep: bool, voice: String, since: Option<u64>, until: Option<u64>, by: Option<String>, request_id: Option<String>) -> Result<(), String> {
    let mut frame = voice_state_frame(asleep, &voice, since, until, by.as_deref(), request_id.as_deref())?;
    if let Some(obj) = frame.as_object_mut() { obj.retain(|_, v| !v.is_null()); }
    send_frame(&app, frame);
    Ok(())
}

const LISTEN_BY: &[&str] = &["phrase", "wake-phrase", "button", "dan", "timer", "start", "voice-off"];

fn voice_state_frame(asleep: bool, voice: &str, since: Option<u64>, until: Option<u64>, by: Option<&str>, request_id: Option<&str>) -> Result<Value, String> {
    if voice != "on" && voice != "off" { return Err("voice must be on or off".into()) }
    if by.is_some_and(|b| !LISTEN_BY.contains(&b)) { return Err("not a known cause".into()) }
    if request_id.is_some_and(|r| r.is_empty() || r.len() > 64 || !r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) {
        return Err("not a request id".into());
    }
    Ok(json!({ "v": 1, "type": "voice.state", "asleep": asleep, "voice": voice, "since": since, "until": until, "by": by, "requestId": request_id }))
}

#[tauri::command]
fn link_status(app: AppHandle) -> String {
    shared(&app).status.lock().unwrap().clone()
}

/// The phone's network came back, or Dan came back on screen: reconnect now instead of
/// waiting out the backoff, or check at once that the current link still answers.
#[tauri::command]
fn link_kick(app: AppHandle) {
    shared(&app).link_kick.notify_one();
}

#[tauri::command]
fn save_settings(app: AppHandle, server_url: String, device_token: String) -> Result<(), String> {
    let settings = settings::validate(&server_url, &device_token)?;
    let path = shared(&app).settings_path.lock().unwrap().clone();
    settings::save(&path, &settings).map_err(|e| format!("Could not save the settings: {e}"))?;
    *shared(&app).settings.lock().unwrap() = settings;
    shared(&app).settings_changed.notify_waiters();
    Ok(())
}

// ── the one command a task window may call ───────────────────────────────

#[cfg(desktop)]
#[tauri::command]
fn window_content(window: tauri::WebviewWindow, app: AppHandle) -> Result<WindowContent, String> {
    // A Morning Room tile in its own window reads its room's content.
    shared(&app).windows.lock().unwrap().get(room::room_of(window.label())).cloned().ok_or_else(|| "No content.".into())
}

// ── task windows ─────────────────────────────────────────────────────────

pub(crate) fn valid_window_id(id: &str) -> bool {
    id.starts_with("w-") && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn str_field(frame: &Value, key: &str, max: usize) -> Option<String> {
    frame.get(key).and_then(Value::as_str).map(|s| s.chars().take(max).collect())
}

fn handle_window_frame(app: &AppHandle, frame: &Value) {
    let kind = frame["type"].as_str().unwrap_or_default();
    let Some(window_id) = frame.get("windowId").and_then(Value::as_str).filter(|id| valid_window_id(id)).map(str::to_string) else {
        return;
    };
    let result: Result<(), String> = match kind {
        "window.open" => {
            let kind = str_field(frame, "kind", 32).unwrap_or_else(|| "note".into());
            // An artifact keeps its content whole (never cut short) with its versions.
            let art = if kind == "artifact" { Some(artifact::Artifact::from_open(frame)) } else { None };
            let morning = if kind == "morning" { Some(room::Room::from_open(frame)) } else { None };
            // The Work window is on the PC only (the brain sends it nowhere else).
            let work_data = if kind == "work" && cfg!(desktop) { Some(work::Work::from_open(frame)) } else { None };
            let mut content = WindowContent {
                title: str_field(frame, "title", 60).unwrap_or_else(|| "Jarvis".into()),
                content: match &art {
                    Some(Ok(a)) => a.latest_content().to_string(),
                    _ => str_field(frame, "content", MAX_WINDOW_TEXT).unwrap_or_default(),
                },
                kind,
                style: NoteStyle::default(),
                url: url_field(frame),
                image: image_field(frame),
                artifact: None,
                room: None,
                work: None,
            };
            content.style.merge(frame);
            if let Some(Err(e)) = art {
                Err(e)
            } else if let Some(Err(e)) = morning {
                Err(e)
            } else if let Some(Err(e)) = work_data {
                Err(e)
            } else if content.kind == "work" && work_data.is_none() {
                Err("the Work window is on the PC only".into())
            } else if !WINDOW_KINDS.contains(&content.kind.as_str()) {
                Err(format!("unknown window kind {}", content.kind))
            } else if shared(app).windows.lock().unwrap().contains_key(&window_id) {
                Err("a window with that id is already open".into())
            } else {
                content.artifact = art.and_then(Result::ok);
                content.room = morning.and_then(Result::ok);
                content.work = work_data.and_then(Result::ok);
                // The content is in place before the window asks for it.
                shared(app).windows.lock().unwrap().insert(window_id.clone(), content.clone());
                let opened = open_window(app, &window_id, content);
                if opened.is_err() {
                    shared(app).windows.lock().unwrap().remove(&window_id);
                }
                opened
            }
        }
        "window.update" => {
            let state = shared(app);
            let mut windows = state.windows.lock().unwrap();
            match windows.get_mut(&window_id) {
                Some(w) => 'update: {
                    // An artifact checks its new version first, so a refused one changes nothing.
                    if let Some(a) = w.artifact.as_mut() {
                        if let Err(e) = a.apply_update(frame) {
                            break 'update Err(e);
                        }
                    }
                    if let Some(r) = w.room.as_mut() {
                        if let Err(e) = r.apply_update(frame) {
                            break 'update Err(e);
                        }
                    }
                    if let Some(k) = w.work.as_mut() {
                        if let Err(e) = k.apply_update(frame) {
                            break 'update Err(e);
                        }
                    }
                    let title = str_field(frame, "title", 60);
                    if let Some(title) = &title {
                        w.title = title.clone();
                    }
                    w.style.merge(frame);
                    if let Some(a) = &w.artifact {
                        w.content = a.latest_content().to_string();
                    } else if let Some(content) = str_field(frame, "content", MAX_WINDOW_TEXT) {
                        w.content = content;
                    }
                    if let Some(url) = url_field(frame) {
                        w.url = Some(url);
                    }
                    if let Some(image) = image_field(frame) {
                        w.image = Some(image);
                    }
                    let updated = w.clone();
                    drop(windows);
                    window_updated(app, &window_id, title.as_deref(), updated);
                    Ok(())
                }
                None => Err("no such window".into()),
            }
        }
        "window.close" => {
            shared(app).closing.lock().unwrap().insert(window_id.clone());
            shared(app).windows.lock().unwrap().remove(&window_id);
            close_window(app, &window_id);
            Ok(())
        }
        _ => return,
    };
    let ack = match result {
        Ok(()) => json!({ "v": 1, "type": "window.ack", "windowId": window_id, "ok": true }),
        Err(error) => json!({ "v": 1, "type": "window.ack", "windowId": window_id, "ok": false, "error": error }),
    };
    send_frame(app, ack);
}

#[cfg(mobile)]
fn open_window(app: &AppHandle, window_id: &str, content: WindowContent) -> Result<(), String> {
    phone::open_note(app, window_id, content);
    Ok(())
}

#[cfg(mobile)]
fn window_updated(app: &AppHandle, window_id: &str, _title: Option<&str>, content: WindowContent) {
    phone::update_note(app, window_id, content);
}

#[cfg(mobile)]
fn close_window(app: &AppHandle, window_id: &str) {
    shared(app).closing.lock().unwrap().remove(window_id);
    phone::close_note(app, window_id);
}

#[cfg(desktop)]
fn open_window(app: &AppHandle, window_id: &str, content: WindowContent) -> Result<(), String> {
    let title = content.title.clone();
    let is_artifact = content.artifact.is_some();
    // An artifact is a panel with its own controls, docked beside the orb's chat.
    // A Morning Room is a big window of tiles.
    let (page, size) = if is_artifact {
        ("artifact/panel.html", desk::DOCK_SIZE)
    } else if content.room.is_some() {
        ("morning/morning.html", desk::ROOM_SIZE)
    } else if content.work.is_some() {
        ("work/work.html", desk::ROOM_SIZE)
    } else {
        ("note.html", desk::DEFAULT_SIZE)
    };
    // Built hidden, then placed (remembered spot for this title, or
    // near the center) and shown, so it never flashes elsewhere.
    let builder = WebviewWindowBuilder::new(app, window_id, WebviewUrl::App(page.into()))
        .title(format!("Jarvis · {title}"))
        .inner_size(size.0, size.1)
        .min_inner_size(desk::MIN_W, desk::MIN_H)
        .visible(false);
    // Every task window draws its own header (it moves the window and holds the minimise /
    // maximise / close buttons) over see-through glass (ui/glass.css). On Windows, Acrylic
    // blurs what is behind the window, and the shadow gives it rounded corners on Windows 11.
    #[cfg(target_os = "windows")]
    let builder = {
        use tauri::window::{Effect, EffectsBuilder};
        builder.decorations(false).transparent(true).shadow(true).effects(EffectsBuilder::new().effect(Effect::Acrylic).build())
    };
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let builder = builder.decorations(false).transparent(true).shadow(false);
    #[cfg(target_os = "macos")]
    let builder = builder.decorations(false);
    builder
        .build()
        .map(|win| {
            if is_artifact {
                wm::adopt_docked(app, &win, &title);
            } else {
                wm::adopt_sized(app, &win, &title, size);
            }
            orb::windows_changed(app, Some(win.label()));
        })
        .map_err(|e| e.to_string())
}

#[cfg(desktop)]
fn window_updated(app: &AppHandle, window_id: &str, title: Option<&str>, _content: WindowContent) {
    if let Some(title) = title {
        wm::retitle(app, window_id, title);
        orb::windows_changed(app, None);
        if let Some(win) = app.get_webview_window(window_id) {
            let _ = win.set_title(&format!("Jarvis · {title}"));
        }
    }
    let _ = app.emit_to(window_id, "content-updated", ());
    for tile in room::tile_windows(app, window_id) {
        let _ = tile.emit("content-updated", ());
    }
}

#[cfg(desktop)]
fn close_window(app: &AppHandle, window_id: &str) {
    for tile in room::tile_windows(app, window_id) {
        let _ = tile.destroy();
    }
    if let Some(win) = app.get_webview_window(window_id) {
        let _ = win.destroy();
    }
}

const DESK_OPS: &[&str] = &["move", "resize", "snap", "state", "focus", "arrange", "list", "screens"];

async fn handle_desk_command(app: &AppHandle, frame: &Value) {
    let Some(request_id) = frame.get("requestId").and_then(Value::as_str).filter(|id| !id.is_empty() && id.len() <= 128) else {
        return;
    };
    let op = frame["op"].as_str().unwrap_or_default();
    let args = frame.get("args").cloned().unwrap_or_else(|| json!({}));
    let result = if !DESK_OPS.contains(&op) {
        Err(format!("unknown window command {op}"))
    } else if let Some(id) = args.get("windowId").and_then(Value::as_str).filter(|id| *id != "focused" && !valid_window_id(id)) {
        Err(format!("no Jarvis window {}", id.chars().take(64).collect::<String>()))
    } else {
        desk_command(app, op, &args).await
    };
    let reply = match result {
        Ok(data) => json!({ "v": 1, "type": "desk.result", "requestId": request_id, "ok": true, "data": data }),
        Err(error) => json!({ "v": 1, "type": "desk.result", "requestId": request_id, "ok": false, "error": error.chars().take(500).collect::<String>() }),
    };
    send_frame(app, reply);
}

#[cfg(desktop)]
async fn desk_command(app: &AppHandle, op: &str, args: &Value) -> Result<Value, String> {
    wm::command(app, op, args).await
}

/// The phone has no desk: notes are full screen. (The brain does not send these to a phone.)
#[cfg(mobile)]
async fn desk_command(_app: &AppHandle, _op: &str, _args: &Value) -> Result<Value, String> {
    Err("windows on the phone are full screen and cannot be moved or arranged".into())
}

// ── the link to the server ───────────────────────────────────────────────

const ORB_FRAMES: &[&str] = &["phone.call", "ready", "turn.start", "text", "turn.end", "approval.request", "approval.closed", "busy", "error", "settings", "helpers", "jeeves", "morning", "history", "reminders", "reminder", "notify", "tray", "tray.found", "tray.month", "tray.archived", "rail", "rail.opened", "admin.jobs", "actions", "voice.listen", "hold", "upload.done"];

fn handle_frame(app: &AppHandle, raw: &str) {
    let Ok(mut frame) = serde_json::from_str::<Value>(raw) else { return };
    let kind = frame["type"].as_str().unwrap_or_default().to_string();
    match kind.as_str() {
        "window.open" | "window.update" | "window.close" => {
            // Build windows on the main thread.
            let app2 = app.clone();
            let _ = app.run_on_main_thread(move || handle_window_frame(&app2, &frame));
            return;
        }
        "room.cmd" => {
            // A player command for a Morning Room window (room.rs).
            room::handle_cmd(app, &frame);
            return;
        }
        "work.cmd" => {
            // What the Work window shows (work.rs).
            work::handle_cmd(app, &frame);
            return;
        }
        "desk.command" => {
            // Move, resize, arrange, list...: may animate, so run off the main thread.
            let app2 = app.clone();
            tauri::async_runtime::spawn(async move { handle_desk_command(&app2, &frame).await });
            return;
        }
        #[cfg(desktop)]
        "pc.call" => {
            // One step of Dan's on this PC: checked by dan_desk::Guard, run by agent-desktop (pc_control.rs).
            pc_control::on_call(app, &frame);
            return;
        }
        // One step for the phone's app helper: the page hands it to DanHands (hands.js). Never on a PC.
        #[cfg(desktop)]
        "phone.call" => return,
        "fs.command" => {
            // Dan's folder: checked and run on this device, PC or phone (files.rs and the dan-files crate).
            files::on_command(app, frame);
            return;
        }
        "approval.request" => {
            files::on_approval_request(app, &mut frame);
            #[cfg(desktop)]
            files::server_card(app, frame["approvalId"].as_str());
        }
        #[cfg(desktop)]
        "approval.closed" => files::server_card(app, None),
        // A quiet moment on a live link: send any errors still waiting (a panic in a task, say).
        "pong" => { errlog::flush(app); return }
        "ready" => {
            set_status(app, "online");
            send_frame(app, hello_frame(option_env!("DAN_BUILD"), option_env!("DAN_COMMIT"), cfg!(desktop)));
            errlog::link_up(app);
            // Desktop control that is on: the brain is told again (pc_control.rs).
            #[cfg(desktop)]
            pc_control::on_link_ready(app);
        }
        "errors.ack" => { errlog::on_ack(app, &frame); return }
        "rail" => {
            // Keep the Errors panel's address here, like the admin link: the page shows the
            // button and asks the app to open it. The board's address goes to the page, which
            // shows it with a copy action and never opens it.
            let url = frame["errors"].as_str().filter(|u| is_rail_url(u)).map(str::to_string);
            let has_url = url.is_some();
            *shared(app).errors_url.lock().unwrap() = url;
            if let Some(f) = frame.as_object_mut() {
                f.remove("errors");
                if has_url { f.insert("errors".into(), Value::Bool(true)); }
                if !f.get("board").and_then(Value::as_str).is_some_and(is_rail_url) { f.remove("board"); }
            }
        }
        "settings" => {
            // Keep the admin link here, never in the page: the orb only asks to open it.
            let url = frame["adminUrl"].as_str().filter(|u| is_admin_url(u)).map(str::to_string);
            // The page only learns that there is one (to show the button), not the login link.
            let has_url = url.is_some();
            *shared(app).admin_url.lock().unwrap() = url;
            if let Some(f) = frame.as_object_mut() {
                f.remove("adminUrl");
                if has_url { f.insert("adminUrl".into(), Value::Bool(true)); }
            }
        }
        "text" => {
            if let Some(id) = frame["requestId"].as_str() {
                if let Some(t) = shared(app).timings.lock().unwrap().get_mut(id) {
                    t.first_word_at.get_or_insert(now_ms());
                }
            }
        }
        "turn.end" => {
            if let Some(id) = frame["requestId"].as_str() {
                if let Some(t) = shared(app).timings.lock().unwrap().remove(id) {
                    let first = t.first_word_at.map(|f| (f - t.sent_at).to_string()).unwrap_or_else(|| "-".into());
                    log_line(app, &format!(
                        "turn {id} status={} first_word_ms={first} total_ms={} server_first_text_ms={} server_total_ms={}",
                        frame["status"].as_str().unwrap_or("?"),
                        now_ms() - t.sent_at,
                        frame["timings"]["firstText"],
                        frame["timings"]["total"],
                    ));
                }
            }
        }
        _ => {}
    }
    if ORB_FRAMES.contains(&kind.as_str()) {
        let _ = app.emit_to("orb", "jarvis-frame", frame);
    }
}

/// Put in the outbox to end the link with a goodbye (the app is quitting).
const GOODBYE: &str = "\u{0}goodbye";

/// The app is quitting: end the link with a clean close first (waits at most 400 ms).
pub(crate) fn link_goodbye(app: &AppHandle) {
    let sent = shared(app).outbox.lock().unwrap().as_ref().map(|tx| tx.send(GOODBYE.to_string()).is_ok()).unwrap_or(false);
    if sent {
        std::thread::sleep(Duration::from_millis(400));
    }
}

/// A link this app ends on purpose (new settings) says so, so the gate passes a clean close
/// (1000) to the brain and its link log does not count a network drop (links.ts). At most 1 s.
async fn goodbye<S>(tx: &mut S)
where
    S: futures_util::Sink<Message> + Unpin,
{
    let frame = tokio_tungstenite::tungstenite::protocol::CloseFrame {
        code: tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode::Normal,
        reason: "app closing".into(),
    };
    let _ = tokio::time::timeout(Duration::from_secs(1), async {
        let _ = tx.send(Message::Close(Some(frame))).await;
        let _ = tx.flush().await;
    }).await;
}

async fn run_session(app: &AppHandle, settings: &Settings) -> anyhow::Result<()> {
    let mut request = settings.server_url.as_str().into_client_request()?;
    request.headers_mut().insert("authorization", format!("Bearer {}", settings.device_token).parse()?);
    let (ws, _) = tokio::time::timeout(Duration::from_secs(6), tokio_tungstenite::connect_async(request)).await??;
    let (mut tx, mut rx) = ws.split();
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    *shared(app).outbox.lock().unwrap() = Some(out_tx);
    let mut ping = tokio::time::interval(Duration::from_secs(15));
    // A socket left over from before the phone slept or changed network may never error:
    // check every few seconds that the gate is still answering (link_rules).
    let mut check = tokio::time::interval(Duration::from_secs(2));
    let mut last_rx = now_ms();
    let mut probe_at: Option<u64> = None;
    let state = shared(app);
    let result = loop {
        tokio::select! {
            out = out_rx.recv() => match out {
                Some(text) if text == GOODBYE => { goodbye(&mut tx).await; break Ok(()) }
                Some(text) => if let Err(e) = tx.send(Message::Text(text.into())).await { break Err(e.into()) },
                None => { goodbye(&mut tx).await; break Ok(()) }
            },
            incoming = rx.next() => {
                last_rx = now_ms();
                match incoming {
                    Some(Ok(Message::Text(text))) => handle_frame(app, &text),
                    Some(Ok(Message::Close(_))) | None => break Ok(()),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => break Err(e.into()),
                }
            },
            _ = state.link_kick.notified() => {
                probe_at = Some(now_ms());
                let frame = json!({ "v": 1, "type": "ping", "at": now_ms() }).to_string();
                if let Err(e) = tx.send(Message::Text(frame.into())).await { break Err(e.into()) }
            },
            _ = check.tick() => {
                if link_rules::link_dead(now_ms(), last_rx, probe_at) {
                    // Which rule (the words are matched in errlog::gave_up).
                    if now_ms().saturating_sub(last_rx) < link_rules::SILENT_DEAD_MS {
                        break Err(anyhow::anyhow!("no answer {} s after the network changed or the app came back", link_rules::PROBE_DEAD_MS / 1000));
                    }
                    break Err(anyhow::anyhow!("no answer from the server for {} s", (now_ms() - last_rx) / 1000));
                }
                if probe_at.is_some_and(|p| last_rx >= p) { probe_at = None; }
            },
            _ = ping.tick() => {
                let frame = json!({ "v": 1, "type": "ping", "at": now_ms() }).to_string();
                if let Err(e) = tx.send(Message::Text(frame.into())).await { break Err(e.into()) }
            },
            _ = state.settings_changed.notified() => { goodbye(&mut tx).await; break Ok(()) }
        }
    };
    *shared(app).outbox.lock().unwrap() = None;
    result
}

async fn link_loop(app: AppHandle) {
    let mut backoff = 1u64;
    let mut was_refused = false;
    loop {
        let settings = shared(&app).settings.lock().unwrap().clone();
        if !settings.is_complete() {
            set_status(&app, "needs-setup");
            let state = shared(&app);
            state.settings_changed.notified().await;
            continue;
        }
        set_status(&app, "connecting");
        let started = now_ms();
        let mut status = "offline";
        let mut why: Option<String> = None;
        match run_session(&app, &settings).await {
            Ok(()) => log_line(&app, "link closed"),
            Err(error) => {
                log_line(&app, &format!("link error: {error}"));
                why = Some(error.to_string());
                // The gate answers a wrong token with 401/403 before the upgrade.
                if let Some(tokio_tungstenite::tungstenite::Error::Http(response)) =
                    error.downcast_ref::<tokio_tungstenite::tungstenite::Error>()
                {
                    let code = response.status().as_u16();
                    if code == 401 || code == 403 {
                        status = "refused";
                    }
                }
            }
        }
        // Nothing PC control showed before the drop counts after it (pc_control.rs).
        #[cfg(desktop)]
        pc_control::on_link_down(&app);
        errlog::link_down(&app, why.as_deref());
        // Kept once per refusal, not on every retry; sent when a new token gets through.
        if status == "refused" && !was_refused {
            errlog::record(&app, "error", "link.refused", "the server refused this device's token", None);
        }
        was_refused = status == "refused";
        set_status(&app, status);
        let (wait, next) = link_rules::retry_wait(backoff, now_ms() - started, false);
        backoff = next;
        let state = shared(&app);
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(wait)) => {}
            _ = state.settings_changed.notified() => {}
            // The network is back (phone): try again now.
            _ = state.link_kick.notified() => { backoff = 1; }
        }
    }
}

/// What both builds do at start: read the settings, then keep the link to the brain up.
fn start_core(app: &tauri::App) -> Result<std::path::PathBuf, Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let config_dir = app.path().app_config_dir()?;
    let settings_path = config_dir.join("settings.json");
    let state = shared(&handle);
    *state.settings.lock().unwrap() = settings::load(&settings_path);
    *state.settings_path.lock().unwrap() = settings_path;
    *state.log_path.lock().unwrap() = app.path().app_log_dir()?.join("timings.log");
    // Errors wait here until the brain has them; panics from now on are kept (errlog.rs).
    errlog::init(app.path().app_log_dir()?.join("errors-queue.jsonl"));
    Ok(config_dir)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    run_desktop();
    #[cfg(mobile)]
    run_phone();
}

/// The phone: one full-screen page (phone.html) with the orb, the chat, approval cards and
/// notes as full-screen sheets. Same link, same voice, its own device token.
#[cfg(mobile)]
fn run_phone() {
    tauri::Builder::default()
        .register_uri_scheme_protocol("artifact", artifact::serve)
        .plugin(tauri_plugin_geolocation::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Shared::default())
        .manage(voice::Voice::default())
        .manage(files::FilesState::default())
        .setup(|app| {
            let config_dir = start_core(app)?;
            // Dan's folder on the phone: the app's own private storage (files.rs).
            files::load(app.handle(), config_dir.join("files.json"));
            tauri::async_runtime::spawn(link_loop(app.handle().clone()));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            say,
            cancel,
            cancel_helper,
            answer_approval,
            notify_ack,
            hands::phone_result,
            hands::phone_control,
            voice_state,
            link_status,
            link_kick,
            errlog::net_changed,
            save_settings,
            brain_settings,
            jeeves_settings,
            morning_settings,
            reminder_settings,
            review_spoken,
            chat_history,
            upload_file,
            upload_cancel,
            tray_action,
            rail_open,
            open_admin,
            errlog::report_error,
            phone::note_closed,
            phone::phone_notes,
            room::room_event,
            artifact::artifact_info,
            artifact::artifact_source,
            artifact::artifact_network,
            artifact::artifact_download,
            files::files_settings,
            files::files_set,
            voice::voice_start,
            voice::voice_stop,
            voice::voice_audio,
            voice::voice_control
        ])
        .run(tauri::generate_context!())
        .expect("error while running Dan");
}

#[cfg(desktop)]
fn run_desktop() {
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
    tauri::Builder::default()
        // Only one Jarvis per PC: the server lets one connection per device in, so two copies
        // knock each other off every few seconds. Starting it again shows the running orb.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| orb::show(app)))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        orb::toggle_visible(app);
                    }
                })
                .build(),
        )
        // Dan's artifacts, rendered in a sandboxed frame (artifact.rs).
        .register_uri_scheme_protocol("artifact", artifact::serve)
        .manage(Shared::default())
        .manage(wm::Desk::default())
        .manage(orb::Orb::default())
        .manage(voice::Voice::default())
        .manage(files::FilesState::default())
        .manage(pc_control::PcState::default())
        .on_menu_event(orb::on_menu)
        .setup(|app| {
            let handle = app.handle().clone();
            let config_dir = start_core(app)?;
            wm::load_places(&handle, config_dir.join("window-places.json"));
            orb::load(&handle, config_dir.join("orb.json"));
            files::load(&handle, config_dir.join("files.json"));
            orb::restore(&handle);
            if let Err(e) = orb::setup_tray(&handle) {
                log_line(&handle, &format!("tray icon failed: {e}"));
            }
            // Win+Shift+J shows or hides Jarvis from anywhere.
            if let Err(e) = app.global_shortcut().register(Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyJ)) {
                log_line(&handle, &format!("Win+Shift+J is taken by another app: {e}"));
            }
            tauri::async_runtime::spawn(link_loop(handle));
            Ok(())
        })
        .on_window_event(|window, event| {
            let label = window.label().to_string();
            let app = window.app_handle();
            if label == orb::LABEL {
                match event {
                    WindowEvent::Moved(_) => orb::on_moved(app),
                    // Alt+F4 on the orb sends it to the tray instead of quitting.
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        orb::hide(app);
                    }
                    _ => {}
                }
                return;
            }
            if !label.starts_with("w-") {
                return;
            }
            // A Morning Room tile out in its own window is part of its room, not a task window.
            if room::is_tile_window(&label) {
                #[cfg(desktop)]
                match event {
                    // Moved or resized (by hand or by Dan): remembered for the next pop-out.
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                        if let Some(win) = app.get_webview_window(&label) {
                            wm::on_geometry(app, &win);
                        }
                    }
                    WindowEvent::Focused(true) => wm::on_focus(app, &label),
                    WindowEvent::Destroyed => {
                        wm::forget(app, &label);
                        room::tile_closed(app, &label);
                    }
                    _ => {}
                }
                return;
            }
            match event {
                // A room shrunk to its band is not remembered at that size.
                WindowEvent::Moved(_) | WindowEvent::Resized(_) if room::is_burst(app, &label) => {}
                WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                    // Dragged or resized by hand (or by us): list_windows reads it
                    // live, and the spot is remembered for this title.
                    if let Some(win) = app.get_webview_window(&label) {
                        wm::on_geometry(app, &win);
                    }
                }
                WindowEvent::Focused(true) => wm::on_focus(app, &label),
                WindowEvent::Destroyed => {
                    // Closing the room's band closes the tiles that are out.
                    // (from another thread: destroying windows inside this handler can lock up WebView2)
                    let tiles = room::tile_windows(app, &label);
                    if !tiles.is_empty() {
                        std::thread::spawn(move || {
                            for tile in tiles {
                                let _ = tile.destroy();
                            }
                        });
                    }
                    let by_server = shared(app).closing.lock().unwrap().remove(&label);
                    shared(app).windows.lock().unwrap().remove(&label);
                    wm::forget(app, &label);
                    orb::windows_changed(app, None);
                    if !by_server {
                        send_frame(app, json!({ "v": 1, "type": "window.closed", "windowId": label }));
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            say,
            cancel,
            cancel_helper,
            answer_approval,
            notify_ack,
            voice_state,
            link_status,
            link_kick,
            errlog::net_changed,
            save_settings,
            brain_settings,
            jeeves_settings,
            morning_settings,
            reminder_settings,
            review_spoken,
            chat_history,
            upload_file,
            upload_cancel,
            tray_action,
            rail_open,
            open_admin,
            errlog::report_error,
            open_window_url,
            window_content,
            orb::orb_state,
            orb::orb_ready,
            orb::orb_set_mode,
            orb::orb_set_on_top,
            orb::orb_menu,
            orb::orb_save_prefs,
            orb::orb_reply_size,
            orb::orb_side_tray,
            orb::orb_close,
            orb::orb_focus_window,
            files::files_settings,
            files::files_set,
            artifact::artifact_info,
            artifact::artifact_source,
            artifact::artifact_network,
            artifact::artifact_download,
            artifact::artifact_save,
            artifact::artifact_dock,
            artifact::artifact_fullscreen,
            room::room_event,
            room::room_open_link,
            room::room_burst,
            room::room_gather,
            place::device_position,
            voice::voice_start,
            voice::voice_stop,
            voice::voice_audio,
            voice::voice_control
        ])
        .run(tauri::generate_context!())
        .expect("error while running Jarvis");
}

#[cfg(test)]
mod jeeves_tests {
    use super::jeeves_frame;
    use serde_json::json;

    #[test]
    fn only_morning_settings_go_up() {
        let f = super::morning_frame(&json!({ "time": "07:30", "days": [1, 2], "length": 5, "mode": "quiet", "device": "pc" })).unwrap();
        assert_eq!(f["type"], "morning.set");
        assert_eq!(f["length"], 5);
        assert!(super::morning_frame(&json!({ "script": "x" })).is_err());
        assert_eq!(super::morning_frame(&json!({ "removeChannel": "timestest" })).unwrap()["removeChannel"], "timestest");
        assert_eq!(super::morning_frame(&json!({ "localHelp": false })).unwrap()["localHelp"], false);
        assert!(super::review_line_id("room-1b2c-3d"));
        assert!(!super::review_line_id("r-1"));
        assert!(!super::review_line_id("room-<x>"));
    }

    #[test]
    fn only_reminder_settings_go_up() {
        let f = super::reminders_frame(&json!({ "quietStart": "23:00", "mode": "show" })).unwrap();
        assert_eq!(f["type"], "reminders.set");
        assert_eq!(f["mode"], "show");
        assert!(super::reminders_frame(&json!({ "text": "x" })).is_err());
    }

    #[test]
    fn only_jeeves_settings_go_up() {
        let f = jeeves_frame(&json!({ "meetingTime": "12:00", "paused": true, "topics": { "voice": false } })).unwrap();
        assert_eq!(f["type"], "jeeves.set");
        assert_eq!(f["meetingTime"], "12:00");
        assert!(jeeves_frame(&json!({ "installPlugin": "x" })).is_err());
        assert!(jeeves_frame(&json!("12:00")).is_err());
    }
}

#[cfg(test)]
mod hello_tests {
    use super::hello_frame;

    #[test]
    fn the_app_says_its_build_and_what_it_shows() {
        let pc = hello_frame(Some("281"), Some("abc1234def"), true);
        assert_eq!(pc["type"], "client.hello");
        assert_eq!(pc["build"], "281");
        assert_eq!(pc["commit"], "abc1234");
        assert!(pc["windowKinds"].as_array().unwrap().iter().any(|k| k == "work"));
        assert!(pc["notifyKinds"].as_array().unwrap().is_empty());
        let phone = hello_frame(None, None, false);
        assert_eq!(phone["build"], "local");
        assert_eq!(phone["commit"], "unknown");
        assert!(!phone["windowKinds"].as_array().unwrap().iter().any(|k| k == "work"));
        assert_eq!(phone["notifyKinds"].as_array().unwrap().len(), 5);
        // Whatever CI stamps in, only a short safe name goes up (the gate refuses anything else).
        assert_eq!(hello_frame(Some("<b>"), Some("x y"), true)["build"], "local");
    }
}

#[cfg(test)]
mod admin_tests {
    use super::{is_rail_url, is_tailnet_url};

    #[test]
    fn rail_urls() {
        assert!(is_rail_url("https://jarvis-brain.tail1.ts.net/jarvis-errors/panel"));
        assert!(is_rail_url("http://100.64.0.1:8080/jarvis-sightglass/"));
        assert!(!is_rail_url("javascript:alert(1)"));
        assert!(!is_rail_url("file:///etc/passwd"));
        assert!(!is_rail_url("https://a.ts.net/x y"));
        assert!(!is_rail_url("https://a.ts.net/\"><b>"));
        assert!(!is_rail_url(&format!("https://a.ts.net/{}", "a".repeat(600))));
    }

    #[test]
    fn tailnet_urls() {
        assert!(is_tailnet_url("https://jarvis-brain.tail60283a.ts.net/?token=abc"));
        assert!(is_tailnet_url("https://jarvis-brain.tail60283a.ts.net:8443/"));
        assert!(is_tailnet_url("https://JARVIS-BRAIN.tail1.TS.NET"));
        assert!(!is_tailnet_url("http://jarvis-brain.tail60283a.ts.net/"));
        assert!(!is_tailnet_url("https://evil.example.com/?x=.ts.net"));
        assert!(!is_tailnet_url("https://jarvis-brain.ts.net.evil.com/"));
        assert!(!is_tailnet_url("https://a.ts.net@evil.com/"));
        assert!(!is_tailnet_url("https://.ts.net/"));
        assert!(!is_tailnet_url("https://127.0.0.1:3080/?token=x"));
    }
}
