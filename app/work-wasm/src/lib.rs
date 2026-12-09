//! The Work window's layout in the app, as WebAssembly (run in a Web Worker, so the page's
//! own thread only draws). Same plain-export shape as the Morning Room's module:
//!
//!   wm_alloc(len) -> ptr            room for the request
//!   wm_call(ptr, len) -> u64        answer as (ptr << 32) | len
//!   wm_free(ptr, len)               give either buffer back
//!
//! Requests ({"fn": ...}):
//!   rings  {nodes: [{kind, area, layer, links}], areas: [slug]}   where each dot sits
//!   view   {view, nodes: [{kind, area, layer, links, changed}], areas, links: [[s, t]], now}
//!          the same for any of the six views (rings, circle, areas, links, timeline, orbit)
//! Answers: {"ok": true, "value": ...} or {"ok": false, "error": "..."}.

use serde::Deserialize;
use serde_json::{json, Value};

use workmap::layout::{self, LNode};

/// More dots than the brain ever holds (workmap::brain::MAX_NODES) is refused.
const MAX_NODES: usize = 8_000;

#[derive(Deserialize)]
#[serde(tag = "fn", rename_all = "lowercase")]
enum Request {
    Rings { nodes: Vec<LNode>, #[serde(default)] areas: Vec<String> },
    View {
        view: String,
        nodes: Vec<LNode>,
        #[serde(default)]
        areas: Vec<String>,
        #[serde(default)]
        links: Vec<(u32, u32)>,
        #[serde(default)]
        now: i64,
    },
}

/// More links than the brain ever holds is refused too.
const MAX_LINKS: usize = 16_000;

/// The whole API, as a function of JSON text (also used by the native tests).
pub fn call(request: &str) -> String {
    let answer: Result<Value, String> = match serde_json::from_str::<Request>(request) {
        Err(e) => Err(format!("bad request: {e}")),
        Ok(Request::Rings { nodes, .. }) if nodes.len() > MAX_NODES => Err("too many dots".into()),
        Ok(Request::Rings { nodes, areas }) => serde_json::to_value(layout::rings(&nodes, &areas)).map_err(|e| e.to_string()),
        Ok(Request::View { nodes, links, .. }) if nodes.len() > MAX_NODES || links.len() > MAX_LINKS => Err("too many dots".into()),
        Ok(Request::View { view, nodes, areas, links, now }) => {
            layout::view(&view, &nodes, &areas, &links, now).and_then(|p| serde_json::to_value(p).map_err(|e| e.to_string()))
        }
    };
    match answer {
        Ok(value) => json!({ "ok": true, "value": value }).to_string(),
        Err(error) => json!({ "ok": false, "error": error }).to_string(),
    }
}

/// Room for `len` bytes, handed to the page to write a request into.
#[unsafe(no_mangle)]
pub extern "C" fn wm_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// Give back a buffer from `wm_alloc` or an answer from `wm_call`.
///
/// # Safety
/// `ptr` and `len` must come from `wm_alloc(len)` or from one `wm_call` answer, freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn wm_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        // SAFETY: the page passes back exactly what this module allocated (see above).
        drop(unsafe { Vec::from_raw_parts(ptr, 0, len.max(1)) });
    }
}

/// Run one request (UTF-8 JSON at `ptr`, `len` bytes) and return the answer's place and size.
///
/// # Safety
/// `ptr` must point at `len` bytes the page wrote into a buffer from `wm_alloc(len)`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn wm_call(ptr: *const u8, len: usize) -> u64 {
    // SAFETY: the page wrote `len` bytes at `ptr` (see above).
    let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
    let answer = match std::str::from_utf8(bytes) {
        Ok(text) => call(text),
        Err(_) => json!({ "ok": false, "error": "request is not UTF-8" }).to_string(),
    };
    let mut out = answer.into_bytes();
    out.shrink_to_fit();
    let (p, l) = (out.as_mut_ptr(), out.len());
    std::mem::forget(out);
    ((p as u64) << 32) | l as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rings() {
        let mut nodes = vec![json!({ "kind": "root", "area": "", "layer": "core" }), json!({ "kind": "area", "area": "a", "layer": "core" })];
        for _ in 0..600 {
            nodes.push(json!({ "kind": "file", "area": "a", "layer": "memory", "links": 1 }));
        }
        let r: Value = serde_json::from_str(&call(&json!({ "fn": "rings", "nodes": nodes, "areas": ["a"] }).to_string())).unwrap();
        assert_eq!(r["ok"], true);
        assert_eq!(r["value"]["xy"].as_array().unwrap().len(), 602 * 2);
        assert_eq!(r["value"]["wedges"][0]["area"], "a");
        assert_eq!(serde_json::from_str::<Value>(&call("nonsense")).unwrap()["ok"], false);
        for view in ["rings", "circle", "areas", "links", "timeline", "orbit"] {
            let req = json!({ "fn": "view", "view": view, "nodes": nodes, "areas": ["a"], "links": [[0, 1], [1, 2]], "now": 1_800_000_000 });
            let r: Value = serde_json::from_str(&call(&req.to_string())).unwrap();
            assert_eq!(r["ok"], true, "{view}: {r}");
            assert_eq!(r["value"]["xy"].as_array().unwrap().len(), 602 * 2);
            assert_eq!(r["value"]["z"].is_array(), view == "orbit");
        }
        let r: Value = serde_json::from_str(&call(&json!({ "fn": "view", "view": "pie", "nodes": [] }).to_string())).unwrap();
        assert_eq!(r["ok"], false);
        assert_eq!(serde_json::from_str::<Value>(&call(r#"{"fn":"nope"}"#)).unwrap()["ok"], false);
    }
}
