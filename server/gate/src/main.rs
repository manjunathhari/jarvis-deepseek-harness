//! jarvis-gate: the only door into the Jarvis brain from the network.
//!
//! The PC app connects here over Tailscale. The gate checks the device token
//! (and, when configured, the caller's Tailscale identity), validates every
//! frame in both directions, rate-limits requests, enforces single-use
//! approvals, and passes the conversation through to the relay plugin inside
//! DeepSeek Harness, which listens on localhost only.

mod auth;
mod frames;
mod voice;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as UpMessage;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tracing::{info, warn};

use crate::auth::{match_device, parse_tokens, tailscale_whois, DeviceToken};
use crate::frames::{check_client, check_server, ClientFrame, ServerFrame, MAX_FRAME_BYTES};

struct Config {
    listen: SocketAddr,
    upstream: String,
    voice_upstream: String,
    upstream_token: String,
    tokens: Vec<DeviceToken>,
    tailscale_socket: Option<String>,
    allowed_logins: Vec<String>,
    says_per_minute: usize,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

impl Config {
    fn from_env() -> anyhow::Result<Self> {
        let tokens = parse_tokens(&env("JARVIS_DEVICE_TOKENS").unwrap_or_default()).map_err(anyhow::Error::msg)?;
        if tokens.is_empty() {
            anyhow::bail!("JARVIS_DEVICE_TOKENS is empty: no PC could connect");
        }
        let upstream_token = env("JARVIS_UPSTREAM_TOKEN").ok_or_else(|| anyhow::anyhow!("JARVIS_UPSTREAM_TOKEN is required"))?;
        Ok(Self {
            listen: env("JARVIS_GATE_LISTEN").unwrap_or_else(|| "127.0.0.1:8790".into()).parse()?,
            upstream: env("JARVIS_UPSTREAM_URL").unwrap_or_else(|| "ws://127.0.0.1:8791/v1".into()),
            voice_upstream: env("JARVIS_VOICE_URL").unwrap_or_else(|| "ws://127.0.0.1:8792/v1".into()),
            upstream_token,
            tokens,
            tailscale_socket: env("JARVIS_TAILSCALE_SOCKET"),
            allowed_logins: env("JARVIS_ALLOWED_LOGINS")
                .map(|s| s.split(',').map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
                .unwrap_or_default(),
            says_per_minute: env("JARVIS_SAYS_PER_MINUTE").and_then(|s| s.parse().ok()).unwrap_or(30),
        })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();
    let config = Arc::new(Config::from_env()?);
    let app = Router::new()
        .route("/health", get(health))
        .route("/v1", get(connect))
        .route("/v1/voice", get(connect_voice))
        .with_state(config.clone());
    let listener = tokio::net::TcpListener::bind(config.listen).await?;
    info!(
        listen = %config.listen,
        upstream = %config.upstream,
        tailscale_check = config.tailscale_socket.is_some(),
        "jarvis-gate ready"
    );
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await?;
    Ok(())
}

async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "ok": true, "gate": env!("CARGO_PKG_VERSION") }))
}

/// The device name for a caller that passed both checks: the device token and, when
/// configured, the Tailscale identity.
async fn authorize(config: &Config, peer: SocketAddr, headers: &HeaderMap) -> Result<String, Response> {
    let authorization = headers.get("authorization").and_then(|v| v.to_str().ok());
    let Some(device) = match_device(&config.tokens, authorization).map(str::to_string) else {
        warn!(%peer, "refused: bad or missing device token");
        return Err(StatusCode::UNAUTHORIZED.into_response());
    };
    if let Some(socket) = &config.tailscale_socket {
        let login = tailscale_whois(socket, peer.ip(), peer.port()).await.unwrap_or(None);
        let allowed = match &login {
            Some(l) => config.allowed_logins.is_empty() || config.allowed_logins.contains(l),
            None => false,
        };
        if !allowed {
            warn!(%peer, %device, login = ?login, "refused: not an allowed tailnet user");
            return Err(StatusCode::UNAUTHORIZED.into_response());
        }
    }
    Ok(device)
}

/// Microphone audio up, George's speech down (see voice.rs).
async fn connect_voice(
    State(config): State<Arc<Config>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let device = match authorize(&config, peer, &headers).await {
        Ok(device) => device,
        Err(response) => return response,
    };
    info!(%peer, %device, "voice connected");
    upgrade
        .max_message_size(voice::MAX_SPEECH_FRAME)
        .on_upgrade(move |socket| async move {
            if let Err(error) = voice::pipe(socket, &config.voice_upstream, &config.upstream_token, &device).await {
                warn!(%device, %error, "voice ended with an error");
            }
            info!(%device, "voice disconnected");
        })
}

