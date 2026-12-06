//! Keeping the PC's and the phone's Dan folders the same (sync).
//!
//! The brain compares the two folders and copies what differs, a piece at a
//! time, through the server (in memory only). Each device does its own part
//! here, with the same guard as Dan's tools:
//!
//! - nothing runs unless the user switched sync on, on this device, and file
//!   access is not paused;
//! - only the Dan folder: protected names are never listed, read or written,
//!   and every path goes through [`crate::guard`];
//! - a copy lands in a temporary file first, and replaces the real one only if
//!   its fingerprint (SHA-256) is the one the other side sent and the file it
//!   replaces is still the one the brain saw (`expect`), so a change made in
//!   the meantime is never overwritten;
//! - deletes go to the Recycle Bin (PC) or Dan's bin (phone), never away for
//!   good; a folder is removed only when it is empty;
//! - files over [`MAX_SYNC_BYTES`] are left out;
//! - every change goes in the audit log, marked "sync".
//!
//! What both folders held after the last sync (the "base") is kept outside the
//! Dan folder, so the brain can tell "deleted here" from "new over there".

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Seek, SeekFrom, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::guard::{self, Root, AUDIT_LOG};
use crate::Options;

/// The largest file sync copies.
pub const MAX_SYNC_BYTES: u64 = 25 * 1024 * 1024;
/// Bytes per piece: base64 of this fits one 64 KB frame back to the server.
pub const CHUNK_BYTES: usize = 40 * 1024;
/// The most entries sync looks after; a bigger folder is not synced.
pub const MAX_SYNC_ENTRIES: usize = 5_000;
/// Bytes of entries per manifest page (frames are 64 KB).
const PAGE_BUDGET: usize = 44 * 1024;
const MAX_DEPTH: usize = 12;

/// Where a copy is written before it replaces the real file. Never listed or synced.
pub const PART_FILE: &str = ".dan-sync.part";

pub const SYNC_OPS: &[&str] = &["sync_manifest", "sync_get", "sync_put", "sync_mkdir", "sync_delete", "sync_rename", "sync_base"];

pub fn is_sync_op(op: &str) -> bool {
    SYNC_OPS.contains(&op)
}

/// Ops that change the folder: these go in the audit log.
pub fn changes(op: &str, args: &Value) -> bool {
    match op {
        "sync_mkdir" | "sync_delete" | "sync_rename" => true,
        "sync_put" => args.get("final").and_then(Value::as_bool).unwrap_or(false),
        _ => false,
    }
}

/// Fingerprints of files already read, by path, size and time, so a sync
/// every half minute does not read every file again.
static HASHES: Mutex<Option<HashMap<PathBuf, (u64, u128, String)>>> = Mutex::new(None);

fn modified_nanos(meta: &std::fs::Metadata) -> u128 {
    meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash_file(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("could not open the file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("could not read the file: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex(&hasher.finalize()))
}

/// The file's SHA-256, from the cache when its size and time have not changed.
pub fn fingerprint(path: &Path, meta: &std::fs::Metadata) -> Result<String, String> {
    let key = (meta.len(), modified_nanos(meta));
    if let Some(map) = HASHES.lock().unwrap().as_ref() {
        if let Some((len, at, h)) = map.get(path) {
            if (*len, *at) == key {
                return Ok(h.clone());
            }
        }
    }
    let h = hash_file(path)?;
    let mut cache = HASHES.lock().unwrap();
    let map = cache.get_or_insert_with(HashMap::new);
    if map.len() > 4 * MAX_SYNC_ENTRIES {
        map.clear();
    }
    map.insert(path.to_path_buf(), (key.0, key.1, h.clone()));
    Ok(h)
}

/// One thing in the folder now: "d" for a folder, otherwise the file's fingerprint.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Item {
    pub kind_or_hash: String,
    pub size: u64,
    pub modified: u64,
    /// Set when the file is left out of sync, with the reason.
    pub skip: Option<&'static str>,
}

