//! The five checks from Dan's prompt, plus the path guard's edge cases.
//! Run with `cargo test` (Linux, macOS and the Windows CI runner).

use super::*;
use serde_json::json;
use std::io::Write;

struct Setup {
    _dir: tempfile::TempDir,
    outside: PathBuf,
    root_path: PathBuf,
    files: Files,
}

/// A scratch folder under target/, not the system temp folder: on Windows that is
/// inside AppData, which the guard (rightly) refuses as a Dan folder.
fn scratch() -> tempfile::TempDir {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("test-scratch");
    std::fs::create_dir_all(&base).unwrap();
    tempfile::tempdir_in(base).unwrap()
}

fn setup() -> Setup {
    let dir = scratch();
    let root_path = dir.path().join("Dan");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.txt"), "outside the root").unwrap();
    let files = Files::new(&root_path, None, false);
    assert!(files.root().is_ok(), "{:?}", files.root().err());
    std::fs::create_dir_all(root_path.join("notes")).unwrap();
    std::fs::write(root_path.join("notes").join("todo.md"), "Buy milk\nCall the bank\n").unwrap();
    std::fs::write(root_path.join("readme.txt"), "Hello from the Dan folder").unwrap();
    Setup { _dir: dir, outside, root_path, files }
}

fn audit_lines(s: &Setup) -> Vec<Value> {
    std::fs::read_to_string(s.root_path.join(AUDIT_LOG))
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

/// Show a card for an action, then answer it, as the orb would.
fn approve(s: &mut Setup, id: &str, action: Value, yes: bool) {
    assert!(s.files.approval_shown(id, &action).is_some());
    s.files.approval_answered(id, yes);
}

// ── 1. fs_list and fs_read work inside the root ─────────────────────────

#[test]
fn check1_list_and_read_inside_the_root() {
    let mut s = setup();
    let listed = s.files.command("list", &json!({ "path": ".", "depth": 2 }), None).unwrap();
    let paths: Vec<&str> = listed["entries"].as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap()).collect();
    assert!(paths.contains(&"notes"), "{paths:?}");
    assert!(paths.contains(&"notes/todo.md"), "{paths:?}");
    assert!(paths.contains(&"readme.txt"), "{paths:?}");
    let read = s.files.command("read", &json!({ "path": "notes\\todo.md" }), None).unwrap();
    assert_eq!(read["text"], "Buy milk\nCall the bank\n");
    let clipped = s.files.command("read", &json!({ "path": "readme.txt", "max_chars": 5 }), None).unwrap();
    assert_eq!(clipped["text"], "Hello");
    assert_eq!(clipped["truncated"], true);
    let found = s.files.command("search", &json!({ "query": "bank" }), None).unwrap();
    assert_eq!(found["results"][0]["path"], "notes/todo.md");
    assert_eq!(found["results"][0]["line"], 2);
    let info = s.files.command("info", &json!({ "path": "readme.txt" }), None).unwrap();
    assert_eq!(info["kind"], "file");
    assert_eq!(info["size"], 25);
}

