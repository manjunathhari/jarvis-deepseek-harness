//! Dan's folder on this PC, or in the phone app's private storage: the glue between the link to the brain, the orb
//! and the `dan-files` crate, which holds every rule (path guard, approvals,
//! limits, Recycle Bin, audit log). See docs/pc-folder.md.
//!
//! - `fs.command` frames from the brain run here, off the main thread, and are
//!   answered with `fs.result`.
//! - An `approval.request` that carries a file `action` is remembered, and the
//!   orb's card shows what the PC itself read from that action. Only a yes
//!   clicked on this orb lets that exact change run, once.
//! - The folder and the pause switch are kept in `files.json` in the app's
//!   config folder; Settings and the orb's right-click menu change them.
//! - On the phone the folder is fixed: `Dan` in the app's private data folder
//!   (no storage permission, none of the phone's own files), deletes go to
//!   `dan-bin` beside it, and audit lines are marked "phone".

use std::path::{Path, PathBuf};
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::Duration;

use dan_files::{Files, Options};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{log_line, send_frame};

/// Results must fit in one frame through the gate (64 KB).
const MAX_RESULT_FRAME: usize = 60 * 1024;

#[derive(Clone, Serialize, Deserialize, Default)]
struct Saved {
    /// The Dan folder; empty means the default, %USERPROFILE%\Dan.
    #[serde(default)]
    root: String,
    #[serde(default)]
    paused: bool,
    /// Keep this folder the same as the other device's (the PC's and the phone's). Off until the user turns it on.
    #[serde(default)]
    sync: bool,
}

/// The window that shows Settings and cards: the orb on the PC, the page on the phone.
const PAGE: &str = "orb";

/// A save the user asked for from an artifact panel, waiting for their yes on the orb.
#[cfg_attr(mobile, allow(dead_code))] // only the PC's artifact panels save locally
struct LocalSave {
    approval_id: String,
    window_id: String,
    path: String,
    content: String,
}

#[derive(Default)]
#[cfg_attr(mobile, allow(dead_code))] // artifact saves and the server card are PC only
pub struct FilesState {
    files: Mutex<Option<Files>>,
    local: Mutex<Option<LocalSave>>,
    /// The approval card from the server showing on the orb now, if any.
    server_card: Mutex<Option<String>>,
    saved: Mutex<Saved>,
    path: Mutex<PathBuf>,
    home: Mutex<Option<PathBuf>>,
}

fn state(app: &AppHandle) -> State<'_, FilesState> {
    app.state::<FilesState>()
}

fn default_root(home: Option<&Path>) -> PathBuf {
    home.map(|h| h.join("Dan")).unwrap_or_else(|| PathBuf::from("Dan"))
}

fn chosen_root(saved: &Saved, home: Option<&Path>) -> PathBuf {
    if cfg!(mobile) || saved.root.trim().is_empty() {
        default_root(home)
    } else {
        PathBuf::from(saved.root.trim())
    }
}

/// At start: read files.json and open (create) the folder.
pub fn load(app: &AppHandle, path: PathBuf) {
    let saved: Saved = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    // `home` is where the folder goes by default (and, on the PC, the user folder it must not be).
    #[cfg(desktop)]
    let (home, guard_home, options) = {
        let home = app.path().home_dir().ok();
        (home.clone(), home, Options { sync_state: path.parent().map(|d| d.join("sync-base.json")), ..Options::default() })
    };
    // The phone: the app's own private storage, with the bin beside the folder.
    #[cfg(mobile)]
    let (home, guard_home, options) = {
        let data = app.path().app_data_dir().ok();
        let bin = data.as_ref().map(|d| d.join("dan-bin"));
        let sync_state = path.parent().map(|d| d.join("sync-base.json"));
        (data, None::<PathBuf>, Options { device: "phone", bin, sync_state })
    };
    let mut files = Files::with_options(&chosen_root(&saved, home.as_deref()), guard_home.as_deref(), saved.paused, options);
    files.set_sync(saved.sync);
    if let Err(e) = files.root() {
        log_line(app, &format!("Dan folder unavailable: {e}"));
    }
    let st = state(app);
    *st.files.lock().unwrap() = Some(files);
    *st.saved.lock().unwrap() = saved;
    *st.path.lock().unwrap() = path;
    *st.home.lock().unwrap() = home;
}

fn save(app: &AppHandle) {
    let st = state(app);
    let path = st.path.lock().unwrap().clone();
    let saved = st.saved.lock().unwrap().clone();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(text) = serde_json::to_string_pretty(&saved) {
        let _ = std::fs::write(path, text);
    }
}

#[cfg_attr(mobile, allow(dead_code))] // the orb menu's switch; the phone uses Settings
pub fn paused(app: &AppHandle) -> bool {
    state(app).files.lock().unwrap().as_ref().is_some_and(Files::paused)
}

pub fn set_paused(app: &AppHandle, paused: bool) {
    let st = state(app);
    if let Some(files) = st.files.lock().unwrap().as_mut() {
        files.set_paused(paused);
    }
    st.saved.lock().unwrap().paused = paused;
    save(app);
    log_line(app, if paused { "Dan's file access paused" } else { "Dan's file access resumed" });
    let _ = app.emit_to(PAGE, "files-changed", status(app));
}

