//! Dan's folder on the PC (Stage A of PC access).
//!
//! The brain on the server asks for file actions with `fs.command` frames.
//! Everything that keeps those actions safe runs here, on the PC:
//!
//! - the path guard ([`guard`]): one root folder, nothing outside it after
//!   links and junctions are followed, no keys, passwords or system folders;
//! - approvals: a change (write, append, save, move, copy, delete, new folder) runs
//!   only with the id of an approval card the user said yes to on this PC's
//!   orb, for exactly that action (same paths, same content), once, within
//!   two minutes. The card's details come from the PC's own copy of the action;
//! - size limits, the Recycle Bin for deletes, the pause switch;
//! - the audit log, `.dan-audit.log` in the root, which Dan may read but not change.
//!
//! This crate has no Tauri code, so its tests run anywhere (`cargo test`).

pub mod extract;
pub mod guard;
pub mod sync;

use std::collections::HashMap;
use std::io::{Read, Write as _};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub use guard::{Resolved, Root, AUDIT_LOG};

/// Largest file Dan may read (before extracting text).
pub const MAX_READ_BYTES: u64 = 10 * 1024 * 1024;
/// Largest content one write or append may carry.
pub const MAX_WRITE_BYTES: usize = 5 * 1024 * 1024;
/// Most characters one read returns.
pub const MAX_READ_CHARS: usize = 20_000;
/// Results must fit in one frame back to the server (64 KB, with room to spare).
const MAX_RESULT_TEXT_BYTES: usize = 44 * 1024;
const MAX_LIST_ENTRIES: usize = 300;
const MAX_SEARCH_RESULTS: usize = 50;
const MAX_SEARCH_FILES: usize = 5_000;
const MAX_SEARCH_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_DEPTH: usize = 10;
/// How long a yes on the orb stays good for its one action.
pub const APPROVAL_TTL: Duration = Duration::from_secs(120);

/// The tools Dan has. The first four only read.
pub const READ_OPS: &[&str] = &["list", "read", "search", "info"];
/// `save` puts a whole file in place from bytes (base64), e.g. a PDF: its card names the size,
/// and the approval is bound to the bytes' SHA-256 and length.
pub const CHANGE_OPS: &[&str] = &["write", "append", "save", "move", "copy", "delete", "mkdir"];
/// Largest file one `save` may carry (it travels in one frame from the server).
pub const MAX_SAVE_BYTES: usize = 1_400_000;

pub fn needs_approval(op: &str) -> bool {
    CHANGE_OPS.contains(&op)
}

pub fn sha256_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn str_arg<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn need_str<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    str_arg(args, key).ok_or_else(|| format!("{key} is missing"))
}

/// The bytes of a `save` command (`data`, base64), within the limit.
fn save_bytes(args: &Value) -> Result<Vec<u8>, String> {
    use base64::Engine as _;
    let data = need_str(args, "data")?;
    if data.len() > MAX_SAVE_BYTES / 3 * 4 + 4 {
        return Err("the file is larger than the 1.4 MB save limit".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|_| "data is not base64".to_string())?;
    if bytes.len() > MAX_SAVE_BYTES {
        return Err("the file is larger than the 1.4 MB save limit".into());
    }
    Ok(bytes)
}

/// What a `save` approval is bound to: "<sha256 hex>:<length>". From the command's bytes
/// (`data`), or from the card's action (`sha256` and `bytes`, no data).
fn save_fingerprint(args: &Value) -> Result<String, String> {
    if args.get("data").is_some() {
        let bytes = save_bytes(args)?;
        let hex: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
        return Ok(format!("{hex}:{}", bytes.len()));
    }
    let sha = need_str(args, "sha256")?;
    if sha.len() != 64 || !sha.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) {
        return Err("sha256 must be 64 lower-case hex characters".into());
    }
    let len = args.get("bytes").and_then(Value::as_u64).ok_or("bytes is missing")?;
    if len as usize > MAX_SAVE_BYTES {
        return Err("the file is larger than the 1.4 MB save limit".into());
    }
    Ok(format!("{sha}:{len}"))
}