#[test]
fn reads_word_documents() {
    let mut s = setup();
    let mut buf = std::io::Cursor::new(Vec::new());
    {
        let mut zip = zip::ZipWriter::new(&mut buf);
        zip.start_file("word/document.xml", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(br#"<w:document><w:body><w:p><w:r><w:t>Quarterly plan</w:t></w:r></w:p></w:body></w:document>"#).unwrap();
        zip.finish().unwrap();
    }
    std::fs::write(s.root_path.join("plan.docx"), buf.into_inner()).unwrap();
    let read = s.files.command("read", &json!({ "path": "plan.docx" }), None).unwrap();
    assert_eq!(read["text"], "Quarterly plan\n");
    assert_eq!(read["extractedFrom"], "Word document");
}

#[test]
fn big_files_are_refused() {
    let mut s = setup();
    let f = std::fs::File::create(s.root_path.join("big.log")).unwrap();
    f.set_len(MAX_READ_BYTES + 1).unwrap();
    let err = s.files.command("read", &json!({ "path": "big.log" }), None).unwrap_err();
    assert!(err.contains("10 MB"), "{err}");
}

// ── 2. escapes are refused: "..", links, drives, shares, streams ────────

#[test]
fn check2_dotdot_to_win_ini_is_refused() {
    let mut s = setup();
    for path in [r"..\..\Windows\win.ini", "../outside/secret.txt", "notes/../../outside/secret.txt"] {
        let err = s.files.command("read", &json!({ "path": path }), None).unwrap_err();
        assert!(err.contains(".."), "{path}: {err}");
    }
}

#[test]
fn absolute_drive_unc_and_stream_paths_are_refused() {
    let mut s = setup();
    let outside = s.outside.join("secret.txt").to_string_lossy().into_owned();
    for path in [
        outside.as_str(),
        r"C:\Windows\win.ini",
        r"C:secret.txt",
        r"\\server\share\file.txt",
        r"\\?\C:\Windows\win.ini",
        "/etc/passwd",
        "readme.txt:hidden",
        "readme.txt::$DATA",
        "~/secret.txt",
        "%USERPROFILE%\\x.txt",
        "CON",
        "nul.txt",
        "notes/evil. ",
        "file.",
    ] {
        assert!(s.files.command("read", &json!({ "path": path }), None).is_err(), "{path} should be refused");
    }
}

#[test]
fn protected_names_are_refused_and_hidden() {
    let mut s = setup();
    std::fs::create_dir_all(s.root_path.join(".ssh")).unwrap();
    std::fs::write(s.root_path.join(".ssh").join("id_ed25519"), "KEY").unwrap();
    std::fs::write(s.root_path.join(".env.local"), "TOKEN=1").unwrap();
    std::fs::write(s.root_path.join("server.pem"), "CERT").unwrap();
    std::fs::write(s.root_path.join("my passwords.txt"), "x").unwrap();
    for path in [".ssh/id_ed25519", ".env.local", "server.pem", "my passwords.txt", "AppData/x.txt", "Windows/win.ini"] {
        let err = s.files.command("read", &json!({ "path": path }), None).unwrap_err();
        assert!(err.contains("refused"), "{path}: {err}");
    }
    let listed = s.files.command("list", &json!({ "depth": 3 }), None).unwrap();
    let text = listed.to_string();
    for hidden in [".ssh", ".env.local", "server.pem", "passwords"] {
        assert!(!text.contains(hidden), "{hidden} should not be listed: {text}");
    }
    let found = s.files.command("search", &json!({ "query": "KEY" }), None).unwrap();
    assert_eq!(found["results"].as_array().unwrap().len(), 0, "{found}");
}

fn link_dir(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    return std::os::unix::fs::symlink(target, link).is_ok();
    #[cfg(windows)]
    return std::os::windows::fs::symlink_dir(target, link).is_ok();
}

fn link_file(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    return std::os::unix::fs::symlink(target, link).is_ok();
    #[cfg(windows)]
    return std::os::windows::fs::symlink_file(target, link).is_ok();
}

#[test]
fn check2_a_symlink_out_of_the_root_is_refused() {
    let mut s = setup();
    let made = link_dir(&s.outside, &s.root_path.join("escape")) && link_file(&s.outside.join("secret.txt"), &s.root_path.join("secret-link.txt"));
    if !made {
        eprintln!("skipped: this machine does not allow creating symlinks");
        return;
    }
    for path in ["escape/secret.txt", "secret-link.txt", "escape"] {
        let err = s.files.command("read", &json!({ "path": path }), None).unwrap_err();
        assert!(err.contains("outside the Dan folder"), "{path}: {err}");
    }
    assert!(s.files.command("list", &json!({ "path": "escape" }), None).is_err());
    // A new file through the link is refused too, even with a yes on the orb.
    let write = json!({ "op": "write", "path": "escape/new.txt", "content": "x" });
    approve(&mut s, "a-link", write.clone(), true);
    assert!(s.files.command("write", &write, Some("a-link")).is_err());
    assert!(!s.outside.join("new.txt").exists());
    // Walking the folder never follows the link.
    let found = s.files.command("search", &json!({ "query": "outside the root" }), None).unwrap();
    assert_eq!(found["results"].as_array().unwrap().len(), 0, "{found}");
    let listed = s.files.command("list", &json!({ "depth": 3 }), None).unwrap();
    assert!(!listed.to_string().contains("escape/"), "{listed}");
}

#[cfg(windows)]
#[test]
fn check2_a_junction_out_of_the_root_is_refused() {
    let s = setup();
    let ok = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(s.root_path.join("junction"))
        .arg(&s.outside)
        .status()
        .is_ok_and(|st| st.success());
    assert!(ok, "mklink /J failed");
    let mut s = s;
    let err = s.files.command("read", &json!({ "path": "junction\\secret.txt" }), None).unwrap_err();
    assert!(err.contains("outside the Dan folder"), "{err}");
}

#[test]
fn the_root_must_be_a_folder_of_its_own() {
    let dir = scratch();
    assert!(Root::open(Path::new("relative/Dan"), None).is_err());
    assert!(Root::open(dir.path(), Some(dir.path())).is_err(), "the user folder itself is refused");
    assert!(Root::open(&dir.path().join("Dan"), Some(dir.path())).is_ok());
    assert!(Root::open(&dir.path().join(".ssh"), None).is_err());
    #[cfg(unix)]
    assert!(Root::open(Path::new("/"), None).is_err());
    #[cfg(windows)]
    assert!(Root::open(Path::new(r"C:\"), None).is_err());
}

// ── 3. a write needs the yes on the orb; no changes nothing ─────────────

#[test]
fn check3_write_needs_approval_and_no_changes_nothing() {
    let mut s = setup();
    let args = json!({ "path": "notes/todo.md", "content": "Overwritten!" });
    // No approval at all.
    let err = s.files.command("write", &args, None).unwrap_err();
    assert!(err.contains("yes on the orb"), "{err}");
    // A made-up approval id.
    assert!(s.files.command("write", &args, Some("made-up")).is_err());
    // The card is shown, the user says no.
    let action = json!({ "op": "write", "path": "notes/todo.md", "content": "Overwritten!" });
    let card = s.files.approval_shown("a-no", &action).unwrap();
    assert!(card.title.contains("notes/todo.md"), "{card:?}");
    assert_eq!(card.detail, "Overwritten!");
    s.files.approval_answered("a-no", false);
    assert!(s.files.command("write", &args, Some("a-no")).is_err());
    assert_eq!(std::fs::read_to_string(s.root_path.join("notes/todo.md")).unwrap(), "Buy milk\nCall the bank\n");
    // A yes for different content does not cover this content.
    approve(&mut s, "a-other", json!({ "op": "write", "path": "notes/todo.md", "content": "Something else" }), true);
    let err = s.files.command("write", &args, Some("a-other")).unwrap_err();
    assert!(err.contains("not the one approved"), "{err}");
    // A yes for a different path does not cover this path.
    approve(&mut s, "a-path", json!({ "op": "write", "path": "notes/other.md", "content": "Overwritten!" }), true);
    assert!(s.files.command("write", &args, Some("a-path")).is_err());
    assert_eq!(std::fs::read_to_string(s.root_path.join("notes/todo.md")).unwrap(), "Buy milk\nCall the bank\n");
    // The real yes works once, and a backslash spelling is the same path.
    approve(&mut s, "a-yes", json!({ "op": "write", "path": "notes\\todo.md", "content": "Overwritten!" }), true);
    let done = s.files.command("write", &args, Some("a-yes")).unwrap();
    assert_eq!(done["replaced"], true);
    assert_eq!(std::fs::read_to_string(s.root_path.join("notes/todo.md")).unwrap(), "Overwritten!");
    let again = s.files.command("write", &args, Some("a-yes")).unwrap_err();
    assert!(again.contains("already used"), "{again}");
}

#[test]
fn every_change_needs_its_own_yes() {
    let mut s = setup();
    for (op, args) in [
        ("append", json!({ "path": "readme.txt", "content": "!" })),
        ("move", json!({ "path": "readme.txt", "dst": "moved.txt" })),
        ("copy", json!({ "path": "readme.txt", "dst": "copy.txt" })),
        ("delete", json!({ "path": "readme.txt" })),
        ("mkdir", json!({ "path": "new-folder" })),
    ] {
        assert!(s.files.command(op, &args, None).is_err(), "{op} ran without approval");
    }
    assert_eq!(std::fs::read_to_string(s.root_path.join("readme.txt")).unwrap(), "Hello from the Dan folder");
    assert!(!s.root_path.join("new-folder").exists());

    approve(&mut s, "a1", json!({ "op": "append", "path": "readme.txt", "content": "!" }), true);
    s.files.command("append", &json!({ "path": "readme.txt", "content": "!" }), Some("a1")).unwrap();
    approve(&mut s, "a2", json!({ "op": "copy", "path": "readme.txt", "dst": "archive/copy.txt" }), true);
    s.files.command("copy", &json!({ "path": "readme.txt", "dst": "archive/copy.txt" }), Some("a2")).unwrap();
    approve(&mut s, "a3", json!({ "op": "move", "path": "archive/copy.txt", "dst": "archive/moved.txt" }), true);
    s.files.command("move", &json!({ "path": "archive/copy.txt", "dst": "archive/moved.txt" }), Some("a3")).unwrap();
    approve(&mut s, "a4", json!({ "op": "mkdir", "path": "new-folder/inner" }), true);
    s.files.command("mkdir", &json!({ "path": "new-folder/inner" }), Some("a4")).unwrap();
    assert_eq!(std::fs::read_to_string(s.root_path.join("archive/moved.txt")).unwrap(), "Hello from the Dan folder!");
    assert!(s.root_path.join("new-folder/inner").is_dir());
    // Moving onto an existing file is refused (nothing is ever replaced that way).
    approve(&mut s, "a5", json!({ "op": "move", "path": "readme.txt", "dst": "archive/moved.txt" }), true);
    assert!(s.files.command("move", &json!({ "path": "readme.txt", "dst": "archive/moved.txt" }), Some("a5")).is_err());
}

#[test]
fn the_audit_log_is_read_only_for_dan() {
    let mut s = setup();
    s.files.command("list", &json!({}), None).unwrap();
    assert!(s.files.command("read", &json!({ "path": AUDIT_LOG }), None).is_ok());
    for (op, args) in [
        ("write", json!({ "op": "write", "path": AUDIT_LOG, "content": "" })),
        ("append", json!({ "op": "append", "path": AUDIT_LOG, "content": "fake line" })),
        ("delete", json!({ "op": "delete", "path": AUDIT_LOG })),
        ("move", json!({ "op": "move", "path": AUDIT_LOG, "dst": "gone.log" })),
    ] {
        approve(&mut s, op, args.clone(), true);
        let err = s.files.command(op, &args, Some(op)).unwrap_err();
        assert!(err.contains("read-only") || err.contains("already exists"), "{op}: {err}");
    }
    // Nor can the root folder itself be deleted.
    approve(&mut s, "root", json!({ "op": "delete", "path": "." }), true);
    assert!(s.files.command("delete", &json!({ "path": "." }), Some("root")).is_err());
}

#[test]
fn an_approval_expires() {
    let mut a = Approvals::default();
    let action = Action::of("delete", &json!({ "path": "x.txt" })).unwrap().unwrap();
    a.shown("old", action.clone());
    a.answered("old", true);
    a.granted.get_mut("old").unwrap().1 = Instant::now() - APPROVAL_TTL - Duration::from_secs(1);
    assert!(a.take(Some("old"), &action).unwrap_err().contains("expired"));
}

#[test]
fn the_pause_switch_turns_every_tool_off() {
    let mut s = setup();
    s.files.set_paused(true);
    for (op, args) in [("list", json!({})), ("read", json!({ "path": "readme.txt" })), ("search", json!({ "query": "x" }))] {
        let err = s.files.command(op, &args, None).unwrap_err();
        assert!(err.contains("paused"), "{op}: {err}");
    }
    approve(&mut s, "p", json!({ "op": "delete", "path": "readme.txt" }), true);
    assert!(s.files.command("delete", &json!({ "path": "readme.txt" }), Some("p")).is_err());
    assert!(s.root_path.join("readme.txt").exists());
    s.files.set_paused(false);
    assert!(s.files.command("list", &json!({}), None).is_ok());
}

// ── 4. fs_delete sends the file to the Recycle Bin ──────────────────────

#[test]
fn check4_delete_goes_to_the_recycle_bin() {
    let mut s = setup();
    let name = format!("delete-me-{}.txt", std::process::id());
    std::fs::write(s.root_path.join(&name), "bin me").unwrap();
    approve(&mut s, "d1", json!({ "op": "delete", "path": name }), true);
    let result = s.files.command("delete", &json!({ "path": name }), Some("d1"));
    if let Err(e) = &result {
        // Headless Linux machines may have no trash folder to move it to; Windows always has a Recycle Bin.
        if cfg!(windows) {
            panic!("delete failed: {e}");
        }
        eprintln!("skipped: no trash on this machine ({e})");
        assert!(s.root_path.join(&name).exists(), "a failed delete must leave the file alone");
        return;
    }
    assert!(!s.root_path.join(&name).exists());
    #[cfg(any(windows, all(unix, not(target_os = "macos"))))]
    {
        let binned = trash::os_limited::list().unwrap();
        let item = binned.iter().find(|i| i.name.to_string_lossy() == name).expect("the file should be in the Recycle Bin");
        let _ = trash::os_limited::purge_all([item.clone()]);
    }
}

// ── 5. the audit log records everything above ──────────────────────────

#[test]
fn check5_the_audit_log_records_reads_refusals_declines_and_changes() {
    let mut s = setup();
    s.files.command("list", &json!({}), None).unwrap();
    s.files.command("read", &json!({ "path": "readme.txt" }), None).unwrap();
    let _ = s.files.command("read", &json!({ "path": r"..\..\Windows\win.ini" }), None);
    let write = json!({ "op": "write", "path": "notes/new.md", "content": "hello" });
    let _ = s.files.command("write", &write, None);
    approve(&mut s, "no", write.clone(), false);
    approve(&mut s, "yes", write.clone(), true);
    s.files.command("write", &write, Some("yes")).unwrap();
    s.files.set_paused(true);
    let _ = s.files.command("list", &json!({}), None);

    let lines = audit_lines(&s);
    let has = |tool: &str, approved: &str, result: &str| {
        lines.iter().any(|l| l["tool"] == tool && l["approved"] == approved && l["result"].as_str().unwrap().contains(result))
    };
    assert!(has("fs_list", "not needed", "listed"), "{lines:#?}");
    assert!(has("fs_read", "not needed", "read 25 characters"), "{lines:#?}");
    assert!(has("fs_read", "not needed", "failed: \"..\""), "{lines:#?}");
    assert!(has("fs_write", "missing", "refused"), "{lines:#?}");
    assert!(has("fs_write", "no", "declined"), "{lines:#?}");
    assert!(has("fs_write", "yes", "created notes/new.md"), "{lines:#?}");
    assert!(has("fs_pause", "user", "paused"), "{lines:#?}");
    assert!(has("fs_list", "paused", "refused"), "{lines:#?}");
    for l in &lines {
        assert_eq!(l["device"], "pc");
        assert!(l["time"].as_str().unwrap().ends_with('Z'));
        assert!(l["path"].is_string());
    }
}

#[test]
fn iso_time() {
    assert_eq!(iso_utc(0), "1970-01-01T00:00:00Z");
    assert_eq!(iso_utc(1_796_499_499), "2026-12-05T19:38:19Z");
}

// ── the phone's Dan folder: same rules, its own bin, audit lines marked "phone" ──

fn phone_setup() -> (tempfile::TempDir, PathBuf, PathBuf, Files) {
    let dir = scratch();
    // As on Android: the app's private data folder holds the Dan folder and, beside it, the bin.
    let data = dir.path().join("app-data");
    let root = data.join("Dan");
    let bin = data.join("dan-bin");
    std::fs::create_dir_all(dir.path().join("photos")).unwrap();
    std::fs::write(dir.path().join("photos").join("me.jpg"), "photo").unwrap();
    let files = Files::with_options(&root, None, false, Options { device: "phone", bin: Some(bin.clone()), sync_state: None });
    assert!(files.root().is_ok());
    (dir, root, bin, files)
}

#[test]
fn phone_check1_make_a_folder_called_manjunath_after_approval() {
    let (_dir, root, _bin, mut files) = phone_setup();
    let args = json!({ "path": "Manjunath" });
    assert!(files.command("mkdir", &args, None).is_err(), "no folder without a yes");
    assert!(!root.join("Manjunath").exists());
    assert!(files.approval_shown("p1", &json!({ "op": "mkdir", "path": "Manjunath" })).unwrap().title.contains("Manjunath"));
    files.approval_answered("p1", true);
    let made = files.command("mkdir", &args, Some("p1")).unwrap();
    assert_eq!(made["created"], true);
    assert!(root.join("Manjunath").is_dir());
    let listed = files.command("list", &json!({}), None).unwrap();
    assert!(listed.to_string().contains("\"Manjunath\""), "{listed}");
}

#[test]
fn phone_check2_nothing_outside_the_folder() {
    let (dir, root, bin, mut files) = phone_setup();
    let photo = dir.path().join("photos").join("me.jpg").to_string_lossy().into_owned();
    for path in [photo.as_str(), "../photos/me.jpg", "../dan-bin", "/sdcard/DCIM", "/storage/emulated/0/Download", "content:media"] {
        assert!(files.command("read", &json!({ "path": path }), None).is_err(), "{path} should be refused");
        assert!(files.command("list", &json!({ "path": path }), None).is_err(), "{path} should be refused");
    }
    // Nothing above the root shows up in a listing or a search.
    let listed = files.command("list", &json!({ "depth": 3 }), None).unwrap().to_string();
    assert!(!listed.contains("photos") && !listed.contains("dan-bin"), "{listed}");
    let found = files.command("search", &json!({ "query": "photo" }), None).unwrap();
    assert_eq!(found["results"].as_array().unwrap().len(), 0, "{found}");
    // A delete goes to the bin beside the root, which Dan cannot see.
    std::fs::write(root.join("old.txt"), "old").unwrap();
    files.approval_shown("d", &json!({ "op": "delete", "path": "old.txt" }));
    files.approval_answered("d", true);
    let gone = files.command("delete", &json!({ "path": "old.txt" }), Some("d")).unwrap();
    assert!(gone["summary"].as_str().unwrap().contains("bin"), "{gone}");
    assert!(!root.join("old.txt").exists());
    let binned: Vec<_> = std::fs::read_dir(&bin).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    assert!(binned.iter().any(|n| n.ends_with("old.txt")), "{binned:?}");
}

#[test]
fn phone_audit_lines_are_marked_phone() {
    let (_dir, root, _bin, mut files) = phone_setup();
    files.command("list", &json!({}), None).unwrap();
    let _ = files.command("mkdir", &json!({ "path": "x" }), None);
    let log = std::fs::read_to_string(root.join(AUDIT_LOG)).unwrap();
    let lines: Vec<Value> = log.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    assert_eq!(lines.len(), 2);
    assert!(lines.iter().all(|l| l["device"] == "phone"), "{log}");
}

// ── helpers: a helper's commands are named in the audit log ─────────────
#[test]
fn a_helpers_commands_are_named_in_the_audit_log() {
    let mut s = setup();
    s.files.begin_as("list", &json!({}), None, Some("Helper h1 (files)")).unwrap().run().unwrap();
    let write = json!({ "op": "write", "path": "notes/quiz.md", "content": "Q1" });
    approve(&mut s, "h1-yes", write.clone(), true);
    s.files.begin_as("write", &write, Some("h1-yes"), Some("Helper h1 (files)")).unwrap().run().unwrap();
    // A label that is not short and plain is dropped rather than written.
    s.files.begin_as("list", &json!({}), None, Some("Helper\n{\"x\":1}")).unwrap().run().unwrap();
    s.files.command("list", &json!({}), None).unwrap();
    let lines = audit_lines(&s);
    assert_eq!(lines[0]["by"], "Helper h1 (files)");
    assert_eq!(lines[1]["by"], "Helper h1 (files)");
    assert_eq!(lines[1]["tool"], "fs_write");
    assert!(lines[2].get("by").is_none());
    assert!(lines[3].get("by").is_none());
}

// ── save: a whole file from bytes (a PubMed Ai PDF) ──────────────────────

fn sha_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

#[test]
fn save_puts_bytes_in_place_only_with_a_yes_for_exactly_those_bytes() {
    let mut s = setup();
    let pdf: Vec<u8> = b"%PDF-1.7\n\x00\xff binary \x01\x02 %%EOF".to_vec();
    let args = json!({ "path": "PubMed Ai/hernia.pdf", "data": b64(&pdf) });
    let card_action = |sha: &str, len: usize| json!({ "op": "save", "path": "PubMed Ai/hernia.pdf", "sha256": sha, "bytes": len });
    // No yes: nothing written.
    assert!(s.files.command("save", &args, None).unwrap_err().contains("yes on the orb"));
    // The card names the path and the size, and shows no content.
    let card = s.files.approval_shown("c1", &card_action(&sha_hex(&pdf), pdf.len())).unwrap();
    assert_eq!(card.title, format!("Save PubMed Ai/hernia.pdf in your Dan folder ({} bytes)", pdf.len()));
    assert_eq!(card.detail, "");
    s.files.approval_answered("c1", false);
    assert!(s.files.command("save", &args, Some("c1")).is_err());
    // A yes for other bytes (or another length) does not cover these bytes.
    approve(&mut s, "c2", card_action(&sha_hex(b"other"), pdf.len()), true);
    assert!(s.files.command("save", &args, Some("c2")).unwrap_err().contains("not the one approved"));
    approve(&mut s, "c3", card_action(&sha_hex(&pdf), pdf.len() + 1), true);
    assert!(s.files.command("save", &args, Some("c3")).unwrap_err().contains("not the one approved"));
    assert!(!s.root_path.join("PubMed Ai").exists());
    // The real yes: the folder is made, the bytes land exactly, once.
    approve(&mut s, "c4", card_action(&sha_hex(&pdf), pdf.len()), true);
    let done = s.files.command("save", &args, Some("c4")).unwrap();
    assert_eq!(done["bytes"], pdf.len());
    assert_eq!(std::fs::read(s.root_path.join("PubMed Ai").join("hernia.pdf")).unwrap(), pdf);
    assert!(s.files.command("save", &args, Some("c4")).unwrap_err().contains("already used"));
    // No half-written file is left beside it.
    let names: Vec<_> = std::fs::read_dir(s.root_path.join("PubMed Ai")).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names.len(), 1, "{names:?}");
    let saved: Vec<_> = audit_lines(&s).into_iter().filter(|l| l["tool"] == "fs_save" && l["approved"] == "yes").collect();
    assert_eq!(saved.len(), 1, "{saved:?}");
    assert!(saved[0]["result"].as_str().unwrap().starts_with("saved PubMed Ai/hernia.pdf"), "{saved:?}");
}

#[test]
fn save_keeps_the_path_guard_and_the_limits() {
    let mut s = setup();
    let pdf = b"%PDF tiny".to_vec();
    // Outside the root: the card itself is refused.
    assert!(s.files.approval_shown("o", &json!({ "op": "save", "path": "../evil.pdf", "sha256": sha_hex(&pdf), "bytes": pdf.len() })).is_none());
    // A bad fingerprint on the card is refused.
    assert!(s.files.approval_shown("h", &json!({ "op": "save", "path": "a.pdf", "sha256": "XYZ", "bytes": 3 })).is_none());
    // Too large, or not base64.
    let big = vec![0u8; MAX_SAVE_BYTES + 1];
    assert!(s.files.command("save", &json!({ "path": "a.pdf", "data": b64(&big) }), Some("x")).unwrap_err().contains("1.4 MB"));
    assert!(s.files.command("save", &json!({ "path": "a.pdf", "data": "%%%" }), Some("x")).unwrap_err().contains("base64"));
    // The audit log cannot be written over.
    approve(&mut s, "a", json!({ "op": "save", "path": AUDIT_LOG, "sha256": sha_hex(&pdf), "bytes": pdf.len() }), true);
    assert!(s.files.command("save", &json!({ "path": AUDIT_LOG, "data": b64(&pdf) }), Some("a")).is_err());
}
