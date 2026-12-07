//! Dan's artifact panel: rich content Dan makes (HTML, React, Markdown, SVG,
//! Mermaid, code) with every version he sends, shown in a sandboxed frame.
//!
//! - The brain opens an artifact as a task window of kind `artifact` (a docked
//!   panel on the PC, a full-screen card on the phone). Each `update_artifact`
//!   arrives as a `window.update` carrying the next version number; the app keeps
//!   the versions so the user can flip between them.
//! - The content is rendered by the `artifact:` URI scheme served from here
//!   (`http://artifact.localhost/` on Windows and Android). Every page from it
//!   carries a strict Content-Security-Policy: no network unless the user allowed
//!   it for that artifact, no frames, no forms. The panel puts it in an
//!   `<iframe sandbox="allow-scripts">` (opaque origin: no storage, no cookies,
//!   no Tauri, no access to the panel). Libraries (React, Recharts, Lucide,
//!   Tailwind, marked, highlight.js, Mermaid) are served from inside the app.
//! - The panel's own buttons (copy, download, save to Dan's folder, network)
//!   call the commands below; the frame itself can call nothing.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;
use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, UriSchemeContext, WebviewWindow};

use crate::shared;

/// What Dan can make.
pub const TYPES: &[&str] = &["html", "react", "markdown", "svg", "mermaid", "code"];
/// Most characters in one version (the gate allows 2 MB frames from the brain). An Archify
/// diagram page, shown from a file, is about 0.9 MB.
pub const MAX_ARTIFACT_TEXT: usize = 1_600_000;
/// Versions kept per artifact on this device, oldest dropped first (the latest always stays).
const MAX_KEPT_BYTES: usize = 6 * 1024 * 1024;
const MAX_VERSIONS: usize = 100;
const MAX_VERSION: u64 = 10_000;

const FRAME_HTML: &str = include_str!("../../ui/artifact/frame.html");
const FRAME_JS: &str = include_str!("../../ui/artifact/frame.js");
const FRAME_CSS: &str = include_str!("../../ui/artifact/frame.css");
const GUARD_JS: &str = include_str!("../../ui/artifact/guard.js");

/// One artifact as this device holds it.
#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub artifact_id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub language: Option<String>,
    /// Version number -> content.
    pub versions: BTreeMap<u32, String>,
    pub latest: u32,
    /// The user let this artifact use the network (off by default; only the panel's switch sets it).
    pub network: bool,
}

/// What the panel needs to draw its controls (no content).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    window_id: String,
    title: String,
    artifact_id: String,
    #[serde(rename = "type")]
    kind: String,
    language: Option<String>,
    versions: Vec<u32>,
    latest: u32,
    network: bool,
    /// Saving to Dan's folder works only on the PC.
    can_save: bool,
}

