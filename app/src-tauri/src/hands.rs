//! Dan's hands on the phone, phase 1 (docs/phone-hands.md): the page hands each `phone.call`
//! to the Android helper (DanHands.kt, through window.DanAndroid) and sends its answer back
//! here. This only checks the shape the gate checks too and puts it on the link; the walls
//! (only apps in Dan's folder, no password text, nothing while locked) are on the Android side.
#![cfg_attr(not(mobile), allow(dead_code))]

use serde_json::{json, Value};
use tauri::AppHandle;

use crate::send_frame;

/// Longest answer text (the gate allows 60 KB inside the 64 KB frame).
const MAX_TEXT: usize = 60 * 1024;
/// Largest frame the gate takes, less a little room.
const MAX_FRAME: usize = 63 * 1024;

fn request_id_ok(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// The `phone.result` frame for one answer, or why it cannot be sent.
pub(crate) fn result_frame(request_id: &str, ok: bool, text: Option<String>, error: Option<String>) -> Result<Value, String> {
    if !request_id_ok(request_id) {
        return Err("not a request id".into());
    }
    if ok {
        let text = text.unwrap_or_default();
        if text.len() > MAX_TEXT {
            return Err("answer too long".into());
        }
        let frame = json!({ "v": 1, "type": "phone.result", "requestId": request_id, "ok": true, "text": text });
        // The gate takes frames up to 64 KB, counted after the text's own escaping.
        if frame.to_string().len() > MAX_FRAME {
            return Ok(json!({ "v": 1, "type": "phone.result", "requestId": request_id, "ok": false, "error": "TOO_BIG" }));
        }
        Ok(frame)
    } else {
        let error: String = error.filter(|e| !e.is_empty()).unwrap_or_else(|| "BAD_CALL".into()).chars().take(200).collect();
        Ok(json!({ "v": 1, "type": "phone.result", "requestId": request_id, "ok": false, "error": error }))
    }
}

/// The `phone.control` frame: on with the folder's app names, or off with a reason.
pub(crate) fn control_frame(on: bool, apps: Vec<String>, reason: Option<String>) -> Result<Value, String> {
    if on {
        let apps: Vec<String> = apps.into_iter().map(|a| a.trim().chars().take(60).collect::<String>()).filter(|a| !a.is_empty()).take(40).collect();
        Ok(json!({ "v": 1, "type": "phone.control", "on": true, "apps": apps }))
    } else {
        let reason: String = reason.unwrap_or_else(|| "switched off on the phone".into()).chars().take(200).collect();
        Ok(json!({ "v": 1, "type": "phone.control", "on": false, "reason": reason }))
    }
}

/// The helper's answer to one `phone.call`.
#[tauri::command]
pub fn phone_result(app: AppHandle, request_id: String, ok: bool, text: Option<String>, error: Option<String>) -> Result<(), String> {
    let frame = result_frame(&request_id, ok, text, error)?;
    send_frame(&app, frame);
    Ok(())
}

/// The helper went on (with Dan's apps) or off; sent again on every change and every new link.
#[tauri::command]
pub fn phone_control(app: AppHandle, on: bool, apps: Vec<String>, reason: Option<String>) -> Result<(), String> {
    let frame = control_frame(on, apps, reason)?;
    send_frame(&app, frame);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn results() {
        let ok = result_frame("r-1", true, Some("{}".into()), Some("ignored".into())).unwrap();
        assert_eq!(ok, json!({ "v": 1, "type": "phone.result", "requestId": "r-1", "ok": true, "text": "{}" }));
        let no = result_frame("r-1", false, Some("leak".into()), Some("LOCKED".into())).unwrap();
        assert_eq!(no, json!({ "v": 1, "type": "phone.result", "requestId": "r-1", "ok": false, "error": "LOCKED" }));
        assert_eq!(result_frame("r-1", false, None, None).unwrap()["error"], "BAD_CALL");
        assert!(result_frame("bad id!", true, None, None).is_err());
        assert!(result_frame("r", true, Some("x".repeat(MAX_TEXT + 1)), None).is_err());
        // Under 60 KB of text but over the gate's frame once its quotes are escaped again.
        let quoted = "\"".repeat(40 * 1024);
        assert_eq!(result_frame("r", true, Some(quoted), None).unwrap()["error"], "TOO_BIG");
    }

    #[test]
    fn controls() {
        let on = control_frame(true, vec![" Rapido ".into(), "".into(), "Uber".into()], Some("x".into())).unwrap();
        assert_eq!(on, json!({ "v": 1, "type": "phone.control", "on": true, "apps": ["Rapido", "Uber"] }));
        let off = control_frame(false, vec!["Rapido".into()], None).unwrap();
        assert_eq!(off, json!({ "v": 1, "type": "phone.control", "on": false, "reason": "switched off on the phone" }));
        assert_eq!(control_frame(true, (0..50).map(|i| format!("a{i}")).collect(), None).unwrap()["apps"].as_array().unwrap().len(), 40);
    }
}