/// One change, as the user approved it: normalized paths and a hash of the content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Action {
    pub op: String,
    pub path: String,
    pub dst: Option<String>,
    pub sha256: Option<String>,
}

impl Action {
    /// The change an `fs.command` (or an approval card's `action`, same fields) asks for.
    /// Read-only ops give None.
    pub fn of(op: &str, args: &Value) -> Result<Option<Action>, String> {
        if !needs_approval(op) {
            return Ok(None);
        }
        let path = guard::display(&guard::split(need_str(args, "path")?)?);
        let dst = match op {
            "move" | "copy" => Some(guard::display(&guard::split(need_str(args, "dst")?)?)),
            _ => None,
        };
        let sha256 = match op {
            "write" | "append" => Some(sha256_hex(need_str(args, "content")?)),
            "save" => Some(save_fingerprint(args)?),
            _ => None,
        };
        Ok(Some(Action { op: op.to_string(), path, dst, sha256 }))
    }
}

/// What the orb's approval card shows, written by the PC from its own copy of the action.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Card {
    pub title: String,
    pub detail: String,
}

fn size_text(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{bytes} bytes")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MB", bytes as f64 / 1024.0 / 1024.0)
    }
}

fn first_lines(content: &str) -> String {
    let mut out: String = content.lines().take(6).collect::<Vec<_>>().join("\n");
    if out.chars().count() > 400 {
        out = out.chars().take(400).collect::<String>() + "…";
    } else if content.lines().count() > 6 {
        out.push_str("\n…");
    }
    out
}

pub fn card_for(action: &Action, args: &Value, device: &str) -> Card {
    let content = str_arg(args, "content").unwrap_or("");
    let folder = if device == "phone" { "the phone's Dan folder" } else { "your Dan folder" };
    let dst = action.dst.clone().unwrap_or_default();
    let title = match action.op.as_str() {
        "write" => format!("Save {} in {folder} ({})", action.path, size_text(content.len())),
        "append" => format!("Add to {} in {folder} ({})", action.path, size_text(content.len())),
        "save" => {
            // The size the approval is bound to (from the PC's own copy of the action).
            let len = action.sha256.as_deref().and_then(|f| f.rsplit(':').next()).and_then(|n| n.parse().ok()).unwrap_or(0);
            format!("Save {} in {folder} ({})", action.path, size_text(len))
        }
        "move" => format!("Move {} to {}", action.path, dst),
        "copy" => format!("Copy {} to {}", action.path, dst),
        "delete" if device == "phone" => format!("Move {} to Dan's bin on the phone", action.path),
        "delete" => format!("Send {} to the Recycle Bin", action.path),
        "mkdir" => format!("Make the folder {} in {folder}", action.path),
        other => format!("{other} {}", action.path),
    };
    let detail = if content.is_empty() { String::new() } else { first_lines(content) };
    Card { title, detail }
}

/// Approval cards the orb showed for file actions, and the ones the user said yes to.
#[derive(Default)]
pub struct Approvals {
    shown: HashMap<String, Action>,
    granted: HashMap<String, (Action, Instant)>,
}

impl Approvals {
    pub fn shown(&mut self, approval_id: &str, action: Action) {
        if self.shown.len() > 32 {
            self.shown.clear();
        }
        self.shown.insert(approval_id.to_string(), action);
    }

    /// The user answered a card. Returns the file action it was about, if any.
    pub fn answered(&mut self, approval_id: &str, yes: bool) -> Option<Action> {
        let action = self.shown.remove(approval_id)?;
        if yes {
            self.granted.retain(|_, (_, at)| at.elapsed() < APPROVAL_TTL);
            self.granted.insert(approval_id.to_string(), (action.clone(), Instant::now()));
        }
        Some(action)
    }

    /// Use up a yes: it must exist, be fresh, and be for exactly this action.
    pub fn take(&mut self, approval_id: Option<&str>, action: &Action) -> Result<(), String> {
        let id = approval_id.ok_or("this change needs your yes on the orb, and none was given")?;
        let (approved, at) = self.granted.remove(id).ok_or("this change was not approved on the orb (or the approval was already used)")?;
        if at.elapsed() >= APPROVAL_TTL {
            return Err("the approval on the orb has expired; ask again".into());
        }
        if &approved != action {
            return Err("this change is not the one approved on the orb".into());
        }
        Ok(())
    }
}

