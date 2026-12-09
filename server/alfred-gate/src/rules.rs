//! The rules the gate enforces, kept free of I/O so they are unit-tested directly:
//! job and branch names, what a job may do in each state, and the money and token
//! budget worked out from the usage lines in model replies.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Branches Alfred may push to: `alfred/<job>-<short-name>`, lowercase letters,
/// digits and single hyphens, at most 40 characters after the job id.
pub fn valid_branch(job: &str, branch: &str) -> bool {
    let Some(rest) = branch.strip_prefix(&format!("alfred/{job}-")) else { return false };
    !rest.is_empty()
        && rest.len() <= 40
        && rest.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !rest.starts_with('-')
        && !rest.ends_with('-')
        && !rest.contains("--")
}

/// Job ids come from Dan's relay: `j` and up to six digits, or `q` and up to six
/// digits for a read-only question (Jeeves's alfred_ask), which can never be approved.
pub fn valid_job(job: &str) -> bool {
    job.len() >= 2 && job.len() <= 7 && (job.starts_with('j') || job.starts_with('q')) && job[1..].bytes().all(|b| b.is_ascii_digit())
}

/// A read-only question: it may read the code and spend its small budget, nothing else.
pub fn is_question(job: &str) -> bool {
    job.starts_with('q')
}

pub fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// The plan the user approved, as Dan's relay registered it (Alfred never can).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Approval {
    pub version: u32,
    pub sha256: String,
    pub branch: String,
    #[serde(default)]
    pub trusted: bool,
    pub approver: String,
    pub at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PullRequest {
    pub number: u64,
    pub url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Job {
    pub id: String,
    pub budget_usd: f64,
    pub budget_tokens: u64,
    #[serde(default)]
    pub spent_usd: f64,
    #[serde(default)]
    pub tokens: u64,
    #[serde(default)]
    pub cancelled: bool,
    #[serde(default)]
    pub approval: Option<Approval>,
    #[serde(default)]
    pub pr: Option<PullRequest>,
    #[serde(default)]
    pub merged: bool,
    /// The job's latest failed model call (provider, status, code, model; never prompt text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_failure: Option<ModelFailure>,
}

impl Job {
    pub fn new(id: &str, budget_usd: f64, budget_tokens: u64) -> Self {
        Self { id: id.into(), budget_usd, budget_tokens, spent_usd: 0.0, tokens: 0, cancelled: false, approval: None, pr: None, merged: false, model_failure: None }
    }

    /// Why a model call for this job is refused, if it is.
    pub fn llm_refusal(&self) -> Option<String> {
        if self.cancelled {
            return Some("this Alfred job was cancelled".into());
        }
        if self.spent_usd >= self.budget_usd {
            return Some(format!("budget_exceeded: this job has used ${:.2} of its ${:.2}", self.spent_usd, self.budget_usd));
        }
        if self.tokens >= self.budget_tokens {
            return Some(format!("budget_exceeded: this job has used {} of its {} tokens", self.tokens, self.budget_tokens));
        }
        None
    }

    /// Why a push (or a pull request) of `branch` with this plan text is refused, if it is.
    pub fn push_refusal(&self, branch: &str, plan: &[u8]) -> Option<String> {
        if self.cancelled {
            return Some("this Alfred job was cancelled".into());
        }
        let Some(a) = &self.approval else { return Some("no approved plan for this job".into()) };
        if !valid_branch(&self.id, branch) {
            return Some(format!("{branch} is not an Alfred branch for job {} (alfred/{}-<name>)", self.id, self.id));
        }
        if a.branch != branch {
            return Some(format!("the approved plan names branch {}, not {branch}", a.branch));
        }
        let sha = sha256_hex(plan);
        if sha != a.sha256 {
            return Some(format!("the plan Alfred holds (sha256 {}) is not the approved plan ({})", &sha[..12], &a.sha256[..a.sha256.len().min(12)]));
        }
        None
    }
}

/// Price per million tokens, input and output, in US dollars.
#[derive(Clone, Debug, PartialEq)]
pub struct Price {
    pub model: String,
    pub input: f64,
    pub output: f64,
}

/// `claude-opus-5-5=5:25,claude-sonnet-5-5=3:15`; a model not listed uses `default`.
pub fn parse_prices(spec: &str) -> Vec<Price> {
    spec.split(',')
        .filter_map(|item| {
            let (model, rates) = item.trim().split_once('=')?;
            let (i, o) = rates.split_once(':')?;
            Some(Price { model: model.trim().to_string(), input: i.trim().parse().ok()?, output: o.trim().parse().ok()? })
        })
        .collect()
}

/// Dollars per million input:output tokens. DeepSeek's are its peak-hour prices (off-peak is half),
/// so the budget errs on the safe side.
pub const DEFAULT_PRICES: &str = "claude-haiku-5-5=1:5,claude-sonnet-5-5=3:15,claude-opus-5-5=5:25,deepseek-v4-pro=1.32:3.96,deepseek-flash=0.3:1.2,default=5:25";

pub fn price_for<'a>(prices: &'a [Price], model: &str) -> Option<&'a Price> {
    prices
        .iter()
        .filter(|p| p.model != "default" && model.starts_with(&p.model))
        .max_by_key(|p| p.model.len())
        .or_else(|| prices.iter().find(|p| p.model == "default"))
}

