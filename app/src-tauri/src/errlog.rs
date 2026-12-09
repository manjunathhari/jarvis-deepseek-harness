//! Errors this device keeps until the brain has them (docs/errors.md).
//!
//! Every error is one JSON line in `errors-queue.jsonl` in the app's log folder, written at
//! once (a crash may follow). When the link is up the queue goes to the brain in
//! `errors.report` frames of up to 20; the brain answers `errors.ack` with the ids it kept,
//! and only then are they removed here. So nothing is lost to a crash, a closed app, a lost
//! network or airplane mode: the queue waits on disk and is sent at the next link.
//!
//! What goes in: Rust panics (a hook, chained before the default one), errors on the orb's or
//! phone's page (`report_error`), a refused link, a link that was down for a while, each time
//! this app gave up on a live link and why (`link.gave_up.*`, info), and the phone moving
//! between Wi-Fi and mobile data (`net.switch`, info).
//! The queue is capped (oldest go first, and the brain is told how many).

use std::collections::HashSet;
use std::fs::OpenOptions;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};
use tauri::AppHandle;

/// Entries in one frame (the gate's and relay's limit).
pub const BATCH: usize = 20;
/// Entries kept while the brain is out of reach; past this the oldest go.
pub const MAX_QUEUED: usize = 500;
const MAX_MESSAGE: usize = 400;
const MAX_DETAIL: usize = 1_000;
const SEVERITIES: &[&str] = &["debug", "info", "warn", "error", "fatal"];
/// A batch not answered in this long is sent again (the brain keeps each id once).
const RESEND_MS: u64 = 30_000;
/// A link down for longer than this is itself kept, as information, when it comes back.
const OFFLINE_NOTE_MS: u64 = 120_000;

static QUEUE: OnceLock<PathBuf> = OnceLock::new();
static LOCK: Mutex<()> = Mutex::new(());
/// The ids sent and not yet answered, and when.
static IN_FLIGHT: Mutex<Option<(Vec<String>, u64)>> = Mutex::new(None);
/// When the link went down (none while it is up).
static OFFLINE_SINCE: Mutex<Option<u64>> = Mutex::new(None);
/// When the link came up (none while it is down).
static UP_SINCE: Mutex<Option<u64>> = Mutex::new(None);
/// The network the phone is on (wifi, mobile, ethernet, other), as its service last said.
static NETWORK: Mutex<Option<String>> = Mutex::new(None);
/// Page reports in the last minute, so a page stuck in a loop cannot fill the queue.
static PAGE_REPORTS: Mutex<(u64, u32)> = Mutex::new((0, 0));

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn cut(text: &str, max: usize) -> String {
    let clean: String = text.chars().map(|c| if c.is_control() && c != '\n' { ' ' } else { c }).collect();
    let trimmed = clean.trim();
    if trimmed.chars().count() <= max {
        trimmed.to_string()
    } else {
        let mut out: String = trimmed.chars().take(max - 1).collect();
        out.push('…');
        out
    }
}

fn valid_kind(kind: &str) -> bool {
    !kind.is_empty() && kind.len() <= 64 && kind.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

/// One queue line, as the gate accepts it. None when the message is empty.
pub fn entry(severity: &str, kind: &str, message: &str, detail: Option<&str>, at: u64) -> Option<Value> {
    let message = cut(message, MAX_MESSAGE);
    if message.is_empty() {
        return None;
    }
    let severity = if SEVERITIES.contains(&severity) { severity } else { "error" };
    let kind = if valid_kind(kind) { kind } else { "other" };
    let mut e = json!({
        "id": format!("e-{}", uuid::Uuid::new_v4()),
        "at": at.max(1),
        "severity": severity,
        "kind": kind,
        "message": message,
        "version": env!("CARGO_PKG_VERSION"),
    });
    if let Some(d) = detail.map(|d| cut(d, MAX_DETAIL)).filter(|d| !d.is_empty()) {
        e["detail"] = Value::String(d);
    }
    Some(e)
}

fn append_to(path: &Path, line: &str) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
        let _ = file.sync_data();
    }
}

/// The queue's entries, oldest first (unreadable lines are skipped).
pub fn read_queue(path: &Path) -> Vec<Value> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|v| v["id"].is_string())
        .collect()
}