/// UTC time as 2026-12-05T19:38:19Z.
pub fn iso_utc(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3_600, rem % 3_600 / 60, rem % 60)
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn secs_of(t: std::io::Result<SystemTime>) -> Value {
    t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(Value::Null, |d| json!(d.as_secs()))
}

/// Where the folder lives, and how deletes are kept.
#[derive(Clone, Debug)]
pub struct Options {
    /// "pc" or "phone": marked on every audit line.
    pub device: &'static str,
    /// Where deletes go when there is no Recycle Bin (the phone): a folder outside the root.
    /// None uses the system's Recycle Bin.
    pub bin: Option<PathBuf>,
    /// Where sync keeps what both folders held after the last sync (outside the
    /// Dan folder). None: this device cannot sync.
    pub sync_state: Option<PathBuf>,
}

impl Default for Options {
    fn default() -> Self {
        Options { device: "pc", bin: None, sync_state: None }
    }
}

/// One line in the audit log: time, device, tool, path, whether it was approved, and the result.
pub fn audit(root: &Root, device: &str, tool: &str, path: &str, approved: &str, result: &str) {
    audit_by(root, device, None, tool, path, approved, result);
}

/// A helper label as the brain sent it, if it is short and plain; anything else is dropped.
fn clean_actor(actor: &str) -> Option<String> {
    let ok = !actor.is_empty() && actor.len() <= 40 && actor.chars().all(|c| c.is_ascii_alphanumeric() || " ()-".contains(c));
    ok.then(|| actor.to_string())
}

