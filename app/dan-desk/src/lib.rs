//! Dan's hands on the PC (docs/pc-control.md): everything about starting
//! Windows-MCP that can be decided without Windows, so it is tested anywhere.
//!
//! The app starts Windows-MCP (CursorTouch, MIT, pinned 0.9.1) with:
//! - streamable HTTP bound to this PC's own Tailscale address only, a fresh
//!   64-hex auth key per start, and an IP allowlist holding only the server;
//! - the phase-1 tools only (no PowerShell, files, registry, processes,
//!   clipboard, scraping, notifications);
//! - telemetry off, its consent countdown off (the orb card is the consent),
//!   and Dan's own app, shells, system tools, browsers and password managers
//!   left out of the UI Automation tree.
//!
//! The server (relay pc-control.ts) holds the policy; this side holds the
//! switch: off means the process is not running.

use std::net::{IpAddr, Ipv4Addr};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// The pinned version; the app refuses any other.
pub const VERSION: &str = "0.9.1";
/// The port Windows-MCP listens on (on the tailnet address only).
pub const PORT: u16 = 47391;
/// Every package, pinned by hash.
pub const LOCK: &str = include_str!("../requirements.lock");
/// The only tools Windows-MCP starts with. An unknown name stops it, so a typo fails loudly.
pub const TOOLS: &[&str] = &["Snapshot", "Click", "Type", "Scroll", "Shortcut", "Wait", "WaitFor", "App", "ControlStatus"];
/// Processes Windows-MCP never looks inside (WINDOWS_MCP_EXCLUDE_PROCESSES). Same list as the relay's pc-policy.ts.
pub const HIDDEN_PROCESSES: &[&str] = &[
    "dan.exe", "jarvis.exe", "msedgewebview2.exe",
    "cmd.exe", "powershell.exe", "pwsh.exe", "WindowsTerminal.exe", "OpenConsole.exe", "conhost.exe", "wsl.exe", "bash.exe",
    "regedit.exe", "mmc.exe", "Taskmgr.exe", "SecHealthUI.exe", "SystemSettings.exe", "control.exe", "msconfig.exe", "UserAccountControlSettings.exe",
    "chrome.exe", "msedge.exe", "firefox.exe", "brave.exe", "opera.exe", "vivaldi.exe",
    "1Password.exe", "Bitwarden.exe", "KeePass.exe", "KeePassXC.exe", "Dashlane.exe", "LastPass.exe",
    "Tailscale-IPN.exe", "tailscale-ipn.exe",
];

/// True for an address in Tailscale's 100.64.0.0/10.
pub fn is_tailnet(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

/// This PC's Tailscale address from `tailscale ip -4` (first tailnet line).
pub fn parse_tailscale_ip(stdout: &str) -> Option<Ipv4Addr> {
    stdout.lines().filter_map(|l| l.trim().parse::<Ipv4Addr>().ok()).find(|ip| is_tailnet(*ip))
}

/// The server's tailnet address, from the addresses its name resolves to.
pub fn pick_tailnet(addresses: &[IpAddr]) -> Option<Ipv4Addr> {
    addresses.iter().find_map(|a| match a {
        IpAddr::V4(v4) if is_tailnet(*v4) => Some(*v4),
        _ => None,
    })
}

/// Host and port of the app's server address (ws://name:8790/v1).
pub fn ws_host(url: &str) -> Option<(String, u16)> {
    let rest = url.strip_prefix("ws://").or_else(|| url.strip_prefix("wss://"))?;
    let authority = rest.split('/').next()?;
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) => (h, p.parse().ok()?),
        None => (authority, if url.starts_with("wss://") { 443 } else { 80 }),
    };
    (!host.is_empty()).then(|| (host.to_string(), port))
}

