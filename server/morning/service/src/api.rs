//! The service's HTTP API, for the relay only (internal Docker network, bearer token).
//! Everything is answered from memory except a video check or a cold channel.

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;

use morning_core::{apply, validate_layout, Device, Layout, LayoutOp};

use crate::app::App;
use crate::news;

#[derive(Clone)]
pub struct Api {
    pub app: Arc<App>,
    pub token: Arc<String>,
}

fn err(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": message.into() }))).into_response()
}

fn authorized(api: &Api, headers: &HeaderMap) -> bool {
    let given = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("");
    !api.token.is_empty() && bool::from(given.as_bytes().ct_eq(api.token.as_bytes()))
}

macro_rules! guard {
    ($api:expr, $headers:expr) => {
        if !authorized(&$api, &$headers) {
            return err(StatusCode::UNAUTHORIZED, "missing or wrong token");
        }
    };
}

fn device(s: Option<&str>) -> Device {
    if s == Some("phone") { Device::Phone } else { Device::Pc }
}

#[derive(Deserialize)]
struct SnapshotQ {
    device: Option<String>,
    view: Option<String>,
}

async fn snapshot(State(api): State<Api>, headers: HeaderMap, Query(q): Query<SnapshotQ>) -> Response {
    guard!(api, headers);
    Json(api.app.snapshot(device(q.device.as_deref()), q.view.as_deref().unwrap_or("home"))).into_response()
}

#[derive(Deserialize)]
struct DigestQ {
    scope: String,
    count: Option<usize>,
}

async fn digest(State(api): State<Api>, headers: HeaderMap, Query(q): Query<DigestQ>) -> Response {
    guard!(api, headers);
    let scope = morning_core::clean_scope(&q.scope);
    if !news::known_scope(&api.app.sources, &scope) {
        let scopes: Vec<String> = {
            let mut s: Vec<String> = api.app.sources.feeds.iter().map(|f| f.scope.clone()).collect();
            s.dedup();
            s
        };
        return err(StatusCode::BAD_REQUEST, format!("no news for \"{scope}\" yet; the room has {}. More regions come in the next phase.", scopes.join(", ")));
    }
    Json(api.app.feed(&scope, q.count.unwrap_or(5))).into_response()
}

#[derive(Deserialize)]
struct ReviewQ {
    device: Option<String>,
    length: Option<u32>,
}

/// The spoken morning review, built from what this device's room shows (instant, no model).
async fn review(State(api): State<Api>, headers: HeaderMap, Query(q): Query<ReviewQ>) -> Response {
    guard!(api, headers);
    let snap = api.app.snapshot(device(q.device.as_deref()), "home");
    Json(morning_core::build_review(&snap, q.length.unwrap_or(10))).into_response()
}

/// The stories for the written brief (with their own summaries), for the relay's local writer.
async fn brief_source(State(api): State<Api>, headers: HeaderMap) -> Response {
    guard!(api, headers);
    let d = api.app.data.read().unwrap();
    Json(news::brief_source(&api.app.sources, &d.feeds, d.top.as_ref(), crate::store::now_s())).into_response()
}

async fn top(State(api): State<Api>, headers: HeaderMap) -> Response {
    guard!(api, headers);
    match api.app.data.read().unwrap().top.clone() {
        Some(t) => Json(t).into_response(),
        None => err(StatusCode::SERVICE_UNAVAILABLE, "the most-covered story is not worked out yet (the feeds are still loading or down)"),
    }
}

async fn channels(State(api): State<Api>, headers: HeaderMap) -> Response {
    guard!(api, headers);
    Json(json!({ "channels": api.app.channel_infos(), "youtube": api.app.youtube_key.is_some(), "quota": api.app.quota() })).into_response()
}

#[derive(Deserialize)]
struct ChannelBody {
    action: String,
    query: String,
}

/// Save, or remove, one of the user's channels (built-ins are hidden rather than removed).
async fn channel_change(State(api): State<Api>, headers: HeaderMap, Json(body): Json<ChannelBody>) -> Response {
    guard!(api, headers);
    match body.action.as_str() {
        "add" => match api.app.add_channel(&body.query).await {
            Ok(r) => Json(r).into_response(),
            Err(e) => err(StatusCode::BAD_REQUEST, e),
        },
        "remove" => match api.app.remove_channel(&body.query) {
            Ok(message) => Json(json!({ "result": "removed", "message": message })).into_response(),
            Err(e) => err(StatusCode::BAD_REQUEST, e),
        },
        _ => err(StatusCode::BAD_REQUEST, "action must be add or remove"),
    }
}

#[derive(Deserialize)]
struct SearchQ {
    q: String,
    live: Option<u8>,
    device: Option<String>,
}

