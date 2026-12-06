//! Sync, device side: switch, guard, pieces, fingerprints, bins and the audit log.

use super::*;
use base64::Engine as _;
use serde_json::json;

struct Device {
    _dir: tempfile::TempDir,
    root: PathBuf,
    bin: PathBuf,
    files: Files,
}

fn scratch() -> tempfile::TempDir {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("test-scratch");
    std::fs::create_dir_all(&base).unwrap();
    tempfile::tempdir_in(base).unwrap()
}

fn device(name: &'static str) -> Device {
    let dir = scratch();
    let root = dir.path().join("Dan");
    let bin = dir.path().join("dan-bin");
    let options = Options { device: name, bin: Some(bin.clone()), sync_state: Some(dir.path().join("sync-base.json")) };
    let mut files = Files::with_options(&root, None, false, options);
    files.set_sync(true);
    Device { _dir: dir, root, bin, files }
}

fn run(d: &mut Device, op: &str, args: Value) -> Result<Value, String> {
    d.files.command(op, &args, None)
}

fn manifest(d: &mut Device) -> Vec<Value> {
    let mut out = Vec::new();
    let mut from = 0;
    loop {
        let page = run(d, "sync_manifest", json!({ "from": from })).unwrap();
        out.extend(page["entries"].as_array().unwrap().iter().cloned());
        match page["next"].as_u64() {
            Some(n) => from = n,
            None => return out,
        }
    }
}

fn entry<'a>(m: &'a [Value], path: &str) -> Option<&'a Value> {
    m.iter().find(|e| e["p"] == path)
}