fn valid_artifact_id(id: &str) -> bool {
    id.starts_with("art-") && id.len() <= 48 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn valid_language(l: &str) -> bool {
    !l.is_empty() && l.len() <= 32 && l.chars().all(|c| c.is_ascii_alphanumeric() || "+#._-".contains(c))
}

fn version_of(v: Option<&Value>) -> Result<u32, String> {
    match v.and_then(Value::as_u64) {
        Some(n) if (1..=MAX_VERSION).contains(&n) => Ok(n as u32),
        _ => Err(format!("artifact version must be 1 to {MAX_VERSION}")),
    }
}

fn text_of(v: Option<&Value>) -> Result<String, String> {
    match v.and_then(Value::as_str) {
        Some(t) if t.chars().count() <= MAX_ARTIFACT_TEXT => Ok(t.to_string()),
        Some(_) => Err(format!("an artifact can be at most {MAX_ARTIFACT_TEXT} characters")),
        None => Err("artifact content must be text".into()),
    }
}

impl Artifact {
    /// From a `window.open` of kind `artifact`: `content` is the latest version and
    /// `artifact.older` may carry earlier ones.
    pub fn from_open(frame: &Value) -> Result<Artifact, String> {
        let a = frame.get("artifact").and_then(Value::as_object).ok_or("an artifact window needs its artifact details")?;
        let artifact_id = a.get("artifactId").and_then(Value::as_str).filter(|id| valid_artifact_id(id)).ok_or("bad artifact id")?;
        let kind = a.get("type").and_then(Value::as_str).filter(|t| TYPES.contains(t)).ok_or("unknown artifact type")?;
        let language = match a.get("language") {
            None | Some(Value::Null) => None,
            Some(Value::String(l)) if valid_language(l) => Some(l.clone()),
            _ => return Err("bad artifact language".into()),
        };
        let latest = version_of(a.get("version"))?;
        let mut versions = BTreeMap::new();
        if let Some(older) = a.get("older") {
            let list = older.as_array().filter(|l| l.len() <= MAX_VERSIONS).ok_or("artifact older versions must be a short list")?;
            for v in list {
                let n = version_of(v.get("version"))?;
                if n >= latest {
                    return Err("an older version must be older than the latest".into());
                }
                versions.insert(n, text_of(v.get("content"))?);
            }
        }
        versions.insert(latest, text_of(frame.get("content"))?);
        let mut art = Artifact { artifact_id: artifact_id.into(), kind: kind.into(), language, versions, latest, network: false };
        art.trim();
        Ok(art)
    }

    /// A `window.update` for an artifact: a new version (or the same number again, replaced).
    pub fn apply_update(&mut self, frame: &Value) -> Result<(), String> {
        let Some(a) = frame.get("artifact") else {
            // A title-only update.
            return if frame.get("content").is_some() { Err("an artifact update needs its version".into()) } else { Ok(()) };
        };
        let n = version_of(a.get("version"))?;
        if n < self.latest {
            return Err(format!("version {n} is older than v{}", self.latest));
        }
        self.versions.insert(n, text_of(frame.get("content"))?);
        self.latest = n;
        self.trim();
        Ok(())
    }

    pub fn latest_content(&self) -> &str {
        self.versions.get(&self.latest).map(String::as_str).unwrap_or("")
    }

    fn trim(&mut self) {
        let mut total: usize = self.versions.values().map(String::len).sum();
        while (total > MAX_KEPT_BYTES || self.versions.len() > MAX_VERSIONS) && self.versions.len() > 1 {
            let Some((&oldest, _)) = self.versions.iter().next() else { break };
            if oldest == self.latest {
                break;
            }
            total -= self.versions.remove(&oldest).map(|c| c.len()).unwrap_or(0);
        }
    }
}

// ── the documents the frame loads ────────────────────────────────────────

/// The Content-Security-Policy on every artifact page. Without the user's yes:
/// scripts, styles, images and fonts only from the app itself (or inline), no
/// connections at all. Keep in step with app/artifact-lib/test/render.test.mjs.
pub fn csp(network: bool) -> String {
    let own = "artifact: http://artifact.localhost https://artifact.localhost";
    let net = if network { " https:" } else { "" };
    [
        "default-src 'none'".to_string(),
        format!("script-src 'unsafe-inline' 'unsafe-eval' {own}{net}"),
        format!("style-src 'unsafe-inline' {own}{net}"),
        format!("img-src data: blob: {own}{net}"),
        format!("font-src data: {own}{net}"),
        format!("media-src data: blob: {own}{net}"),
        format!("connect-src {}", if network { "https: wss:" } else { "'none'" }),
        "frame-src 'none'".into(),
        "worker-src blob:".into(),
        "form-action 'none'".into(),
        "base-uri 'none'".into(),
    ]
    .join("; ")
}

/// Put the guard script (removes WebRTC) first in a raw HTML artifact.
pub fn with_guard(html: &str) -> String {
    const TAG: &str = r#"<script src="/guard.js"></script>"#;
    let lower = html.to_ascii_lowercase();
    let after = |tag: &str| lower.find(tag).and_then(|i| lower[i..].find('>').map(|j| i + j + 1));
    match after("<head").or_else(|| after("<html")) {
        Some(at) => format!("{}{TAG}{}", &html[..at], &html[at..]),
        None => format!("{TAG}{html}"),
    }
}

/// The page for one version: an HTML artifact's preview is its own page (with the
/// guard put first); everything else is frame.html with the data filled in.
pub fn document(kind: &str, content: &str, language: Option<&str>, view: &str) -> String {
    if kind == "html" && view == "preview" {
        return with_guard(content);
    }
    let data = serde_json::json!({ "type": kind, "content": content, "language": language.unwrap_or(""), "view": view });
    // "<" escaped, so nothing in the content can close the data's <script> element.
    let data = data.to_string().replace('<', "\\u003c");
    FRAME_HTML.replacen("__DAN_ARTIFACT_DATA__", &data, 1)
}

/// `/v/<windowId>/<version>/<view>`
fn parse_doc_path(path: &str) -> Option<(&str, u32, &str)> {
    let mut parts = path.strip_prefix("/v/")?.split('/');
    let id = parts.next().filter(|id| crate::valid_window_id(id))?;
    let version = parts.next()?.parse::<u32>().ok()?;
    let view = parts.next().filter(|v| *v == "preview" || *v == "code")?;
    parts.next().is_none().then_some((id, version, view))
}

fn response(status: StatusCode, mime: &str, body: Vec<u8>, csp: Option<String>) -> Response<Cow<'static, [u8]>> {
    let mut r = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, mime)
        .header("X-Content-Type-Options", "nosniff")
        .header("Referrer-Policy", "no-referrer")
        .header(header::CACHE_CONTROL, if csp.is_some() { "no-store" } else { "max-age=3600" });
    if let Some(csp) = csp {
        r = r.header("Content-Security-Policy", csp);
    }
    r.body(Cow::Owned(body)).unwrap_or_else(|_| Response::new(Cow::Borrowed(&[][..])))
}

