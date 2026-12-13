//! CI smoke on the Windows runner (docs/pc-control.md): the real agent-desktop behind the
//! real Guard, the way the app runs it. Usage: cargo run --example smoke -- <agent-desktop.exe>
//!
//! Checks: the binary hashes to the pin; it starts over stdio and says it is the pinned
//! version; the guard refuses what it must; a window list drops hidden apps; Notepad opens,
//! takes text by ref headless, and the text reads back; a close with unsaved text leaves a
//! dialog window the relay can see.

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use dan_desk::Guard;
use serde_json::{json, Value};

struct Ad {
    stdin: std::process::ChildStdin,
    lines: std::io::Lines<BufReader<std::process::ChildStdout>>,
    id: u64,
}

impl Ad {
    fn raw(&mut self, line: &str) {
        writeln!(self.stdin, "{line}").unwrap();
        self.stdin.flush().unwrap();
    }
    fn answer(&mut self, id: u64) -> (String, bool) {
        loop {
            let line = self.lines.next().expect("agent-desktop closed").unwrap();
            if let Some((got, text, err)) = dan_desk::read_answer(&line) {
                if got == id {
                    return (text, err);
                }
            }
        }
    }
    /// One call through the guard, as the app does it: refused, or run and trimmed.
    fn call(&mut self, g: &mut Guard, tool: &str, args: Value) -> Result<Value, String> {
        let args = g.check(tool, &args)?;
        self.id += 1;
        let id = self.id;
        self.raw(&dan_desk::call_line(id, tool, &args));
        let (text, _) = self.answer(id);
        let out = g.answer(tool, &args, &text);
        println!("{tool} {args} -> {}", out.chars().take(1500).collect::<String>());
        Ok(serde_json::from_str(&out).unwrap_or(json!({ "ok": false, "raw": out })))
    }
}

fn main() {
    let exe = std::env::args().nth(1).expect("path to agent-desktop.exe");
    let bytes = std::fs::read(&exe).unwrap();
    assert!(dan_desk::exe_ok(&bytes), "agent-desktop.exe is not the pinned build");
    let mut child = Command::new(&exe).args(dan_desk::mcp_args()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
    let mut ad = Ad { stdin: child.stdin.take().unwrap(), lines: BufReader::new(child.stdout.take().unwrap()).lines(), id: 0 };
    let [init, initialized] = dan_desk::init_lines();
    ad.raw(&init);
    let first = ad.lines.next().unwrap().unwrap();
    assert!(first.contains(&format!("\"version\":\"{}\"", dan_desk::VERSION)), "not the pinned version: {first}");
    ad.raw(&initialized);
    let mut g = Guard::new();

    // The wall: refused before anything runs.
    for (tool, args) in [
        ("desktop_clipboard_get", json!({})),
        ("desktop_press", json!({ "combo": "win+r" })),
        ("desktop_screenshot", json!({})),
        ("desktop_launch", json!({ "app": "cmd" })),
        ("desktop_launch", json!({ "app": "notepad", "args": ["C:\\x.txt"] })),
        ("desktop_snapshot", json!({ "app": "notepad.exe" })),
        ("desktop_click", json!({ "ref_id": "@made:e1" })),
    ] {
        let r = ad.call(&mut g, tool, args.clone());
        assert!(r.is_err(), "{tool} {args} must be refused");
        println!("refused {tool}: {}", r.unwrap_err());
    }

    let before = ad.call(&mut g, "desktop_list_windows", json!({})).unwrap();
    let text = before.to_string().to_ascii_lowercase();
    assert!(!text.contains("windowsterminal.exe") && !text.contains("explorer.exe"), "hidden apps must not be listed: {before}");
    println!("hidden windows: {}", before["hidden"]);

    let launched = ad.call(&mut g, "desktop_launch", json!({ "app": "notepad" })).unwrap();
    assert_eq!(launched["ok"], true, "{launched}");
    let window = launched["window"]["id"].as_str().expect("a window").to_string();
    let snap = ad.call(&mut g, "desktop_snapshot", json!({ "window_id": window, "compact": true })).unwrap();
    assert_eq!(snap["ok"], true);
    let editor = snap["elements"].as_array().unwrap().iter()
        .find(|e| e["role"] == "textfield" && e["ref"].is_string()).expect("Notepad's text field").clone();
    let typed = ad.call(&mut g, "desktop_type", json!({ "ref_id": editor["ref"], "text": "hello from Dan" })).unwrap();
    assert_eq!(typed["ok"], true, "{typed}");
    let again = ad.call(&mut g, "desktop_snapshot", json!({ "window_id": window, "compact": true })).unwrap();
    let value = again["elements"].as_array().unwrap().iter().find(|e| e["role"] == "textfield").and_then(|e| e["value"].as_str()).unwrap_or("");
    assert!(value.contains("hello from Dan"), "the text did not read back: {value}");
    let set = ad.call(&mut g, "desktop_set_value", json!({ "ref_id": again["elements"].as_array().unwrap().iter().find(|e| e["role"] == "textfield").unwrap()["ref"], "value": "replaced" })).unwrap();
    assert_eq!(set["ok"], true, "{set}");
    // The old snapshot's ref after the screen changed: agent-desktop decides (stale or still fine); it must not crash.
    let stale = ad.call(&mut g, "desktop_type", json!({ "ref_id": editor["ref"], "text": "!" }));
    println!("old ref: {stale:?}");

    // Closing with unsaved text: Notepad asks, and that prompt is a second Notepad window.
    assert!(ad.call(&mut g, "desktop_close_app", json!({ "app": "notepad.exe", "force": true })).is_err());
    let close = ad.call(&mut g, "desktop_close_app", json!({ "app": "notepad.exe" })).unwrap();
    println!("close: {close}");
    let after = ad.call(&mut g, "desktop_list_windows", json!({ "app": "notepad.exe" })).unwrap();
    let n = after["windows"].as_array().map(Vec::len).unwrap_or(0);
    println!("notepad windows after close: {n}");
    assert!(n >= 1, "the save prompt should keep Notepad open");
    let _ = child.kill();
    println!("PC control smoke passed");
}