/// Everything sync looks after, by path ("a/b.md"), walking without following links.
pub fn scan(root: &Root) -> Result<BTreeMap<String, Item>, String> {
    let mut out = BTreeMap::new();
    let mut stack = vec![(root.real.clone(), 0usize)];
    while let Some((dir, level)) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        for entry in read.filter_map(Result::ok) {
            let path = entry.path();
            let Some(shown) = root.shown_entry(&path) else { continue }; // protected names
            if shown.eq_ignore_ascii_case(AUDIT_LOG) || shown.eq_ignore_ascii_case(PART_FILE) {
                continue;
            }
            // Only names the guard would accept for a write on the other side.
            if guard::split(&shown).is_err() {
                continue;
            }
            let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
            if meta.file_type().is_symlink() {
                continue; // links are never followed or copied
            }
            if out.len() >= MAX_SYNC_ENTRIES {
                return Err(format!("the Dan folder has more than {MAX_SYNC_ENTRIES} files and folders, too many to sync"));
            }
            let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
            if meta.is_dir() {
                out.insert(shown, Item { kind_or_hash: "d".into(), size: 0, modified, skip: None });
                if level < MAX_DEPTH {
                    stack.push((path, level + 1));
                }
            } else if meta.len() > MAX_SYNC_BYTES {
                out.insert(shown, Item { kind_or_hash: String::new(), size: meta.len(), modified, skip: Some("larger than 25 MB") });
            } else {
                let h = fingerprint(&path, &meta)?;
                out.insert(shown, Item { kind_or_hash: h, size: meta.len(), modified, skip: None });
            }
        }
    }
    Ok(out)
}

/// The base: what both folders held after the last sync ("d" or a fingerprint, by path).
pub fn load_base(file: Option<&Path>) -> BTreeMap<String, String> {
    file.and_then(|f| std::fs::read_to_string(f).ok())
        .and_then(|t| serde_json::from_str::<BTreeMap<String, String>>(&t).ok())
        .unwrap_or_default()
}

fn save_base(file: &Path, base: &BTreeMap<String, String>) -> Result<(), String> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("could not make the sync folder: {e}"))?;
    }
    let tmp = file.with_extension("tmp");
    let text = serde_json::to_string(base).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| format!("could not save the sync state: {e}"))?;
    std::fs::rename(&tmp, file).map_err(|e| format!("could not save the sync state: {e}"))
}

fn need<'a>(args: &'a Value, key: &str) -> Result<&'a str, String> {
    args.get(key).and_then(Value::as_str).ok_or_else(|| format!("{key} is missing"))
}

/// "none" (nothing there) or what is there now: "d" or the file's fingerprint.
fn current(path: &Path) -> Result<String, String> {
    match std::fs::symlink_metadata(path) {
        Err(_) => Ok("none".into()),
        Ok(meta) if meta.file_type().is_symlink() => Err("a link is in the way".into()),
        Ok(meta) if meta.is_dir() => Ok("d".into()),
        Ok(meta) => fingerprint(path, &meta),
    }
}

fn check_expect(path: &Path, shown: &str, args: &Value) -> Result<(), String> {
    let expect = need(args, "expect")?;
    let now = current(path)?;
    if now != expect {
        return Err(format!("{shown} changed since the folders were compared; it is left as it is until the next round"));
    }
    Ok(())
}

fn refuse_special(item: &guard::Resolved) -> Result<(), String> {
    if item.is_root {
        return Err("sync never changes the Dan folder itself".into());
    }
    if item.is_audit_log() || item.shown.eq_ignore_ascii_case(PART_FILE) {
        return Err("that file is the device's own and is never synced".into());
    }
    Ok(())
}