/// Token counts read from one model reply (streamed or not). Anthropic sends input in
/// `message_start` and a running output total in each `message_delta`; OpenAI-style
/// servers send `prompt_tokens` / `completion_tokens` once. So the largest value seen
/// for each field is the reply's total.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    pub cache_write: u64,
    pub cache_read: u64,
}

impl Usage {
    pub fn total(&self) -> u64 {
        self.input + self.output + self.cache_write + self.cache_read
    }

    /// Tokens the model actually had to process: everything except cache reads. A cache read
    /// replays context already paid for at a tenth of the price, and a long build re-reads its
    /// context every turn, so counting them made the token budget run out long before the money
    /// (job j5 stopped at 4 million tokens with $2.56 of $5 spent).
    pub fn fresh(&self) -> u64 {
        self.input + self.output + self.cache_write
    }

    pub fn cost(&self, price: &Price) -> f64 {
        (self.input as f64 * price.input
            + self.cache_write as f64 * price.input * 1.25
            + self.cache_read as f64 * price.input * 0.1
            + self.output as f64 * price.output)
            / 1_000_000.0
    }
}

/// Reads usage numbers out of a reply as it streams past, line by line, so a number
/// split across two network chunks is still read whole.
#[derive(Default)]
pub struct UsageScanner {
    partial: Vec<u8>,
    pub usage: Usage,
}

fn number_after(line: &str, key: &str) -> Option<u64> {
    let at = line.find(key)? + key.len();
    let digits: String = line[at..].trim_start().chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

impl UsageScanner {
    pub fn feed(&mut self, bytes: &[u8]) {
        self.partial.extend_from_slice(bytes);
        while let Some(pos) = self.partial.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = self.partial.drain(..=pos).collect();
            self.line(&String::from_utf8_lossy(&line));
        }
        // A non-streamed JSON reply may be one long line; keep memory bounded.
        if self.partial.len() > 4 * 1024 * 1024 {
            let line: Vec<u8> = std::mem::take(&mut self.partial);
            self.line(&String::from_utf8_lossy(&line));
        }
    }

    pub fn finish(&mut self) -> Usage {
        if !self.partial.is_empty() {
            let line: Vec<u8> = std::mem::take(&mut self.partial);
            self.line(&String::from_utf8_lossy(&line));
        }
        self.usage
    }

    fn line(&mut self, line: &str) {
        if !line.contains("tokens") {
            return;
        }
        let max = |line: &str, keys: &[&str], slot: &mut u64| {
            for key in keys {
                if let Some(n) = number_after(line, key) {
                    *slot = (*slot).max(n);
                }
            }
        };
        let u = &mut self.usage;
        max(line, &["\"input_tokens\":", "\"prompt_tokens\":"], &mut u.input);
        max(line, &["\"output_tokens\":", "\"completion_tokens\":"], &mut u.output);
        max(line, &["\"cache_creation_input_tokens\":"], &mut u.cache_write);
        max(line, &["\"cache_read_input_tokens\":"], &mut u.cache_read);
    }
}

