//! Dan's hands on the PC (docs/pc-control.md): the PC-side wall around
//! agent-desktop, written so it is tested anywhere (no Windows needed).
//!
//! The app runs agent-desktop (vercel-labs, Apache-2.0, pinned 1.4.1, checked
//! by SHA-256) as `agent-desktop mcp` over stdio. Nothing listens on the
//! network. The server sends one `pc.call` frame per step over the link the
//! app already has; [`Guard::check`] decides whether it may run, and
//! [`Guard::answer`] trims what goes back (`pc.result`).
//!
//! The wall, whatever the server asks:
//! - only the tools in [`TOOLS`], each with only its listed arguments: never
//!   `--headed` input, `force`, launch arguments, clipboard, screenshots,
//!   notifications, sandboxes, sessions or traces;
//! - never inside [`HIDDEN_PROCESSES`] (Dan's own app, shells, system tools,
//!   File Explorer, browsers, password managers): their windows are dropped
//!   from every list, and snapshots, launches and closes of them are refused;
//! - a window id must come from a window list this guard returned, and a ref
//!   from a snapshot this guard returned, so nothing can reach an element it
//!   was not shown.
//!
//! The server (relay pc-control.ts) holds the rest of the policy: the app
//! allowlist, cards, the session clock and the audit log.

use std::collections::{HashMap, VecDeque};

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

/// The pinned version; the app refuses any other binary.
pub const VERSION: &str = "1.4.1";
/// SHA-256 of `bin/agent-desktop-win32-x64.exe` in the npm package agent-desktop@1.4.1
/// (it matches the `.sha256` file shipped beside it).
pub const EXE_SHA256: &str = "48a53a92809ea506985ae67d3961327474670964899307e0657ca65ae811192c";
/// Where CI fetches it from, and the package's npm integrity (SHA-512).
pub const TARBALL_URL: &str = "https://registry.npmjs.org/agent-desktop/-/agent-desktop-1.4.1.tgz";
pub const TARBALL_SHA512: &str = "LgqsrBxJlaSb7cFoBL1O5zKJLeCCUJ9h7geFGKCAAAlSKINBwvHy41aZGlTLJiKB2D9igg1T3PbbKt/TPa7Yaw==";
/// The file name the installer ships it under (Tauri resource).
pub const EXE_NAME: &str = "agent-desktop.exe";

/// Largest answer sent back (the gate takes 64 KB frames).
pub const MAX_ANSWER: usize = 48 * 1024;
/// Longest text Dan may type in one step.
pub const MAX_TEXT: usize = 2_000;

/// Processes Dan never sees or touches. Same list as the relay's pc-policy.ts. Compared case-insensitively.
pub const HIDDEN_PROCESSES: &[&str] = &[
    "dan.exe", "jarvis.exe", "msedgewebview2.exe", "agent-desktop.exe",
    "cmd.exe", "powershell.exe", "pwsh.exe", "windowsterminal.exe", "openconsole.exe", "conhost.exe", "wsl.exe", "bash.exe",
    "explorer.exe", "regedit.exe", "mmc.exe", "taskmgr.exe", "sechealthui.exe", "systemsettings.exe", "control.exe", "msconfig.exe",
    "useraccountcontrolsettings.exe", "consent.exe", "credentialuibroker.exe", "logonui.exe", "lockapp.exe", "mstsc.exe",
    "searchhost.exe", "startmenuexperiencehost.exe", "shellexperiencehost.exe",
    "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe",
    "1password.exe", "bitwarden.exe", "keepass.exe", "keepassxc.exe", "dashlane.exe", "lastpass.exe",
    "tailscale-ipn.exe", "tailscale.exe",
];