async fn connect(
    State(config): State<Arc<Config>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    let device = match authorize(&config, peer, &headers).await {
        Ok(device) => device,
        Err(response) => return response,
    };
    info!(%peer, %device, "device connected");
    upgrade
        .max_message_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| async move {
            if let Err(error) = pipe(socket, config, &device).await {
                warn!(%device, %error, "connection ended with an error");
            }
            info!(%device, "device disconnected");
        })
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The close the brain gets when the device's side of the link broke: 4002 and the error, cut
/// to fit a close frame (123 bytes) on a character boundary.
fn device_broke(error: &str) -> CloseFrame {
    let mut reason = String::new();
    for c in error.chars().map(|c| if c.is_control() { ' ' } else { c }) {
        if reason.len() + c.len_utf8() > 120 {
            break;
        }
        reason.push(c);
    }
    CloseFrame { code: CloseCode::from(4002), reason: reason.into() }
}

fn refusal(message: &str) -> Message {
    Message::Text(serde_json::json!({ "v": 1, "type": "error", "code": "REFUSED_BY_GATE", "message": message }).to_string().into())
}

/// The approval cards the brain is waiting on: the one on the running reply, and cards
/// kept for later (docs/approval-cards.md). Answers must match one exactly, arrive before
/// it expires, and are accepted once.
#[derive(Default)]
struct PendingApprovals {
    cards: Vec<(String, u64)>,
}

/// At most this many cards are answerable at once on one link (the relay keeps fewer).
const MAX_PENDING_CARDS: usize = 8;
/// File bytes one link may send in UPLOAD_WINDOW (docs/uploads.md): eight 25 MB files.
const UPLOAD_BYTES_PER_WINDOW: usize = 200 * 1024 * 1024;
const UPLOAD_WINDOW: Duration = Duration::from_secs(600);

impl PendingApprovals {
    fn shown(&mut self, id: String, expires_at_ms: u64) {
        self.cards.retain(|(c, _)| *c != id);
        if self.cards.len() >= MAX_PENDING_CARDS {
            self.cards.remove(0);
        }
        self.cards.push((id, expires_at_ms));
    }
    fn closed(&mut self, id: &str) {
        self.cards.retain(|(c, _)| c != id);
    }
    /// Use up an answer: true if the card is pending and fresh.
    fn answer(&mut self, id: &str, now_ms: u64) -> bool {
        let Some(i) = self.cards.iter().position(|(c, _)| c == id) else { return false };
        let (_, expires) = self.cards.remove(i);
        now_ms < expires
    }
}

