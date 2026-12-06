//! A Dan folder with sync switched on, driven over stdin/stdout, so the relay's
//! sync tests can run against the real device rules (server/relay/test/sync.test.mjs).
//!
//! `sync-device <folder> <device: pc|phone>`; the bin and the sync state go beside the folder.
//! Each stdin line is `{"op": ..., "args": {...}}`; each answer is one line
//! `{"ok": true, "data": ...}` or `{"ok": false, "error": ...}`. The op "sync_switch"
//! with `{"on": bool}` stands for the user's switch in Settings.

use std::io::{BufRead, Write};
use std::path::PathBuf;

use dan_files::{Files, Options};
use serde_json::{json, Value};

fn main() {
    let mut args = std::env::args().skip(1);
    let root = PathBuf::from(args.next().expect("folder"));
    let device: &'static str = if args.next().as_deref() == Some("phone") { "phone" } else { "pc" };
    let beside = root.parent().expect("folder has a parent").to_path_buf();
    let options = Options { device, bin: Some(beside.join(format!("{device}-bin"))), sync_state: Some(beside.join(format!("{device}-sync.json"))) };
    let mut files = Files::with_options(&root, None, false, options);
    files.set_sync(true);
    let stdout = std::io::stdout();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let req: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        let op = req["op"].as_str().unwrap_or_default();
        let a = req.get("args").cloned().unwrap_or_else(|| json!({}));
        let reply = if op == "sync_switch" {
            files.set_sync(a["on"].as_bool().unwrap_or(false));
            json!({ "ok": true, "data": {} })
        } else {
            match files.command(op, &a, None) {
                Ok(data) => json!({ "ok": true, "data": data }),
                Err(error) => json!({ "ok": false, "error": error }),
            }
        };
        let mut out = stdout.lock();
        let _ = writeln!(out, "{reply}");
        let _ = out.flush();
    }
}
