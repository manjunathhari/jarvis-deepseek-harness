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
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;

use dan_desk::Guard;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

use crate::{errlog, log_line, send_frame};

/// A step the PC gives up on if agent-desktop has not answered it by then (the relay gave up at 30 s).
const STALE_STEP: std::time::Duration = std::time::Duration::from_secs(60);

struct Running {
    /// Which start this is: an old reader thread never touches a newer process.
    generation: u64,
    child: Child,
    /// Kills agent-desktop if the app dies (Windows job object); dropped after the child.
    #[cfg(windows)]
    _job: Option<dan_desk::win::KillOnClose>,
    next_id: u64,
    /// MCP id -> (the brain's requestId, tool, arguments, when it was sent).
    pending: HashMap<u64, (String, String, Value, std::time::Instant)>,
}

#[derive(Default)]
pub struct PcState {
    running: Mutex<Option<Running>>,
    /// Written outside the `running` lock, so a stuck agent-desktop never blocks the menu or the link.
    stdin: Mutex<Option<ChildStdin>>,
    guard: Mutex<Guard>,
    /// Starting: a second click is ignored.
    starting: Mutex<bool>,
    /// What the user wants now: a start that finishes after "off" stops at once.
    want_on: Mutex<bool>,
    /// Counts starts (see [`Running::generation`]).
    generation: Mutex<u64>,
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
        *state(app).want_on.lock().unwrap() = false;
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
        *st.want_on.lock().unwrap() = true;
    }
    let app2 = app.clone();
    std::thread::spawn(move || {
        let result = start(&app2);
        *state(&app2).starting.lock().unwrap() = false;
        match result {
            Ok(()) if !*state(&app2).want_on.lock().unwrap() => {
                stop(&app2, "switched off on the PC");
            }
            Ok(()) => tell(&app2, "Dan can now use this PC. He asks on the orb before each task, and works in the background without moving your mouse. Untick \"Let Dan use this PC\" to stop him."),
            Err(e) => {
                errlog::record(&app2, "error", "pc-control-start", &e, None);
                tell(&app2, &format!("PC control did not start: {e}"));
            }
        }
    });
}

/// Kill the process (if any), forget what it showed, and tell the brain. Safe to call at any
/// time. True when it stopped something (so only one caller reports a crash).
pub fn stop(app: &AppHandle, reason: &str) -> bool {
    stop_if(app, reason, None)
}

/// [`stop`], but only the process of this start when `generation` is given (a reader thread
/// stopping "its" process must never stop a newer one).
fn stop_if(app: &AppHandle, reason: &str, generation: Option<u64>) -> bool {
    let st = state(app);
    let taken = {
        let mut running = st.running.lock().unwrap();
        if generation.is_some_and(|g| running.as_ref().is_some_and(|r| r.generation != g)) {
            return false;
        }
        running.take()
    };
    if taken.is_none() && generation.is_some() {
        return false;
    }
    *st.stdin.lock().unwrap() = None;
    st.guard.lock().unwrap().reset();
    let Some(mut r) = taken else { return false };
    let _ = r.child.kill();
    let _ = r.child.wait();
    for (_, (request_id, _, _, _)) in r.pending.drain() {
        refuse(app, &request_id, &format!("PC control stopped: {reason}"));
    }
    send_frame(app, dan_desk::off_frame(reason));
    log_line(app, &format!("PC control off: {reason}"));
    true
}

/// The link is (back) up: tell the brain PC control is on.
pub fn on_link_ready(app: &AppHandle) {
    if state(app).running.lock().unwrap().is_some() {
        send_frame(app, dan_desk::on_frame());
    }
}