/// Run one sync op. The caller has checked that sync is on and not paused.
pub fn run(root: &Root, options: &Options, op: &str, args: &Value) -> Result<Value, String> {
    match op {
        "sync_manifest" => manifest(root, options, args),
        "sync_get" => get(root, args),
        "sync_put" => put(root, args),
        "sync_mkdir" => {
            let dir = root.target(need(args, "path")?)?;
            refuse_special(&dir)?;
            if dir.path.exists() && !dir.path.is_dir() {
                return Err(format!("{} is a file here", dir.shown));
            }
            std::fs::create_dir_all(&dir.path).map_err(|e| format!("could not make the folder: {e}"))?;
            Ok(json!({ "path": dir.shown, "summary": format!("sync made {}", dir.shown) }))
        }
        "sync_delete" => {
            let item = root.existing(need(args, "path")?)?;
            refuse_special(&item)?;
            check_expect(&item.path, &item.shown, args)?;
            if item.path.is_dir() && std::fs::read_dir(&item.path).map(|mut d| d.next().is_some()).unwrap_or(true) {
                return Err(format!("{} is not empty here, so it is kept", item.shown));
            }
            crate::remove(options, &item)
                .map(|mut v| {
                    v["summary"] = json!(format!("sync: {}", v["summary"].as_str().unwrap_or("deleted")));
                    v
                })
        }
        "sync_rename" => {
            // Keep a changed file under another name before the other side's copy lands.
            let from = root.existing(need(args, "path")?)?;
            refuse_special(&from)?;
            check_expect(&from.path, &from.shown, args)?;
            let to = root.target(need(args, "to")?)?;
            refuse_special(&to)?;
            if std::fs::symlink_metadata(&to.path).is_ok() {
                return Err(format!("{} already exists", to.shown));
            }
            std::fs::rename(&from.path, &to.path).map_err(|e| format!("could not rename: {e}"))?;
            Ok(json!({ "path": from.shown, "dst": to.shown, "summary": format!("sync kept {} as {}", from.shown, to.shown) }))
        }
        "sync_base" => {
            let file = options.sync_state.as_deref().ok_or("this device keeps no sync state")?;
            let entries = args.get("entries").and_then(Value::as_object).ok_or("entries must be an object")?;
            if entries.len() > MAX_SYNC_ENTRIES {
                return Err("too many entries".into());
            }
            let mut base = BTreeMap::new();
            for (path, v) in entries {
                let v = v.as_str().ok_or("each entry must be text")?;
                if guard::split(path).is_err() || v.len() > 64 {
                    return Err(format!("{path} is not a path sync keeps"));
                }
                base.insert(path.clone(), v.to_string());
            }
            save_base(file, &base)?;
            Ok(json!({ "entries": base.len(), "summary": "sync state saved" }))
        }
        _ => Err(format!("unknown sync op {op}")),
    }
}

/// The folder and the base, merged by path, one page at a time:
/// `{"p": path, "k": "d"|fingerprint|null, "s": size, "m": modified, "b": base or null, "x": skip reason}`.
fn manifest(root: &Root, options: &Options, args: &Value) -> Result<Value, String> {
    let from = args.get("from").and_then(Value::as_u64).unwrap_or(0) as usize;
    let now = scan(root)?;
    let base = load_base(options.sync_state.as_deref());
    let mut paths: Vec<&String> = now.keys().chain(base.keys()).collect();
    paths.sort();
    paths.dedup();
    let total = paths.len();
    let mut entries = Vec::new();
    let mut used = 0usize;
    let mut next = None;
    for (i, path) in paths.iter().enumerate().skip(from) {
        let item = now.get(*path);
        let mut e = json!({
            "p": path,
            "k": item.filter(|i| i.skip.is_none()).map(|i| i.kind_or_hash.clone()),
            "b": base.get(*path),
        });
        if let Some(item) = item {
            e["s"] = json!(item.size);
            e["m"] = json!(item.modified);
            if let Some(why) = item.skip {
                e["x"] = json!(why);
            }
        }
        let size = e.to_string().len() + 1;
        if used + size > PAGE_BUDGET && !entries.is_empty() {
            next = Some(i);
            break;
        }
        used += size;
        entries.push(e);
    }
    Ok(json!({ "entries": entries, "next": next, "total": total, "device": options.device }))
}