fn audit_lines(d: &Device) -> Vec<Value> {
    std::fs::read_to_string(d.root.join(AUDIT_LOG)).unwrap_or_default().lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

/// Copy one file from `a` to `b` the way the brain does: pieces, then the fingerprint check.
fn copy(a: &mut Device, b: &mut Device, path: &str, expect: &str) -> Result<Value, String> {
    let mut offset = 0u64;
    let mut sha = String::new();
    loop {
        let piece = run(a, "sync_get", json!({ "path": path, "offset": offset }))?;
        if offset == 0 {
            sha = piece["sha256"].as_str().unwrap().to_string();
        }
        let len = base64::engine::general_purpose::STANDARD.decode(piece["data"].as_str().unwrap()).unwrap().len() as u64;
        let done = piece["done"].as_bool().unwrap();
        let mut args = json!({ "path": path, "offset": offset, "data": piece["data"] });
        if done {
            args["final"] = json!(true);
            args["sha256"] = json!(sha);
            args["expect"] = json!(expect);
        }
        let out = run(b, "sync_put", args)?;
        offset += len;
        if done {
            return Ok(out);
        }
    }
}

#[test]
fn sync_needs_the_switch_on_and_access_not_paused() {
    let mut d = device("pc");
    d.files.set_sync(false);
    let err = run(&mut d, "sync_manifest", json!({})).unwrap_err();
    assert!(err.contains("sync is off"), "{err}");
    d.files.set_sync(true);
    assert!(run(&mut d, "sync_manifest", json!({})).is_ok());
    d.files.set_paused(true);
    let err = run(&mut d, "sync_mkdir", json!({ "path": "x" })).unwrap_err();
    assert!(err.contains("paused"), "{err}");
    assert!(!d.root.join("x").exists());
    // A device without a place for the sync state cannot sync at all.
    let dir = scratch();
    let mut plain = Files::new(&dir.path().join("Dan"), None, false);
    plain.set_sync(true);
    assert!(plain.command("sync_manifest", &json!({}), None).is_err());
    // Switching on and off is the user's, and goes in the log.
    let lines = audit_lines(&d);
    assert!(lines.iter().any(|l| l["tool"] == "fs_sync" && l["result"].as_str().unwrap().contains("switched on")), "{lines:?}");
    assert!(lines.iter().any(|l| l["tool"] == "fs_sync_mkdir" && l["result"].as_str().unwrap().starts_with("refused")), "{lines:?}");
}

#[test]
fn the_manifest_leaves_out_protected_files_the_audit_log_and_links() {
    let mut d = device("pc");
    std::fs::create_dir_all(d.root.join("notes")).unwrap();
    std::fs::write(d.root.join("notes/todo.md"), "milk").unwrap();
    std::fs::write(d.root.join(".env"), "SECRET=1").unwrap();
    std::fs::write(d.root.join("server.pem"), "key").unwrap();
    std::fs::write(d.root.join(sync::PART_FILE), "half a copy").unwrap();
    run(&mut d, "sync_mkdir", json!({ "path": "made" })).unwrap(); // writes the audit log
    #[cfg(unix)]
    std::os::unix::fs::symlink("/etc", d.root.join("etc-link")).unwrap();
    let m = manifest(&mut d);
    let paths: Vec<&str> = m.iter().map(|e| e["p"].as_str().unwrap()).collect();
    assert_eq!(paths, vec!["made", "notes", "notes/todo.md"]);
    let todo = entry(&m, "notes/todo.md").unwrap();
    assert_eq!(todo["k"], sha256_hex("milk"));
    assert_eq!(entry(&m, "notes").unwrap()["k"], "d");
    assert!(todo["b"].is_null());
}

#[test]
fn the_base_is_kept_outside_the_folder_and_shown_with_each_entry() {
    let mut d = device("phone");
    std::fs::write(d.root.join("a.md"), "one").unwrap();
    run(&mut d, "sync_base", json!({ "entries": { "a.md": sha256_hex("one"), "gone.md": sha256_hex("old") } })).unwrap();
    let m = manifest(&mut d);
    assert_eq!(entry(&m, "a.md").unwrap()["b"], sha256_hex("one"));
    let gone = entry(&m, "gone.md").unwrap();
    assert!(gone["k"].is_null(), "deleted here since the last sync");
    assert_eq!(gone["b"], sha256_hex("old"));
    assert!(run(&mut d, "sync_base", json!({ "entries": { "../x": "d" } })).is_err());
    assert!(!d.root.join("sync-base.json").exists());
}

#[test]
fn a_copy_comes_over_in_pieces_and_is_checked() {
    let mut pc = device("pc");
    let mut phone = device("phone");
    let big: String = (0..30_000).map(|i| format!("line {i}\n")).collect(); // ~250 KB, several pieces
    std::fs::create_dir_all(pc.root.join("docs")).unwrap();
    std::fs::write(pc.root.join("docs/big.txt"), &big).unwrap();
    let out = copy(&mut pc, &mut phone, "docs/big.txt", "none").unwrap();
    assert_eq!(out["bytes"], big.len());
    assert_eq!(std::fs::read_to_string(phone.root.join("docs/big.txt")).unwrap(), big);
    assert!(!phone.root.join(sync::PART_FILE).exists());
    let lines = audit_lines(&phone);
    let last = lines.last().unwrap();
    assert_eq!(last["tool"], "fs_sync_put");
    assert_eq!(last["device"], "phone");
    assert_eq!(last["approved"], "sync (switched on)");
    // Pieces are not logged one by one; reading the list is not logged at all.
    assert_eq!(lines.iter().filter(|l| l["tool"] == "fs_sync_put").count(), 1);
}

#[test]
fn a_copy_never_overwrites_a_change_made_meanwhile_or_a_damaged_copy() {
    let mut pc = device("pc");
    let mut phone = device("phone");
    std::fs::write(pc.root.join("n.md"), "from the pc").unwrap();
    std::fs::write(phone.root.join("n.md"), "edited on the phone just now").unwrap();
    // The brain thought the phone had nothing there.
    let err = copy(&mut pc, &mut phone, "n.md", "none").unwrap_err();
    assert!(err.contains("changed since"), "{err}");
    assert_eq!(std::fs::read_to_string(phone.root.join("n.md")).unwrap(), "edited on the phone just now");
    // A wrong fingerprint is refused too.
    let data = base64::engine::general_purpose::STANDARD.encode("tampered");
    let err = run(&mut phone, "sync_put", json!({ "path": "n.md", "offset": 0, "data": data, "final": true, "sha256": sha256_hex("other"), "expect": sha256_hex("edited on the phone just now") })).unwrap_err();
    assert!(err.contains("damaged"), "{err}");
    assert_eq!(std::fs::read_to_string(phone.root.join("n.md")).unwrap(), "edited on the phone just now");
    // With the right expectation it lands.
    copy(&mut pc, &mut phone, "n.md", &sha256_hex("edited on the phone just now")).unwrap();
    assert_eq!(std::fs::read_to_string(phone.root.join("n.md")).unwrap(), "from the pc");
}

#[test]
fn sync_stays_inside_the_folder() {
    let mut d = device("phone");
    for path in ["../outside.txt", "/etc/passwd", "C:\\Windows\\win.ini", ".env", "keys/id_rsa", ".dan-audit.log", sync::PART_FILE] {
        let data = base64::engine::general_purpose::STANDARD.encode("x");
        let put = run(&mut d, "sync_put", json!({ "path": path, "offset": 0, "data": data, "final": true, "sha256": sha256_hex("x"), "expect": "none" }));
        assert!(put.is_err(), "{path}");
        assert!(run(&mut d, "sync_mkdir", json!({ "path": path })).is_err(), "{path}");
        assert!(run(&mut d, "sync_get", json!({ "path": path })).is_err(), "{path}");
    }
    assert!(run(&mut d, "sync_delete", json!({ "path": ".", "expect": "d" })).is_err());
    assert!(!d.root.parent().unwrap().join("outside.txt").exists());
}

#[test]
fn deletes_go_to_the_bin_and_only_empty_folders_go() {
    let mut d = device("phone");
    std::fs::create_dir_all(d.root.join("old/keep")).unwrap();
    std::fs::write(d.root.join("old/a.md"), "a").unwrap();
    // A file changed since the comparison stays.
    assert!(run(&mut d, "sync_delete", json!({ "path": "old/a.md", "expect": sha256_hex("b") })).is_err());
    run(&mut d, "sync_delete", json!({ "path": "old/a.md", "expect": sha256_hex("a") })).unwrap();
    assert!(!d.root.join("old/a.md").exists());
    let binned: Vec<_> = std::fs::read_dir(&d.bin).unwrap().filter_map(Result::ok).collect();
    assert_eq!(binned.len(), 1);
    // A folder with something in it stays; empty, it goes.
    assert!(run(&mut d, "sync_delete", json!({ "path": "old", "expect": "d" })).is_err());
    run(&mut d, "sync_delete", json!({ "path": "old/keep", "expect": "d" })).unwrap();
    run(&mut d, "sync_delete", json!({ "path": "old", "expect": "d" })).unwrap();
    assert!(!d.root.join("old").exists());
    let lines = audit_lines(&d);
    assert!(lines.iter().any(|l| l["tool"] == "fs_sync_delete" && l["result"].as_str().unwrap().contains("bin")), "{lines:?}");
}

#[test]
fn a_changed_file_is_kept_under_another_name() {
    let mut d = device("pc");
    std::fs::write(d.root.join("plan.md"), "pc version").unwrap();
    run(&mut d, "sync_rename", json!({ "path": "plan.md", "to": "plan (pc copy).md", "expect": sha256_hex("pc version") })).unwrap();
    assert_eq!(std::fs::read_to_string(d.root.join("plan (pc copy).md")).unwrap(), "pc version");
    std::fs::write(d.root.join("x.md"), "x").unwrap();
    assert!(run(&mut d, "sync_rename", json!({ "path": "x.md", "to": "plan (pc copy).md", "expect": sha256_hex("x") })).is_err(), "never replaces");
}

#[test]
fn files_over_25_mb_are_left_out() {
    let mut d = device("pc");
    let f = std::fs::File::create(d.root.join("video.mp4")).unwrap();
    f.set_len(sync::MAX_SYNC_BYTES + 1).unwrap();
    let m = manifest(&mut d);
    let e = entry(&m, "video.mp4").unwrap();
    assert!(e["k"].is_null());
    assert_eq!(e["x"], "larger than 25 MB");
    assert!(run(&mut d, "sync_get", json!({ "path": "video.mp4" })).is_err());
}

#[test]
fn choosing_another_folder_forgets_the_old_base() {
    let mut d = device("pc");
    run(&mut d, "sync_base", json!({ "entries": { "a.md": "x" } })).unwrap();
    let other = d._dir.path().join("Other");
    d.files.set_root(&other, None).unwrap();
    let m = manifest(&mut d);
    assert!(m.is_empty(), "{m:?}");
}
