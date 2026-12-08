//! jarvis-workmap: Dan's work map as a command (docs/work-map.md).
//!
//! The relay runs `jarvis-workmap json`, writes one request to stdin and reads one answer:
//!
//!   {"cmd":"check","files":{...},"dan":{"found":{...},"top":[...]}}
//!   {"cmd":"find","files":{...},"query":"...","limit":5}
//!   {"cmd":"edit","files":{...},"op":{"op":"add",...}}
//!   {"cmd":"show","files":{...},"area":"clinic"}
//!   {"cmd":"graph","files":{...}}
//!   {"cmd":"brain","files":{...},"walk":{...},"routines":[...]}   (brain.json for the Work window)
//!   {"cmd":"paths","files":{...}}           (the dan: paths a check needs)
//!
//! The answer is {"ok":true,...} or {"ok":false,"error":"..."}; the exit code is 0 either way.
//!
//! `jarvis-workmap check <folder>` reads a map folder from disk, prints the report and exits
//! 1 when it has errors (dan: paths are not checked there): the one command for a cron job.

use std::io::Read;
use std::path::Path;

use serde::Deserialize;
use serde_json::{Value, json};
use workmap::{Files, MAX_FILE_BYTES, Map, brain, check, edit, find, graph};

/// The whole request is capped: the map is at most 41 files of 64 KB, a brain walk at most 40 listings.
const MAX_REQUEST: u64 = 8 * 1024 * 1024;

#[derive(Deserialize)]
struct Request {
    cmd: String,
    #[serde(default)]
    files: Files,
    #[serde(default)]
    dan: Option<check::DanFacts>,
    #[serde(default)]
    query: String,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    op: Option<Value>,
    #[serde(default)]
    area: Option<String>,
    #[serde(default)]
    walk: Option<Value>,
    #[serde(default)]
    routines: Option<Value>,
}

fn answer(req: Request) -> Result<Value, String> {
    // Only MAP.md and areas/*.md are map files; anything else is ignored.
    let files: Files = req.files.into_iter().filter(|(k, _)| k == workmap::MAP_FILE || workmap::area_slug(k).is_some()).collect();
    match req.cmd.as_str() {
        "check" => Ok(json!({ "ok": true, "report": check::check(&files, req.dan.as_ref()) })),
        "paths" => Ok(json!({ "ok": true, "paths": check::dan_paths(&files) })),
        "find" => Ok(json!({ "ok": true, "found": find::find(&Map::read(&files), &req.query, req.limit.unwrap_or(5)) })),
        "graph" => Ok(json!({ "ok": true, "graph": graph::graph(&Map::read(&files)) })),
        "brain" => {
            let input: brain::BrainInput = serde_json::from_value(json!({ "walk": req.walk.unwrap_or(json!({})), "routines": req.routines.unwrap_or(json!([])) }))
                .map_err(|e| format!("bad brain input: {e}"))?;
            Ok(json!({ "ok": true, "brain": brain::build(&Map::read(&files), &input) }))
        }
        "show" => Ok(json!({ "ok": true, "text": graph::outline(&Map::read(&files), req.area.as_deref())? })),
        "edit" => {
            let op: edit::Op = serde_json::from_value(req.op.ok_or("edit needs an op")?).map_err(|e| format!("that change is not understood: {e}"))?;
            let change = edit::apply(&files, &op)?;
            for text in change.files.values() {
                if text.len() > MAX_FILE_BYTES {
                    return Err("that would make a map file too large".into());
                }
            }
            Ok(json!({ "ok": true, "files": change.files, "message": change.message }))
        }
        other => Err(format!("unknown command {other}")),
    }
}

fn read_dir(dir: &Path) -> Result<Files, String> {
    let mut files = Files::new();
    let map = dir.join(workmap::MAP_FILE);
    if map.exists() {
        files.insert(workmap::MAP_FILE.into(), std::fs::read_to_string(&map).map_err(|e| format!("{}: {e}", map.display()))?);
    }
    if let Ok(rd) = std::fs::read_dir(dir.join(workmap::AREA_DIR)) {
        for e in rd.flatten() {
            let name = format!("{}/{}", workmap::AREA_DIR, e.file_name().to_string_lossy());
            if workmap::area_slug(&name).is_some() && e.path().is_file() {
                files.insert(name, std::fs::read_to_string(e.path()).map_err(|err| format!("{}: {err}", e.path().display()))?);
            }
        }
    }
    Ok(files)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("json") => {
            let mut input = String::new();
            let out = match std::io::stdin().take(MAX_REQUEST + 1).read_to_string(&mut input) {
                Err(e) => json!({ "ok": false, "error": format!("could not read the request: {e}") }),
                Ok(n) if n as u64 > MAX_REQUEST => json!({ "ok": false, "error": "the request is too large" }),
                Ok(_) => match serde_json::from_str::<Request>(&input) {
                    Err(e) => json!({ "ok": false, "error": format!("bad request: {e}") }),
                    Ok(req) => answer(req).unwrap_or_else(|e| json!({ "ok": false, "error": e })),
                },
            };
            println!("{out}");
        }
        Some("check") if args.len() == 2 => match read_dir(Path::new(&args[1])) {
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(2);
            }
            Ok(files) => {
                let r = check::check(&files, None);
                for i in &r.issues {
                    println!("{:?} {}:{} {}", i.level, i.file, i.line, i.message);
                }
                println!("{} areas, {} things, {} errors, {} warnings", r.areas, r.entries, r.errors, r.warnings);
                std::process::exit(if r.ok { 0 } else { 1 });
            }
        },
        _ => {
            eprintln!("usage: jarvis-workmap json < request.json\n       jarvis-workmap check <map folder>");
            std::process::exit(2);
        }
    }
}