async fn pipe(pc: WebSocket, config: Arc<Config>, device: &str) -> anyhow::Result<()> {
    let mut request = config.upstream.as_str().into_client_request()?;
    request.headers_mut().insert("authorization", format!("Bearer {}", config.upstream_token).parse()?);
    // The relay serves several devices at once (the PC and a phone); tell it which one this is.
    request.headers_mut().insert("x-jarvis-device", device.parse()?);
    let (mut pc_tx, mut pc_rx) = pc.split();
    let upstream = match tokio::time::timeout(Duration::from_secs(5), tokio_tungstenite::connect_async(request)).await {
        Ok(Ok((stream, _))) => stream,
        _ => {
            let frame = serde_json::json!({ "v": 1, "type": "error", "code": "BRAIN_OFFLINE", "message": "The brain is not answering." });
            let _ = pc_tx.send(Message::Text(frame.to_string().into())).await;
            let _ = pc_tx.send(Message::Close(None)).await;
            return Ok(());
        }
    };
    let (mut up_tx, mut up_rx) = upstream.split();
    let approval = Arc::new(tokio::sync::Mutex::new(PendingApprovals::default()));
    let (refuse_tx, mut refuse_rx) = tokio::sync::mpsc::channel::<Message>(16);

    // PC -> brain
    let approvals = approval.clone();
    let says_per_minute = config.says_per_minute;
    let device_name = device.to_string();
    let is_phone = device_name.starts_with("phone");
    let to_brain = async move {
        let mut recent_says: std::collections::VecDeque<Instant> = Default::default();
        let mut recent_reports: std::collections::VecDeque<Instant> = Default::default();
        let mut recent_upload: std::collections::VecDeque<(Instant, usize)> = Default::default();
        while let Some(message) = pc_rx.next().await {
            let message = match message {
                Ok(message) => message,
                Err(error) => {
                    // Tell the brain how the device's side broke, so its link log can say (links.ts).
                    let _ = up_tx.send(UpMessage::Close(Some(device_broke(&error.to_string())))).await;
                    return Err(error.into());
                }
            };
            let text = match message {
                Message::Text(text) => text,
                Message::Close(_) => {
                    let _ = up_tx.send(UpMessage::Close(Some(CloseFrame { code: CloseCode::Normal, reason: "closed by the device".into() }))).await;
                    return anyhow::Ok(());
                }
                _ => continue,
            };
            let frame = match check_client(&text) {
                Ok(frame) => frame,
                Err(reason) => {
                    warn!(device = %device_name, %reason, "dropped a frame from the PC");
                    let _ = refuse_tx.send(refusal(&reason)).await;
                    continue;
                }
            };
            match &frame {
                ClientFrame::Say => {
                    let now = Instant::now();
                    while recent_says.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) {
                        recent_says.pop_front();
                    }
                    if recent_says.len() >= says_per_minute {
                        let _ = refuse_tx.send(refusal("too many requests; wait a moment")).await;
                        continue;
                    }
                    recent_says.push_back(now);
                }
                ClientFrame::ApprovalAnswer { approval_id } => {
                    // Single use: a card is answered once.
                    if !approvals.lock().await.answer(&approval_id, now_ms()) {
                        let _ = refuse_tx.send(refusal("that approval is not pending or has expired")).await;
                        continue;
                    }
                }
                ClientFrame::SettingsSet | ClientFrame::Cancel | ClientFrame::WindowAck | ClientFrame::WindowClosed | ClientFrame::DeskResult | ClientFrame::FsResult | ClientFrame::Ping | ClientFrame::HelperCancel | ClientFrame::JeevesSet | ClientFrame::MorningSet | ClientFrame::RemindersSet | ClientFrame::Spoken | ClientFrame::RoomEvent | ClientFrame::HistoryGet | ClientFrame::TrayDo | ClientFrame::RailOpen | ClientFrame::AdminJobs | ClientFrame::NotifyAck | ClientFrame::ClientHello | ClientFrame::VoiceState | ClientFrame::UploadStart | ClientFrame::UploadCancel => {}
                ClientFrame::PcControl | ClientFrame::PcResult => {
                    // Desktop control is the PC's own switch; a phone never sends it.
                    if device_name.starts_with("phone") {
                        let _ = refuse_tx.send(refusal("only the PC turns desktop control on or off")).await;
                        continue;
                    }
                }
                ClientFrame::PhoneControl | ClientFrame::PhoneResult => {
                    // The phone's helper is the phone's own switch; a PC never sends it.
                    if !device_name.starts_with("phone") {
                        let _ = refuse_tx.send(refusal("only the phone turns its app helper on or off")).await;
                        continue;
                    }
                }
                ClientFrame::UploadChunk { bytes } => {
                    // Files from the message box: at most UPLOAD_BYTES_PER_WINDOW in ten minutes a link.
                    let now = Instant::now();
                    while recent_upload.front().is_some_and(|(t, _)| now.duration_since(*t) > UPLOAD_WINDOW) {
                        recent_upload.pop_front();
                    }
                    let used: usize = recent_upload.iter().map(|(_, b)| *b).sum();
                    if used + bytes > UPLOAD_BYTES_PER_WINDOW {
                        let _ = refuse_tx.send(refusal("too many files sent in the last ten minutes; wait a moment")).await;
                        continue;
                    }
                    recent_upload.push_back((now, *bytes));
                }
                ClientFrame::ErrorsReport => {
                    let now = Instant::now();
                    while recent_reports.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) {
                        recent_reports.pop_front();
                    }
                    // A device sends its queue in batches as each is kept; a flood is a bug.
                    if recent_reports.len() >= 30 {
                        let _ = refuse_tx.send(refusal("too many error reports; wait a moment")).await;
                        continue;
                    }
                    recent_reports.push_back(now);
                }
            }
            up_tx.send(UpMessage::Text(text.as_str().into())).await?;
        }
        let _ = up_tx.send(UpMessage::Close(None)).await;
        anyhow::Ok(())
    };

    // brain -> PC (plus the gate's own refusals)
    let to_pc = async move {
        let mut recent_pc_calls: std::collections::VecDeque<Instant> = std::collections::VecDeque::new();
        let mut recent_phone_calls: std::collections::VecDeque<Instant> = std::collections::VecDeque::new();
        loop {
            tokio::select! {
                message = up_rx.next() => {
                    let Some(message) = message else { break };
                    let text = match message? {
                        UpMessage::Text(text) => text,
                        UpMessage::Close(_) => break,
                        _ => continue,
                    };
                    match check_server(&text) {
                        Ok(ServerFrame::ApprovalRequest { approval_id, expires_at_ms }) => {
                            approval.lock().await.shown(approval_id, expires_at_ms);
                        }
                        Ok(ServerFrame::ApprovalClosed { approval_id }) => {
                            approval.lock().await.closed(&approval_id);
                        }
                        Ok(ServerFrame::PcCall) if is_phone => {
                            warn!("dropped a pc.call meant for a phone");
                            continue;
                        }
                        Ok(ServerFrame::PcCall) => {
                            let now = Instant::now();
                            while recent_pc_calls.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) {
                                recent_pc_calls.pop_front();
                            }
                            if recent_pc_calls.len() >= frames::PC_CALLS_PER_MINUTE {
                                warn!("dropped a pc.call: over the per-minute limit");
                                continue;
                            }
                            recent_pc_calls.push_back(now);
                        }
                        Ok(ServerFrame::PhoneCall) if !is_phone => {
                            warn!("dropped a phone.call meant for a PC");
                            continue;
                        }
                        Ok(ServerFrame::PhoneCall) => {
                            let now = Instant::now();
                            while recent_phone_calls.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) {
                                recent_phone_calls.pop_front();
                            }
                            // A short plan counts each of its steps.
                            let weight = frames::phone_call_weight(&text);
                            if recent_phone_calls.len() + weight > frames::PHONE_CALLS_PER_MINUTE {
                                warn!("dropped a phone.call: over the per-minute limit");
                                continue;
                            }
                            for _ in 0..weight {
                                recent_phone_calls.push_back(now);
                            }
                        }
                        Ok(ServerFrame::Other) => {}
                        Err(reason) => {
                            warn!(%reason, "dropped a frame from the brain");
                            continue;
                        }
                    }
                    pc_tx.send(Message::Text(text.as_str().into())).await?;
                }
                Some(refusal) = refuse_rx.recv() => {
                    pc_tx.send(refusal).await?;
                }
            }
        }
        let _ = pc_tx.send(Message::Close(None)).await;
        anyhow::Ok(())
    };

    // Whichever side ends first ends the session.
    tokio::select! {
        result = to_brain => result,
        result = to_pc => result,
    }
}

