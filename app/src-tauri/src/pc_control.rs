//! "Let Dan use this PC" (docs/pc-control.md): the switch for Windows-MCP.
//!
//! Off (the default at every start) means Windows-MCP is not running. On:
//! 1. the first time, `uv` makes a venv in the app's data folder and installs
//!    the pinned lock (`dan-desk/requirements.lock`, hashes required);
//! 2. the installed version must be the pinned one, or it does not start;
//! 3. it starts bound to this PC's Tailscale address only, with a fresh key and
//!    only the server's tailnet address allowed (`dan_desk::serve_args`);
//! 4. the address and key go to the brain over the link (`pc.control`).
//!
//! Off again, the orb menu's Stop, quitting the app, or the process dying:
//! the process is killed and the brain is told (`pc.control` off).
//! Every rule about what Dan may do lives in the relay (pc-control.ts).

use std::net::{Ipv4Addr, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use dan_desk::Layout;
use serde_json::json;
use tauri::{AppHandle, Manager, State};

use crate::{errlog, log_line, send_frame, shared};

#[derive(Default)]
pub struct PcState {
    child: Mutex<Option<Child>>,
    /// Bound address and key of the running server.
    live: Mutex<Option<(Ipv4Addr, String)>>,
    /// Starting (installing or waiting for the server): a second click is ignored.
    starting: Mutex<bool>,
}

fn state(app: &AppHandle) -> State<'_, PcState> {
    app.state::<PcState>()
}

/// On, or starting.
pub fn is_on(app: &AppHandle) -> bool {
    let st = state(app);
    let on = st.live.lock().unwrap().is_some() || *st.starting.lock().unwrap();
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
    } else {
        let app2 = app.clone();
        std::thread::spawn(move || {
            *state(&app2).starting.lock().unwrap() = true;
            let result = start(&app2);
            *state(&app2).starting.lock().unwrap() = false;
            match result {
                Ok(()) => tell(&app2, "Dan can now use this PC. He asks on the orb before each task. Move the mouse to take over at any time."),
                Err(e) => {
                    errlog::record(&app2, "error", "pc-control-start", &e, None);
                    tell(&app2, &format!("PC control did not start: {e}"));
                }
            }
        });
    }
}

/// Kill the process (if any) and tell the brain. Safe to call at any time.
pub fn stop(app: &AppHandle, reason: &str) {
    let st = state(app);
    let had = st.live.lock().unwrap().take().is_some();
    if let Some(mut child) = st.child.lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    if had {
        send_frame(app, dan_desk::off_frame(reason));
        log_line(app, &format!("PC control off: {reason}"));
    }
}

/// The link is (back) up: hand the running server's address and key over again.
pub fn on_link_ready(app: &AppHandle) {
    if let Some((bind, key)) = state(app).live.lock().unwrap().clone() {
        send_frame(app, dan_desk::on_frame(bind, &key));
    }
}

fn layout(app: &AppHandle) -> Result<Layout, String> {
    let data = app.path().app_local_data_dir().map_err(|e| format!("no data folder: {e}"))?;
    Ok(Layout::new(&data))
}

/// `uv` on PATH, or where its installers put it.
fn find_uv() -> Option<PathBuf> {
    let mut places: Vec<PathBuf> = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        places.extend(std::env::split_paths(&path).map(|p| p.join("uv.exe")));
    }
    if let Some(home) = std::env::var_os("USERPROFILE") {
        places.push(PathBuf::from(&home).join(".local").join("bin").join("uv.exe"));
        places.push(PathBuf::from(&home).join(".cargo").join("bin").join("uv.exe"));
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        places.push(PathBuf::from(local).join("Microsoft").join("WinGet").join("Links").join("uv.exe"));
    }
    places.into_iter().find(|p| p.is_file())
}

fn tailscale_exe() -> PathBuf {
    let installed = PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe");
    if installed.is_file() { installed } else { PathBuf::from("tailscale.exe") }
}

/// A command with no console window.
fn quiet(program: &std::path::Path) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.stdin(Stdio::null());
    cmd
}

fn installed(layout: &Layout) -> Option<String> {
    let names = std::fs::read_dir(layout.site_packages()).ok()?
        .filter_map(|e| e.ok().map(|e| e.file_name().to_string_lossy().into_owned()));
    dan_desk::installed_version(names)
}