/// The tools the server may call, each with the only arguments it may pass.
/// `app` and `window_id` are checked further in [`Guard::check`].
pub const TOOLS: &[(&str, &[&str])] = &[
    ("desktop_list_windows", &["app", "timeout_ms"]),
    ("desktop_snapshot", &["window_id", "max_depth", "interactive_only", "compact", "timeout_ms"]),
    ("desktop_launch", &["app", "timeout"]),
    ("desktop_close_app", &["app", "window_id"]),
    ("desktop_click", &["ref_id", "timeout_ms"]),
    ("desktop_double_click", &["ref_id", "timeout_ms"]),
    ("desktop_expand", &["ref_id", "timeout_ms"]),
    ("desktop_collapse", &["ref_id", "timeout_ms"]),
    ("desktop_toggle", &["ref_id", "timeout_ms"]),
    ("desktop_check", &["ref_id", "timeout_ms"]),
    ("desktop_uncheck", &["ref_id", "timeout_ms"]),
    ("desktop_set_value", &["ref_id", "value", "timeout_ms"]),
    ("desktop_type", &["ref_id", "text", "timeout_ms"]),
    ("desktop_clear", &["ref_id", "timeout_ms"]),
    ("desktop_scroll", &["ref_id", "direction", "amount", "timeout_ms"]),
    ("desktop_version", &[]),
];

/// The command line the app runs it with: MCP over stdio, headless (no `--headed`).
pub fn mcp_args() -> Vec<String> {
    vec!["mcp".into()]
}

