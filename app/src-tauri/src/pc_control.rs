//! "Let Dan use this PC" (docs/pc-control.md): the switch for agent-desktop.
//!
//! Off (the default at every start) means agent-desktop is not running. On:
//! 1. the bundled `agent-desktop.exe` must hash to the pin (`dan_desk::EXE_SHA256`),
//!    or it does not start;
//! 2. it runs as `agent-desktop mcp` over stdio, headless (it never moves the
//!    mouse or takes focus), with no console window. Nothing listens on the network;
//! 3. the brain is told (`pc.control` on). Each step Dan takes arrives as a
//!    `pc.call` frame; `dan_desk::Guard` checks it, it goes to agent-desktop's
//!    stdin, and the trimmed answer goes back as `pc.result`.
//!
//! Off again, the orb menu's Stop, quitting the app, or the process dying:
//! the process is killed, the guard forgets what it showed, and the brain is
//! told (`pc.control` off). The app allowlist, cards, session clock and audit
//! live in the relay (pc-control.ts); this side is the wall it cannot pass.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use dan_desk::Guard;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

use crate::{errlog, log_line, send_frame};

struct Running {
    child: Child,
    stdin: ChildStdin,
    next_id: u64,
    /// MCP id -> (the brain's requestId, tool, arguments).
    pending: HashMap<u64, (String, String, Value)>,
}

#[derive(Default)]
pub struct PcState {
    running: Mutex<Option<Running>>,
    guard: Mutex<Guard>,
    /// Starting: a second click is ignored.
    starting: Mutex<bool>,
}

fn state(app: &AppHandle) -> State<'_, PcState> {
    app.state::<PcState>()
}

/// On, or starting.
pub fn is_on(app: &AppHandle) -> bool {
    let st = state(app);
    let on = st.running.lock().unwrap().is_some() || *st.starting.lock().unwrap();
    on
}

/// Tell the user on the orb (an error line in the chat; errors also go to the error book).
fn tell(app: &AppHandle, message: &str) {
    use tauri::Emitter;
    log_line(app, &format!("PC control: {message}"));
    let _ = app.emit_to("orb", "jarvis-frame", json!({ "v": 1, "type": "error", "code": "PC_CONTROL", "message": message }));
}

/// The orb menu's switch.
pub fn toggle(app: &AppHandle) {
    if is_on(app) {
        stop(app, "switched off on the PC");
        tell(app, "Dan can no longer use this PC.");
        return;
    }
    {
        let st = state(app);
        let mut starting = st.starting.lock().unwrap();
        if *starting {
            return;
        }
        *starting = true;
    }
    let app2 = app.clone();
    std::thread::spawn(move || {
        let result = start(&app2);
        *state(&app2).starting.lock().unwrap() = false;
        match result {
            Ok(()) => tell(&app2, "Dan can now use this PC. He asks on the orb before each task, and works in the background without moving your mouse. Untick \"Let Dan use this PC\" to stop him."),
            Err(e) => {
                errlog::record(&app2, "error", "pc-control-start", &e, None);
                tell(&app2, &format!("PC control did not start: {e}"));
            }
        }
    });
}

/// Kill the process (if any), forget what it showed, and tell the brain. Safe to call at any time.
pub fn stop(app: &AppHandle, reason: &str) {
    let st = state(app);
    let had = st.running.lock().unwrap().take().map(|mut r| {
        let _ = r.child.kill();
        let _ = r.child.wait();
        for (_, (request_id, _, _)) in r.pending.drain() {
            send_frame(app, json!({ "v": 1, "type": "pc.result", "requestId": request_id, "ok": false, "error": format!("PC control stopped: {reason}") }));
        }
    });
    st.guard.lock().unwrap().reset();
    if had.is_some() {
        send_frame(app, dan_desk::off_frame(reason));
        log_line(app, &format!("PC control off: {reason}"));
    }
}

/// The link is (back) up: tell the brain PC control is on.
pub fn on_link_ready(app: &AppHandle) {
    if state(app).running.lock().unwrap().is_some() {
        send_frame(app, dan_desk::on_frame());
    }
}

fn refuse(app: &AppHandle, request_id: &str, error: &str) {
    send_frame(app, json!({ "v": 1, "type": "pc.result", "requestId": request_id, "ok": false, "error": error }));
}