fn not_found() -> Response<Cow<'static, [u8]>> {
    response(StatusCode::NOT_FOUND, "text/plain", b"not found".to_vec(), Some(csp(false)))
}

/// The `artifact:` URI scheme.
pub fn serve(ctx: UriSchemeContext<'_, tauri::Wry>, request: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let app = ctx.app_handle();
    let path = request.uri().path();
    match path {
        "/frame.js" => return response(StatusCode::OK, "text/javascript", FRAME_JS.into(), None),
        "/guard.js" => return response(StatusCode::OK, "text/javascript", GUARD_JS.into(), None),
        "/frame.css" => return response(StatusCode::OK, "text/css", FRAME_CSS.into(), None),
        _ => {}
    }
    if let Some(name) = path.strip_prefix("/lib/") {
        if name.is_empty() || name.starts_with('.') || !name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
            return not_found();
        }
        let mime = if name.ends_with(".css") { "text/css" } else { "text/javascript" };
        return match app.asset_resolver().get(format!("artifact/lib/{name}")) {
            Some(asset) => response(StatusCode::OK, mime, asset.bytes().to_vec(), None),
            None => not_found(),
        };
    }
    let Some((id, version, view)) = parse_doc_path(path) else { return not_found() };
    let page = {
        let state = shared(app);
        let windows = state.windows.lock().unwrap();
        windows.get(id).and_then(|w| w.artifact.as_ref()).and_then(|a| {
            a.versions.get(&version).map(|content| (document(&a.kind, content, a.language.as_deref(), view), a.network))
        })
    };
    match page {
        Some((body, network)) => response(StatusCode::OK, "text/html; charset=utf-8", body.into_bytes(), Some(csp(network))),
        None => not_found(),
    }
}

// ── file names ───────────────────────────────────────────────────────────

pub fn slug(title: &str) -> String {
    let mut out = String::new();
    for c in title.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
        if out.len() >= 60 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() {
        "artifact".into()
    } else {
        out
    }
}

