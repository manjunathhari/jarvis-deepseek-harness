//! Dan's folder on this PC: the glue between the link to the brain, the orb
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

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use dan_files::Files;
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
}

#[derive(Default)]
pub struct FilesState {
    files: Mutex<Option<Files>>,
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
    if saved.root.trim().is_empty() {
        default_root(home)
    } else {
        PathBuf::from(saved.root.trim())
    }
}

/// At start: read files.json and open (create) the folder.
pub fn load(app: &AppHandle, path: PathBuf) {
    let home = app.path().home_dir().ok();
    let saved: Saved = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let files = Files::new(&chosen_root(&saved, home.as_deref()), home.as_deref(), saved.paused);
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
    let _ = app.emit_to(crate::orb::LABEL, "files-changed", status(app));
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
    json!({ "root": root, "paused": saved.paused, "error": error, "default": default_root(home.as_deref()).display().to_string() })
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
        // Check under the lock (switch, folder, approval); do the file work outside it.
        let job = match state(&app).files.lock().unwrap().as_mut() {
            Some(files) => files.begin(op, &args, approval_id),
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

/// Change the folder (empty = the default) or the pause switch.
#[tauri::command]
pub fn files_set(app: AppHandle, root: Option<String>, paused: Option<bool>) -> Result<Value, String> {
    if let Some(root) = root {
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
    Ok(status(&app))
}