/// The same, naming who acted when it was one of Dan's helpers ("by": "Helper h1 (files)").
pub fn audit_by(root: &Root, device: &str, actor: Option<&str>, tool: &str, path: &str, approved: &str, result: &str) {
    let mut line = json!({
        "time": iso_utc(now_secs()),
        "device": device,
        "tool": format!("fs_{tool}"),
        "path": path,
        "approved": approved,
        "result": result.chars().take(300).collect::<String>(),
    });
    if let Some(actor) = actor.and_then(clean_actor) {
        line["by"] = json!(actor);
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(root.real.join(AUDIT_LOG)) {
        let _ = writeln!(file, "{line}");
    }
}

/// The Dan folder and its switches, as the app keeps them.
pub struct Files {
    root: Result<Root, String>,
    paused: bool,
    /// Keep this folder the same as the other device's (switched on by the user, on this device).
    sync: bool,
    options: Options,
    pub approvals: Approvals,
}

/// A checked command, ready to run without holding the app's lock.
pub struct Job {
    root: Root,
    options: Options,
    op: String,
    args: Value,
    approved: &'static str,
    actor: Option<String>,
}

/// The path an audit line names for a command.
fn audit_path(op: &str, args: &Value) -> String {
    let path = str_arg(args, "path").unwrap_or(".");
    match (op, str_arg(args, "dst")) {
        ("move" | "copy", Some(dst)) => format!("{path} -> {dst}"),
        ("sync_rename", _) => format!("{path} -> {}", str_arg(args, "to").unwrap_or("")),
        _ => path.to_string(),
    }
    .chars()
    .take(500)
    .collect()
}

impl Files {
    pub fn new(chosen: &Path, home: Option<&Path>, paused: bool) -> Files {
        Files::with_options(chosen, home, paused, Options::default())
    }

    pub fn with_options(chosen: &Path, home: Option<&Path>, paused: bool, options: Options) -> Files {
        Files { root: Root::open(chosen, home), paused, sync: false, options, approvals: Approvals::default() }
    }

    pub fn set_root(&mut self, chosen: &Path, home: Option<&Path>) -> Result<(), String> {
        let root = Root::open(chosen, home)?;
        let moved = self.root.as_ref().map_or(true, |old| old.real != root.real);
        // What the old folder held says nothing about the new one: forget it, so sync
        // merges the two folders (copies both ways) instead of reading the difference as deletes.
        if moved {
            if let Some(state) = &self.options.sync_state {
                let _ = std::fs::remove_file(state);
            }
        }
        self.root = Ok(root);
        Ok(())
    }

    pub fn set_paused(&mut self, paused: bool) {
        self.paused = paused;
        if let Ok(root) = &self.root {
            audit(root, self.options.device, "pause", ".", "user", if paused { "file access paused" } else { "file access resumed" });
        }
    }

    pub fn paused(&self) -> bool {
        self.paused
    }

    /// The user's sync switch on this device. Dan has no tool that changes it.
    pub fn set_sync(&mut self, on: bool) {
        if self.sync == on {
            return;
        }
        self.sync = on;
        if let Ok(root) = &self.root {
            audit(root, self.options.device, "sync", ".", "user", if on { "sync with the other device switched on" } else { "sync switched off" });
        }
    }

    pub fn sync_on(&self) -> bool {
        self.sync
    }

    pub fn root(&self) -> Result<&Root, &String> {
        self.root.as_ref()
    }

    /// An approval card arrived for a file action: remember the action and
    /// write the card's text from it. Returns None if it is not a valid file action.
    pub fn approval_shown(&mut self, approval_id: &str, action: &Value) -> Option<Card> {
        let op = str_arg(action, "op")?;
        let parsed = Action::of(op, action).ok()??;
        let card = card_for(&parsed, action, self.options.device);
        self.approvals.shown(approval_id, parsed);
        Some(card)
    }

    /// The user answered a card; a no on a file action goes in the audit log.
    pub fn approval_answered(&mut self, approval_id: &str, yes: bool) {
        if let Some(action) = self.approvals.answered(approval_id, yes) {
            if !yes {
                if let Ok(root) = &self.root {
                    let path = match &action.dst {
                        Some(dst) => format!("{} -> {dst}", action.path),
                        None => action.path.clone(),
                    };
                    audit(root, self.options.device, &action.op, &path, "no", "declined on the orb; nothing changed");
                }
            }
        }
    }

    /// Check a command: switch, folder, approval. Refusals are logged here.
    pub fn begin(&mut self, op: &str, args: &Value, approval_id: Option<&str>) -> Result<Job, String> {
        self.begin_as(op, args, approval_id, None)
    }

    /// The same, for a command one of Dan's helpers sent: its audit lines name the helper.
    pub fn begin_as(&mut self, op: &str, args: &Value, approval_id: Option<&str>, actor: Option<&str>) -> Result<Job, String> {
        if sync::is_sync_op(op) {
            return self.begin_sync(op, args);
        }
        if !READ_OPS.contains(&op) && !CHANGE_OPS.contains(&op) {
            return Err(format!("unknown file tool {op}"));
        }
        let root = match &self.root {
            Ok(root) => root.clone(),
            Err(e) => return Err(format!("the Dan folder is not available: {e}")),
        };
        let device = self.options.device;
        let refuse = |why: String, approved: &str| {
            audit_by(&root, device, actor, op, &audit_path(op, args), approved, &format!("refused: {why}"));
            Err(why)
        };
        if self.paused {
            return refuse("file access is paused on the orb".into(), "paused");
        }
        let approved = if needs_approval(op) {
            let action = match Action::of(op, args) {
                Ok(Some(a)) => a,
                Ok(None) => unreachable!("change ops always have an action"),
                Err(e) => return refuse(e, "n/a"),
            };
            if let Err(e) = self.approvals.take(approval_id, &action) {
                return refuse(e, "missing");
            }
            "yes"
        } else {
            "not needed"
        };
        Ok(Job { root, options: self.options.clone(), op: op.to_string(), args: args.clone(), approved, actor: actor.and_then(clean_actor) })
    }

    /// A sync step from the brain: only with the user's sync switch on, and never while paused.
    fn begin_sync(&mut self, op: &str, args: &Value) -> Result<Job, String> {
        let root = match &self.root {
            Ok(root) => root.clone(),
            Err(e) => return Err(format!("the Dan folder is not available: {e}")),
        };
        let why = if self.paused {
            Some("file access is paused on this device")
        } else if !self.sync {
            Some("sync is off on this device")
        } else if self.options.sync_state.is_none() {
            Some("this device cannot sync")
        } else {
            None
        };
        if let Some(why) = why {
            // Only changes are logged: the brain asks for the folder list every half minute.
            if sync::changes(op, args) {
                audit(&root, self.options.device, op, &audit_path(op, args), "sync", &format!("refused: {why}"));
            }
            return Err(why.into());
        }
        Ok(Job { root, options: self.options.clone(), op: op.to_string(), args: args.clone(), approved: "sync (switched on)", actor: None })
    }

    /// Check and run in one go (tests, and callers that do not mind the lock).
    pub fn command(&mut self, op: &str, args: &Value, approval_id: Option<&str>) -> Result<Value, String> {
        self.begin(op, args, approval_id)?.run()
    }
}

impl Job {
    /// Do the file work and log the result.
    pub fn run(self) -> Result<Value, String> {
        if sync::is_sync_op(&self.op) {
            let result = sync::run(&self.root, &self.options, &self.op, &self.args);
            if sync::changes(&self.op, &self.args) {
                let outcome = match &result {
                    Ok(v) => v.get("summary").and_then(Value::as_str).unwrap_or("ok").to_string(),
                    Err(e) => format!("failed: {e}"),
                };
                audit(&self.root, self.options.device, &self.op, &audit_path(&self.op, &self.args), self.approved, &outcome);
            }
            return result;
        }
        let result = run_op(&self.root, &self.options, &self.op, &self.args);
        let outcome = match &result {
            Ok(v) => v.get("summary").and_then(Value::as_str).unwrap_or("ok").to_string(),
            Err(e) => format!("failed: {e}"),
        };
        audit_by(&self.root, self.options.device, self.actor.as_deref(), &self.op, &audit_path(&self.op, &self.args), self.approved, &outcome);
        result
    }
}

fn run_op(root: &Root, options: &Options, op: &str, args: &Value) -> Result<Value, String> {
    match op {
        "list" => list(root, str_arg(args, "path").unwrap_or("."), args.get("depth").and_then(Value::as_u64).unwrap_or(1)),
        "read" => read(root, need_str(args, "path")?, args.get("max_chars").and_then(Value::as_u64)),
        "search" => search(root, need_str(args, "query")?, str_arg(args, "path").unwrap_or(".")),
        "info" => info(root, need_str(args, "path")?),
        "write" => write(root, need_str(args, "path")?, need_str(args, "content")?, false),
        "append" => write(root, need_str(args, "path")?, need_str(args, "content")?, true),
        "save" => save(root, need_str(args, "path")?, &save_bytes(args)?),
        "move" => move_or_copy(root, need_str(args, "path")?, need_str(args, "dst")?, false),
        "copy" => move_or_copy(root, need_str(args, "path")?, need_str(args, "dst")?, true),
        "delete" => delete(root, options, need_str(args, "path")?),
        "mkdir" => mkdir(root, need_str(args, "path")?),
        _ => Err(format!("unknown file tool {op}")),
    }
}

fn kind_of(meta: &std::fs::Metadata) -> &'static str {
    if meta.file_type().is_symlink() {
        "link"
    } else if meta.is_dir() {
        "folder"
    } else {
        "file"
    }
}

