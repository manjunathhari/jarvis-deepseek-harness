//! The phone build: notes the brain opens show as full-screen sheets in the one page
//! (phone.html) instead of separate windows. The page shows a note's text as plain text.

use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter};

use crate::{send_frame, shared, WindowContent};

/// The page window's label: the same as the desktop orb, so link events reach it.
const PAGE: &str = "orb";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    window_id: String,
    #[serde(flatten)]
    content: WindowContent,
}

#[derive(Clone, Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum NoteEvent {
    Open(Note),
    Update(Note),
    Close { #[serde(rename = "windowId")] window_id: String },
}

pub fn open_note(app: &AppHandle, window_id: &str, content: WindowContent) {
    let _ = app.emit_to(PAGE, "phone-note", NoteEvent::Open(Note { window_id: window_id.into(), content }));
}

pub fn update_note(app: &AppHandle, window_id: &str, content: WindowContent) {
    let _ = app.emit_to(PAGE, "phone-note", NoteEvent::Update(Note { window_id: window_id.into(), content }));
}

pub fn close_note(app: &AppHandle, window_id: &str) {
    let _ = app.emit_to(PAGE, "phone-note", NoteEvent::Close { window_id: window_id.into() });
}

/// The user closed a note sheet: forget it and tell the brain, as closing a window does on the PC.
#[tauri::command]
pub fn note_closed(app: AppHandle, window_id: String) {
    if shared(&app).windows.lock().unwrap().remove(&window_id).is_some() {
        send_frame(&app, json!({ "v": 1, "type": "window.closed", "windowId": window_id }));
    }
}

/// The notes open now, for when the page loads (or reloads) after they were opened.
#[tauri::command]
pub fn phone_notes(app: AppHandle) -> Vec<Note> {
    shared(&app)
        .windows
        .lock()
        .unwrap()
        .iter()
        .map(|(id, content)| Note { window_id: id.clone(), content: content.clone() })
        .collect()
}
