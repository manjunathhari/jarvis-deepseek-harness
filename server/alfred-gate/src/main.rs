//! alfred-gate: the only place that holds Alfred's keys.
//!
//! Alfred (a DeepSeek Harness agent with a full shell) runs in his own container
//! with no secrets at all. Everything that needs a key goes through here:
//!
//! - his model calls (`/llm/...`), with the real key added and every reply's usage
//!   counted against the job's money and token budget; over budget, calls are refused;
//! - his code: a git bundle of the base branch to start from, and his branch back as a
//!   bundle, pushed only to `alfred/<job>-<name>`, fast-forward only, and only when
//!   the plan he holds is byte-for-byte the plan the user approved;
//! - his pull request (open, update its text).
//!
//! Approvals, budgets, cancels and merges come only from Dan's relay, which proves
//! itself with ALFRED_SECRET (Alfred's container never has it). Every action is
//! written to an audit log, tagged with the job id.

mod audit;
mod board;
mod git;
mod github;
mod memory;
mod rules;

use std::collections::HashMap;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path, Query, RawQuery, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post};
use axum::{Json, Router};
use base64::Engine;
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use tracing::{info, warn};

use crate::git::Mirror;
use crate::github::GitHub;
use crate::rules::{is_question, model_failure, model_of, parse_prices, price_for, provider_name, valid_branch, valid_job, Approval, Job, ModelFailure, Price, UsageScanner, DEFAULT_PRICES};

struct Config {
    listen: SocketAddr,
    data: PathBuf,
    secret: String,
    llm_upstream: String,
    llm_key: Option<String>,
    llm_bearer: bool,
    /// "Anthropic", "DeepSeek"...: named in every failure line.
    llm_provider: String,
    /// Alfred's usual model (the worker's ALFRED_MODEL): what the probe asks.
    llm_model: String,
    prices: Vec<Price>,
    budget_usd: f64,
    budget_tokens: u64,
    /// No job, whatever the relay asks, may have more than this (talk + build).
    budget_ceiling_usd: f64,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

struct AppState {
    cfg: Config,
    /// Alfred's work memory (his own MemPalace), when ALFRED_MEMORY_URL and its token are set.
    palace: Option<memory::Palace>,
    jobs: Mutex<HashMap<String, Job>>,
    mirror: Mirror,
    github: GitHub,
    http: reqwest::Client,
    /// One git operation at a time: they share the mirror.
    git_lock: tokio::sync::Mutex<()>,
    /// When the board last refreshed the mirror (it reads at most this stale a base branch).
    board_fresh: Mutex<Option<std::time::Instant>>,
}

type S = Arc<AppState>;

impl AppState {
    fn jobs_file(&self) -> PathBuf {
        self.cfg.data.join("jobs.json")
    }

    fn save(&self, jobs: &HashMap<String, Job>) {
        let tmp = self.cfg.data.join("jobs.json.tmp");
        let ok = serde_json::to_vec_pretty(jobs).ok().and_then(|b| std::fs::write(&tmp, b).ok()).and_then(|_| std::fs::rename(&tmp, self.jobs_file()).ok());
        if ok.is_none() {
            warn!("could not save jobs.json");
        }
    }

    fn audit(&self, job: &str, action: &str, ok: bool, detail: Value) {
        use std::io::Write;
        let line = json!({ "time": now(), "job": job, "action": action, "ok": ok, "detail": detail });
        // One write per line: concurrent requests must never interleave inside a line.
        let text = format!("{line}\n");
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(self.cfg.data.join("audit.log")) {
            let _ = f.write_all(text.as_bytes());
        }
        info!("{line}");
    }

    fn with_job<T>(&self, id: &str, f: impl FnOnce(&mut Job) -> T) -> Option<T> {
        let mut jobs = self.jobs.lock().unwrap();
        let out = jobs.get_mut(id).map(f);
        if out.is_some() {
            self.save(&jobs);
        }
        out
    }

    fn job(&self, id: &str) -> Option<Job> {
        self.jobs.lock().unwrap().get(id).cloned()
    }
}

fn now() -> String {
    // RFC 3339 in UTC without pulling in a date crate.
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let (days, rem) = (secs / 86_400, secs % 86_400);
    let (h, m, s) = (rem / 3600, rem % 3600 / 60, rem % 60);
    // Civil from days (Howard Hinnant's algorithm).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(mo <= 2);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

fn err(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "ok": false, "error": message.into() }))).into_response()
}

fn is_relay(s: &AppState, headers: &HeaderMap) -> bool {
    let got = headers.get("authorization").and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("");
    got.as_bytes().ct_eq(s.cfg.secret.as_bytes()).into()
}

macro_rules! relay_only {
    ($s:expr, $h:expr) => {
        if !is_relay(&$s, &$h) {
            return err(StatusCode::UNAUTHORIZED, "only Dan's relay may do that");
        }
    };
}

// ── relay: jobs, approvals, cancel, merge ──────────────────────────────────