fn get(root: &Root, args: &Value) -> Result<Value, String> {
    let file = root.existing(need(args, "path")?)?;
    refuse_special(&file)?;
    let meta = std::fs::metadata(&file.path).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", file.shown));
    }
    if meta.len() > MAX_SYNC_BYTES {
        return Err(format!("{} is larger than 25 MB", file.shown));
    }
    let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0);
    let mut f = std::fs::File::open(&file.path).map_err(|e| format!("could not open the file: {e}"))?;
    f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(CHUNK_BYTES);
    f.take(CHUNK_BYTES as u64).read_to_end(&mut buf).map_err(|e| format!("could not read the file: {e}"))?;
    let mut out = json!({
        "path": file.shown,
        "data": base64::engine::general_purpose::STANDARD.encode(&buf),
        "size": meta.len(),
        "done": offset + buf.len() as u64 >= meta.len(),
    });
    if offset == 0 {
        out["sha256"] = json!(fingerprint(&file.path, &meta)?);
        out["modified"] = json!(meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs()));
    }
    Ok(out)
}

/// One piece of a copy. Offset 0 starts a new temporary file; `final` checks
/// the whole file's fingerprint and what it replaces, then puts it in place.
fn put(root: &Root, args: &Value) -> Result<Value, String> {
    let target = root.target(need(args, "path")?)?;
    refuse_special(&target)?;
    let part = root.real.join(PART_FILE);
    let offset = args.get("offset").and_then(Value::as_u64).ok_or("offset is missing")?;
    let data = base64::engine::general_purpose::STANDARD
        .decode(need(args, "data")?)
        .map_err(|_| "data is not base64".to_string())?;
    if data.len() > CHUNK_BYTES {
        return Err("that piece is too large".into());
    }
    let mut f = if offset == 0 {
        std::fs::File::create(&part).map_err(|e| format!("could not start the copy: {e}"))?
    } else {
        let f = std::fs::OpenOptions::new().append(true).open(&part).map_err(|_| "the copy was not started".to_string())?;
        if f.metadata().map(|m| m.len()).unwrap_or(u64::MAX) != offset {
            return Err("a piece of the copy is missing".into());
        }
        f
    };
    if offset + data.len() as u64 > MAX_SYNC_BYTES {
        drop(f);
        let _ = std::fs::remove_file(&part);
        return Err("the file is larger than 25 MB".into());
    }
    f.write_all(&data).map_err(|e| format!("could not write: {e}"))?;
    drop(f);
    if !args.get("final").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(json!({ "path": target.shown, "received": offset + data.len() as u64 }));
    }
    let finish = || -> Result<Value, String> {
        let want = need(args, "sha256")?;
        if hash_file(&part)? != want {
            return Err("the copy arrived damaged (its fingerprint does not match)".into());
        }
        check_expect(&target.path, &target.shown, args)?;
        if target.path.is_dir() {
            return Err(format!("{} is a folder here", target.shown));
        }
        if let Some(parent) = target.path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("could not make the folder: {e}"))?;
        }
        let replaced = target.path.exists();
        std::fs::rename(&part, &target.path).map_err(|e| format!("could not put the copy in place: {e}"))?;
        if let Some(secs) = args.get("modified").and_then(Value::as_u64) {
            if let Ok(f) = std::fs::File::options().write(true).open(&target.path) {
                let _ = f.set_modified(UNIX_EPOCH + std::time::Duration::from_secs(secs));
            }
        }
        let size = std::fs::metadata(&target.path).map(|m| m.len()).unwrap_or(0);
        let verb = if replaced { "updated" } else { "copied in" };
        Ok(json!({ "path": target.shown, "bytes": size, "summary": format!("sync {verb} {}", target.shown) }))
    };
    let result = finish();
    if result.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    result
}