pub fn extension(kind: &str, language: Option<&str>) -> &'static str {
    match kind {
        "html" => "html",
        "react" => "jsx",
        "markdown" => "md",
        "svg" => "svg",
        "mermaid" => "mmd",
        _ => match language.unwrap_or("").to_ascii_lowercase().as_str() {
            "python" | "py" => "py",
            "rust" | "rs" => "rs",
            "javascript" | "js" => "js",
            "typescript" | "ts" => "ts",
            "tsx" => "tsx",
            "jsx" => "jsx",
            "json" => "json",
            "bash" | "sh" | "shell" | "zsh" => "sh",
            "powershell" | "ps1" | "pwsh" => "ps1",
            "bat" | "batch" | "cmd" => "bat",
            "sql" => "sql",
            "css" => "css",
            "html" => "html",
            "xml" => "xml",
            "yaml" | "yml" => "yaml",
            "toml" => "toml",
            "c" => "c",
            "cpp" | "c++" => "cpp",
            "csharp" | "c#" | "cs" => "cs",
            "java" => "java",
            "go" => "go",
            "kotlin" | "kt" => "kt",
            "swift" => "swift",
            "ruby" | "rb" => "rb",
            "php" => "php",
            "markdown" | "md" => "md",
            _ => "txt",
        },
    }
}

pub fn file_name(title: &str, kind: &str, language: Option<&str>, version: u32) -> String {
    format!("{}-v{version}.{}", slug(title), extension(kind, language))
}

/// `name`, or `name (2)`, `name (3)`... so a download never replaces a file.
fn unique_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = name.rsplit_once('.').unwrap_or((name, ""));
    (2..1000)
        .map(|n| dir.join(if ext.is_empty() { format!("{stem} ({n})") } else { format!("{stem} ({n}).{ext}") }))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

// ── commands for the panel ───────────────────────────────────────────────

/// Which artifact a call is about. A task window (PC) may only ask about itself;
/// the phone page names the card.
fn target(window: &WebviewWindow, window_id: Option<String>) -> Result<String, String> {
    let label = window.label();
    if label.starts_with("w-") {
        return Ok(label.to_string());
    }
    #[cfg(mobile)]
    if label == "orb" {
        return window_id.filter(|id| crate::valid_window_id(id)).ok_or_else(|| "Which artifact?".to_string());
    }
    let _ = window_id;
    Err("Not allowed here.".into())
}

/// The title, artifact and content of one version.
fn version_of_window(app: &AppHandle, id: &str, version: Option<u32>) -> Result<(String, Artifact, u32, String), String> {
    let state = shared(app);
    let windows = state.windows.lock().unwrap();
    let w = windows.get(id).ok_or("This artifact is closed.")?;
    let a = w.artifact.as_ref().ok_or("This window is not an artifact.")?;
    let n = version.unwrap_or(a.latest);
    let content = a.versions.get(&n).cloned().ok_or_else(|| format!("Version {n} is not on this device."))?;
    Ok((w.title.clone(), a.clone(), n, content))
}

#[tauri::command]
pub fn artifact_info(window: WebviewWindow, app: AppHandle, window_id: Option<String>) -> Result<Info, String> {
    let id = target(&window, window_id)?;
    let state = shared(&app);
    let windows = state.windows.lock().unwrap();
    let w = windows.get(&id).ok_or("This artifact is closed.")?;
    let a = w.artifact.as_ref().ok_or("This window is not an artifact.")?;
    Ok(Info {
        window_id: id.clone(),
        title: w.title.clone(),
        artifact_id: a.artifact_id.clone(),
        kind: a.kind.clone(),
        language: a.language.clone(),
        versions: a.versions.keys().copied().collect(),
        latest: a.latest,
        network: a.network,
        can_save: cfg!(desktop),
    })
}

/// One version's source, for Copy.
#[tauri::command]
pub fn artifact_source(window: WebviewWindow, app: AppHandle, window_id: Option<String>, version: Option<u32>) -> Result<String, String> {
    let id = target(&window, window_id)?;
    Ok(version_of_window(&app, &id, version)?.3)
}

/// Let this artifact use the network, or take that back. Only the user's switch on
/// the panel calls this; nothing from the brain can.
#[tauri::command]
pub fn artifact_network(window: WebviewWindow, app: AppHandle, window_id: Option<String>, allow: bool) -> Result<bool, String> {
    let id = target(&window, window_id)?;
    let state = shared(&app);
    let mut windows = state.windows.lock().unwrap();
    let a = windows.get_mut(&id).and_then(|w| w.artifact.as_mut()).ok_or("This artifact is closed.")?;
    a.network = allow;
    crate::log_line(&app, &format!("artifact {} network {}", a.artifact_id, if allow { "allowed by the user" } else { "off" }));
    Ok(allow)
}