fn write_queue(path: &Path, entries: &[Value]) {
    let text: String = entries.iter().map(|e| format!("{e}\n")).collect();
    let tmp = path.with_extension("jsonl.tmp");
    if std::fs::write(&tmp, text).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// Keep at most `max` entries: the oldest go, and one note says how many.
pub fn cap(entries: Vec<Value>, max: usize, at: u64) -> Vec<Value> {
    if entries.len() <= max {
        return entries;
    }
    let dropped = entries.len() - (max - 1);
    let mut kept: Vec<Value> = entries.into_iter().skip(dropped).collect();
    if let Some(note) = entry("warn", "errors.dropped", &format!("{dropped} older error reports were dropped while the brain was out of reach"), None, at) {
        kept.insert(0, note);
    }
    kept
}

/// Remove the entries the brain kept.
pub fn without(entries: Vec<Value>, ids: &HashSet<String>) -> Vec<Value> {
    entries.into_iter().filter(|e| !e["id"].as_str().is_some_and(|id| ids.contains(id))).collect()
}

/// Where the queue lives, and the panic hook. Call once at start.
pub fn init(path: PathBuf) {
    let _ = QUEUE.set(path);
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info.payload();
        let message = payload.downcast_ref::<&str>().map(|s| s.to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic without a message".into());
        let place = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        let thread = std::thread::current().name().unwrap_or("unnamed").to_string();
        if let (Some(path), Some(e)) = (QUEUE.get(), entry("fatal", "panic", &message, Some(&format!("at {place}, thread {thread}")), now_ms())) {
            // Never wait in a panic: if the lock is busy or poisoned, append anyway.
            let _guard = LOCK.try_lock();
            append_to(path, &e.to_string());
        }
        previous(info);
    }));
}

/// Keep one error; send it now if the link is up.
pub fn record(app: &AppHandle, severity: &str, kind: &str, message: &str, detail: Option<&str>) {
    let Some(path) = QUEUE.get() else { return };
    let Some(e) = entry(severity, kind, message, detail, now_ms()) else { return };
    {
        let _guard = LOCK.lock().unwrap_or_else(|p| p.into_inner());
        append_to(path, &e.to_string());
        let entries = read_queue(path);
        if entries.len() > MAX_QUEUED {
            write_queue(path, &cap(entries, MAX_QUEUED, now_ms()));
        }
    }
    flush(app);
}

/// Send the oldest batch, unless one is waiting for its answer.
pub fn flush(app: &AppHandle) {
    let Some(path) = QUEUE.get() else { return };
    let mut in_flight = IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner());
    if in_flight.as_ref().is_some_and(|(_, sent)| now_ms().saturating_sub(*sent) < RESEND_MS) {
        return;
    }
    let batch: Vec<Value> = {
        let _guard = LOCK.lock().unwrap_or_else(|p| p.into_inner());
        read_queue(path).into_iter().take(BATCH).collect()
    };
    if batch.is_empty() {
        *in_flight = None;
        return;
    }
    let ids: Vec<String> = batch.iter().filter_map(|e| e["id"].as_str().map(str::to_string)).collect();
    if crate::send_frame(app, json!({ "v": 1, "type": "errors.report", "entries": batch })) {
        *in_flight = Some((ids, now_ms()));
    }
}

/// The brain kept these: forget them, then send the next batch.
pub fn on_ack(app: &AppHandle, frame: &Value) {
    let Some(path) = QUEUE.get() else { return };
    let ids: HashSet<String> = frame["ids"].as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_string)).collect();
    {
        let _guard = LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let entries = read_queue(path);
        let before = entries.len();
        let left = without(entries, &ids);
        if left.len() != before {
            write_queue(path, &left);
        }
    }
    *IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner()) = None;
    flush(app);
}

/// The link is up (the brain said ready): note a long outage, then send what waited.
pub fn link_up(app: &AppHandle) {
    *IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner()) = None;
    *UP_SINCE.lock().unwrap_or_else(|p| p.into_inner()) = Some(now_ms());
    let since = OFFLINE_SINCE.lock().unwrap_or_else(|p| p.into_inner()).take();
    if let Some(since) = since {
        let gone = now_ms().saturating_sub(since);
        if gone >= OFFLINE_NOTE_MS {
            let minutes = (gone + 30_000) / 60_000;
            record(app, "info", "link.offline", &format!("the link to the brain was down for {minutes} min"), None);
            return; // record flushed
        }
    }
    flush(app);
}