/// Entries of a folder, sorted, without following links. Protected names are left out.
fn entries(root: &Root, dir: &Path) -> Vec<(PathBuf, String, std::fs::Metadata)> {
    let Ok(read) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<_> = read
        .filter_map(Result::ok)
        .filter_map(|e| {
            let path = e.path();
            let shown = root.shown_entry(&path)?;
            let meta = std::fs::symlink_metadata(&path).ok()?;
            Some((path, shown, meta))
        })
        .collect();
    out.sort_by_key(|e| e.1.to_lowercase());
    out
}

fn list(root: &Root, path: &str, depth: u64) -> Result<Value, String> {
    let dir = root.existing(path)?;
    if !dir.path.is_dir() {
        return Err(format!("{} is a file, not a folder", dir.shown));
    }
    let depth = depth.clamp(1, 3) as usize;
    let mut items = Vec::new();
    let mut truncated = false;
    let mut stack = vec![(dir.path.clone(), 1usize)];
    while let Some((folder, level)) = stack.pop() {
        for (p, shown, meta) in entries(root, &folder) {
            if items.len() >= MAX_LIST_ENTRIES {
                truncated = true;
                break;
            }
            let kind = kind_of(&meta);
            items.push(json!({
                "path": shown, "kind": kind,
                "size": if kind == "file" { json!(meta.len()) } else { Value::Null },
                "modified": secs_of(meta.modified()),
            }));
            if kind == "folder" && level < depth {
                stack.push((p, level + 1));
            }
        }
    }
    items.sort_by(|a, b| a["path"].as_str().unwrap_or("").to_lowercase().cmp(&b["path"].as_str().unwrap_or("").to_lowercase()));
    let summary = format!("listed {} entries", items.len());
    Ok(json!({ "path": dir.shown, "entries": items, "truncated": truncated, "summary": summary }))
}