/// The binary is the pinned one.
pub fn exe_ok(bytes: &[u8]) -> bool {
    hex(&Sha256::digest(bytes)) == EXE_SHA256
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn is_hidden(app: &str) -> bool {
    let a = app.trim().to_ascii_lowercase();
    let a = if a.ends_with(".exe") { a } else { format!("{a}.exe") };
    HIDDEN_PROCESSES.iter().any(|h| *h == a)
}

/// A bare program or process name: letters, digits, space, dot, dash, underscore. No paths, no URLs.
fn plain_app(app: &str) -> bool {
    !app.is_empty() && app.len() <= 64 && app.chars().all(|c| c.is_ascii_alphanumeric() || " ._-".contains(c))
        && !app.starts_with('.') && !app.contains("..")
}

/// `@<snapshot id>:e<N>` -> the snapshot id.
fn ref_snapshot(r: &str) -> Option<&str> {
    let rest = r.strip_prefix('@')?;
    let (snap, e) = rest.split_once(':')?;
    let n = e.strip_prefix('e')?;
    (!snap.is_empty() && snap.len() <= 40 && snap.chars().all(|c| c.is_ascii_alphanumeric())
        && !n.is_empty() && n.len() <= 6 && n.chars().all(|c| c.is_ascii_digit()))
    .then_some(snap)
}

const REMEMBER: usize = 64;

/// What this PC showed the server: windows (id -> app) and snapshots (id -> app).
#[derive(Default)]
pub struct Guard {
    windows: HashMap<String, String>,
    window_order: VecDeque<String>,
    snapshots: HashMap<String, String>,
    snapshot_order: VecDeque<String>,
}

fn remember(map: &mut HashMap<String, String>, order: &mut VecDeque<String>, key: String, app: String) {
    if !map.contains_key(&key) {
        order.push_back(key.clone());
        if order.len() > REMEMBER {
            if let Some(old) = order.pop_front() {
                map.remove(&old);
            }
        }
    }
    map.insert(key, app);
}

impl Guard {
    pub fn new() -> Self {
        Self::default()
    }

    /// Forget everything shown (switched off, or a new agent-desktop process).
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// May this call run? Returns the arguments to pass on, or why not.
    pub fn check(&self, tool: &str, args: &Value) -> Result<Value, String> {
        let allowed = TOOLS.iter().find(|(t, _)| *t == tool).map(|(_, a)| *a).ok_or_else(|| format!("{tool} is not allowed on this PC"))?;
        let obj = args.as_object().ok_or("arguments must be an object")?;
        for key in obj.keys() {
            if !allowed.contains(&key.as_str()) {
                return Err(format!("{tool} may not pass {key}"));
            }
        }
        if let Some(app) = obj.get("app") {
            let app = app.as_str().ok_or("app must be text")?;
            if !plain_app(app) {
                return Err("app must be a plain program name".into());
            }
            if is_hidden(app) {
                return Err(format!("{app} is off limits"));
            }
        }
        if let Some(w) = obj.get("window_id") {
            let w = w.as_str().ok_or("window_id must be text")?;
            if !self.windows.contains_key(w) {
                return Err("that window was not in a window list from this PC".into());
            }
        }
        if let Some(r) = obj.get("ref_id") {
            let r = r.as_str().ok_or("ref_id must be text")?;
            let snap = ref_snapshot(r).ok_or("ref_id must look like @<snapshot>:e<N>")?;
            if !self.snapshots.contains_key(snap) {
                return Err("that element was not in a snapshot from this PC".into());
            }
        }
        for key in ["text", "value"] {
            if let Some(t) = obj.get(key) {
                let t = t.as_str().ok_or_else(|| format!("{key} must be text"))?;
                if t.chars().count() > MAX_TEXT {
                    return Err(format!("{key} is longer than {MAX_TEXT} characters"));
                }
            }
        }
        match tool {
            "desktop_snapshot" if !obj.contains_key("window_id") => return Err("a snapshot needs a window_id".into()),
            "desktop_launch" | "desktop_close_app" if !obj.contains_key("app") => return Err(format!("{tool} needs an app")),
            "desktop_scroll" => {
                if let Some(d) = obj.get("direction") {
                    if !matches!(d.as_str(), Some("up" | "down" | "left" | "right")) {
                        return Err("direction must be up, down, left or right".into());
                    }
                }
            }
            _ => {}
        }
        if tool == "desktop_close_app" {
            if let (Some(app), Some(w)) = (obj.get("app").and_then(Value::as_str), obj.get("window_id").and_then(Value::as_str)) {
                if !self.windows.get(w).is_some_and(|a| a.eq_ignore_ascii_case(app)) {
                    return Err("that window belongs to another app".into());
                }
            }
        }
        Ok(args.clone())
    }

    /// The tool's text answer (agent-desktop's JSON envelope), made safe and small for the server.
    /// Window lists lose hidden apps; snapshots become a flat element list; other answers pass, capped.
    pub fn answer(&mut self, tool: &str, args: &Value, text: &str) -> String {
        let Ok(mut env) = serde_json::from_str::<Value>(text) else {
            // A call refused before it ran (plain text), e.g. a bad argument.
            return cap(text);
        };
        if env.get("ok") != Some(&Value::Bool(true)) {
            return cap(&compact_error(&env).to_string());
        }
        match tool {
            "desktop_list_windows" => {
                let list = env.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
                let mut kept = Vec::new();
                let mut hidden = 0;
                for w in list {
                    let app = w.get("app_name").and_then(Value::as_str).unwrap_or("").to_string();
                    let id = w.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    if app.is_empty() || id.is_empty() || is_hidden(&app) {
                        hidden += 1;
                        continue;
                    }
                    remember(&mut self.windows, &mut self.window_order, id.clone(), app.clone());
                    kept.push(json!({
                        "id": id, "app": app, "title": w.get("title").cloned().unwrap_or(Value::Null),
                        "focused": w.get("is_focused").cloned().unwrap_or(Value::Bool(false)),
                        "minimized": w.get("minimized").cloned().unwrap_or(Value::Bool(false)),
                        "bounds": w.get("bounds").cloned().unwrap_or(Value::Null),
                    }));
                }
                cap(&json!({ "ok": true, "windows": kept, "hidden": hidden }).to_string())
            }
            "desktop_launch" => {
                let data = env.get("data").cloned().unwrap_or(Value::Null);
                let app = data.get("app").and_then(Value::as_str).unwrap_or("");
                if is_hidden(app) {
                    return json!({ "ok": false, "error": { "code": "OFF_LIMITS", "message": format!("{app} is off limits") } }).to_string();
                }
                let window = data.get("window").filter(|w| w.is_object()).map(|w| {
                    let id = w.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                    if !id.is_empty() {
                        remember(&mut self.windows, &mut self.window_order, id.clone(), app.to_string());
                    }
                    json!({ "id": id, "app": app, "title": w.get("title").cloned().unwrap_or(Value::Null) })
                });
                cap(&json!({ "ok": true, "app": app, "window": window }).to_string())
            }
            "desktop_snapshot" => {
                let data = env.get_mut("data").map(Value::take).unwrap_or(Value::Null);
                let window = args.get("window_id").and_then(Value::as_str).unwrap_or("");
                let app = self.windows.get(window).cloned().unwrap_or_default();
                let snap = data.get("snapshot_id").and_then(Value::as_str).unwrap_or("").to_string();
                if snap.is_empty() {
                    return json!({ "ok": false, "error": { "code": "NO_SNAPSHOT", "message": "the snapshot had no id" } }).to_string();
                }
                remember(&mut self.snapshots, &mut self.snapshot_order, snap.clone(), app.clone());
                let mut elements = Vec::new();
                if let Some(tree) = data.get("tree") {
                    flatten(tree, 0, &mut elements);
                }
                // Keep it under the frame size: drop elements from the end and say so.
                let mut shown = elements.len();
                loop {
                    let out = json!({
                        "ok": true, "snapshot": snap, "window": window, "app": app,
                        "complete": data.get("complete").cloned().unwrap_or(Value::Bool(true)) == Value::Bool(true) && shown == elements.len(),
                        "elements": &elements[..shown], "more": elements.len() - shown,
                    })
                    .to_string();
                    if out.len() <= MAX_ANSWER || shown == 0 {
                        return out;
                    }
                    shown = shown * 3 / 4;
                }
            }
            _ => {
                // Actions: keep what says whether it worked.
                let data = env.get("data").cloned().unwrap_or(Value::Null);
                let mut out = Map::new();
                out.insert("ok".into(), Value::Bool(true));
                for key in ["disposition", "post_state", "surfaces", "app", "version"] {
                    if let Some(v) = data.get(key) {
                        out.insert(key.into(), v.clone());
                    }
                }
                cap(&Value::Object(out).to_string())
            }
        }
    }
}

/// An error envelope, without the long internals. Its `suggestion` is left out: it is advice
/// for an agent ("retry with --force", "use --headed") that Dan may never follow.
fn compact_error(env: &Value) -> Value {
    let e = env.get("error").cloned().unwrap_or(Value::Null);
    let mut out = Map::new();
    for key in ["code", "message"] {
        if let Some(v) = e.get(key) {
            out.insert(key.into(), v.clone());
        }
    }
    if let Some(retry) = e.pointer("/disposition/retry") {
        out.insert("retry".into(), retry.clone());
    }
    if let Some(c) = e.pointer("/details/cause") {
        out.insert("cause".into(), c.clone());
    }
    json!({ "ok": false, "error": out })
}

fn text_of(v: Option<&Value>, max: usize) -> Value {
    match v.and_then(Value::as_str) {
        Some(s) if !s.trim().is_empty() => Value::String(s.trim().chars().take(max).collect()),
        _ => Value::Null,
    }
}

/// A snapshot tree as a flat list: depth, role, name, value, ref, actions, states.
/// Unnamed elements with no ref are left out (their children stay).
fn flatten(node: &Value, depth: usize, out: &mut Vec<Value>) {
    if depth > 40 {
        return;
    }
    let name = text_of(node.get("name"), 120);
    let r = node.get("ref_id").and_then(Value::as_str);
    let next = if r.is_some() || !name.is_null() {
        let mut e = Map::new();
        e.insert("d".into(), json!(depth));
        e.insert("role".into(), node.get("role").cloned().unwrap_or(Value::Null));
        if !name.is_null() {
            e.insert("name".into(), name);
        }
        let value = text_of(node.get("value"), 200);
        if !value.is_null() {
            e.insert("value".into(), value);
        }
        if let Some(r) = r {
            e.insert("ref".into(), Value::String(r.into()));
        }
        for key in ["available_actions", "states"] {
            if let Some(v) = node.get(key).filter(|v| v.as_array().is_some_and(|a| !a.is_empty())) {
                e.insert(if key == "available_actions" { "actions".into() } else { "states".into() }, v.clone());
            }
        }
        out.push(Value::Object(e));
        depth + 1
    } else {
        depth
    };
    if let Some(children) = node.get("children").and_then(Value::as_array) {
        for c in children {
            flatten(c, next, out);
        }
    }
}

fn cap(s: &str) -> String {
    if s.len() <= MAX_ANSWER {
        return s.to_string();
    }
    let mut end = MAX_ANSWER - 64;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    json!({ "ok": false, "error": { "code": "TOO_LONG", "message": "the answer was too long", "start": &s[..end.min(400)] } }).to_string()
}

/// The `pc.control` frames the app sends: on (with the version) or off (with why).
pub fn on_frame() -> Value {
    json!({ "v": 1, "type": "pc.control", "on": true, "version": VERSION })
}

pub fn off_frame(reason: &str) -> Value {
    json!({ "v": 1, "type": "pc.control", "on": false, "reason": reason.chars().take(200).collect::<String>() })
}

/// One MCP `tools/call` line for agent-desktop's stdin.
pub fn call_line(id: u64, tool: &str, args: &Value) -> String {
    json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": { "name": tool, "arguments": args } }).to_string()
}

/// The MCP handshake lines, sent once after start.
pub fn init_lines() -> [String; 2] {
    [
        json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "dan", "version": "1" } } }).to_string(),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }).to_string(),
    ]
}

