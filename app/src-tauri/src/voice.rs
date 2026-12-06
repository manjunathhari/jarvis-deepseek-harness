//! The voice link: a second WebSocket to the gate (`/v1/voice`), next to the conversation.
//!
//! The orb page records the microphone and plays George's speech itself (so the web view's
//! echo cancellation hears George and keeps his voice out of the microphone). It never sees
//! the network or the device token: it hands audio and a few control frames to these commands,
//! and gets the voice service's frames back on a channel. Protocol: docs/voice-protocol.md.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, Manager};
use tokio::sync::{mpsc, oneshot};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

/// One microphone frame (16 kHz 16-bit mono): the gate refuses more than this.
const MAX_MIC_FRAME: usize = 16 * 1024;
const CONTROL_TYPES: &[&str] = &["listen", "speak", "hush"];

#[derive(Default)]
pub struct Voice {
    outbox: Mutex<Option<mpsc::UnboundedSender<Message>>>,
    stop: Mutex<Option<oneshot::Sender<()>>>,
    /// Bumped by every start and stop, so a start that finishes connecting after a newer
    /// start (or a stop) closes its own link instead of leaving two open.
    generation: AtomicU64,
}

/// `ws://host:8790/v1` becomes `ws://host:8790/v1/voice`.
pub fn voice_url(server_url: &str) -> String {
    let base = server_url.trim().trim_end_matches('/');
    if base.ends_with("/v1") {
        format!("{base}/voice")
    } else {
        format!("{base}/v1/voice")
    }
}

fn send(app: &AppHandle, message: Message) -> Result<(), String> {
    match app.state::<Voice>().outbox.lock().unwrap().as_ref() {
        Some(tx) => tx.send(message).map_err(|_| "My voice link is closed.".to_string()),
        None => Err("My voice link is closed.".into()),
    }
}

fn end(app: &AppHandle) {
    let voice = app.state::<Voice>();
    *voice.outbox.lock().unwrap() = None;
    let stop = voice.stop.lock().unwrap().take();
    if let Some(stop) = stop {
        let _ = stop.send(());
    }
}

/// Open the voice link. Frames from the voice service arrive on `on_event`: control frames as
/// JSON, speech as raw 16-bit PCM. A `{"type":"closed"}` frame says the link has ended.
#[tauri::command]
pub async fn voice_start(app: AppHandle, on_event: Channel<InvokeResponseBody>) -> Result<(), String> {
    end(&app);
    let generation = app.state::<Voice>().generation.fetch_add(1, Ordering::SeqCst) + 1;
    let settings = crate::shared(&app).settings.lock().unwrap().clone();
    if !settings.is_complete() {
        return Err("Set up the server first.".into());
    }
    let mut request = voice_url(&settings.server_url).into_client_request().map_err(|e| e.to_string())?;
    let auth = format!("Bearer {}", settings.device_token).parse().map_err(|_| "bad device token".to_string())?;
    request.headers_mut().insert("authorization", auth);
    let (ws, _) = match tokio::time::timeout(Duration::from_secs(6), tokio_tungstenite::connect_async(request)).await {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => {
            crate::log_line(&app, &format!("voice link error: {e}"));
            return Err("I can't reach my voice on the server.".into());
        }
        Err(_) => return Err("My voice on the server is not answering.".into()),
    };
    let (mut tx, mut rx) = ws.split();
    if app.state::<Voice>().generation.load(Ordering::SeqCst) != generation {
        let _ = tx.send(Message::Close(None)).await;
        return Err("superseded".into());
    }
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Message>();
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();
    {
        let voice = app.state::<Voice>();
        *voice.outbox.lock().unwrap() = Some(out_tx);
        *voice.stop.lock().unwrap() = Some(stop_tx);
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let reason = loop {
            tokio::select! {
                out = out_rx.recv() => match out {
                    Some(message) => if let Err(e) = tx.send(message).await { break e.to_string() },
                    None => break "closed".into(),
                },
                incoming = rx.next() => match incoming {
                    Some(Ok(Message::Text(text))) => { let _ = on_event.send(InvokeResponseBody::Json(text.to_string())); }
                    Some(Ok(Message::Binary(data))) => { let _ = on_event.send(InvokeResponseBody::Raw(data.to_vec())); }
                    Some(Ok(Message::Close(_))) | None => break "closed by the server".into(),
                    Some(Ok(_)) => {}
                    Some(Err(e)) => break e.to_string(),
                },
                _ = &mut stop_rx => { let _ = tx.send(Message::Close(None)).await; break "stopped".into() },
            }
        };
        crate::log_line(&handle, &format!("voice link ended: {reason}"));
        let _ = on_event.send(InvokeResponseBody::Json(json!({ "type": "closed", "reason": reason }).to_string()));
    });
    Ok(())
}

#[tauri::command]
pub fn voice_stop(app: AppHandle) {
    app.state::<Voice>().generation.fetch_add(1, Ordering::SeqCst);
    end(&app);
}

/// Microphone audio, sent by the page as raw bytes (16 kHz 16-bit mono PCM).
#[tauri::command]
pub fn voice_audio(app: AppHandle, request: Request<'_>) -> Result<(), String> {
    // Windows passes the bytes as they are. Android's web view can't hand a request body to
    // the app, so Tauri sends invokes there as JSON and the bytes arrive as a list of numbers.
    let bytes: Vec<u8> = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(Value::Array(items)) if items.len() <= MAX_MIC_FRAME => items
            .iter()
            .map(|v| v.as_u64().filter(|n| *n <= 255).map(|n| n as u8))
            .collect::<Option<_>>()
            .ok_or("microphone audio must be bytes")?,
        _ => return Err("send the microphone audio as bytes".into()),
    };
    if bytes.is_empty() || bytes.len() > MAX_MIC_FRAME || bytes.len() % 2 != 0 {
        return Err("microphone frame has the wrong size".into());
    }
    send(&app, Message::Binary(bytes.into()))
}

/// `listen`, `speak` or `hush` (the gate checks every field again).
#[tauri::command]
pub fn voice_control(app: AppHandle, frame: Value) -> Result<(), String> {
    let Value::Object(mut obj) = frame else {
        return Err("frame must be an object".into());
    };
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or_default();
    if !CONTROL_TYPES.contains(&kind) {
        return Err("unknown voice frame".into());
    }
    obj.insert("v".into(), json!(1));
    send(&app, Message::Text(Value::Object(obj).to_string().into()))
}

#[cfg(test)]
mod tests {
    use super::voice_url;

    #[test]
    fn voice_url_sits_next_to_the_conversation() {
        assert_eq!(voice_url("ws://jarvis-brain:8790/v1"), "ws://jarvis-brain:8790/v1/voice");
        assert_eq!(voice_url("wss://jarvis-brain.tail.ts.net/v1/"), "wss://jarvis-brain.tail.ts.net/v1/voice");
        assert_eq!(voice_url("ws://100.1.2.3:8790"), "ws://100.1.2.3:8790/v1/voice");
    }
}