fn read_bytes(path: &Path, max: u64) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("could not open the file: {e}"))?;
    let mut bytes = Vec::new();
    file.take(max + 1).read_to_end(&mut bytes).map_err(|e| format!("could not read the file: {e}"))?;
    if bytes.len() as u64 > max {
        return Err(format!("the file is larger than {} MB", max / 1024 / 1024));
    }
    Ok(bytes)
}

/// At most `max_chars` characters and the frame budget in bytes.
fn clip(text: &str, max_chars: usize) -> (String, bool) {
    let mut out = String::new();
    for (count, c) in text.chars().enumerate() {
        if count >= max_chars || out.len() + c.len_utf8() > MAX_RESULT_TEXT_BYTES {
            return (out, true);
        }
        out.push(c);
    }
    (out, false)
}

fn read(root: &Root, path: &str, max_chars: Option<u64>) -> Result<Value, String> {
    let file = root.existing(path)?;
    if file.path.is_dir() {
        return Err(format!("{} is a folder; use fs_list", file.shown));
    }
    let size = std::fs::metadata(&file.path).map(|m| m.len()).unwrap_or(0);
    if size > MAX_READ_BYTES {
        return Err(format!("{} is {}, more than the 10 MB read limit", file.shown, size_text(size as usize)));
    }
    let bytes = read_bytes(&file.path, MAX_READ_BYTES)?;
    let (text, from) = extract::text_of(&file.path, &bytes)?.into_parts();
    let max = max_chars.map_or(MAX_READ_CHARS, |m| (m as usize).clamp(1, MAX_READ_CHARS));
    let total = text.chars().count();
    let (text, truncated) = clip(&text, max);
    let summary = format!("read {} characters", text.chars().count());
    Ok(json!({
        "path": file.shown, "text": text, "chars": total, "truncated": truncated, "size": size,
        "extractedFrom": from, "summary": summary,
    }))
}