/// The link went down: remember when (the first drop counts, not each retry). `error` is why
/// the session ended, when it ended badly; a live link this app gave up on is kept (info).
pub fn link_down(app: &AppHandle, error: Option<&str>) {
    {
        let mut since = OFFLINE_SINCE.lock().unwrap_or_else(|p| p.into_inner());
        since.get_or_insert_with(now_ms);
    }
    *IN_FLIGHT.lock().unwrap_or_else(|p| p.into_inner()) = None;
    let up = UP_SINCE.lock().unwrap_or_else(|p| p.into_inner()).take();
    if let (Some(up), Some(error)) = (up, error) {
        let network = NETWORK.lock().unwrap_or_else(|p| p.into_inner()).clone();
        let (kind, message) = gave_up(error, now_ms().saturating_sub(up), network.as_deref());
        record(app, "info", kind, &message, None);
    }
}

/// The kind and words for a live link this app ended: no answer for 40 s ("silent"), no answer
/// to the probe after the network changed or the app came back ("probe"), or the socket's own
/// error ("socket").
pub fn gave_up(error: &str, lasted_ms: u64, network: Option<&str>) -> (&'static str, String) {
    let kind = if error.contains("after the network changed") {
        "link.gave_up.probe"
    } else if error.contains("no answer from the server") {
        "link.gave_up.silent"
    } else {
        "link.gave_up.socket"
    };
    let on = network.map(|n| format!(" (on {})", network_words(n))).unwrap_or_default();
    (kind, format!("the app dropped the link after {}: {error}{on}", lasted(lasted_ms)))
}

fn lasted(ms: u64) -> String {
    let s = (ms + 500) / 1000;
    if s < 90 { format!("{s} s") } else if s < 90 * 60 { format!("{} min", (s + 30) / 60) } else { format!("{} h {} min", s / 3600, (s % 3600) / 60) }
}

fn network_words(kind: &str) -> &'static str {
    match kind {
        "wifi" => "Wi-Fi",
        "mobile" => "mobile data",
        "ethernet" => "Ethernet",
        _ => "another network",
    }
}

/// The words for a move between networks, or None when it is not one.
pub fn switch_words(from: Option<&str>, to: &str) -> Option<String> {
    let from = from?;
    if from == to { return None; }
    Some(format!("moved from {} to {}", network_words(from), network_words(to)))
}

/// The phone's service says which network it is on now; a change of kind is kept (info).
#[tauri::command]
pub fn net_changed(app: AppHandle, kind: String) -> Result<(), String> {
    if !["wifi", "mobile", "ethernet", "other"].contains(&kind.as_str()) {
        return Err("kind must be wifi, mobile, ethernet or other".into());
    }
    let previous = NETWORK.lock().unwrap_or_else(|p| p.into_inner()).replace(kind.clone());
    if let Some(words) = switch_words(previous.as_deref(), &kind) {
        record(&app, "info", "net.switch", &words, None);
    }
    Ok(())
}