#[derive(Deserialize, Default)]
struct NewJob {
    budget_usd: Option<f64>,
    budget_tokens: Option<u64>,
    /// A resumed job: give it a fresh token allowance on top of what it has used.
    #[serde(default)]
    extend_tokens: bool,
}

async fn create_job(State(s): State<S>, Path(id): Path<String>, headers: HeaderMap, body: Option<Json<NewJob>>) -> Response {
    relay_only!(s, headers);
    if !valid_job(&id) {
        return err(StatusCode::BAD_REQUEST, "bad job id");
    }
    let b = body.map(|Json(b)| b).unwrap_or_default();
    let usd = b.budget_usd.unwrap_or(s.cfg.budget_usd).clamp(0.01, s.cfg.budget_ceiling_usd.max(0.01));
    let tokens = b.budget_tokens.unwrap_or(s.cfg.budget_tokens).clamp(1000, 1_000_000_000);
    {
        let mut jobs = s.jobs.lock().unwrap();
        let job = jobs.entry(id.clone()).or_insert_with(|| Job::new(&id, usd, tokens));
        job.budget_usd = usd;
        job.budget_tokens = tokens;
        if b.extend_tokens {
            job.budget_tokens = job.tokens.saturating_add(tokens);
        }
        s.save(&jobs);
    }
    s.audit(&id, "job.budget", true, json!({ "usd": usd, "tokens": tokens }));
    Json(json!({ "ok": true })).into_response()
}

async fn get_job(State(s): State<S>, Path(id): Path<String>) -> Response {
    // Readable by Alfred too: his receipt states what the job cost.
    match s.job(&id) {
        Some(j) => Json(json!({
            "ok": true, "id": j.id, "spent_usd": j.spent_usd, "tokens": j.tokens, "budget_usd": j.budget_usd,
            "budget_tokens": j.budget_tokens, "cancelled": j.cancelled, "approved": j.approval.as_ref().map(|a| a.version),
            "branch": j.approval.as_ref().map(|a| a.branch.clone()), "pr": j.pr, "merged": j.merged,
            "model_failure": j.model_failure,
        })).into_response(),
        None => err(StatusCode::NOT_FOUND, "no such job"),
    }
}

async fn approve(State(s): State<S>, Path(id): Path<String>, headers: HeaderMap, Json(a): Json<Approval>) -> Response {
    relay_only!(s, headers);
    if is_question(&id) {
        s.audit(&id, "plan.approved", false, json!({ "refused": "a question can never be approved" }));
        return err(StatusCode::FORBIDDEN, "a read-only question can never be approved");
    }
    if !valid_branch(&id, &a.branch) || a.sha256.len() != 64 {
        return err(StatusCode::BAD_REQUEST, "bad approval");
    }
    let detail = json!({ "version": a.version, "sha256": a.sha256, "branch": a.branch, "approver": a.approver, "trusted": a.trusted });
    if s.with_job(&id, |j| j.approval = Some(a)).is_none() {
        return err(StatusCode::NOT_FOUND, "no such job");
    }
    s.audit(&id, "plan.approved", true, detail);
    Json(json!({ "ok": true })).into_response()
}

async fn cancel(State(s): State<S>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    relay_only!(s, headers);
    if s.with_job(&id, |j| j.cancelled = true).is_none() {
        return err(StatusCode::NOT_FOUND, "no such job");
    }
    s.audit(&id, "job.cancelled", true, json!({}));
    Json(json!({ "ok": true })).into_response()
}

#[derive(Deserialize)]
struct MergeReq {
    number: u64,
}

async fn merge(State(s): State<S>, Path(id): Path<String>, headers: HeaderMap, Json(m): Json<MergeReq>) -> Response {
    relay_only!(s, headers);
    let Some(job) = s.job(&id) else { return err(StatusCode::NOT_FOUND, "no such job") };
    let Some(a) = &job.approval else { return err(StatusCode::CONFLICT, "no approved plan") };
    if job.pr.as_ref().map(|p| p.number) != Some(m.number) {
        return err(StatusCode::CONFLICT, format!("pull request {} is not this job's", m.number));
    }
    match s.github.merge(m.number, &a.branch).await {
        Ok(sha) => {
            s.with_job(&id, |j| j.merged = true);
            s.audit(&id, "pr.merged", true, json!({ "number": m.number, "sha": sha }));
            Json(json!({ "ok": true, "sha": sha })).into_response()
        }
        Err(e) => {
            s.audit(&id, "pr.merged", false, json!({ "number": m.number, "error": e.to_string() }));
            err(StatusCode::BAD_GATEWAY, e.to_string())
        }
    }
}

