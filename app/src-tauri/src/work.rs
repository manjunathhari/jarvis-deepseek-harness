//! The Work window (docs/work-window.md): the user's work as one brain, plus side panels.
//! The brain opens it with its data (`work`) and changes what it shows with `work.cmd`
//! (Dan's work_view). The window only shows: it calls no command that changes anything.
//!
//! The data is checked by the gate, again here (size, known sections, depth), and the page
//! draws every string as text, never as markup.

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::AppHandle;

use crate::{shared, valid_window_id};

/// The gate passes server frames up to 2 MB; the relay keeps the Work data under 1.6 MB.
const MAX_WORK_BYTES: usize = 2_000_000;
const WORK_KEYS: &[&str] = &["view", "zone", "today", "brain", "status", "next", "waiting", "routines", "activity", "jobs"];
const VIEWS: &[&str] = &["rings", "circle", "areas", "links", "timeline", "orbit"];
const VIEW_KEYS: &[&str] = &["view", "area", "kind", "search", "focus", "names", "motion"];

#[derive(Clone, Serialize, Default)]
pub(crate) struct Work {
    pub data: Map<String, Value>,
    /// Dan's last work_view while the page was loading or after it (the page applies it).
    pub cmd: Option<Value>,
}

fn depth_ok(v: &Value, depth: usize) -> bool {
    if depth > 6 {
        return false;
    }
    match v {
        Value::Array(a) => a.iter().all(|x| depth_ok(x, depth + 1)),
        Value::Object(m) => m.iter().all(|(k, x)| k.len() <= 40 && k.chars().all(|c| c.is_ascii_alphanumeric()) && depth_ok(x, depth + 1)),
        _ => true,
    }
}

/// A view: a known name and short filters.
pub(crate) fn view_ok(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    o.keys().all(|k| VIEW_KEYS.contains(&k.as_str()))
        && o.get("view").and_then(Value::as_str).is_some_and(|x| VIEWS.contains(&x))
        && ["area", "kind", "search", "focus"].iter().all(|k| o.get(*k).is_none_or(|x| x.as_str().is_some_and(|s| s.chars().count() <= 300)))
        && ["names", "motion"].iter().all(|k| o.get(*k).is_none_or(Value::is_boolean))
}

/// The known sections of a `work` object, checked; anything else refuses the whole frame.
fn checked(work: &Value) -> Result<Map<String, Value>, String> {
    let obj = work.as_object().ok_or("work must be an object")?;
    if work.to_string().len() > MAX_WORK_BYTES {
        return Err("the work data is too large".into());
    }
    if let Some(k) = obj.keys().find(|k| !WORK_KEYS.contains(&k.as_str())) {
        return Err(format!("unknown work field {}", k.chars().take(40).collect::<String>()));
    }
    if obj.get("view").is_some_and(|v| !view_ok(v)) {
        return Err("the work view is not valid".into());
    }
    if !depth_ok(work, 0) {
        return Err("the work data is nested too deeply or has odd field names".into());
    }
    Ok(obj.clone())
}

impl Work {
    pub fn from_open(frame: &Value) -> Result<Self, String> {
        let work = frame.get("work").ok_or("a Work window needs its data")?;
        Ok(Self { data: checked(work)?, cmd: None })
    }

    /// A fresh snapshot replaces the sections it carries.
    pub fn apply_update(&mut self, frame: &Value) -> Result<(), String> {
        let Some(work) = frame.get("work") else { return Ok(()) };
        for (k, v) in checked(work)? {
            self.data.insert(k, v);
        }
        if self.data.contains_key("view") {
            self.cmd = None;
        }
        Ok(())
    }
}

/// Dan's work_view: kept with the window (a page still loading reads it) and sent to the page.
pub(crate) fn handle_cmd(app: &AppHandle, frame: &Value) {
    let Some(window_id) = frame.get("windowId").and_then(Value::as_str).filter(|id| valid_window_id(id)) else { return };
    if frame.get("action").and_then(Value::as_str) != Some("view") {
        return;
    }
    let Some(view) = frame.get("view").filter(|v| view_ok(v)) else { return };
    let cmd = json!({ "view": view, "fit": frame.get("fit").and_then(Value::as_bool).unwrap_or(false) });
    {
        let state = shared(app);
        let mut windows = state.windows.lock().unwrap();
        let Some(work) = windows.get_mut(window_id).and_then(|w| w.work.as_mut()) else { return };
        work.data.insert("view".into(), view.clone());
        work.cmd = Some(cmd.clone());
    }
    #[cfg(desktop)]
    {
        use tauri::Emitter;
        let _ = app.emit_to(window_id, "work-cmd", cmd);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_the_data() {
        let ok = json!({ "work": { "view": { "view": "rings", "names": false }, "brain": { "nodes": [{ "id": "root" }], "links": [] }, "today": "2026-12-08" } });
        let mut w = Work::from_open(&ok).unwrap();
        assert_eq!(w.data["today"], "2026-12-08");
        assert!(Work::from_open(&json!({})).is_err());
        assert!(Work::from_open(&json!({ "work": { "script": "x" } })).is_err());
        assert!(Work::from_open(&json!({ "work": { "view": { "view": "spiral" } } })).is_err());
        assert!(Work::from_open(&json!({ "work": { "brain": { "a": { "b": { "c": { "d": { "e": { "f": { "g": 1 } } } } } } } } })).is_err());
        assert!(Work::from_open(&json!({ "work": { "brain": { "bad key": 1 } } })).is_err());
        w.apply_update(&json!({ "work": { "today": "2026-12-09" } })).unwrap();
        assert_eq!(w.data["today"], "2026-12-09");
        assert!(w.data.contains_key("brain"), "an update keeps the sections it does not carry");
        assert!(w.apply_update(&json!({ "work": { "nope": 1 } })).is_err());
        w.apply_update(&json!({ "work": { "jobs": { "items": [{ "id": "j1", "steps": ["a"], "stepState": ["r"] }], "asOf": 1 } } })).unwrap();
        assert_eq!(w.data["jobs"]["items"][0]["id"], "j1");
        assert!(w.data.contains_key("brain"), "a jobs update keeps the brain");
        assert_eq!(w.data["today"], "2026-12-09");
        let big = "x".repeat(MAX_WORK_BYTES);
        assert!(Work::from_open(&json!({ "work": { "zone": big } })).is_err());
    }

    #[test]
    fn views() {
        assert!(view_ok(&json!({ "view": "rings", "area": "clinic", "kind": "file", "search": "reg", "focus": "clinic:4", "names": true, "motion": false })));
        assert!(!view_ok(&json!({ "view": "rings", "names": "yes" })));
        assert!(!view_ok(&json!({ "view": "rings", "js": 1 })));
        assert!(!view_ok(&json!({ "area": "x" })));
    }
}