fn download_dir(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(mobile)]
    {
        // The phone's public Download folder, where the Files app shows it.
        let public = PathBuf::from("/storage/emulated/0/Download/Dan");
        if std::fs::create_dir_all(&public).is_ok() {
            return Ok(public);
        }
    }
    let dir = app.path().download_dir().map_err(|e| format!("No Downloads folder: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("Could not open the Downloads folder: {e}"))?;
    Ok(dir)
}

/// Save one version's source in Downloads. Returns where it went.
#[tauri::command]
pub fn artifact_download(window: WebviewWindow, app: AppHandle, window_id: Option<String>, version: Option<u32>) -> Result<String, String> {
    let id = target(&window, window_id)?;
    let (title, a, n, content) = version_of_window(&app, &id, version)?;
    let dir = download_dir(&app)?;
    let path = unique_path(&dir, &file_name(&title, &a.kind, a.language.as_deref(), n));
    std::fs::write(&path, content).map_err(|e| format!("Could not save it: {e}"))?;
    crate::log_line(&app, &format!("artifact {} v{n} downloaded to {}", a.artifact_id, path.display()));
    Ok(path.display().to_string())
}

/// Save one version in Dan's folder (Artifacts\...), after a yes on the orb.
#[cfg(desktop)]
#[tauri::command]
pub fn artifact_save(window: WebviewWindow, app: AppHandle, version: Option<u32>) -> Result<String, String> {
    let id = target(&window, None)?;
    let (title, a, n, content) = version_of_window(&app, &id, version)?;
    let path = format!("Artifacts/{}", file_name(&title, &a.kind, a.language.as_deref(), n));
    crate::files::ask_local_save(&app, &id, &path, content, &format!("{title} (v{n})"))?;
    Ok(path)
}

/// Put the panel back beside the orb's chat.
#[cfg(desktop)]
#[tauri::command]
pub fn artifact_dock(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    let id = target(&window, None)?;
    let win = app.get_webview_window(&id).ok_or("This artifact is closed.")?;
    let _ = win.set_fullscreen(false);
    crate::wm::dock(&app, &win)
}

#[cfg(desktop)]
#[tauri::command]
pub fn artifact_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    target(&window, None)?;
    let on = !window.is_fullscreen().unwrap_or(false);
    window.set_fullscreen(on).map_err(|e| e.to_string())?;
    Ok(on)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn open(content: &str) -> Value {
        json!({ "type": "window.open", "windowId": "w-1", "kind": "artifact", "title": "Calc", "content": content,
                "artifact": { "artifactId": "art-1a2b", "type": "react", "version": 1 } })
    }

    #[test]
    fn keeps_versions_and_flips() {
        let mut a = Artifact::from_open(&open("v1")).unwrap();
        assert_eq!((a.latest, a.latest_content()), (1, "v1"));
        a.apply_update(&json!({ "content": "v2", "artifact": { "version": 2 } })).unwrap();
        a.apply_update(&json!({ "content": "v3", "artifact": { "version": 3 } })).unwrap();
        assert_eq!(a.versions.keys().copied().collect::<Vec<_>>(), vec![1, 2, 3]);
        assert_eq!(a.versions[&2], "v2");
        assert!(a.apply_update(&json!({ "content": "old", "artifact": { "version": 2 } })).is_err());
        assert!(a.apply_update(&json!({ "content": "no version" })).is_err());
        assert!(a.apply_update(&json!({ "title": "Renamed" })).is_ok());
        assert!(!a.network, "network starts off");
    }

    #[test]
    fn reopened_artifacts_bring_older_versions() {
        let mut f = open("v3");
        f["artifact"]["version"] = json!(3);
        f["artifact"]["older"] = json!([{ "version": 1, "content": "v1" }, { "version": 2, "content": "v2" }]);
        let a = Artifact::from_open(&f).unwrap();
        assert_eq!(a.versions.len(), 3);
        f["artifact"]["older"] = json!([{ "version": 3, "content": "same" }]);
        assert!(Artifact::from_open(&f).is_err());
    }

    #[test]
    fn refuses_bad_artifacts() {
        let mut f = open("x");
        f["artifact"]["type"] = json!("exe");
        assert!(Artifact::from_open(&f).is_err());
        let mut f = open("x");
        f["artifact"]["artifactId"] = json!("../etc");
        assert!(Artifact::from_open(&f).is_err());
        let mut f = open("x");
        f["artifact"]["language"] = json!("rust\"><script>");
        assert!(Artifact::from_open(&f).is_err());
        assert!(Artifact::from_open(&open(&"x".repeat(MAX_ARTIFACT_TEXT + 1))).is_err());
        let mut f = open("x");
        f["artifact"]["version"] = json!(0);
        assert!(Artifact::from_open(&f).is_err());
    }

    #[test]
    fn old_versions_are_dropped_when_too_big() {
        let big = "x".repeat(MAX_ARTIFACT_TEXT);
        let mut a = Artifact::from_open(&open(&big)).unwrap();
        for n in 2..=30 {
            a.apply_update(&json!({ "content": big, "artifact": { "version": n } })).unwrap();
        }
        assert!(a.versions.values().map(String::len).sum::<usize>() <= MAX_KEPT_BYTES);
        assert_eq!(a.latest, 30);
        assert!(a.versions.contains_key(&30));
        assert!(!a.versions.contains_key(&1));
    }

    #[test]
    fn network_is_off_unless_allowed() {
        let off = csp(false);
        assert!(off.contains("connect-src 'none'"));
        assert!(!off.contains(" https: ") && !off.contains(" https:;"), "no https: source without the user");
        assert!(off.contains("frame-src 'none'"));
        assert!(off.contains("form-action 'none'"));
        let on = csp(true);
        assert!(on.contains("connect-src https: wss:"));
    }

    #[test]
    fn data_cannot_break_out_of_its_script_element() {
        let doc = document("markdown", "</script><script>alert(1)</script>", None, "preview");
        assert!(!doc.contains("</script><script>alert(1)"));
        assert!(doc.contains("\\u003c/script>"));
        assert!(!doc.contains("__DAN_ARTIFACT_DATA__"));
        // An HTML artifact's code view is the frame too, never the page itself.
        let code = document("html", "<b>hi</b>", None, "code");
        assert!(code.contains("frame.js"));
    }

    #[test]
    fn guard_goes_first_in_html() {
        assert!(with_guard("<!doctype html><html><head><title>x</title></head>").starts_with("<!doctype html><html><head><script src=\"/guard.js\">"));
        assert!(with_guard("<HTML lang=en><body>").starts_with("<HTML lang=en><script"));
        assert!(with_guard("<p>bare</p>").starts_with("<script src=\"/guard.js\"></script><p>"));
    }

    #[test]
    fn paths_and_names() {
        assert_eq!(parse_doc_path("/v/w-ab12/3/preview"), Some(("w-ab12", 3, "preview")));
        assert_eq!(parse_doc_path("/v/w-ab12/3/code"), Some(("w-ab12", 3, "code")));
        assert_eq!(parse_doc_path("/v/w-ab12/3/raw"), None);
        assert_eq!(parse_doc_path("/v/../3/preview"), None);
        assert_eq!(parse_doc_path("/v/w-ab12/3/preview/x"), None);
        assert_eq!(file_name("Sales chart: Q1/Q2!", "react", None, 2), "sales-chart-q1-q2-v2.jsx");
        assert_eq!(file_name("???", "code", Some("Python"), 1), "artifact-v1.py");
        assert_eq!(file_name("Notes", "markdown", None, 4), "notes-v4.md");
        assert_eq!(extension("mermaid", None), "mmd");
    }

    #[test]
    fn downloads_never_replace_a_file() {
        let dir = std::env::temp_dir().join(format!("dan-artifact-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = unique_path(&dir, "calc-v1.html");
        std::fs::write(&a, "1").unwrap();
        let b = unique_path(&dir, "calc-v1.html");
        assert!(b.ends_with("calc-v1 (2).html"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