/// A `pc.call` from the brain: check it, then hand it to agent-desktop.
pub fn on_call(app: &AppHandle, frame: &Value) {
    let Some(request_id) = frame["requestId"].as_str().filter(|r| !r.is_empty() && r.len() <= 128) else { return };
    let tool = frame["tool"].as_str().unwrap_or("");
    let args = frame.get("args").cloned().unwrap_or(json!({}));
    let st = state(app);
    let mut running = st.running.lock().unwrap();
    let Some(run) = running.as_mut() else {
        drop(running);
        return refuse(app, request_id, "PC control is off on the PC");
    };
    let checked = st.guard.lock().unwrap().check(tool, &args);
    let args = match checked {
        Ok(a) => a,
        Err(e) => {
            drop(running);
            log_line(app, &format!("PC control refused {tool}: {e}"));
            return refuse(app, request_id, &format!("refused on the PC: {e}"));
        }
    };
    run.next_id += 1;
    let id = run.next_id;
    let line = dan_desk::call_line(id, tool, &args);
    run.pending.insert(id, (request_id.to_string(), tool.to_string(), args));
    if writeln!(run.stdin, "{line}").and_then(|_| run.stdin.flush()).is_err() {
        run.pending.remove(&id);
        drop(running);
        refuse(app, request_id, "agent-desktop is not answering");
    }
}

/// The bundled binary (installed beside the app as a resource).
fn exe_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().resource_dir().map_err(|e| format!("no resource folder: {e}"))?;
    Ok(dir.join(dan_desk::EXE_NAME))
}

/// A command with no console window.
fn quiet(program: &std::path::Path) -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn start(app: &AppHandle) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("agent-desktop runs on Windows only.".into());
    }
    let exe = exe_path(app)?;
    let bytes = std::fs::read(&exe).map_err(|e| format!("agent-desktop is missing from this install ({}): {e}", exe.display()))?;
    if !dan_desk::exe_ok(&bytes) {
        return Err(format!("agent-desktop at {} is not the pinned {}; it was not started", exe.display(), dan_desk::VERSION));
    }
    drop(bytes);
    let mut child = quiet(&exe)
        .args(dan_desk::mcp_args())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("could not start agent-desktop: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let mut lines = BufReader::new(stdout).lines();
    for line in dan_desk::init_lines() {
        writeln!(stdin, "{line}").map_err(|e| format!("agent-desktop closed at once: {e}"))?;
    }
    stdin.flush().map_err(|e| format!("agent-desktop closed at once: {e}"))?;
    // The initialize answer (id 0) says it is up and which version it is.
    let mut version = None;
    for _ in 0..20 {
        match lines.next() {
            Some(Ok(line)) => {
                let v: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
                if v["id"] == json!(0) {
                    version = v.pointer("/result/serverInfo/version").or_else(|| v.pointer("/result/_meta/io.modelcontextprotocol~1serverInfo/version"))
                        .and_then(Value::as_str).map(str::to_string);
                    break;
                }
            }
            _ => {
                let _ = child.kill();
                return Err("agent-desktop stopped at once".into());
            }
        }
    }
    if version.as_deref() != Some(dan_desk::VERSION) {
        let _ = child.kill();
        return Err(format!("agent-desktop said it is {}, not {}", version.unwrap_or_else(|| "unknown".into()), dan_desk::VERSION));
    }
    state(app).guard.lock().unwrap().reset();
    *state(app).running.lock().unwrap() = Some(Running { child, stdin, next_id: 0, pending: HashMap::new() });
    send_frame(app, dan_desk::on_frame());
    log_line(app, &format!("PC control on: agent-desktop {} (headless, stdio)", dan_desk::VERSION));
    // Answers: one line each, matched to the waiting request, trimmed by the guard.
    let app2 = app.clone();
    std::thread::spawn(move || {
        for line in lines {
            let Ok(line) = line else { break };
            let Some((id, text, is_error)) = dan_desk::read_answer(&line) else { continue };
            let st = state(&app2);
            let waiting = st.running.lock().unwrap().as_mut().and_then(|r| r.pending.remove(&id));
            let Some((request_id, tool, args)) = waiting else { continue };
            let out = st.guard.lock().unwrap().answer(&tool, &args, &text);
            send_frame(&app2, json!({ "v": 1, "type": "pc.result", "requestId": request_id, "ok": !is_error, "text": out }));
        }
        // stdout closed: the process ended (or was killed by stop).
        if state(&app2).running.lock().unwrap().is_some() {
            errlog::record(&app2, "error", "pc-control-exit", "agent-desktop stopped", None);
            stop(&app2, "agent-desktop stopped");
            tell(&app2, "PC control stopped: agent-desktop closed. Turn it on again from the orb's menu.");
        }
    });
    watch(app.clone());
    Ok(())
}

/// If the process dies without closing stdout, switch off and say so.
fn watch(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let st = state(&app);
        let mut running = st.running.lock().unwrap();
        let Some(r) = running.as_mut() else { return };
        if let Ok(Some(status)) = r.child.try_wait() {
            drop(running);
            errlog::record(&app, "error", "pc-control-exit", &format!("agent-desktop stopped ({status})"), None);
            stop(&app, "agent-desktop stopped");
            tell(&app, "PC control stopped: agent-desktop closed. Turn it on again from the orb's menu.");
            return;
        }
    });
}