fn status(app: &AppHandle) -> Value {
    let st = state(app);
    let home = st.home.lock().unwrap().clone();
    let saved = st.saved.lock().unwrap().clone();
    let files = st.files.lock().unwrap();
    let (root, error) = match files.as_ref().map(Files::root) {
        Some(Ok(root)) => (root.chosen.display().to_string(), None),
        Some(Err(e)) => (chosen_root(&saved, home.as_deref()).display().to_string(), Some(e.clone())),
        None => (chosen_root(&saved, home.as_deref()).display().to_string(), Some("not loaded".to_string())),
    };
    json!({
        "root": root, "paused": saved.paused, "sync": saved.sync, "error": error, "default": default_root(home.as_deref()).display().to_string(),
        "device": if cfg!(mobile) { "phone" } else { "pc" },
    })
}

/// The Dan folder as the user chose it, for Dan's hands on the PC: a name he sets in a Save As
/// or Open box lands there (docs/pc-control.md). None while it is not available or paused.
pub fn dan_root(app: &AppHandle) -> Option<String> {
    let st = state(app);
    if st.saved.lock().unwrap().paused {
        return None;
    }
    let files = st.files.lock().unwrap();
    files.as_ref()?.root().ok().map(|r| r.chosen.display().to_string())
}

/// An approval card for a file action: remember the action, and put the PC's own
/// description of it on the card. Other cards pass through unchanged.
pub fn on_approval_request(app: &AppHandle, frame: &mut Value) {
    let (Some(id), Some(action)) = (frame["approvalId"].as_str().map(str::to_string), frame.get("action").cloned()) else {
        return;
    };
    let card = state(app).files.lock().unwrap().as_mut().and_then(|f| f.approval_shown(&id, &action));
    if let Some(obj) = frame.as_object_mut() {
        // The page needs only the PC's summary, never the whole content.
        obj.remove("action");
        if let Some(card) = card {
            obj.insert("card".into(), json!(card));
        }
    }
}

#[cfg(desktop)]
/// The server's card on the orb: shown (Some) or closed (None).
pub fn server_card(app: &AppHandle, approval_id: Option<&str>) {
    let st = state(app);
    let mut card = st.server_card.lock().unwrap();
    match approval_id {
        Some(id) => *card = Some(id.to_string()),
        None => *card = None,
    }
}

// ── saving an artifact in Dan's folder (asked on the panel, approved on the orb) ──

#[cfg(desktop)]
const LOCAL_PREFIX: &str = "local-";
#[cfg(desktop)]
const LOCAL_TTL: Duration = Duration::from_secs(60);

#[cfg(desktop)]
pub fn is_local_approval(approval_id: &str) -> bool {
    approval_id.starts_with(LOCAL_PREFIX)
}

#[cfg(desktop)]
fn tell_panel(app: &AppHandle, window_id: &str, ok: bool, message: &str) {
    let _ = app.emit_to(window_id, "artifact-saved", json!({ "ok": ok, "message": message }));
}

#[cfg(desktop)]
/// Show a card on the orb for writing `content` to `path` in Dan's folder. The yes goes
/// through the same rules as Dan's own writes (dan-files: path guard, the exact
/// content's hash, single use, audit log); the card is the PC's own, never the server's.
pub fn ask_local_save(app: &AppHandle, window_id: &str, path: &str, content: String, what: &str) -> Result<(), String> {
    let st = state(app);
    if st.server_card.lock().unwrap().is_some() {
        return Err("Dan is waiting for an answer on the orb. Answer that first.".into());
    }
    let approval_id = format!("{LOCAL_PREFIX}{}", uuid::Uuid::new_v4());
    let action = json!({ "op": "write", "path": path, "content": content });
    let card = {
        let mut files = st.files.lock().unwrap();
        let files = files.as_mut().ok_or("The Dan folder is not ready.")?;
        if files.paused() {
            return Err("Dan's file access is paused (orb menu).".into());
        }
        files.root().map_err(|e| format!("The Dan folder is not available: {e}"))?;
        files.approval_shown(&approval_id, &action).ok_or("That can't be saved in Dan's folder.")?
    };
    if let Some(old) = st.local.lock().unwrap().replace(LocalSave {
        approval_id: approval_id.clone(),
        window_id: window_id.to_string(),
        path: path.to_string(),
        content,
    }) {
        tell_panel(app, &old.window_id, false, "Not saved: another save was asked for.");
    }
    crate::orb::show(app);
    let expires = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0) + LOCAL_TTL.as_millis() as u64;
    let _ = app.emit_to(crate::orb::LABEL, "jarvis-frame", json!({
        "v": 1, "type": "approval.request", "approvalId": approval_id, "toolName": "save_artifact",
        "reason": format!("Save {what} in your Dan folder?"), "expiresAt": expires, "card": card,
    }));
    // Unanswered: withdrawn, like the server's cards.
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(LOCAL_TTL).await;
        on_local_answer(&app2, &approval_id, false);
    });
    Ok(())
}

