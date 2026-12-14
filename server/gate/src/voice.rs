//! The voice door: `/v1/voice`. Microphone audio goes up, George's speech comes down, on a
//! second WebSocket next to the conversation. Same device token and Tailscale check as `/v1`.
//! The gate checks every control frame, caps the size of audio frames and how fast the PC may
//! send audio, and passes everything else unchanged to jarvis-voice on localhost.
//! Protocol: docs/voice-protocol.md.

use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Map, Value};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as UpMessage;
use tracing::warn;

/// One microphone frame from the PC (16 kHz 16-bit mono: 16 KiB is half a second).
pub const MAX_MIC_FRAME: usize = 16 * 1024;
/// One frame of speech from the voice service.
pub const MAX_SPEECH_FRAME: usize = 64 * 1024;
/// The microphone sends 32 KB/s; allow some slack and a burst after a hiccup.
const MIC_BYTES_PER_SEC: f64 = 48_000.0;
const MIC_BURST: f64 = 192_000.0;
const MAX_SPEAKS_PER_MINUTE: usize = 240;
const MAX_ID: usize = 128;
const MAX_SPEAK_TEXT: usize = 600;

const VOICE_SERVER_TYPES: &[&str] = &[
    "ready", "speech.start", "heard.partial", "heard.final", "heard.none",
    "audio.start", "audio.end", "audio.none", "error", "pong",
];

#[derive(Debug, PartialEq)]
pub enum VoiceFrame {
    Listen,
    Speak,
    Hush,
    Ping,
}

fn only_keys(obj: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    match obj.keys().find(|k| !allowed.contains(&k.as_str())) {
        Some(k) => Err(format!("unexpected field {k}")),
        None => Ok(()),
    }
}