async fn checks(State(s): State<S>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    relay_only!(s, headers);
    let Some(pr) = s.job(&id).and_then(|j| j.pr) else { return err(StatusCode::NOT_FOUND, "no pull request yet") };
    match s.github.checks(pr.number).await {
        Ok((summary, sha, failed, pending)) => Json(json!({ "ok": true, "checks": summary, "sha": sha, "failed": failed, "pending": pending })).into_response(),
        Err(e) => err(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

// ── Sightglass (the board), for Dan's relay only: read-only ────────────────────

async fn board_code(State(s): State<S>, headers: HeaderMap, Query(q): Query<board::CodeQuery>) -> Response {
    relay_only!(s, headers);
    let code = match board::check(&q) {
        Ok(c) => c,
        Err(why) => return err(StatusCode::BAD_REQUEST, why),
    };
    let _g = s.git_lock.lock().await;
    // A fresh base branch at most every ten minutes; a failed refresh reads the copy already held.
    let due = s.board_fresh.lock().unwrap().map(|t| t.elapsed().as_secs() >= board::FRESH_SECS).unwrap_or(true);
    let mut stale = false;
    if due {
        match s.mirror.refresh().await {
            Ok(()) => *s.board_fresh.lock().unwrap() = Some(std::time::Instant::now()),
            Err(e) => {
                warn!("board: mirror refresh failed: {e}");
                stale = true;
            }
        }
    }
    let head = match s.mirror.head().await {
        Ok(h) => h,
        Err(_) => return err(StatusCode::SERVICE_UNAVAILABLE, "the gate holds no copy of the code yet"),
    };
    let base = json!({ "ok": true, "commit": head, "branch": s.mirror.base, "stale": stale });
    let mut v = base;
    match code {
        board::Code::Files { prefix } => match s.mirror.files(&prefix, board::MAX_LIST).await {
            Ok((files, total)) => { v["files"] = json!(files); v["total"] = json!(total); }
            Err(_) => return err(StatusCode::BAD_GATEWAY, "could not list the files"),
        },
        board::Code::Grep { text, path } => match s.mirror.grep(&text, &path, board::MAX_HITS).await {
            Ok((hits, total)) => {
                v["hits"] = json!(hits.into_iter().map(|(p, n, l)| json!({ "path": p, "line": n, "text": l })).collect::<Vec<_>>());
                v["total"] = json!(total);
            }
            Err(_) => return err(StatusCode::BAD_GATEWAY, "could not search the code"),
        },
        board::Code::Read { path, from, to } => match s.mirror.read(&path, from, to, board::MAX_FILE_BYTES).await {
            Ok((lines, total)) => { v["lines"] = json!(lines); v["from"] = json!(from); v["total"] = json!(total); v["path"] = json!(path); }
            Err(e) => return err(StatusCode::NOT_FOUND, e.to_string()),
        },
    }
    Json(v).into_response()
}

async fn board_ci(State(s): State<S>, headers: HeaderMap) -> Response {
    relay_only!(s, headers);
    match s.github.recent_runs().await {
        Ok(runs) => Json(json!({ "ok": true, "branch": s.github.base, "runs": runs })).into_response(),
        Err(e) => err(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

#[derive(Deserialize)]
struct PrsQuery {
    #[serde(default)]
    numbers: String,
}

/// Where up to ten pull requests stand on GitHub (open, closed, merged), so the board never lists
/// one as waiting that was merged on GitHub directly. Reads only.
async fn board_prs(State(s): State<S>, headers: HeaderMap, Query(q): Query<PrsQuery>) -> Response {
    relay_only!(s, headers);
    let Some(numbers) = board::pr_numbers(&q.numbers) else {
        return err(StatusCode::BAD_REQUEST, "numbers must be 1 to 10 pull request numbers, comma-separated");
    };
    let mut prs = Vec::new();
    for n in numbers {
        prs.push(match s.github.get_pr(n).await {
            Ok(v) => json!({
                "number": n,
                "state": v.get("state").and_then(|x| x.as_str()).unwrap_or("unknown"),
                "merged": v.get("merged").and_then(|x| x.as_bool()).unwrap_or(false),
                "merged_at": v.get("merged_at").and_then(|x| x.as_str()),
            }),
            Err(e) => json!({ "number": n, "error": e.to_string().chars().take(200).collect::<String>() }),
        });
    }
    Json(json!({ "ok": true, "prs": prs })).into_response()
}

/// The gate's own audit log for one job (or all), newest first: model calls, pushes, pull
/// requests, GitHub reads. Reads only the last 8 MB, off the async threads; never writes it.
async fn board_audit(State(s): State<S>, headers: HeaderMap, Query(q): Query<audit::AuditQuery>) -> Response {
    relay_only!(s, headers);
    let c = match audit::check(&q) {
        Ok(c) => c,
        Err(why) => return err(StatusCode::BAD_REQUEST, why),
    };
    let path = s.cfg.data.join("audit.log");
    let read = tokio::task::spawn_blocking(move || audit::read_tail(&path, audit::MAX_READ_BYTES)).await;
    match read {
        Ok(Ok(None)) => Json(json!({ "ok": true, "exists": false, "entries": [], "matched": 0, "truncated": false })).into_response(),
        Ok(Ok(Some((lines, truncated, size)))) => {
            let (entries, matched) = audit::select(&lines, &c);
            Json(json!({ "ok": true, "exists": true, "entries": entries, "matched": matched, "truncated": truncated, "bytes": size })).into_response()
        }
        Ok(Err(e)) => err(StatusCode::INTERNAL_SERVER_ERROR, format!("could not read the gate's audit log: {}", e.kind())),
        Err(_) => err(StatusCode::INTERNAL_SERVER_ERROR, "could not read the gate's audit log"),
    }
}

/// Which keys the gate holds (set or not), never a value; the GitHub token's expiry as GitHub states it.
async fn board_secrets(State(s): State<S>, headers: HeaderMap) -> Response {
    relay_only!(s, headers);
    let github = if s.github.token_set() {
        match s.github.token_expiry().await {
            Ok((status, expiry)) => json!({ "set": true, "checked": status < 400, "status": status, "expires": expiry }),
            Err(_) => json!({ "set": true, "checked": false }),
        }
    } else {
        json!({ "set": false })
    };
    Json(json!({
        "ok": true,
        "github": github,
        "model": { "set": s.cfg.llm_key.is_some(), "provider": s.cfg.llm_provider },
        "relay_secret": { "set": !s.cfg.secret.is_empty() },
        "memory": { "set": s.palace.is_some() },
    })).into_response()
}

// ── Alfred: code in and out, pull requests ─────────────────────────────────

#[derive(Deserialize)]
struct JobQuery {
    job: String,
    #[serde(default)]
    branch: String,
}

// ── Alfred reads GitHub (read-only, allowlisted) ─────────────────────────

#[derive(Deserialize)]
struct GitHubQuery {
    job: String,
    path: String,
}

async fn github_read(State(s): State<S>, Query(q): Query<GitHubQuery>) -> Response {
    match s.job(&q.job) {
        None => return err(StatusCode::NOT_FOUND, "no such job"),
        Some(j) if j.cancelled => return err(StatusCode::CONFLICT, "this job was cancelled"),
        Some(_) => {}
    }
    if !github::read_allowed(&q.path) {
        s.audit(&q.job, "github.read", false, json!({ "path": q.path.chars().take(200).collect::<String>(), "refused": "not an allowed read" }));
        return err(StatusCode::FORBIDDEN, "only reads of pull requests, issues, comments, reviews, checks and workflow runs, jobs and logs are allowed");
    }
    match s.github.read(&q.path, 200_000).await {
        Ok((status, text)) => {
            s.audit(&q.job, "github.read", status < 400, json!({ "path": q.path, "status": status, "bytes": text.len() }));
            Json(json!({ "ok": status < 400, "status": status, "text": text })).into_response()
        }
        Err(e) => err(StatusCode::BAD_GATEWAY, e.to_string()),
    }
}

// ── Alfred's work memory ─────────────────────────────────────────────────

#[derive(Deserialize)]
struct RecallQuery {
    job: String,
    q: String,
    limit: Option<u32>,
}

/// Only a job the gate knows (and not cancelled) may use the memory.
fn memory_job(s: &AppState, job: &str) -> Result<(), Response> {
    if s.palace.is_none() {
        return Err(err(StatusCode::SERVICE_UNAVAILABLE, "work memory is off"));
    }
    match s.job(job) {
        None => Err(err(StatusCode::NOT_FOUND, "no such job")),
        Some(j) if j.cancelled => Err(err(StatusCode::CONFLICT, "this job was cancelled")),
        Some(_) => Ok(()),
    }
}

async fn memory_recall(State(s): State<S>, Query(q): Query<RecallQuery>) -> Response {
    if let Err(r) = memory_job(&s, &q.job) {
        return r;
    }
    let query: String = q.q.trim().chars().take(memory::MAX_QUERY).collect();
    if query.is_empty() {
        return err(StatusCode::BAD_REQUEST, "give a few words to search for");
    }
    let limit = q.limit.unwrap_or(5).clamp(1, 10);
    let palace = s.palace.as_ref().unwrap();
    match palace.call(&s.http, "mempalace_search", json!({ "query": query, "limit": limit, "wing": memory::WING })).await {
        Ok((ok, text)) => {
            s.audit(&q.job, "memory.recall", ok, json!({ "query": query, "chars": text.len() }));
            Json(json!({ "ok": ok, "text": text.chars().take(12_000).collect::<String>() })).into_response()
        }
        Err(e) => {
            s.audit(&q.job, "memory.recall", false, json!({ "error": e.to_string() }));
            err(StatusCode::BAD_GATEWAY, e.to_string())
        }
    }
}

#[derive(Deserialize)]
struct SaveBody {
    job: String,
    text: String,
    topic: Option<String>,
}

async fn memory_save(State(s): State<S>, Json(b): Json<SaveBody>) -> Response {
    if let Err(r) = memory_job(&s, &b.job) {
        return r;
    }
    let text = b.text.trim();
    if text.is_empty() || text.chars().count() > memory::MAX_NOTE {
        return err(StatusCode::BAD_REQUEST, format!("a note is 1 to {} characters", memory::MAX_NOTE));
    }
    if memory::looks_secret(text) {
        s.audit(&b.job, "memory.save", false, json!({ "refused": "looks like a secret", "chars": text.len() }));
        return err(StatusCode::UNPROCESSABLE_ENTITY, "not saved: it looks like it holds a secret (a key, token, password or card number)");
    }
    let room = memory::room_name(b.topic.as_deref().unwrap_or("notes"));
    let palace = s.palace.as_ref().unwrap();
    let args = json!({ "wing": memory::WING, "room": room, "content": text, "source_file": format!("job/{}", b.job), "added_by": "alfred" });
    match palace.call(&s.http, "mempalace_add_drawer", args).await {
        Ok((ok, reply)) => {
            s.audit(&b.job, "memory.save", ok, json!({ "room": room, "chars": text.len() }));
            Json(json!({ "ok": ok, "text": reply.chars().take(500).collect::<String>() })).into_response()
        }
        Err(e) => {
            s.audit(&b.job, "memory.save", false, json!({ "error": e.to_string() }));
            err(StatusCode::BAD_GATEWAY, e.to_string())
        }
    }
}

async fn bundle(State(s): State<S>, Query(q): Query<JobQuery>) -> Response {
    let Some(job) = s.job(&q.job) else { return err(StatusCode::NOT_FOUND, "no such job") };
    if job.cancelled {
        return err(StatusCode::CONFLICT, "this job was cancelled");
    }
    let _g = s.git_lock.lock().await;
    let out = s.cfg.data.join(format!("base-{}.bundle", q.job));
    let r = s.mirror.bundle_base(&out).await;
    let bytes = r.and_then(|_| std::fs::read(&out).map_err(Into::into));
    let _ = std::fs::remove_file(&out);
    match bytes {
        Ok(b) => {
            s.audit(&q.job, "git.bundle", true, json!({ "base": s.mirror.base, "bytes": b.len() }));
            ([("content-type", "application/octet-stream")], b).into_response()
        }
        Err(e) => {
            s.audit(&q.job, "git.bundle", false, json!({ "error": e.to_string() }));
            err(StatusCode::BAD_GATEWAY, e.to_string())
        }
    }
}

fn plan_header(headers: &HeaderMap) -> Vec<u8> {
    headers.get("x-alfred-plan").and_then(|v| v.to_str().ok())
        .and_then(|v| base64::engine::general_purpose::STANDARD.decode(v).ok())
        .unwrap_or_default()
}

/// Largest bundle Alfred may hand back.
const MAX_PUSH_BYTES: u64 = 200 * 1024 * 1024;

/// Write a request body to `file` chunk by chunk, so a big bundle never sits in memory
/// (the gate runs in 256 MB and a 115 MB bundle held twice got it killed mid-push).
async fn body_to_file(body: Body, file: &std::path::Path) -> Result<u64, String> {
    use tokio::io::AsyncWriteExt;
    let mut out = tokio::fs::File::create(file).await.map_err(|e| e.to_string())?;
    let mut stream = body.into_data_stream();
    let mut n: u64 = 0;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| e.to_string())?;
        n += chunk.len() as u64;
        if n > MAX_PUSH_BYTES {
            return Err(format!("the bundle is over {} MB", MAX_PUSH_BYTES / 1024 / 1024));
        }
        out.write_all(&chunk).await.map_err(|e| e.to_string())?;
    }
    out.flush().await.map_err(|e| e.to_string())?;
    Ok(n)
}

async fn push(State(s): State<S>, Query(q): Query<JobQuery>, headers: HeaderMap, body: Body) -> Response {
    let Some(job) = s.job(&q.job) else { return err(StatusCode::NOT_FOUND, "no such job") };
    if let Some(why) = job.push_refusal(&q.branch, &plan_header(&headers)) {
        s.audit(&q.job, "git.push", false, json!({ "branch": q.branch, "refused": why }));
        return err(StatusCode::FORBIDDEN, why);
    }
    let _g = s.git_lock.lock().await;
    let file = s.cfg.data.join(format!("in-{}.bundle", q.job));
    let bytes = match body_to_file(body, &file).await {
        Ok(n) => n,
        Err(e) => {
            let _ = std::fs::remove_file(&file);
            s.audit(&q.job, "git.push", false, json!({ "branch": q.branch, "error": e }));
            return err(StatusCode::PAYLOAD_TOO_LARGE, e);
        }
    };
    let r = s.mirror.push_bundle(&q.job, &q.branch, &file).await;
    let _ = std::fs::remove_file(&file);
    match r {
        Ok(commit) => {
            s.audit(&q.job, "git.push", true, json!({ "branch": q.branch, "commit": commit, "bytes": bytes }));
            Json(json!({ "ok": true, "commit": commit })).into_response()
        }
        Err(e) => {
            s.audit(&q.job, "git.push", false, json!({ "branch": q.branch, "error": e.to_string() }));
            err(StatusCode::BAD_GATEWAY, e.to_string())
        }
    }
}

#[derive(Deserialize)]
struct PrReq {
    job: String,
    branch: String,
    #[serde(default)]
    title: String,
    body: String,
    /// The plan text Alfred holds; it must hash to the approved plan.
    plan: String,
}

async fn pr(State(s): State<S>, method: Method, Json(p): Json<PrReq>) -> Response {
    let Some(job) = s.job(&p.job) else { return err(StatusCode::NOT_FOUND, "no such job") };
    if let Some(why) = job.push_refusal(&p.branch, p.plan.as_bytes()) {
        s.audit(&p.job, "pr", false, json!({ "refused": why }));
        return err(StatusCode::FORBIDDEN, why);
    }
    let body: String = p.body.chars().take(60_000).collect();
    if method == Method::PATCH {
        let Some(pr) = job.pr else { return err(StatusCode::CONFLICT, "no pull request yet") };
        return match s.github.update_pr_body(pr.number, &body).await {
            Ok(()) => {
                s.audit(&p.job, "pr.updated", true, json!({ "number": pr.number }));
                Json(json!({ "ok": true, "number": pr.number, "url": pr.url })).into_response()
            }
            Err(e) => err(StatusCode::BAD_GATEWAY, e.to_string()),
        };
    }
    let title: String = p.title.chars().take(200).collect();
    match s.github.open_pr(&p.branch, &title, &body).await {
        Ok(pr) => {
            s.with_job(&p.job, |j| j.pr = Some(pr.clone()));
            s.audit(&p.job, "pr.opened", true, json!({ "number": pr.number, "url": pr.url }));
            Json(json!({ "ok": true, "number": pr.number, "url": pr.url })).into_response()
        }
        Err(e) => {
            s.audit(&p.job, "pr.opened", false, json!({ "error": e.to_string() }));
            err(StatusCode::BAD_GATEWAY, e.to_string())
        }
    }
}

// ── Alfred's model calls ───────────────────────────────────────────────────

/// Adds a finished reply's usage to its job when the stream ends (or the caller hangs up).
struct UsageGuard {
    state: S,
    job: String,
    model: String,
    scanner: Arc<Mutex<UsageScanner>>,
}

impl Drop for UsageGuard {
    fn drop(&mut self) {
        let usage = self.scanner.lock().unwrap().finish();
        if usage.total() == 0 {
            return;
        }
        let cost = price_for(&self.state.cfg.prices, &self.model).map(|p| usage.cost(p)).unwrap_or(0.0);
        let after = self.state.with_job(&self.job, |j| {
            j.spent_usd += cost;
            j.tokens += usage.fresh();
            (j.spent_usd, j.tokens)
        });
        if let Some((spent, tokens)) = after {
            self.state.audit(&self.job, "llm", true, json!({
                "model": self.model, "input": usage.input, "output": usage.output, "cache_read": usage.cache_read,
                "cache_write": usage.cache_write, "usd": (cost * 10_000.0).round() / 10_000.0, "job_usd": (spent * 10_000.0).round() / 10_000.0, "job_tokens": tokens,
            }));
        }
    }
}

async fn llm(State(s): State<S>, Path(rest): Path<String>, RawQuery(query): RawQuery, method: Method, headers: HeaderMap, body: Bytes) -> Response {
    let job_id = headers.get("x-alfred-job").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let Some(job) = s.job(&job_id) else { return err(StatusCode::FORBIDDEN, "model calls need a known x-alfred-job") };
    if let Some(why) = job.llm_refusal() {
        s.audit(&job_id, "llm", false, json!({ "refused": why }));
        // An Anthropic-shaped error, so DSH ends the turn with a readable reason.
        return (StatusCode::PAYMENT_REQUIRED, Json(json!({ "type": "error", "error": { "type": "budget_exceeded", "message": why } }))).into_response();
    }
    let model = model_of(&body);
    let Some(key) = &s.cfg.llm_key else {
        let f = ModelFailure { error_code: "no_key".into(), error_message: "no model key is set for Alfred (gate settings)".into(), ..model_failure(&s.cfg.llm_provider, &model, 0, b"", "") };
        return model_failed(&s, &job_id, f, StatusCode::SERVICE_UNAVAILABLE);
    };
    let mut url = format!("{}/{}", s.cfg.llm_upstream.trim_end_matches('/'), rest.trim_start_matches('/'));
    if let Some(q) = query {
        url.push('?');
        url.push_str(&q);
    }
    let mut rb = s.http.request(method, url);
    for (name, value) in &headers {
        let n = name.as_str();
        if matches!(n, "host" | "content-length" | "authorization" | "x-api-key" | "x-alfred-job" | "connection" | "accept-encoding") {
            continue;
        }
        rb = rb.header(name, value);
    }
    rb = if s.cfg.llm_bearer { rb.bearer_auth(key) } else { rb.header("x-api-key", key) };
    let res = match rb.body(body).send().await {
        Ok(r) => r,
        Err(e) => {
            let f = ModelFailure { error_code: "unreachable".into(), error_message: e.without_url().to_string(), ..model_failure(&s.cfg.llm_provider, &model, 0, b"", "") };
            return model_failed(&s, &job_id, f, StatusCode::BAD_GATEWAY);
        }
    };
    let status = StatusCode::from_u16(res.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    if !res.status().is_success() {
        // An error reply is small and never streamed: read it whole, so its reason is logged and readable.
        let request_id = request_id_of(res.headers());
        let bytes = res.bytes().await.unwrap_or_default();
        let f = model_failure(&s.cfg.llm_provider, &model, status.as_u16(), &bytes[..bytes.len().min(64 * 1024)], &request_id);
        return model_failed(&s, &job_id, f, status);
    }
    // A failure that a retry got past is not why the job ends: only the latest call counts.
    if job.model_failure.is_some() {
        s.with_job(&job_id, |j| j.model_failure = None);
    }
    let content_type = res.headers().get("content-type").cloned().unwrap_or(HeaderValue::from_static("application/json"));
    let guard = UsageGuard { state: s.clone(), job: job_id, model, scanner: Arc::new(Mutex::new(UsageScanner::default())) };
    let stream = res.bytes_stream().map(move |chunk| {
        if let Ok(b) = &chunk {
            guard.scanner.lock().unwrap().feed(b);
        }
        chunk
    });
    let mut out = Response::new(Body::from_stream(stream));
    *out.status_mut() = status;
    out.headers_mut().insert("content-type", content_type);
    out
}

fn request_id_of(headers: &reqwest::header::HeaderMap) -> String {
    ["request-id", "x-request-id", "cf-ray"].iter().find_map(|h| headers.get(*h).and_then(|v| v.to_str().ok()).map(str::to_string)).unwrap_or_default()
}

/// A model call that failed: the full detail goes to the audit log; Alfred's DSH gets an
/// Anthropic-shaped error whose message is the one readable line (provider, status, reason, model),
/// with the fields also under `alfred` so the worker can pass them on without parsing text.
fn model_failed(s: &AppState, job: &str, f: ModelFailure, status: StatusCode) -> Response {
    s.audit(job, "llm", false, json!({ "failed": f, "line": f.line() }));
    warn!("alfred-gate: model call failed for {job}: {}", f.line());
    s.with_job(job, |j| j.model_failure = Some(f.clone()));
    let code = if f.error_code.is_empty() { "api_error".to_string() } else { f.error_code.clone() };
    (status, Json(json!({ "type": "error", "error": { "type": code, "message": f.line() }, "alfred": f }))).into_response()
}

#[derive(Deserialize, Default)]
struct ProbeReq {
    model: Option<String>,
}

/// One minimal model call (a word in, one token out, a fraction of a cent), so a job is never
/// opened, and no budget spent, on a key or model that does not work. Asked before every job and
/// by health_check; relay only; not counted against any job.
async fn model_probe(State(s): State<S>, headers: HeaderMap, body: Option<Json<ProbeReq>>) -> Response {
    relay_only!(s, headers);
    let b = body.map(|Json(b)| b).unwrap_or_default();
    let model = b.model.filter(|m| !m.trim().is_empty() && m.len() <= 120).unwrap_or_else(|| s.cfg.llm_model.clone());
    let started = std::time::Instant::now();
    let fail = |f: ModelFailure| {
        s.audit("-", "model.probe", false, json!({ "failed": f, "line": f.line() }));
        Json(json!({ "ok": false, "line": f.line(), "failure": f, "ms": started.elapsed().as_millis() as u64 })).into_response()
    };
    let Some(key) = &s.cfg.llm_key else {
        return fail(ModelFailure { error_code: "no_key".into(), error_message: "no model key is set for Alfred (gate settings)".into(), ..model_failure(&s.cfg.llm_provider, &model, 0, b"", "") });
    };
    let url = format!("{}/v1/messages", s.cfg.llm_upstream.trim_end_matches('/'));
    let rb = s.http.post(url).timeout(std::time::Duration::from_secs(20)).header("anthropic-version", "2023-06-01")
        .json(&json!({ "model": model, "max_tokens": 1, "messages": [{ "role": "user", "content": "ping" }] }));
    let rb = if s.cfg.llm_bearer { rb.bearer_auth(key) } else { rb.header("x-api-key", key) };
    match rb.send().await {
        Err(e) => fail(ModelFailure { error_code: "unreachable".into(), error_message: e.without_url().to_string(), ..model_failure(&s.cfg.llm_provider, &model, 0, b"", "") }),
        Ok(res) if !res.status().is_success() => {
            let status = res.status().as_u16();
            let request_id = request_id_of(res.headers());
            let bytes = res.bytes().await.unwrap_or_default();
            fail(model_failure(&s.cfg.llm_provider, &model, status, &bytes[..bytes.len().min(64 * 1024)], &request_id))
        }
        Ok(_) => {
            let ms = started.elapsed().as_millis() as u64;
            s.audit("-", "model.probe", true, json!({ "provider": s.cfg.llm_provider, "model": model, "ms": ms }));
            Json(json!({ "ok": true, "provider": s.cfg.llm_provider, "model": model, "ms": ms })).into_response()
        }
    }
}

/// The key for the provider the gate forwards to. For Anthropic a separate key for Alfred (from the
/// secrets file) wins over Dan's; DeepSeek uses the server's DeepSeek key, so an Anthropic key left in
/// the secrets file is never sent to DeepSeek; any other upstream takes ALFRED_LLM_KEY.
fn model_key(provider: &str) -> Option<String> {
    match provider {
        "Anthropic" => env("ALFRED_ANTHROPIC_API_KEY").or_else(|| env("ALFRED_LLM_KEY")),
        "DeepSeek" => env("ALFRED_DEEPSEEK_API_KEY"),
        _ => env("ALFRED_LLM_KEY"),
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_env_filter(std::env::var("RUST_LOG").unwrap_or_else(|_| "info".into())).init();
    let secret = env("ALFRED_SECRET").ok_or_else(|| anyhow::anyhow!("ALFRED_SECRET is required (random, 24+ characters)"))?;
    if secret.len() < 24 {
        anyhow::bail!("ALFRED_SECRET must be at least 24 characters");
    }
    let repo = env("ALFRED_REPO").ok_or_else(|| anyhow::anyhow!("ALFRED_REPO is required (owner/name)"))?;
    let base = env("ALFRED_BASE_BRANCH").unwrap_or_else(|| "main".into());
    let token = env("ALFRED_GITHUB_TOKEN");
    let data = PathBuf::from(env("ALFRED_GATE_DATA").unwrap_or_else(|| "/data".into()));
    std::fs::create_dir_all(&data)?;
    let upstream = env("ALFRED_LLM_UPSTREAM").unwrap_or_else(|| "https://api.deepseek.com/anthropic".into());
    let provider = provider_name(&upstream);
    let cfg = Config {
        listen: env("ALFRED_GATE_LISTEN").unwrap_or_else(|| "0.0.0.0:8795".into()).parse()?,
        data: data.clone(),
        secret,
        llm_upstream: upstream.clone(),
        llm_key: model_key(&provider),
        llm_bearer: env("ALFRED_LLM_AUTH").as_deref() == Some("bearer"),
        llm_provider: provider,
        llm_model: env("ALFRED_MODEL").unwrap_or_else(|| "deepseek-v4-pro".into()),
        prices: parse_prices(&env("ALFRED_PRICES").unwrap_or_else(|| DEFAULT_PRICES.into())),
        budget_usd: env("ALFRED_JOB_BUDGET_USD").and_then(|v| v.parse().ok()).unwrap_or(5.0),
        budget_tokens: env("ALFRED_JOB_BUDGET_TOKENS").and_then(|v| v.parse().ok()).unwrap_or(4_000_000),
        budget_ceiling_usd: env("ALFRED_JOB_BUDGET_CEILING_USD").and_then(|v| v.parse().ok()).unwrap_or(40.0),
    };
    let http = reqwest::Client::builder().connect_timeout(std::time::Duration::from_secs(15)).build()?;
    let remote = env("ALFRED_GIT_REMOTE").unwrap_or_else(|| format!("https://github.com/{repo}.git"));
    let jobs: HashMap<String, Job> = std::fs::read(data.join("jobs.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    info!("alfred-gate: repo {repo} (base {base}), github token {}, model key {}, {} jobs on record",
        if token.is_some() { "set" } else { "NOT set" }, if cfg.llm_key.is_some() { "set" } else { "NOT set" }, jobs.len());
    info!("alfred-gate: model {} at {} ({})", cfg.llm_model, cfg.llm_upstream, cfg.llm_provider);
    let palace = match (env("ALFRED_MEMORY_URL"), env("ALFRED_MEMORY_TOKEN")) {
        (Some(url), Some(token)) => Some(memory::Palace { url, token }),
        _ => None,
    };
    info!("work memory: {}", if palace.is_some() { "on" } else { "off" });
    let state = Arc::new(AppState {
        palace,
        mirror: Mirror::new(&data, remote, base.clone(), token.clone()),
        github: GitHub::new(env("ALFRED_GITHUB_API").unwrap_or_else(|| "https://api.github.com".into()), repo, base, token, http.clone()),
        jobs: Mutex::new(jobs),
        http,
        git_lock: tokio::sync::Mutex::new(()),
        board_fresh: Mutex::new(None),
        cfg,
    });
    let listen = state.cfg.listen;
    let app = Router::new()
        .route("/health", get(|| async { Json(json!({ "ok": true })) }))
        .route("/jobs/{id}", post(create_job).get(get_job))
        .route("/jobs/{id}/approval", post(approve))
        .route("/jobs/{id}/cancel", post(cancel))
        .route("/jobs/{id}/merge", post(merge))
        .route("/jobs/{id}/checks", get(checks))
        .route("/git/bundle", get(bundle))
        .route("/git/push", post(push))
        .route("/pr", post(pr).patch(pr))
        .route("/llm/{*rest}", any(llm))
        .route("/model/probe", post(model_probe))
        .route("/github", get(github_read))
        .route("/memory/recall", get(memory_recall))
        .route("/memory/save", post(memory_save))
        .route("/board/code", get(board_code))
        .route("/board/ci", get(board_ci))
        .route("/board/secrets", get(board_secrets))
        .route("/board/prs", get(board_prs))
        .route("/board/audit", get(board_audit))
        .layer(DefaultBodyLimit::max(200 * 1024 * 1024))
        .with_state(state);
    let listener = tokio::net::TcpListener::bind(listen).await?;
    info!("alfred-gate: listening on {listen}");
    axum::serve(listener, app).await?;
    Ok(())
}