#[cfg(desktop)]
/// The user's answer on the orb to a card from `ask_local_save` (or its time running out).
pub fn on_local_answer(app: &AppHandle, approval_id: &str, yes: bool) {
    let st = state(app);
    let pending = {
        let mut local = st.local.lock().unwrap();
        if local.as_ref().is_some_and(|l| l.approval_id == approval_id) { local.take() } else { None }
    };
    let Some(save) = pending else { return };
    let _ = app.emit_to(crate::orb::LABEL, "jarvis-frame", json!({
        "v": 1, "type": "approval.closed", "approvalId": approval_id, "outcome": if yes { "allowed-once" } else { "rejected" },
    }));
    if let Some(files) = st.files.lock().unwrap().as_mut() {
        files.approval_answered(approval_id, yes);
    }
    if !yes {
        tell_panel(app, &save.window_id, false, "Not saved.");
        return;
    }
    let app = app.clone();
    let id = approval_id.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let args = json!({ "path": save.path, "content": save.content });
        let job = match state(&app).files.lock().unwrap().as_mut() {
            Some(files) => files.begin("write", &args, Some(&id)),
            None => Err("the Dan folder is not ready".into()),
        };
        match job.and_then(|job| job.run()) {
            Ok(_) => {
                log_line(&app, &format!("artifact saved in the Dan folder: {}", save.path));
                tell_panel(&app, &save.window_id, true, &format!("Saved in your Dan folder: {}", save.path.replace('/', "\\")));
            }
            Err(e) => tell_panel(&app, &save.window_id, false, &format!("Not saved: {e}")),
        }
    });
}

pub fn on_approval_answer(app: &AppHandle, approval_id: &str, yes: bool) {
    if let Some(files) = state(app).files.lock().unwrap().as_mut() {
        files.approval_answered(approval_id, yes);
    }
}

/// Run one `fs.command` and answer with `fs.result`.
pub fn on_command(app: &AppHandle, frame: Value) {
    let Some(request_id) = frame["requestId"].as_str().filter(|id| !id.is_empty() && id.len() <= 128).map(str::to_string) else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let op = frame["op"].as_str().unwrap_or_default();
        let args = frame.get("args").cloned().unwrap_or_else(|| json!({}));
        let approval_id = frame["approvalId"].as_str();
        // Set when one of Dan's helpers sent it: the audit log names the helper.
        let actor = frame["actor"].as_str();
        // Check under the lock (switch, folder, approval); do the file work outside it.
        let job = match state(&app).files.lock().unwrap().as_mut() {
            Some(files) => files.begin_as(op, &args, approval_id, actor),
            None => Err("the Dan folder is not ready".into()),
        };
        let result = job.and_then(|job| job.run());
        let mut reply = match result {
            Ok(data) => json!({ "v": 1, "type": "fs.result", "requestId": request_id, "ok": true, "data": data }),
            Err(error) => json!({ "v": 1, "type": "fs.result", "requestId": request_id, "ok": false, "error": error.chars().take(500).collect::<String>() }),
        };
        if reply.to_string().len() > MAX_RESULT_FRAME {
            reply = json!({ "v": 1, "type": "fs.result", "requestId": request_id, "ok": false, "error": "the result is too large; ask for less (a smaller folder, depth or max_chars)" });
        }
        send_frame(&app, reply);
    });
}

// ── commands the orb may call ─────────────────────────────────────────────

#[tauri::command]
pub fn files_settings(app: AppHandle) -> Value {
    status(&app)
}

/// Change the folder (empty = the default), the pause switch, or sync with the other device.
/// Only the user can call this (Settings); Dan has no tool for it.
#[tauri::command]
pub fn files_set(app: AppHandle, root: Option<String>, paused: Option<bool>, sync: Option<bool>) -> Result<Value, String> {
    if let Some(root) = root {
        if cfg!(mobile) {
            return Err("On the phone, Dan's folder is always the app's own private folder.".into());
        }
        let root = root.trim().to_string();
        if root.len() > 1_024 {
            return Err("That path is too long.".into());
        }
        let st = state(&app);
        let home = st.home.lock().unwrap().clone();
        let mut saved = st.saved.lock().unwrap().clone();
        saved.root = root;
        let chosen = chosen_root(&saved, home.as_deref());
        if let Some(files) = st.files.lock().unwrap().as_mut() {
            files.set_root(&chosen, home.as_deref())?;
        }
        *st.saved.lock().unwrap() = saved;
        save(&app);
        log_line(&app, &format!("Dan folder set to {}", chosen.display()));
    }
    if let Some(paused) = paused {
        set_paused(&app, paused);
    }
    if let Some(on) = sync {
        let st = state(&app);
        if let Some(files) = st.files.lock().unwrap().as_mut() {
            files.set_sync(on);
        }
        st.saved.lock().unwrap().sync = on;
        save(&app);
        log_line(&app, if on { "sync with the other device switched on" } else { "sync switched off" });
        let _ = app.emit_to(PAGE, "files-changed", status(&app));
    }
    Ok(status(&app))
}