/// A line from agent-desktop's stdout: (id, text, is_error) for a tool answer.
pub fn read_answer(line: &str) -> Option<(u64, String, bool)> {
    let msg: Value = serde_json::from_str(line).ok()?;
    let id = msg.get("id")?.as_u64()?;
    if let Some(err) = msg.get("error") {
        let m = err.get("message").and_then(Value::as_str).unwrap_or("MCP error");
        return Some((id, m.to_string(), true));
    }
    let result = msg.get("result")?;
    let text = result.get("content").and_then(Value::as_array).map(|c| {
        c.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
    }).unwrap_or_default();
    let is_error = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
    Some((id, text, is_error))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn windows_answer() -> String {
        json!({ "command": "list-windows", "ok": true, "version": "2.7", "data": [
            { "app_name": "WindowsTerminal.exe", "id": "w-1", "title": "C:\\secret", "is_focused": true },
            { "app_name": "notepad.exe", "id": "w-2", "title": "Untitled - Notepad", "is_focused": false },
            { "app_name": "KeePassXC.exe", "id": "w-3", "title": "vault" },
        ]}).to_string()
    }

    fn snapshot_answer() -> String {
        json!({ "command": "snapshot", "ok": true, "data": { "snapshot_id": "s2vru36b", "complete": true, "tree": {
            "available_actions": ["SetFocus"], "children": [
                { "name": "Text Editor", "role": "textfield", "ref_id": "@s2vru36b:e1", "available_actions": ["SetValue", "TypeText"], "value": "hi" },
                { "role": "group", "children": [ { "name": "File", "role": "menuitem", "ref_id": "@s2vru36b:e13", "states": ["collapsed"] } ] },
            ] } } }).to_string()
    }

    #[test]
    fn pinned_binary() {
        assert!(!exe_ok(b"not it"));
        assert_eq!(EXE_SHA256.len(), 64);
        assert_eq!(mcp_args(), vec!["mcp"]);
    }

    #[test]
    fn hidden_apps_are_compared_loosely() {
        assert!(is_hidden("WindowsTerminal.exe"));
        assert!(is_hidden("cmd"));
        assert!(is_hidden("EXPLORER.EXE"));
        assert!(!is_hidden("notepad.exe"));
    }

    #[test]
    fn only_listed_tools_and_arguments() {
        let g = Guard::new();
        assert!(g.check("desktop_clipboard_get", &json!({})).is_err());
        assert!(g.check("desktop_sandbox_exec", &json!({})).is_err());
        assert!(g.check("desktop_press", &json!({ "combo": "win+r" })).is_err());
        assert!(g.check("desktop_screenshot", &json!({})).is_err());
        assert!(g.check("desktop_launch", &json!({ "app": "notepad", "args": ["x"] })).is_err());
        assert!(g.check("desktop_launch", &json!({ "app": "notepad", "env": ["A=b"] })).is_err());
        assert!(g.check("desktop_close_app", &json!({ "app": "notepad.exe", "force": true })).is_err());
        assert!(g.check("desktop_list_windows", &json!({ "headed": true })).is_err());
        assert!(g.check("desktop_launch", &json!({ "app": "notepad" })).is_ok());
        assert!(g.check("desktop_list_windows", &json!({})).is_ok());
        assert!(g.check("desktop_list_windows", &json!("x")).is_err());
    }

    #[test]
    fn apps_must_be_plain_and_not_hidden() {
        let g = Guard::new();
        assert!(g.check("desktop_launch", &json!({ "app": "cmd" })).is_err());
        assert!(g.check("desktop_launch", &json!({ "app": "C:\\Windows\\notepad.exe" })).is_err());
        assert!(g.check("desktop_launch", &json!({ "app": "ms-settings:sound" })).is_err());
        assert!(g.check("desktop_launch", &json!({ "app": "..\\x" })).is_err());
        assert!(g.check("desktop_launch", &json!({ "app": "mspaint" })).is_ok());
    }

    #[test]
    fn window_lists_drop_hidden_apps_and_remember_the_rest() {
        let mut g = Guard::new();
        assert!(g.check("desktop_snapshot", &json!({ "window_id": "w-2" })).is_err(), "not shown yet");
        let out: Value = serde_json::from_str(&g.answer("desktop_list_windows", &json!({}), &windows_answer())).unwrap();
        assert_eq!(out["windows"].as_array().unwrap().len(), 1);
        assert_eq!(out["windows"][0]["app"], "notepad.exe");
        assert_eq!(out["hidden"], 2);
        assert!(!out.to_string().contains("secret") && !out.to_string().contains("vault"));
        assert!(g.check("desktop_snapshot", &json!({ "window_id": "w-2" })).is_ok());
        assert!(g.check("desktop_snapshot", &json!({ "window_id": "w-1" })).is_err(), "hidden window");
        assert!(g.check("desktop_snapshot", &json!({})).is_err(), "no whole-desktop snapshots");
        assert!(g.check("desktop_close_app", &json!({ "app": "mspaint.exe", "window_id": "w-2" })).is_err());
        assert!(g.check("desktop_close_app", &json!({ "app": "notepad.exe", "window_id": "w-2" })).is_ok());
    }

    #[test]
    fn snapshots_are_flattened_and_refs_must_come_from_them() {
        let mut g = Guard::new();
        g.answer("desktop_list_windows", &json!({}), &windows_answer());
        assert!(g.check("desktop_click", &json!({ "ref_id": "@s2vru36b:e13" })).is_err(), "no snapshot yet");
        let out: Value = serde_json::from_str(&g.answer("desktop_snapshot", &json!({ "window_id": "w-2" }), &snapshot_answer())).unwrap();
        assert_eq!(out["snapshot"], "s2vru36b");
        assert_eq!(out["app"], "notepad.exe");
        let els = out["elements"].as_array().unwrap();
        assert_eq!(els.len(), 2);
        assert_eq!(els[0]["name"], "Text Editor");
        assert_eq!(els[0]["value"], "hi");
        assert_eq!(els[1]["ref"], "@s2vru36b:e13");
        assert_eq!(els[1]["d"], 0, "the unnamed group is left out");
        assert!(g.check("desktop_click", &json!({ "ref_id": "@s2vru36b:e13" })).is_ok());
        assert!(g.check("desktop_click", &json!({ "ref_id": "@other:e1" })).is_err());
        assert!(g.check("desktop_click", &json!({ "ref_id": "e13" })).is_err());
        assert!(g.check("desktop_type", &json!({ "ref_id": "@s2vru36b:e1", "text": "x".repeat(MAX_TEXT + 1) })).is_err());
        assert!(g.check("desktop_type", &json!({ "ref_id": "@s2vru36b:e1", "text": "hello" })).is_ok());
        assert!(g.check("desktop_scroll", &json!({ "ref_id": "@s2vru36b:e1", "direction": "sideways" })).is_err());
    }

    #[test]
    fn errors_are_short_and_big_answers_are_cut() {
        let mut g = Guard::new();
        let err = json!({ "ok": false, "error": { "code": "POLICY_DENIED", "message": "no", "details": { "x": "y".repeat(5000) },
            "disposition": { "retry": "safe" }, "suggestion": "Pass --force only if the user asked" } }).to_string();
        let out: Value = serde_json::from_str(&g.answer("desktop_click", &json!({}), &err)).unwrap();
        assert_eq!(out["error"]["code"], "POLICY_DENIED");
        assert_eq!(out["error"]["retry"], "safe");
        assert!(!out.to_string().contains("--force"), "agent advice is not passed on");
        assert!(out.to_string().len() < 200);
        // A huge snapshot is trimmed to fit a frame.
        g.answer("desktop_list_windows", &json!({}), &windows_answer());
        let kids: Vec<Value> = (0..3000).map(|i| json!({ "name": format!("Item number {i} with a long label"), "role": "listitem", "ref_id": format!("@sbig:e{i}") })).collect();
        let big = json!({ "ok": true, "data": { "snapshot_id": "sbig", "tree": { "children": kids } } }).to_string();
        let out = g.answer("desktop_snapshot", &json!({ "window_id": "w-2" }), &big);
        assert!(out.len() <= MAX_ANSWER);
        let v: Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["complete"], false);
        assert!(v["more"].as_u64().unwrap() > 0);
        assert_eq!(g.answer("desktop_click", &json!({}), "Unknown argument 'x'"), "Unknown argument 'x'");
    }

    #[test]
    fn launch_of_a_hidden_app_is_refused_after_the_fact() {
        let mut g = Guard::new();
        let ans = json!({ "ok": true, "data": { "app": "WindowsTerminal.exe", "window": { "id": "w-9", "title": "t" } } }).to_string();
        let out: Value = serde_json::from_str(&g.answer("desktop_launch", &json!({ "app": "wt" }), &ans)).unwrap();
        assert_eq!(out["ok"], false);
        assert!(g.check("desktop_snapshot", &json!({ "window_id": "w-9" })).is_err());
    }

    #[test]
    fn mcp_lines() {
        assert!(call_line(3, "desktop_version", &json!({})).contains("\"tools/call\""));
        let line = json!({ "jsonrpc": "2.0", "id": 3, "result": { "content": [{ "type": "text", "text": "{\"ok\":true}" }] } }).to_string();
        assert_eq!(read_answer(&line), Some((3, "{\"ok\":true}".into(), false)));
        assert_eq!(read_answer("{\"jsonrpc\":\"2.0\",\"method\":\"x\"}"), None);
        assert_eq!(on_frame()["version"], VERSION);
        assert_eq!(off_frame(&"x".repeat(300))["reason"].as_str().unwrap().len(), 200);
    }
}
