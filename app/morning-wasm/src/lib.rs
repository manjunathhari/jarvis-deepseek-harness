//! The Morning Room's rules in the apps, as WebAssembly.
//!
//! One plain export takes a JSON request and returns a JSON answer, so the page
//! needs no generated glue (app/ui/morning/core.js is the whole loader):
//!
//!   mr_alloc(len) -> ptr            room for the request
//!   mr_call(ptr, len) -> u64        answer as (ptr << 32) | len
//!   mr_free(ptr, len)               give either buffer back
//!
//! Requests ({"fn": ...}):
//!   check     {snapshot}            clean a window's data before drawing (same rules as the server)
//!   apply     {layout, op, device}  one tile change (a drag, resize, expand...) with others moving aside
//!   validate  {layout, device}      tidy a whole layout
//!   default   {device}              the starting layout
//!   relative  {now, then}           "5 min ago"
//!   flag      {code}                "🇮🇳"
//! Answers: {"ok": true, "value": ...} or {"ok": false, "error": "..."}.

use serde::Deserialize;
use serde_json::{json, Value};

use morning_core::{apply, default_layout, validate_layout, Device, Layout, LayoutOp, Snapshot};

#[derive(Deserialize)]
#[serde(tag = "fn", rename_all = "lowercase")]
enum Request {
    Check { snapshot: Snapshot },
    Apply { layout: Layout, op: LayoutOp, device: Device },
    Validate { layout: Layout, device: Device },
    Default { device: Device },
    Relative { now: i64, then: i64 },
    Flag { code: String },
}

/// The whole API, as a function of JSON text (also used by the native tests).
pub fn call(request: &str) -> String {
    let answer = match serde_json::from_str::<Request>(request) {
        Err(e) => Err(format!("bad request: {e}")),
        Ok(Request::Check { mut snapshot }) => {
            snapshot.sanitize();
            serde_json::to_value(snapshot).map_err(|e| e.to_string())
        }
        Ok(Request::Apply { layout, op, device }) => apply(&layout, &op, device).and_then(|l| serde_json::to_value(l).map_err(|e| e.to_string())),
        Ok(Request::Validate { layout, device }) => validate_layout(&layout, device).and_then(|l| serde_json::to_value(l).map_err(|e| e.to_string())),
        Ok(Request::Default { device }) => serde_json::to_value(default_layout(device)).map_err(|e| e.to_string()),
        Ok(Request::Relative { now, then }) => Ok(Value::String(morning_core::time::relative(now, then))),
        Ok(Request::Flag { code }) => Ok(Value::String(morning_core::time::flag(&code))),
    };
    match answer {
        Ok(value) => json!({ "ok": true, "value": value }).to_string(),
        Err(error) => json!({ "ok": false, "error": error }).to_string(),
    }
}

/// Room for `len` bytes, handed to the page to write a request into.
#[unsafe(no_mangle)]
pub extern "C" fn mr_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// Give back a buffer from `mr_alloc` or an answer from `mr_call`.
///
/// # Safety
/// `ptr` and `len` must come from `mr_alloc(len)` or from one `mr_call` answer, freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mr_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        // SAFETY: the page passes back exactly what this module allocated (see above).
        drop(unsafe { Vec::from_raw_parts(ptr, 0, len.max(1)) });
    }
}

/// Run one request (UTF-8 JSON at `ptr`, `len` bytes) and return the answer's place and size.
///
/// # Safety
/// `ptr` must point at `len` bytes the page wrote into a buffer from `mr_alloc(len)`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn mr_call(ptr: *const u8, len: usize) -> u64 {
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
    fn calls() {
        let d: Value = serde_json::from_str(&call(r#"{"fn":"default","device":"pc"}"#)).unwrap();
        assert_eq!(d["ok"], true);
        let layout = d["value"].clone();
        let req = json!({ "fn": "apply", "layout": layout, "device": "pc", "op": { "action": "move", "tile": "t-weather", "x": 8, "y": 0 } });
        let a: Value = serde_json::from_str(&call(&req.to_string())).unwrap();
        assert_eq!(a["ok"], true);
        let bad: Value = serde_json::from_str(&call(r#"{"fn":"apply","layout":{"tiles":[]},"device":"pc","op":{"action":"remove","tile":"x"}}"#)).unwrap();
        assert_eq!(bad["ok"], false);
        let snap = json!({ "fn": "check", "snapshot": { "feeds": [{ "scope": "world", "items": [{ "title": "<b>Hi</b>", "source": "BBC", "url": "javascript:alert(1)" }, { "title": "Ok", "source": "BBC", "url": "https://bbc.co.uk/1" }] }] } });
        let c: Value = serde_json::from_str(&call(&snap.to_string())).unwrap();
        assert_eq!(c["value"]["feeds"][0]["items"].as_array().unwrap().len(), 1);
        let r: Value = serde_json::from_str(&call(r#"{"fn":"relative","now":1000,"then":700}"#)).unwrap();
        assert_eq!(r["value"], "5 min ago");
        assert_eq!(serde_json::from_str::<Value>(&call("nonsense")).unwrap()["ok"], false);
    }
}