/// An error on the orb's or phone's own page (window.onerror, an unhandled promise).
/// At most 10 a minute; the page can only file page.* kinds, as warn or error.
#[tauri::command]
pub fn report_error(app: AppHandle, kind: String, message: String, detail: Option<String>, severity: Option<String>) -> Result<(), String> {
    if !kind.starts_with("page.") || !valid_kind(&kind) {
        return Err("kind must be page.something".into());
    }
    let severity = match severity.as_deref() {
        None | Some("error") => "error",
        Some("warn") => "warn",
        _ => return Err("severity must be warn or error".into()),
    };
    {
        let mut window = PAGE_REPORTS.lock().unwrap_or_else(|p| p.into_inner());
        let minute = now_ms() / 60_000;
        if window.0 != minute {
            *window = (minute, 0);
        }
        if window.1 >= 10 {
            return Ok(());
        }
        window.1 += 1;
    }
    record(&app, severity, &kind, &message, detail.as_deref());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dropped_link_says_why_and_on_which_network() {
        let (kind, msg) = gave_up("no answer from the server for 40012 ms", 140_000, Some("mobile"));
        assert_eq!(kind, "link.gave_up.silent");
        assert_eq!(msg, "the app dropped the link after 2 min: no answer from the server for 40012 ms (on mobile data)");
        assert_eq!(gave_up("no answer 5 s after the network changed or the app came back", 3_000, None).0, "link.gave_up.probe");
        let (kind, msg) = gave_up("WebSocket protocol error: Connection reset", 7_300_000, Some("wifi"));
        assert_eq!(kind, "link.gave_up.socket");
        assert!(msg.contains("after 2 h 1 min") && msg.ends_with("(on Wi-Fi)"), "{msg}");
        assert!(entry("info", kind, &msg, None, 1).is_some());
    }

    #[test]
    fn only_a_change_of_network_is_a_switch() {
        assert_eq!(switch_words(Some("wifi"), "mobile").as_deref(), Some("moved from Wi-Fi to mobile data"));
        assert_eq!(switch_words(Some("wifi"), "wifi"), None);
        assert_eq!(switch_words(None, "wifi"), None);
        assert!(valid_kind("net.switch") && valid_kind("link.gave_up.probe"));
    }

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("errlog-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("errors-queue.jsonl")
    }

    #[test]
    fn entries_fit_the_gate() {
        let e = entry("fatal", "panic", &"x".repeat(900), Some(&"d".repeat(5000)), 7).unwrap();
        assert_eq!(e["message"].as_str().unwrap().chars().count(), MAX_MESSAGE);
        assert_eq!(e["detail"].as_str().unwrap().chars().count(), MAX_DETAIL);
        assert_eq!(e["severity"], "fatal");
        assert!(e["id"].as_str().unwrap().starts_with("e-"));
        assert_eq!(entry("loud", "Not A Kind", "m", None, 1).unwrap()["kind"], "other");
        assert_eq!(entry("loud", "x", "m", None, 1).unwrap()["severity"], "error");
        assert!(entry("error", "x", "  \u{0}  ", None, 1).is_none());
    }

    #[test]
    fn the_queue_survives_on_disk_until_acknowledged() {
        let path = tmp("ack");
        let a = entry("error", "page.error", "one", None, 1).unwrap();
        let b = entry("error", "page.error", "two", None, 2).unwrap();
        append_to(&path, &a.to_string());
        append_to(&path, &b.to_string());
        // A torn last line (a crash mid-write) is skipped, not fatal.
        append_to(&path, "{\"id\":\"e-torn\",");
        let queued = read_queue(&path);
        assert_eq!(queued.len(), 2);
        let acked: HashSet<String> = [a["id"].as_str().unwrap().to_string()].into();
        let left = without(queued, &acked);
        write_queue(&path, &left);
        let again = read_queue(&path);
        assert_eq!(again.len(), 1);
        assert_eq!(again[0]["message"], "two");
    }

    #[test]
    fn a_full_queue_drops_the_oldest_and_says_so() {
        let many: Vec<Value> = (0..600).map(|i| entry("error", "x", &format!("n{i}"), None, i + 1).unwrap()).collect();
        let kept = cap(many, MAX_QUEUED, 9);
        assert_eq!(kept.len(), MAX_QUEUED);
        assert_eq!(kept[0]["kind"], "errors.dropped");
        assert!(kept[0]["message"].as_str().unwrap().starts_with("101 older"));
        assert_eq!(kept.last().unwrap()["message"], "n599");
        assert_eq!(kept[1]["message"], "n101");
    }

    #[test]
    fn a_panic_is_queued_with_where_it_happened() {
        let path = tmp("panic");
        init(path.clone());
        let r = std::panic::catch_unwind(|| {
            let v: Vec<u8> = Vec::new();
            #[allow(clippy::useless_vec)]
            let _ = v[3];
        });
        assert!(r.is_err());
        let queued = read_queue(QUEUE.get().unwrap());
        let p = queued.iter().find(|e| e["kind"] == "panic").expect("panic kept");
        assert_eq!(p["severity"], "fatal");
        assert!(p["message"].as_str().unwrap().contains("index out of bounds"));
        assert!(p["detail"].as_str().unwrap().contains("errlog.rs"));
    }
}