/// A YouTube search for a device's Search tile (cached 6 hours, capped per day).
async fn search(State(api): State<Api>, headers: HeaderMap, Query(q): Query<SearchQ>) -> Response {
    guard!(api, headers);
    match api.app.search_videos(device(q.device.as_deref()), &q.q, q.live == Some(1)).await {
        Ok(r) => Json(json!({ "results": r, "quota": api.app.quota() })).into_response(),
        Err(e) => {
            let limit = e.contains("limit") || e.contains("quota");
            err(if limit { StatusCode::TOO_MANY_REQUESTS } else { StatusCode::BAD_GATEWAY }, e)
        }
    }
}

#[derive(Deserialize)]
struct ResultQ {
    device: Option<String>,
    n: usize,
}

/// One of a device's latest search results ("play the second one").
async fn search_result(State(api): State<Api>, headers: HeaderMap, Query(q): Query<ResultQ>) -> Response {
    guard!(api, headers);
    match api.app.search_result(device(q.device.as_deref()), q.n) {
        Some(item) => Json(item).into_response(),
        None => err(StatusCode::NOT_FOUND, format!("there is no result number {} in the latest search", q.n)),
    }
}

#[derive(Deserialize)]
struct LiveQ {
    channel: String,
}

async fn live(State(api): State<Api>, headers: HeaderMap, Query(q): Query<LiveQ>) -> Response {
    guard!(api, headers);
    match api.app.live(&q.channel).await {
        Ok((name, video)) => Json(json!({ "channel": name, "video": video })).into_response(),
        Err(e) => err(StatusCode::NOT_FOUND, e),
    }
}

#[derive(Deserialize)]
struct VideoQ {
    id: String,
}

async fn video(State(api): State<Api>, headers: HeaderMap, Query(q): Query<VideoQ>) -> Response {
    guard!(api, headers);
    match api.app.video(&q.id).await {
        Ok(v) => Json(v).into_response(),
        Err(e) => err(StatusCode::NOT_FOUND, e),
    }
}

#[derive(Deserialize)]
struct LayoutOpBody {
    device: Option<String>,
    op: LayoutOp,
}

async fn layout_op(State(api): State<Api>, headers: HeaderMap, Json(body): Json<LayoutOpBody>) -> Response {
    guard!(api, headers);
    let device = device(body.device.as_deref());
    let current = api.app.layouts.get(device);
    match apply(&current, &body.op, device) {
        Ok(layout) => {
            api.app.layouts.set(device, layout.clone());
            Json(layout).into_response()
        }
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

#[derive(Deserialize)]
struct LayoutBody {
    device: Option<String>,
    layout: Layout,
}

/// A whole layout from a hand change in an app: checked and tidied the same way.
async fn layout_put(State(api): State<Api>, headers: HeaderMap, Json(body): Json<LayoutBody>) -> Response {
    guard!(api, headers);
    let device = device(body.device.as_deref());
    match validate_layout(&body.layout, device) {
        Ok(layout) => {
            api.app.layouts.set(device, layout.clone());
            Json(layout).into_response()
        }
        Err(e) => err(StatusCode::BAD_REQUEST, e),
    }
}

async fn layout_get(State(api): State<Api>, headers: HeaderMap, Query(q): Query<SnapshotQ>) -> Response {
    guard!(api, headers);
    Json(api.app.layouts.get(device(q.device.as_deref()))).into_response()
}

async fn health(State(api): State<Api>) -> Json<Value> {
    let d = api.app.data.read().unwrap();
    let feeds_ok = d.feeds.values().filter(|f| f.error.is_none() && f.ok_at > 0).count();
    let (used, cap) = api.app.budget.youtube();
    Json(json!({
        "ok": true, "feedsOk": feeds_ok, "feeds": api.app.sources.feeds.len(), "weather": d.weather.is_some(),
        "top": d.top.is_some(), "youtube": api.app.youtube_key.is_some(), "youtubeUnits": used, "youtubeCap": cap, "searches": api.app.budget.searches().0,
        "sourcesChecked": api.app.sources.checked,
    }))
}

pub fn router(api: Api) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/snapshot", get(snapshot))
        .route("/v1/digest", get(digest))
        .route("/v1/top", get(top))
        .route("/v1/review", get(review))
        .route("/v1/brief-source", get(brief_source))
        .route("/v1/channels", get(channels))
        .route("/v1/channels", post(channel_change))
        .route("/v1/yt/search", get(search))
        .route("/v1/yt/result", get(search_result))
        .route("/v1/yt/live", get(live))
        .route("/v1/yt/video", get(video))
        .route("/v1/layout", get(layout_get))
        .route("/v1/layout", put(layout_put))
        .route("/v1/layout/op", post(layout_op))
        .with_state(api)
}