/// Validate one control frame from the PC.
pub fn check_voice_client(raw: &str) -> Result<VoiceFrame, String> {
    if raw.len() > 4 * 1024 {
        return Err("frame too large".into());
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| "frame is not JSON".to_string())?;
    let obj = value.as_object().ok_or("frame is not an object")?;
    if obj.get("v") != Some(&Value::from(1)) {
        return Err("unsupported protocol version".into());
    }
    match obj.get("type").and_then(Value::as_str).ok_or("missing type")? {
        "listen" => {
            only_keys(obj, &["v", "type", "on", "open"])?;
            if !obj.get("on").is_some_and(Value::is_boolean) {
                return Err("on must be true or false".into());
            }
            // open: push-to-talk, any speech starts a turn however loud the room is.
            if obj.get("open").is_some_and(|v| !v.is_boolean()) {
                return Err("open must be true or false".into());
            }
            Ok(VoiceFrame::Listen)
        }
        "speak" => {
            only_keys(obj, &["v", "type", "id", "text", "voice", "speed"])?;
            match obj.get("id") {
                Some(Value::String(s)) if !s.is_empty() && s.len() <= MAX_ID => {}
                _ => return Err(format!("id must be 1 to {MAX_ID} characters")),
            }
            match obj.get("text") {
                Some(Value::String(t)) if !t.is_empty() && t.chars().count() <= MAX_SPEAK_TEXT => {}
                _ => return Err(format!("text must be 1 to {MAX_SPEAK_TEXT} characters")),
            }
            if let Some(v) = obj.get("voice") {
                let ok = v.as_str().is_some_and(|s| !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'));
                if !ok {
                    return Err("voice must be a Kokoro voice name".into());
                }
            }
            if let Some(s) = obj.get("speed") {
                if !s.as_f64().is_some_and(|s| (0.5..=2.0).contains(&s)) {
                    return Err("speed must be between 0.5 and 2.0".into());
                }
            }
            Ok(VoiceFrame::Speak)
        }
        "hush" => {
            only_keys(obj, &["v", "type"])?;
            Ok(VoiceFrame::Hush)
        }
        "ping" => {
            only_keys(obj, &["v", "type", "at"])?;
            Ok(VoiceFrame::Ping)
        }
        _ => Err("unknown frame type".into()),
    }
}

/// Check a control frame from the voice service before it goes to the PC.
pub fn check_voice_server(raw: &str) -> Result<(), String> {
    let value: Value = serde_json::from_str(raw).map_err(|_| "voice frame is not JSON".to_string())?;
    let kind = value.get("type").and_then(Value::as_str).ok_or("voice frame has no type")?;
    if !VOICE_SERVER_TYPES.contains(&kind) {
        return Err(format!("voice frame type {kind} is not allowed"));
    }
    Ok(())
}

/// Token bucket for microphone bytes.
pub struct MicBudget {
    tokens: f64,
    at: Instant,
}

impl MicBudget {
    pub fn new(now: Instant) -> Self {
        Self { tokens: MIC_BURST, at: now }
    }

    pub fn take(&mut self, bytes: usize, now: Instant) -> bool {
        let elapsed = now.duration_since(self.at).as_secs_f64();
        self.at = now;
        self.tokens = (self.tokens + elapsed * MIC_BYTES_PER_SEC).min(MIC_BURST);
        if self.tokens >= bytes as f64 {
            self.tokens -= bytes as f64;
            true
        } else {
            false
        }
    }
}

fn refusal(message: &str) -> Message {
    Message::Text(serde_json::json!({ "v": 1, "type": "error", "code": "REFUSED_BY_GATE", "message": message }).to_string().into())
}

/// Pass one PC's voice socket through to jarvis-voice.
pub async fn pipe(pc: WebSocket, upstream_url: &str, upstream_token: &str, device: &str) -> anyhow::Result<()> {
    let mut request = upstream_url.into_client_request()?;
    request.headers_mut().insert("authorization", format!("Bearer {upstream_token}").parse()?);
    // Which device this is (a token name such as "mypc" or "phone"), so the voice service's turn
    // records say where each turn was heard. Only plain names are passed on.
    if !device.is_empty() && device.len() <= 32 && device.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
        request.headers_mut().insert("x-jarvis-device", device.parse()?);
    }
    let (mut pc_tx, mut pc_rx) = pc.split();
    let upstream = match tokio::time::timeout(Duration::from_secs(5), tokio_tungstenite::connect_async(request)).await {
        Ok(Ok((stream, _))) => stream,
        _ => {
            let frame = serde_json::json!({ "v": 1, "type": "error", "code": "VOICE_OFFLINE", "message": "My voice is not answering." });
            let _ = pc_tx.send(Message::Text(frame.to_string().into())).await;
            let _ = pc_tx.send(Message::Close(None)).await;
            return Ok(());
        }
    };
    let (mut up_tx, mut up_rx) = upstream.split();
    let (refuse_tx, mut refuse_rx) = tokio::sync::mpsc::channel::<Message>(16);
    let device_name = device.to_string();

    let to_voice = async move {
        let mut budget = MicBudget::new(Instant::now());
        let mut warned_rate = false;
        let mut speaks: std::collections::VecDeque<Instant> = Default::default();
        while let Some(message) = pc_rx.next().await {
            match message? {
                Message::Binary(data) => {
                    if data.len() > MAX_MIC_FRAME || data.len() % 2 != 0 {
                        let _ = refuse_tx.send(refusal("microphone frame has the wrong size")).await;
                        continue;
                    }
                    if !budget.take(data.len(), Instant::now()) {
                        if !warned_rate {
                            warn!(device = %device_name, "microphone audio faster than real time; dropping");
                            warned_rate = true;
                        }
                        continue;
                    }
                    up_tx.send(UpMessage::Binary(data.to_vec().into())).await?;
                }
                Message::Text(text) => {
                    let frame = match check_voice_client(&text) {
                        Ok(frame) => frame,
                        Err(reason) => {
                            warn!(device = %device_name, %reason, "dropped a voice frame from the PC");
                            let _ = refuse_tx.send(refusal(&reason)).await;
                            continue;
                        }
                    };
                    if frame == VoiceFrame::Speak {
                        let now = Instant::now();
                        while speaks.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) {
                            speaks.pop_front();
                        }
                        if speaks.len() >= MAX_SPEAKS_PER_MINUTE {
                            let _ = refuse_tx.send(refusal("too much speech at once")).await;
                            continue;
                        }
                        speaks.push_back(now);
                    }
                    up_tx.send(UpMessage::Text(text.as_str().into())).await?;
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = up_tx.send(UpMessage::Close(None)).await;
        anyhow::Ok(())
    };

    let to_pc = async move {
        loop {
            tokio::select! {
                message = up_rx.next() => {
                    let Some(message) = message else { break };
                    match message? {
                        UpMessage::Binary(data) => {
                            if data.len() > MAX_SPEECH_FRAME {
                                warn!("dropped an oversized speech frame");
                                continue;
                            }
                            pc_tx.send(Message::Binary(data.to_vec().into())).await?;
                        }
                        UpMessage::Text(text) => {
                            if let Err(reason) = check_voice_server(&text) {
                                warn!(%reason, "dropped a frame from the voice service");
                                continue;
                            }
                            pc_tx.send(Message::Text(text.as_str().into())).await?;
                        }
                        UpMessage::Close(_) => break,
                        _ => {}
                    }
                }
                Some(refusal) = refuse_rx.recv() => pc_tx.send(refusal).await?,
            }
        }
        let _ = pc_tx.send(Message::Close(None)).await;
        anyhow::Ok(())
    };

    tokio::select! {
        result = to_voice => result,
        result = to_pc => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_frames() {
        assert_eq!(check_voice_client(r#"{"v":1,"type":"listen","on":true}"#), Ok(VoiceFrame::Listen));
        assert_eq!(check_voice_client(r#"{"v":1,"type":"speak","id":"p1","text":"Good evening.","voice":"bm_george","speed":1.0}"#), Ok(VoiceFrame::Speak));
        assert_eq!(check_voice_client(r#"{"v":1,"type":"hush"}"#), Ok(VoiceFrame::Hush));
        assert!(check_voice_client(r#"{"v":1,"type":"listen","on":"yes"}"#).is_err());
        assert_eq!(check_voice_client(r#"{"v":1,"type":"listen","on":true,"open":true}"#), Ok(VoiceFrame::Listen));
        assert!(check_voice_client(r#"{"v":1,"type":"listen","on":true,"open":1}"#).is_err());
        assert!(check_voice_client(r#"{"v":1,"type":"speak","id":"p1","text":""}"#).is_err());
        assert!(check_voice_client(&format!(r#"{{"v":1,"type":"speak","id":"p1","text":"{}"}}"#, "a".repeat(601))).is_err());
        assert!(check_voice_client(r#"{"v":1,"type":"speak","id":"p1","text":"hi","voice":"../etc"}"#).is_err());
        assert!(check_voice_client(r#"{"v":1,"type":"speak","id":"p1","text":"hi","speed":9}"#).is_err());
        assert!(check_voice_client(r#"{"v":1,"type":"hush","all":true}"#).is_err());
        assert!(check_voice_client(r#"{"v":1,"type":"say","requestId":"r","text":"hi"}"#).is_err());
    }

    #[test]
    fn server_frames() {
        assert!(check_voice_server(r#"{"v":1,"type":"heard.final","text":"hi"}"#).is_ok());
        assert!(check_voice_server(r#"{"v":1,"type":"audio.start","id":"p1","rate":24000}"#).is_ok());
        assert!(check_voice_server(r#"{"v":1,"type":"desk.command"}"#).is_err());
    }

    #[test]
    fn microphone_budget() {
        let t0 = Instant::now();
        let mut b = MicBudget::new(t0);
        // a burst is fine, then real time only
        assert!((0..12).all(|_| b.take(16_000, t0)));
        assert!(!b.take(16_000, t0 + Duration::from_millis(100)));
        assert!(b.take(16_000, t0 + Duration::from_millis(400)));
        // faster than real time runs dry
        let sent = (1..=20).filter(|i| b.take(16_000, t0 + Duration::from_millis(400 + 100 * i))).count();
        assert!(sent <= 7, "{sent}");
    }
}