#[cfg(test)]
mod close_tests {
    use super::*;

    #[test]
    fn a_broken_device_link_is_told_to_the_brain_in_a_close_that_fits() {
        let c = device_broke("WebSocket protocol error: Connection reset without closing handshake");
        assert_eq!(u16::from(c.code), 4002);
        assert_eq!(c.reason.as_str(), "WebSocket protocol error: Connection reset without closing handshake");
        let long = device_broke(&"é\n".repeat(200));
        assert!(long.reason.len() <= 120);
        assert!(!long.reason.as_str().contains('\n'));
    }
}

#[cfg(test)]
mod pending_cards {
    use super::*;

    #[test]
    fn several_cards_each_answered_once_until_they_expire() {
        let mut p = PendingApprovals::default();
        p.shown("a".into(), 1_000);
        p.shown("b".into(), 2_000);
        assert!(p.answer("a", 500), "the older card is still answerable");
        assert!(!p.answer("a", 500), "only once");
        assert!(!p.answer("b", 2_500), "expired");
        assert!(!p.answer("zzz", 0), "never shown");
        p.shown("c".into(), 9_000);
        p.closed("c");
        assert!(!p.answer("c", 0), "closed by the brain");
    }

    #[test]
    fn the_oldest_card_gives_way_past_the_cap() {
        let mut p = PendingApprovals::default();
        for i in 0..=MAX_PENDING_CARDS {
            p.shown(format!("c{i}"), 10_000);
        }
        assert!(!p.answer("c0", 0));
        assert!(p.answer(&format!("c{MAX_PENDING_CARDS}"), 0));
    }
}