/// Make the venv and install the pinned lock with uv (first time, or after a pin change).
fn install(app: &AppHandle, layout: &Layout) -> Result<(), String> {
    let uv = find_uv().ok_or("uv is not installed. Install it once with: winget install astral-sh.uv, then turn PC control on again.")?;
    tell(app, "Setting up PC control (a one-time install of Windows-MCP 0.9.1, about a minute)…");
    std::fs::create_dir_all(&layout.dir).map_err(|e| format!("could not make {}: {e}", layout.dir.display()))?;
    std::fs::write(layout.lock(), dan_desk::LOCK).map_err(|e| format!("could not write the lock: {e}"))?;
    for (program, args) in dan_desk::install_steps(&uv, layout) {
        let out = quiet(&program).args(&args).output().map_err(|e| format!("could not run uv: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            let tail: String = err.lines().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" / ");
            return Err(format!("uv {} failed: {}", args.first().map(String::as_str).unwrap_or(""), tail.chars().take(400).collect::<String>()));
        }
    }
    Ok(())
}

fn random_key() -> String {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    dan_desk::key_hex(&bytes)
}

fn start(app: &AppHandle) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("Windows-MCP runs on Windows only.".into());
    }
    let layout = layout(app)?;
    if installed(&layout).as_deref() != Some(dan_desk::VERSION) {
        install(app, &layout)?;
    }
    match installed(&layout) {
        Some(v) if v == dan_desk::VERSION => {}
        Some(v) => return Err(format!("Windows-MCP {v} is installed, not the pinned {}; it was not started", dan_desk::VERSION)),
        None => return Err("Windows-MCP did not install".into()),
    }
    std::fs::write(layout.config(), dan_desk::CONFIG_TOML).map_err(|e| format!("could not write its settings: {e}"))?;
    // This PC's tailnet address: the only one it listens on.
    let out = quiet(&tailscale_exe()).args(["ip", "-4"]).output().map_err(|e| format!("could not ask Tailscale for this PC's address: {e}"))?;
    let bind = dan_desk::parse_tailscale_ip(&String::from_utf8_lossy(&out.stdout)).ok_or("Tailscale has no address for this PC (is it signed in?)")?;
    // The server's tailnet address: the only one it answers.
    let server_url = shared(app).settings.lock().unwrap().server_url.clone();
    let (host, port) = dan_desk::ws_host(&server_url).ok_or("the server address in Settings is not a ws:// address")?;
    let addrs: Vec<_> = (host.as_str(), port).to_socket_addrs().map_err(|e| format!("could not look up {host}: {e}"))?.map(|a| a.ip()).collect();
    let server = dan_desk::pick_tailnet(&addrs).ok_or_else(|| format!("{host} is not a Tailscale address"))?;
    let key = random_key();
    let mut cmd = quiet(&layout.exe());
    cmd.args(dan_desk::serve_args(bind, &key, server, &layout.config())).stdout(Stdio::null()).stderr(Stdio::null());
    for (k, v) in dan_desk::serve_env() {
        cmd.env(k, v);
    }
    let child = cmd.spawn().map_err(|e| format!("could not start Windows-MCP: {e}"))?;
    *state(app).child.lock().unwrap() = Some(child);
    // Wait until it listens (a TCP connect; 0.9.1 has no /health route), at most 20 s.
    let health = format!("{bind}:{}", dan_desk::PORT);
    let mut up = false;
    for _ in 0..40 {
        if let Some(Ok(Some(status))) = state(app).child.lock().unwrap().as_mut().map(Child::try_wait) {
            *state(app).child.lock().unwrap() = None;
            return Err(format!("Windows-MCP stopped at once ({status})"));
        }
        if std::net::TcpStream::connect_timeout(&health.parse().map_err(|_| "bad address")?, Duration::from_millis(300)).is_ok() {
            up = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    if !up {
        if let Some(mut c) = state(app).child.lock().unwrap().take() {
            let _ = c.kill();
        }
        return Err("Windows-MCP did not start listening within 20 s".into());
    }
    *state(app).live.lock().unwrap() = Some((bind, key.clone()));
    send_frame(app, dan_desk::on_frame(bind, &key));
    log_line(app, &format!("PC control on: Windows-MCP {} on {bind}:{} for {server}", dan_desk::VERSION, dan_desk::PORT));
    watch(app.clone());
    Ok(())
}

/// If the process dies on its own, switch off and say so.
fn watch(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let st = state(&app);
        let mut child = st.child.lock().unwrap();
        let Some(c) = child.as_mut() else { return };
        if let Ok(Some(status)) = c.try_wait() {
            *child = None;
            drop(child);
            let had = st.live.lock().unwrap().take().is_some();
            if had {
                send_frame(&app, dan_desk::off_frame("Windows-MCP stopped"));
                errlog::record(&app, "error", "pc-control-exit", &format!("Windows-MCP stopped ({status})"), None);
                tell(&app, "PC control stopped: Windows-MCP closed. Turn it on again from the orb's menu.");
            }
            return;
        }
    });
}