/// The model a request names, for its price.
pub fn model_of(body: &[u8]) -> String {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("model").and_then(|m| m.as_str()).map(str::to_string))
        .unwrap_or_default()
}

/// A summary of a commit's check runs, for "auto-merge when tests pass".
pub fn checks_summary(runs: &[serde_json::Value]) -> &'static str {
    if runs.is_empty() {
        return "none";
    }
    let mut pending = false;
    for r in runs {
        let status = r.get("status").and_then(|s| s.as_str()).unwrap_or("");
        let conclusion = r.get("conclusion").and_then(|s| s.as_str()).unwrap_or("");
        if status != "completed" {
            pending = true;
        } else if !matches!(conclusion, "success" | "neutral" | "skipped") {
            return "failed";
        }
    }
    if pending { "pending" } else { "passed" }
}

// ── model call failures, made readable ─────────────────────────────────────

/// The provider's name for people, from the upstream URL the gate forwards to.
pub fn provider_name(upstream: &str) -> String {
    let host = upstream.split("://").nth(1).unwrap_or(upstream).split(['/', ':']).next().unwrap_or("").to_ascii_lowercase();
    if host.ends_with("anthropic.com") {
        "Anthropic".into()
    } else if host.ends_with("deepseek.com") {
        "DeepSeek".into()
    } else if host.ends_with("openrouter.ai") {
        "OpenRouter".into()
    } else if host.is_empty() {
        "the model provider".into()
    } else {
        host
    }
}

/// One failed model call, in the fields the job message, the audit log and the error book need.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelFailure {
    pub provider: String,
    pub model: String,
    /// The provider's HTTP status; 0 when it could not be reached at all.
    pub http_status: u16,
    /// The provider's own error type (e.g. `invalid_request_error`, `authentication_error`), or a short one of ours.
    pub error_code: String,
    /// The provider's own words, cut to 300 characters on one line.
    pub error_message: String,
    pub request_id: String,
}

fn one_line(text: &str, max: usize) -> String {
    let flat: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max { flat } else { format!("{}…", flat.chars().take(max).collect::<String>()) }
}

/// Reads a provider's error reply (Anthropic shape `{"error":{"type","message"}}`, OpenAI shape
/// `{"error":{"code","message"}}`, a bare `{"message"}`, or plain text).
pub fn model_failure(provider: &str, model: &str, status: u16, body: &[u8], request_id: &str) -> ModelFailure {
    let v: serde_json::Value = serde_json::from_slice(body).unwrap_or(serde_json::Value::Null);
    let e = v.get("error").filter(|e| e.is_object()).unwrap_or(&v);
    let text = |k: &str| e.get(k).and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_i64().map(|n| n.to_string())));
    let code = text("type").or_else(|| text("code")).unwrap_or_default();
    let message = text("message")
        .or_else(|| v.get("error").and_then(|x| x.as_str()).map(str::to_string))
        .unwrap_or_else(|| if v.is_null() { String::from_utf8_lossy(body).into_owned() } else { String::new() });
    ModelFailure {
        provider: provider.into(),
        model: if model.is_empty() { "unknown model".into() } else { model.into() },
        http_status: status,
        error_code: one_line(&code, 60),
        error_message: one_line(&message, 300),
        request_id: one_line(request_id, 80),
    }
}