fn search(root: &Root, query: &str, path: &str) -> Result<Value, String> {
    let query = query.trim();
    if query.is_empty() || query.chars().count() > 200 {
        return Err("the search needs 1 to 200 characters".into());
    }
    let needle = query.to_lowercase();
    let start = root.existing(path)?;
    let mut results = Vec::new();
    let mut scanned = 0usize;
    let mut truncated = false;
    let mut stack = vec![(start.path.clone(), 0usize)];
    'walk: while let Some((folder, level)) = stack.pop() {
        let found = if folder.is_dir() { entries(root, &folder) } else {
            let meta = std::fs::symlink_metadata(&folder).map_err(|e| e.to_string())?;
            vec![(folder.clone(), start.shown.clone(), meta)]
        };
        for (p, shown, meta) in found {
            if results.len() >= MAX_SEARCH_RESULTS || scanned >= MAX_SEARCH_FILES {
                truncated = true;
                break 'walk;
            }
            let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
            match kind_of(&meta) {
                "folder" => {
                    if name.contains(&needle) {
                        results.push(json!({ "path": shown, "line": 0, "excerpt": "(folder name matches)" }));
                    }
                    if level < MAX_DEPTH {
                        stack.push((p, level + 1));
                    }
                }
                // The audit log would match every search for a path Dan used; read it with fs_read.
                "file" if shown.eq_ignore_ascii_case(AUDIT_LOG) => {}
                "file" => {
                    scanned += 1;
                    if name.contains(&needle) {
                        results.push(json!({ "path": shown, "line": 0, "excerpt": "(file name matches)" }));
                    }
                    if meta.len() > MAX_SEARCH_FILE_BYTES {
                        continue;
                    }
                    let Ok(bytes) = std::fs::read(&p) else { continue };
                    if !extract::looks_like_text(&bytes) {
                        continue;
                    }
                    for (i, line) in String::from_utf8_lossy(&bytes).lines().enumerate() {
                        if line.to_lowercase().contains(&needle) {
                            let excerpt: String = line.trim().chars().take(200).collect();
                            results.push(json!({ "path": shown, "line": i + 1, "excerpt": excerpt }));
                            if results.len() >= MAX_SEARCH_RESULTS {
                                truncated = true;
                                break 'walk;
                            }
                        }
                    }
                }
                _ => {} // links are never followed
            }
        }
    }
    let summary = format!("{} matches in {} files", results.len(), scanned);
    Ok(json!({ "query": query, "path": start.shown, "results": results, "truncated": truncated, "scanned": scanned, "summary": summary }))
}

fn info(root: &Root, path: &str) -> Result<Value, String> {
    let item = root.existing(path)?;
    let meta = std::fs::metadata(&item.path).map_err(|e| e.to_string())?;
    let kind = if meta.is_dir() { "folder" } else { "file" };
    let ext = item.path.extension().map(|e| e.to_string_lossy().to_lowercase());
    Ok(json!({
        "path": item.shown, "kind": kind, "size": meta.len(), "type": ext,
        "modified": secs_of(meta.modified()), "created": secs_of(meta.created()),
        "readOnly": meta.permissions().readonly(), "summary": format!("{kind}, {}", size_text(meta.len() as usize)),
    }))
}

fn refuse_special(item: &Resolved, verb: &str) -> Result<(), String> {
    if item.is_root {
        return Err(format!("cannot {verb} the Dan folder itself"));
    }
    if item.is_audit_log() {
        return Err("the audit log is read-only for Dan".into());
    }
    Ok(())
}

fn write(root: &Root, path: &str, content: &str, append: bool) -> Result<Value, String> {
    if content.len() > MAX_WRITE_BYTES {
        return Err("the content is larger than the 5 MB write limit".into());
    }
    let file = root.target(path)?;
    refuse_special(&file, "write over")?;
    let existed = file.path.exists();
    if file.path.is_dir() {
        return Err(format!("{} is a folder", file.shown));
    }
    if let Some(parent) = file.path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("could not make the folder: {e}"))?;
    }
    if append {
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&file.path).map_err(|e| format!("could not open the file: {e}"))?;
        f.write_all(content.as_bytes()).map_err(|e| format!("could not write: {e}"))?;
    } else {
        std::fs::write(&file.path, content).map_err(|e| format!("could not write: {e}"))?;
    }
    let verb = match (append, existed) {
        (true, _) => "appended to",
        (false, true) => "replaced",
        (false, false) => "created",
    };
    Ok(json!({ "path": file.shown, "bytes": content.len(), "replaced": existed && !append, "summary": format!("{verb} {}", file.shown) }))
}