/// The link dropped: nothing shown before counts any more, and nobody waits for old answers.
pub fn on_link_down(app: &AppHandle) {
    let st = state(app);
    st.guard.lock().unwrap().reset();
    let mut running = st.running.lock().unwrap();
    if let Some(r) = running.as_mut() {
        r.pending.clear();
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
    let line = {
        let mut running = st.running.lock().unwrap();
        let Some(run) = running.as_mut() else {
            drop(running);
            return refuse(app, request_id, "PC control is off on the PC");
        };
        // A step agent-desktop never answered does not hold a place for ever.
        let now = std::time::Instant::now();
        let stale: Vec<u64> = run.pending.iter().filter(|(_, p)| now.duration_since(p.3) > STALE_STEP).map(|(id, _)| *id).collect();
        let mut gave_up = Vec::new();
        for id in stale {
            if let Some(p) = run.pending.remove(&id) {
                gave_up.push(p.0);
            }
        }
        if run.pending.len() >= dan_desk::MAX_IN_FLIGHT {
            drop(running);
            for r in gave_up {
                refuse(app, &r, "agent-desktop did not answer that step in time");
            }
            return refuse(app, request_id, "the PC is busy with earlier steps");
        }
        if !gave_up.is_empty() {
            log_line(app, &format!("PC control: gave up on {} unanswered step(s)", gave_up.len()));
            for r in &gave_up {
                refuse(app, r, "agent-desktop did not answer that step in time");
            }
        }
        let root = crate::files::dan_root(app);
        let checked = {
            let mut guard = st.guard.lock().unwrap();
            guard.set_dan_root(root);
            let c = guard.check(tool, &args);
            if c.is_ok() {
                guard.sent(tool);
            }
            c
        };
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
        run.pending.insert(id, (request_id.to_string(), tool.to_string(), args, now));
        (id, line)
    };
    let (id, line) = line;
    let wrote = st.stdin.lock().unwrap().as_mut().is_some_and(|w| writeln!(w, "{line}").and_then(|_| w.flush()).is_ok());
    if !wrote {
        if let Some(r) = st.running.lock().unwrap().as_mut() {
            r.pending.remove(&id);
        }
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

/// Open the binary so nobody can change it until it has started (Windows: share read only),
/// and hash it through that same handle.
fn open_pinned(exe: &std::path::Path) -> Result<std::fs::File, String> {
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 0x1;
        opts.share_mode(FILE_SHARE_READ);
    }
    let mut file = opts.open(exe).map_err(|e| format!("agent-desktop is missing or busy in this install ({}): {e}", exe.display()))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| format!("could not read agent-desktop: {e}"))?;
    if !dan_desk::exe_ok(&bytes) {
        return Err(format!("agent-desktop at {} is not the pinned {}; it was not started", exe.display(), dan_desk::VERSION));
    }
    Ok(file)
}

fn start(app: &AppHandle) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("agent-desktop runs on Windows only.".into());
    }
    let exe = exe_path(app)?;
    // Held (no writers) until the process is running.
    let lock = open_pinned(&exe)?;
    let mut child = quiet(&exe)
        .args(dan_desk::mcp_args())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("could not start agent-desktop: {e}"))?;
    drop(lock);
    #[cfg(windows)]
    let job = match dan_desk::win::kill_with_app(&child) {
        Ok(j) => Some(j),
        Err(e) => {
            errlog::record(app, "warn", "pc-control-start", &e, None);
            None
        }
    };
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
    let generation = {
        let st = state(app);
        let mut g = st.generation.lock().unwrap();
        *g += 1;
        let n = *g;
        n
    };
    {
        // One step: publish the process and tell the brain, under the lock stop() takes, so
        // an "off" can only come after this "on" (and the last frame sent is always true).
        let st = state(app);
        let mut running = st.running.lock().unwrap();
        if !*st.want_on.lock().unwrap() {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(());
        }
        st.guard.lock().unwrap().reset();
        *st.stdin.lock().unwrap() = Some(stdin);
        *running = Some(Running {
            generation,
            child,
            #[cfg(windows)]
            _job: job,
            next_id: 0,
            pending: HashMap::new(),
        });
        send_frame(app, dan_desk::on_frame());
    }
    log_line(app, &format!("PC control on: agent-desktop {} (headless, stdio)", dan_desk::VERSION));
    // The one monitor: answers, one line each, matched to the waiting request and trimmed by
    // the guard. When stdout closes the process has ended (or stop killed it).
    let app2 = app.clone();
    std::thread::spawn(move || {
        for line in lines {
            let Ok(line) = line else { break };
            let Some((id, text, is_error)) = dan_desk::read_answer(&line) else { continue };
            let st = state(&app2);
            // Only this start's process: a line from an older one (still draining after an
            // off and on) never answers, or teaches the guard about, a newer one.
            let mut running = st.running.lock().unwrap();
            let Some(run) = running.as_mut().filter(|r| r.generation == generation) else { break };
            let Some((request_id, tool, args, _)) = run.pending.remove(&id) else { continue };
            let out = if is_error {
                None
            } else {
                #[cfg(windows)]
                let trusted = dan_desk::win::trusted_pid;
                #[cfg(not(windows))]
                let trusted = |_: u64| false;
                Some(st.guard.lock().unwrap().answer(&tool, &args, &text, &trusted))
            };
            drop(running);
            match out {
                None => refuse(&app2, &request_id, "agent-desktop could not run that step"),
                Some(out) => {
                    send_frame(&app2, json!({ "v": 1, "type": "pc.result", "requestId": request_id, "ok": true, "text": out }));
                }
            }
        }
        if stop_if(&app2, "agent-desktop stopped", Some(generation)) {
            errlog::record(&app2, "error", "pc-control-exit", "agent-desktop stopped", None);
            tell(&app2, "PC control stopped: agent-desktop closed. Turn it on again from the orb's menu.");
        }
    });
    Ok(())
}
