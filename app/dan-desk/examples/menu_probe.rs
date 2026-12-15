//! CI probe on the Windows runner (prints only, never fails the build): how Notepad's File menu
//! looks to agent-desktop. The relay found "Save as" twice (the open menu and the main window)
//! and refused to guess; this shows where each copy lives, its states, and which one works.
//! Usage: cargo run --example menu_probe -- <agent-desktop.exe>

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::Duration;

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
    /// One call straight to agent-desktop (no guard: this probe wants everything it says).
    fn call(&mut self, tool: &str, args: Value) -> Value {
        self.id += 1;
        let id = self.id;
        self.raw(&dan_desk::call_line(id, tool, &args));
        loop {
            let line = self.lines.next().expect("agent-desktop closed").unwrap();
            if let Some((got, text, _)) = dan_desk::read_answer(&line) {
                if got == id {
                    return serde_json::from_str(&text).unwrap_or(json!({ "text": text }));
                }
            }
        }
    }
}

fn notepad_windows(ad: &mut Ad) -> Vec<Value> {
    let list = ad.call("desktop_list_windows", json!({}));
    let wins: Vec<Value> = list["data"].as_array().cloned().unwrap_or_default().into_iter().filter(|w| w["app_name"].as_str().unwrap_or("").eq_ignore_ascii_case("notepad.exe")).collect();
    for w in &wins {
        println!("  window {} pid {} title {:?} bounds {} minimized {} focused {}", w["id"], w["pid"], w["title"], w["bounds"], w["minimized"], w["is_focused"]);
    }
    wins
}

/// Elements whose name matches, with their path of roles from the top.
fn find(node: &Value, want: &str, path: &mut Vec<String>, out: &mut Vec<(String, Value)>) {
    let role = node["role"].as_str().unwrap_or("").to_string();
    let name = node["name"].as_str().unwrap_or("");
    path.push(format!("{role}:{name}"));
    if name.to_lowercase().contains(want) {
        out.push((path.join(" > "), node.clone()));
    }
    if let Some(kids) = node["children"].as_array() {
        for k in kids {
            find(k, want, path, out);
        }
    }
    path.pop();
}

fn look(ad: &mut Ad, window: &str, want: &str) -> Vec<(String, Value)> {
    let snap = ad.call("desktop_snapshot", json!({ "window_id": window, "compact": true, "max_depth": 14 }));
    if snap["ok"] != true {
        println!("  snapshot {window}: {}", snap.to_string().chars().take(300).collect::<String>());
        return vec![];
    }
    let mut out = vec![];
    find(&snap["data"]["tree"], want, &mut vec![], &mut out);
    for (path, n) in &out {
        println!("  [{window}] {path} ref {} states {} actions {}", n["ref_id"], n["states"], n["available_actions"]);
    }
    out
}

fn open_file_menu(ad: &mut Ad) -> Option<String> {
    let wins = notepad_windows(ad);
    let main = wins.first()?["id"].as_str()?.to_string();
    let file = look(ad, &main, "file").into_iter().find(|(_, n)| n["name"] == "File" && n["ref_id"].is_string())?;
    // A collapsed menu opens with Expand (the relay's clickTool does the same).
    let r = ad.call("desktop_expand", json!({ "ref_id": file.1["ref_id"] }));
    println!("expand File -> {}", r.to_string().chars().take(300).collect::<String>());
    std::thread::sleep(Duration::from_secs(1));
    Some(main)
}

fn fresh_notepad(ad: &mut Ad) {
    let _ = Command::new("taskkill").args(["/F", "/IM", "notepad.exe"]).status();
    std::thread::sleep(Duration::from_secs(2));
    let r = ad.call("desktop_launch", json!({ "app": "notepad" }));
    println!("launch -> {}", r.to_string().chars().take(200).collect::<String>());
    std::thread::sleep(Duration::from_secs(2));
}

fn main() {
    let exe = std::env::args().nth(1).expect("path to agent-desktop.exe");
    let mut child = Command::new(&exe).args(dan_desk::mcp_args()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
    let mut ad = Ad { stdin: child.stdin.take().unwrap(), lines: BufReader::new(child.stdout.take().unwrap()).lines(), id: 0 };
    let [init, initialized] = dan_desk::init_lines();
    ad.raw(&init);
    let _ = ad.lines.next();
    ad.raw(&initialized);

    for round in ["main-window copy", "menu copy", "menu copy after another app takes focus"] {
        println!("=== round: click the {round} of Save as");
        fresh_notepad(&mut ad);
        let Some(main) = open_file_menu(&mut ad) else {
            println!("no Notepad window or File menu");
            continue;
        };
        println!("all windows with the menu open:");
        let all = ad.call("desktop_list_windows", json!({}));
        for w in all["data"].as_array().cloned().unwrap_or_default() {
            println!("  any: {} {} {:?} {}", w["id"], w["app_name"], w["title"], w["bounds"]);
        }
        let wins = notepad_windows(&mut ad);
        let mut copies = vec![];
        for w in &wins {
            let id = w["id"].as_str().unwrap_or("").to_string();
            for (path, n) in look(&mut ad, &id, "save as") {
                copies.push((id.clone(), path, n));
            }
        }
        if round.ends_with("focus") {
            let r = ad.call("desktop_launch", json!({ "app": "calc" }));
            println!("launch calc -> {}", r.to_string().chars().take(200).collect::<String>());
            std::thread::sleep(Duration::from_secs(2));
            println!("windows after Calculator opened:");
            for w in notepad_windows(&mut ad) {
                let id = w["id"].as_str().unwrap_or("").to_string();
                look(&mut ad, &id, "save as");
            }
        }
        let pick = if round.starts_with("main") { copies.iter().find(|c| c.0 == main) } else { copies.iter().find(|c| c.0 != main).or_else(|| copies.iter().rev().find(|c| c.0 == main)) };
        let Some((w, path, n)) = pick else {
            println!("no such copy");
            continue;
        };
        let r = ad.call("desktop_click", json!({ "ref_id": n["ref_id"] }));
        println!("click Save as in {w} ({path}) -> {}", r.to_string().chars().take(400).collect::<String>());
        std::thread::sleep(Duration::from_secs(2));
        println!("windows after the click (a Save As dialog means it worked):");
        for w in notepad_windows(&mut ad) {
            let id = w["id"].as_str().unwrap_or("").to_string();
            look(&mut ad, &id, "file name");
        }
    }
    let _ = Command::new("taskkill").args(["/F", "/IM", "notepad.exe"]).status();
    let _ = Command::new("taskkill").args(["/F", "/IM", "CalculatorApp.exe"]).status();
    let _ = child.kill();
    let _ = child.wait();
    println!("menu probe done");
}