/// A key from 32 random bytes, as 64 lower-case hex digits.
pub fn key_hex(bytes: &[u8; 32]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Where the install lives: `<data>\windows-mcp`.
pub struct Layout {
    pub dir: PathBuf,
}

impl Layout {
    pub fn new(data_dir: &Path) -> Self {
        Self { dir: data_dir.join("windows-mcp") }
    }
    pub fn venv(&self) -> PathBuf { self.dir.join("venv") }
    pub fn python(&self) -> PathBuf { self.venv().join("Scripts").join("python.exe") }
    pub fn exe(&self) -> PathBuf { self.venv().join("Scripts").join("windows-mcp.exe") }
    pub fn lock(&self) -> PathBuf { self.dir.join("requirements.lock") }
    pub fn config(&self) -> PathBuf { self.dir.join("config.toml") }
    pub fn site_packages(&self) -> PathBuf { self.venv().join("Lib").join("site-packages") }
}

/// The Windows-MCP version installed in `site_packages`, from its dist-info folder.
pub fn installed_version(names: impl IntoIterator<Item = String>) -> Option<String> {
    names.into_iter().find_map(|n| {
        let v = n.strip_prefix("windows_mcp-")?.strip_suffix(".dist-info")?;
        Some(v.to_string())
    })
}

/// `uv` commands that make the venv and install the lock (run in order).
pub fn install_steps(uv: &Path, layout: &Layout) -> Vec<(PathBuf, Vec<String>)> {
    let s = |p: &Path| p.display().to_string();
    vec![
        (uv.to_path_buf(), vec!["venv".into(), "--python".into(), "3.14".into(), "--clear".into(), s(&layout.venv())]),
        (uv.to_path_buf(), vec![
            "pip".into(), "install".into(), "--require-hashes".into(), "--no-deps".into(),
            "--python".into(), s(&layout.python()), "-r".into(), s(&layout.lock()),
        ]),
    ]
}

/// Windows-MCP's own settings: no consent countdown (the orb card is the consent).
/// Its amber edge, AI cursor and mouse takeover stay on.
pub const CONFIG_TOML: &str = "[control]\nenabled = true\npolicy = \"relaxed\"\nconsent_countdown_seconds = 0\n";

/// The `serve` command line.
pub fn serve_args(bind: Ipv4Addr, key: &str, server: Ipv4Addr, config: &Path) -> Vec<String> {
    vec![
        "serve".into(),
        "--transport".into(), "streamable-http".into(),
        "--host".into(), bind.to_string(),
        "--port".into(), PORT.to_string(),
        "--auth-key".into(), key.into(),
        "--ip-allowlist".into(), server.to_string(),
        "--tools".into(), TOOLS.join(","),
        "--config".into(), config.display().to_string(),
    ]
}

/// Its environment: telemetry off (PostHog never starts), the hidden processes, a smaller tree.
pub fn serve_env() -> Vec<(&'static str, String)> {
    vec![
        ("ANONYMIZED_TELEMETRY", "false".into()),
        ("POSTHOG_API_KEY", String::new()),
        ("WINDOWS_MCP_EXCLUDE_PROCESSES", HIDDEN_PROCESSES.join(",")),
        ("WINDOWS_MCP_MAX_TREE_ELEMENTS", "400".into()),
        ("PYTHONUTF8", "1".into()),
    ]
}

/// The address the server connects to.
pub fn mcp_url(bind: Ipv4Addr) -> String {
    format!("http://{bind}:{PORT}/mcp")
}

/// `pc.control` frames for the link.
pub fn on_frame(bind: Ipv4Addr, key: &str) -> Value {
    json!({ "v": 1, "type": "pc.control", "on": true, "url": mcp_url(bind), "key": key, "version": VERSION })
}

pub fn off_frame(reason: &str) -> Value {
    let reason: String = reason.chars().take(200).collect();
    json!({ "v": 1, "type": "pc.control", "on": false, "reason": reason })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tailnet_addresses() {
        assert!(is_tailnet("100.101.102.103".parse().unwrap()));
        assert!(!is_tailnet("100.128.0.1".parse().unwrap()));
        assert!(!is_tailnet("192.168.1.5".parse().unwrap()));
        assert_eq!(parse_tailscale_ip("100.90.1.2\nfd7a:115c::1\n"), Some("100.90.1.2".parse().unwrap()));
        assert_eq!(parse_tailscale_ip("not running\n"), None);
        let addrs: Vec<IpAddr> = vec!["fd7a::1".parse().unwrap(), "10.0.0.1".parse().unwrap(), "100.77.1.9".parse().unwrap()];
        assert_eq!(pick_tailnet(&addrs), Some("100.77.1.9".parse().unwrap()));
    }

    #[test]
    fn server_host_from_the_link_address() {
        assert_eq!(ws_host("ws://jarvis-brain.tail60283a.ts.net:8790/v1"), Some(("jarvis-brain.tail60283a.ts.net".into(), 8790)));
        assert_eq!(ws_host("wss://x.ts.net/v1"), Some(("x.ts.net".into(), 443)));
        assert_eq!(ws_host("http://x"), None);
    }

    #[test]
    fn keys_are_64_hex() {
        let k = key_hex(&[0xab; 32]);
        assert_eq!(k.len(), 64);
        assert!(k.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    }

    #[test]
    fn serve_command_is_locked_down() {
        let args = serve_args("100.90.1.2".parse().unwrap(), &"a".repeat(64), "100.80.1.1".parse().unwrap(), Path::new("C:/x/config.toml"));
        let at = |flag: &str| args[args.iter().position(|a| a == flag).unwrap() + 1].clone();
        assert_eq!(at("--transport"), "streamable-http");
        assert_eq!(at("--host"), "100.90.1.2");
        assert_eq!(at("--ip-allowlist"), "100.80.1.1");
        assert_eq!(at("--port"), "47391");
        let tools = at("--tools");
        for never in ["PowerShell", "FileSystem", "Registry", "Process", "Clipboard", "Scrape", "Notification", "MultiEdit", "MultiSelect"] {
            assert!(!tools.split(',').any(|t| t == never), "{never}");
        }
        assert!(!args.iter().any(|a| a == "--allow-insecure-remote"));
        let env = serve_env();
        assert!(env.contains(&("ANONYMIZED_TELEMETRY", "false".into())));
        assert!(env.iter().any(|(k, v)| *k == "WINDOWS_MCP_EXCLUDE_PROCESSES" && v.contains("jarvis.exe") && v.contains("powershell.exe")));
        assert!(CONFIG_TOML.contains("consent_countdown_seconds = 0"));
    }

    #[test]
    fn lock_pins_windows_mcp_by_hash() {
        assert!(LOCK.contains("windows-mcp==0.9.1"));
        assert!(LOCK.contains("2decd3274276211490c52042ec59b2bd35dd3bc9b43416dff304502df92b4d29"));
        // Every pinned package carries a hash.
        let body: String = LOCK.lines().filter(|l| !l.trim_start().starts_with('#')).collect::<Vec<_>>().join("\n");
        let pins = body.lines().filter(|l| l.contains("==")).count();
        let hashed = body.split("==").skip(1).filter(|chunk| chunk.contains("--hash=sha256:")).count();
        assert!(pins > 50 && hashed == pins, "{pins} pins, {hashed} hashed");
    }

    #[test]
    fn installed_version_and_install_steps() {
        let names = vec!["pip-25.0.dist-info".to_string(), "windows_mcp-0.9.1.dist-info".to_string()];
        assert_eq!(installed_version(names).as_deref(), Some("0.9.1"));
        let layout = Layout::new(Path::new("C:/data"));
        let steps = install_steps(Path::new("uv.exe"), &layout);
        assert_eq!(steps.len(), 2);
        assert!(steps[1].1.iter().any(|a| a == "--require-hashes"));
    }

    #[test]
    fn frames() {
        let on = on_frame("100.90.1.2".parse().unwrap(), &"b".repeat(64));
        assert_eq!(on["url"], "http://100.90.1.2:47391/mcp");
        assert_eq!(on["version"], VERSION);
        assert_eq!(off_frame("switched off")["on"], false);
    }
}