/// A whole file from bytes (a PDF, an image): written beside its place, then moved in, so a
/// half-written file never shows.
fn save(root: &Root, path: &str, bytes: &[u8]) -> Result<Value, String> {
    let file = root.target(path)?;
    refuse_special(&file, "write over")?;
    if file.path.is_dir() {
        return Err(format!("{} is a folder", file.shown));
    }
    let existed = file.path.exists();
    let parent = file.path.parent().ok_or("no folder for that file")?;
    std::fs::create_dir_all(parent).map_err(|e| format!("could not make the folder: {e}"))?;
    let part = parent.join(format!(".dan-save-{}.part", std::process::id()));
    let put = || -> Result<(), String> {
        std::fs::write(&part, bytes).map_err(|e| format!("could not write: {e}"))?;
        std::fs::rename(&part, &file.path).map_err(|e| format!("could not put the file in place: {e}"))
    };
    if let Err(e) = put() {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    let verb = if existed { "replaced" } else { "saved" };
    Ok(json!({ "path": file.shown, "bytes": bytes.len(), "replaced": existed, "summary": format!("{verb} {}", file.shown) }))
}

fn move_or_copy(root: &Root, src: &str, dst: &str, copy: bool) -> Result<Value, String> {
    let from = root.existing(src)?;
    refuse_special(&from, if copy { "copy" } else { "move" })?;
    let to = root.target(dst)?;
    refuse_special(&to, "replace")?;
    if std::fs::symlink_metadata(&to.path).is_ok() {
        return Err(format!("{} already exists; I never replace files when moving or copying", to.shown));
    }
    if to.path.starts_with(&from.path) {
        return Err("cannot put a folder inside itself".into());
    }
    if let Some(parent) = to.path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("could not make the folder: {e}"))?;
    }
    if copy {
        if !from.path.is_file() {
            return Err("copy works on files only".into());
        }
        std::fs::copy(&from.path, &to.path).map_err(|e| format!("could not copy: {e}"))?;
    } else {
        std::fs::rename(&from.path, &to.path).map_err(|e| format!("could not move: {e}"))?;
    }
    let verb = if copy { "copied" } else { "moved" };
    Ok(json!({ "path": from.shown, "dst": to.shown, "summary": format!("{verb} {} to {}", from.shown, to.shown) }))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
/// Windows' Recycle Bin wants an ordinary path, not the \\?\ form links resolve to.
fn plain(path: &Path) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        if rest.as_bytes().get(1) == Some(&b':') {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}

fn delete(root: &Root, options: &Options, path: &str) -> Result<Value, String> {
    let item = root.existing(path)?;
    refuse_special(&item, "delete")?;
    remove(options, &item)
}

/// Delete for good? Never: the Recycle Bin, or Dan's bin on the phone.
pub(crate) fn remove(options: &Options, item: &Resolved) -> Result<Value, String> {
    if let Some(bin) = &options.bin {
        return to_bin(bin, item);
    }
    recycle(&item.path)?;
    Ok(json!({ "path": item.shown, "summary": format!("sent {} to the Recycle Bin", item.shown) }))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn recycle(path: &Path) -> Result<(), String> {
    trash::delete(plain(path)).map_err(|e| format!("could not send it to the Recycle Bin: {e}"))
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn recycle(_path: &Path) -> Result<(), String> {
    Err("this device has no Recycle Bin".into())
}

/// The phone's bin: a folder beside the root (Dan cannot see it), each item under a time stamp.
fn to_bin(bin: &Path, item: &Resolved) -> Result<Value, String> {
    let name = item.path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "item".into());
    let stamp = iso_utc(now_secs()).replace(':', "-");
    let dest = bin.join(format!("{stamp} {name}"));
    std::fs::create_dir_all(bin).map_err(|e| format!("could not make the bin folder: {e}"))?;
    let dest = (1..)
        .map(|n| if n == 1 { dest.clone() } else { bin.join(format!("{stamp} ({n}) {name}")) })
        .find(|p| !p.exists())
        .unwrap_or(dest);
    std::fs::rename(&item.path, &dest).map_err(|e| format!("could not move it to the bin: {e}"))?;
    Ok(json!({ "path": item.shown, "summary": format!("moved {} to Dan's bin on the phone", item.shown) }))
}

fn mkdir(root: &Root, path: &str) -> Result<Value, String> {
    let dir = root.target(path)?;
    refuse_special(&dir, "make")?;
    let existed = dir.path.is_dir();
    if dir.path.exists() && !existed {
        return Err(format!("{} is a file", dir.shown));
    }
    std::fs::create_dir_all(&dir.path).map_err(|e| format!("could not make the folder: {e}"))?;
    Ok(json!({ "path": dir.shown, "created": !existed, "summary": format!("made {}", dir.shown) }))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod sync_tests;
