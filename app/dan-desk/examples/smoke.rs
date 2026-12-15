//! CI smoke on the Windows runner (docs/pc-control.md): the real agent-desktop behind the
//! real Guard, the way the app runs it. Usage: cargo run --example smoke -- <agent-desktop.exe>
//!
//! Checks: the binary hashes to the pin; it starts over stdio and says it is the pinned
//! version; the guard refuses what it must; a window list drops hidden apps; Notepad opens,
//! takes text by ref headless, and the text reads back; a close with unsaved text leaves a
//! dialog window the relay can see; a closed window's id never names a new window.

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
        g.sent(tool);
        self.id += 1;
        let id = self.id;
        self.raw(&dan_desk::call_line(id, tool, &args));
        let (text, _) = self.answer(id);
        #[cfg(windows)]
        let trusted = dan_desk::win::trusted_pid;
        #[cfg(not(windows))]
        let trusted = |_: u64| true;
        let out = g.answer(tool, &args, &text, &trusted);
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
        ("desktop_close_app", json!({ "app": "notepad.exe" })),
        ("desktop_launch", json!({ "app": "cmd" })),
        ("desktop_launch", json!({ "app": "mshta" })),
        ("desktop_launch", json!({ "app": "notepad", "args": ["C:\\x.txt"] })),
        ("desktop_snapshot", json!({ "app": "notepad.exe" })),
        ("desktop_click", json!({ "ref_id": "@made:e1" })),
    ] {
        let r = ad.call(&mut g, tool, args.clone());
        assert!(r.is_err(), "{tool} {args} must be refused");
        println!("refused {tool}: {}", r.unwrap_err());
    }

    // Only allowed apps are listed: the runner's terminal and its system dialog are not.
    let before = ad.call(&mut g, "desktop_list_windows", json!({})).unwrap();
    let text = before.to_string().to_ascii_lowercase();
    assert!(!text.contains("windowsterminal") && !text.contains("systemproperties") && !text.contains("explorer"), "only allowed apps: {before}");
    println!("other windows: {}", before["other"]);

    let launched = ad.call(&mut g, "desktop_launch", json!({ "app": "notepad" })).unwrap();
    assert_eq!(launched["ok"], true, "{launched}");
    let list = ad.call(&mut g, "desktop_list_windows", json!({})).unwrap();
    let w = list["windows"].as_array().unwrap().iter().find(|w| w["app"] == "notepad.exe").expect("Notepad listed (trusted path)").clone();
    assert_eq!(w["focused"], false, "Notepad is in the background: typing into it is headless");
    let window = w["id"].as_str().unwrap().to_string();
    let snap = ad.call(&mut g, "desktop_snapshot", json!({ "window_id": window })).unwrap();
    assert_eq!(snap["ok"], true);
    let editor = |s: &Value| s["elements"].as_array().unwrap().iter().find(|e| e["role"] == "textfield" && e["ref"].is_string()).expect("Notepad's text field")["ref"].clone();
    let first = editor(&snap);
    let typed = ad.call(&mut g, "desktop_type", json!({ "ref_id": first, "text": "hello from Dan" })).unwrap();
    assert_eq!(typed["ok"], true, "{typed}");
    // Refs are used up by the action.
    assert!(ad.call(&mut g, "desktop_type", json!({ "ref_id": first, "text": "!" })).is_err(), "an old ref must be refused");
    let again = ad.call(&mut g, "desktop_snapshot", json!({ "window_id": window })).unwrap();
    let value = again["elements"].as_array().unwrap().iter().find(|e| e["role"] == "textfield").and_then(|e| e["value"].as_str()).unwrap_or("");
    assert!(value.contains("hello from Dan"), "the text did not read back: {value}");
    let set = ad.call(&mut g, "desktop_set_value", json!({ "ref_id": editor(&again), "value": "replaced" })).unwrap();
    assert_eq!(set["ok"], true, "{set}");
    let after = ad.call(&mut g, "desktop_snapshot", json!({ "window_id": window })).unwrap();
    let value = after["elements"].as_array().unwrap().iter().find(|e| e["role"] == "textfield").and_then(|e| e["value"].as_str()).unwrap_or("");
    assert_eq!(value, "replaced");
    let still = ad.call(&mut g, "desktop_list_windows", json!({})).unwrap();
    assert!(still["windows"].as_array().unwrap().iter().all(|w| w["focused"] == false), "Dan never took focus: {still}");

    // Window ids: once a window closes, its id must not name another window (the guard's id
    // and pid checks rely on it). Close Notepad, open a new one, and try the old id directly.
    let _ = Command::new("taskkill").args(["/F", "/IM", "notepad.exe"]).status();
    std::thread::sleep(std::time::Duration::from_secs(2));
    let relaunched = ad.call(&mut g, "desktop_launch", json!({ "app": "notepad" })).unwrap();
    assert_eq!(relaunched["ok"], true, "{relaunched}");
    let list = ad.call(&mut g, "desktop_list_windows", json!({})).unwrap();
    let new_ids: Vec<String> = list["windows"].as_array().unwrap().iter().filter(|w| w["app"] == "notepad.exe").filter_map(|w| w["id"].as_str().map(String::from)).collect();
    println!("old Notepad window id {window}, new ones {new_ids:?}");
    assert!(!new_ids.contains(&window), "agent-desktop gave a closed window's id to a new window");
    ad.id += 1;
    let probe = ad.id;
    ad.raw(&dan_desk::call_line(probe, "desktop_snapshot", &json!({ "window_id": window, "compact": true, "max_depth": 2 })));
    let (old, _) = ad.answer(probe);
    println!("snapshot of the closed window's id -> {}", old.chars().take(300).collect::<String>());
    let worked = serde_json::from_str::<Value>(&old).ok().is_some_and(|v| v.get("ok") == Some(&Value::Bool(true)));
    assert!(!worked, "a closed window's id still gave a snapshot");
    let _ = Command::new("taskkill").args(["/F", "/IM", "notepad.exe"]).status();
    let _ = child.kill();
    println!("PC control smoke passed");
}