impl ModelFailure {
    /// A plain reason when the status alone says what is wrong.
    fn plain(&self) -> Option<&'static str> {
        let m = self.error_message.to_ascii_lowercase();
        Some(match self.http_status {
            401 => "invalid API key (gate settings)",
            402 => "out of credit",
            403 => "the key may not use this model",
            404 => "model not found (check ALFRED_MODEL)",
            429 => "rate limited",
            529 => "provider overloaded",
            400 if m.contains("credit balance") => "out of credit",
            _ => return None,
        })
    }

    /// One readable line: "Anthropic 401 invalid API key (gate settings): <their words> (model X, request Y)".
    pub fn line(&self) -> String {
        let head = if self.http_status == 0 { format!("{} unreachable", self.provider) } else { format!("{} {}", self.provider, self.http_status) };
        let what = match (self.plain(), self.error_message.is_empty()) {
            (Some(p), true) => p.to_string(),
            (Some(p), false) => format!("{p}: {}", self.error_message),
            (None, false) => self.error_message.clone(),
            (None, true) if !self.error_code.is_empty() => self.error_code.clone(),
            (None, true) => "no reason given".into(),
        };
        let req = if self.request_id.is_empty() { String::new() } else { format!(", request {}", self.request_id) };
        format!("{head} {what} (model {}{req})", self.model)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn branches() {
        assert!(valid_branch("j3", "alfred/j3-dark-mode"));
        assert!(valid_branch("j3", "alfred/j3-x1"));
        assert!(!valid_branch("j3", "main"));
        assert!(!valid_branch("j3", "alfred/j4-dark-mode"));
        assert!(!valid_branch("j3", "alfred/j3-"));
        assert!(!valid_branch("j3", "alfred/j3-Dark"));
        assert!(!valid_branch("j3", "alfred/j3-a/b"));
        assert!(!valid_branch("j3", "alfred/j3-a..b"));
        assert!(!valid_branch("j3", "alfred/j3--a"));
        assert!(!valid_branch("j3", "alfred/j3-a--b"));
        assert!(!valid_branch("j3", &format!("alfred/j3-{}", "a".repeat(41))));
        assert!(!valid_branch("j3", "refs/heads/main"));
    }

    #[test]
    fn jobs() {
        assert!(valid_job("j1"));
        assert!(valid_job("j123456"));
        assert!(!valid_job("j"));
        assert!(!valid_job("x1"));
        assert!(!valid_job("j1/../x"));
        assert!(!valid_job("j1234567"));
        assert!(valid_job("q7"));
        assert!(is_question("q7"));
        assert!(!is_question("j7"));
    }

    fn approved(plan: &str) -> Job {
        let mut j = Job::new("j3", 5.0, 1_000_000);
        j.approval = Some(Approval {
            version: 2, sha256: sha256_hex(plan.as_bytes()), branch: "alfred/j3-dark-mode".into(),
            trusted: false, approver: "pc".into(), at: "2026-12-06T09:00:00Z".into(),
        });
        j
    }

    #[test]
    fn push_needs_the_approved_plan_and_branch() {
        let plan = "# Plan\n## Goal\nDark mode";
        let j = approved(plan);
        assert_eq!(j.push_refusal("alfred/j3-dark-mode", plan.as_bytes()), None);
        assert!(j.push_refusal("main", plan.as_bytes()).unwrap().contains("not an Alfred branch"));
        assert!(j.push_refusal("alfred/j3-other", plan.as_bytes()).unwrap().contains("approved plan names branch"));
        assert!(j.push_refusal("alfred/j3-dark-mode", b"# Plan edited").unwrap().contains("not the approved plan"));
        let mut c = j.clone();
        c.cancelled = true;
        assert!(c.push_refusal("alfred/j3-dark-mode", plan.as_bytes()).unwrap().contains("cancelled"));
        let none = Job::new("j3", 5.0, 10);
        assert!(none.push_refusal("alfred/j3-dark-mode", plan.as_bytes()).unwrap().contains("no approved plan"));
    }

    #[test]
    fn budget() {
        let mut j = Job::new("j1", 1.0, 1000);
        assert_eq!(j.llm_refusal(), None);
        j.spent_usd = 1.0;
        assert!(j.llm_refusal().unwrap().starts_with("budget_exceeded"));
        j.spent_usd = 0.0;
        j.tokens = 1000;
        assert!(j.llm_refusal().unwrap().starts_with("budget_exceeded"));
    }

    #[test]
    fn prices() {
        let p = parse_prices(DEFAULT_PRICES);
        assert_eq!(price_for(&p, "claude-sonnet-5-5").unwrap().input, 3.0);
        assert_eq!(price_for(&p, "claude-opus-5-5-20261101").unwrap().output, 25.0);
        assert_eq!(price_for(&p, "mystery").unwrap().model, "default");
        let u = Usage { input: 1_000_000, output: 100_000, cache_write: 0, cache_read: 1_000_000 };
        let c = u.cost(price_for(&p, "claude-sonnet-5-5").unwrap());
        assert!((c - (3.0 + 1.5 + 0.3)).abs() < 1e-9, "{c}");
    }

    #[test]
    fn usage_from_an_anthropic_stream_split_across_chunks() {
        let stream = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":1200,\"cache_read_input_tokens\":300,\"output_tokens\":1}}}\n\n\
            event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"text\":\"input_tokens\"}}\n\n\
            event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":15}}\n\n\
            event: message_delta\ndata: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":250}}\n\n";
        let mut s = UsageScanner::default();
        for piece in stream.as_bytes().chunks(7) {
            s.feed(piece);
        }
        assert_eq!(s.finish(), Usage { input: 1200, output: 250, cache_write: 0, cache_read: 300 });
        assert_eq!(Usage { input: 1200, output: 250, cache_write: 100, cache_read: 3_000_000 }.fresh(), 1550);
    }

    #[test]
    fn usage_from_openai_style_and_plain_json() {
        let mut s = UsageScanner::default();
        s.feed(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":40,\"completion_tokens\":9}}\n\ndata: [DONE]\n");
        assert_eq!(s.finish().total(), 49);
        let mut j = UsageScanner::default();
        j.feed(b"{\"id\":\"x\",\"usage\":{\"input_tokens\":7,\"output_tokens\":3}}");
        assert_eq!(j.finish().total(), 10);
        assert_eq!(model_of(b"{\"model\":\"claude-sonnet-5-5\",\"stream\":true}"), "claude-sonnet-5-5");
    }

    #[test]
    fn checks() {
        use serde_json::json;
        assert_eq!(checks_summary(&[]), "none");
        assert_eq!(checks_summary(&[json!({"status":"completed","conclusion":"success"}), json!({"status":"completed","conclusion":"skipped"})]), "passed");
        assert_eq!(checks_summary(&[json!({"status":"in_progress"}), json!({"status":"completed","conclusion":"success"})]), "pending");
        assert_eq!(checks_summary(&[json!({"status":"in_progress"}), json!({"status":"completed","conclusion":"failure"})]), "failed");
    }

    #[test]
    fn provider_names() {
        assert_eq!(provider_name("https://api.anthropic.com"), "Anthropic");
        assert_eq!(provider_name("https://api.deepseek.com/anthropic"), "DeepSeek");
        assert_eq!(provider_name("http://mock:9000/x"), "mock");
    }

    #[test]
    fn readable_model_failures() {
        let credit = br#"{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."},"request_id":"req_1"}"#;
        let f = model_failure("Anthropic", "claude-sonnet-5-5", 400, credit, "req_1");
        assert_eq!(f.error_code, "invalid_request_error");
        assert_eq!(f.line(), "Anthropic 400 out of credit: Your credit balance is too low to access the Anthropic API. (model claude-sonnet-5-5, request req_1)");
        let key = br#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#;
        assert_eq!(model_failure("Anthropic", "m", 401, key, "").line(), "Anthropic 401 invalid API key (gate settings): invalid x-api-key (model m)");
        let openai = br#"{"error":{"code":"insufficient_quota","message":"Insufficient Balance"}}"#;
        let f = model_failure("DeepSeek", "deepseek-v4-pro", 402, openai, "");
        assert_eq!(f.error_code, "insufficient_quota");
        assert!(f.line().starts_with("DeepSeek 402 out of credit: Insufficient Balance"));
        let text = model_failure("X", "", 502, b"Bad Gateway\n", "");
        assert_eq!(text.line(), "X 502 Bad Gateway (model unknown model)");
        let down = ModelFailure { http_status: 0, error_code: "connect".into(), error_message: "dns error".into(), ..model_failure("Anthropic", "m", 0, b"", "") };
        assert_eq!(down.line(), "Anthropic unreachable dns error (model m)");
    }
}
