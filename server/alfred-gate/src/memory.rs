//! Alfred's work memory: his own MemPalace (a separate container and volume from Dan's,
//! reachable only from this gate), holding code knowledge only: how things are built, past
//! jobs, gotchas and decisions. Alfred's box reaches it through two gate routes, with a
//! secret filter on the way in; Dan's personal memory is a different palace on a network
//! neither Alfred nor this gate is on.

use serde_json::{json, Value};

/// The one wing everything of Alfred's lives in.
pub const WING: &str = "alfred_work";
pub const MAX_NOTE: usize = 4_000;
pub const MAX_QUERY: usize = 250;

/// Text that looks like it carries a secret must never be stored (the same kinds as Dan's
/// memory refuses: passwords, card numbers, API keys and tokens, private keys, JWTs).
pub fn looks_secret(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    if lower.contains("private key-----") {
        return true;
    }
    for word in ["password", "passcode", "passwd", "api key", "api_key", "apikey", "secret key", "secret_key", "access token", "access_token", "client secret", "client_secret"] {
        let mut from = 0;
        while let Some(i) = lower[from..].find(word) {
            let rest = lower[from + i + word.len()..].trim_start();
            if rest.starts_with(':') || rest.starts_with('=') || rest.starts_with("is ") || rest.starts_with("was ") {
                return true;
            }
            from += i + word.len();
        }
    }
    // Token-shaped words: known key prefixes followed by a long run of key characters.
    let keyish = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    for raw in text.split(|c: char| !keyish(c)) {
        let w = raw;
        for prefix in ["sk-", "pk-", "rk-", "ghp_", "gho_", "ghs_", "ghu_", "github_pat_", "xoxb-", "xoxp-", "xoxa-", "xoxr-", "tskey-", "AKIA", "AIza", "glpat-", "npm_"] {
            if let Some(tail) = w.strip_prefix(prefix) {
                if tail.len() >= 16 {
                    return true;
                }
            }
        }
        if w.starts_with("eyJ") && w.len() >= 20 && text.contains(&format!("{w}.")) {
            return true;
        }
    }
    // Card-like runs of 13 to 19 digits (spaces and dashes allowed between them).
    let mut digits = 0;
    for c in text.chars() {
        if c.is_ascii_digit() {
            digits += 1;
            if digits >= 13 {
                return true;
            }
        } else if c != ' ' && c != '-' {
            digits = 0;
        }
    }
    false
}

/// A room name: lower case letters, digits and underscores, at most 40 characters.
pub fn room_name(raw: &str) -> String {
    let mut out = String::new();
    let mut last_us = true;
    for c in raw.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            last_us = false;
        } else if !last_us {
            out.push('_');
            last_us = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    let out = out.trim_matches('_').to_string();
    if out.is_empty() { "notes".into() } else { out }
}

/// The JSON-RPC answer with this id, from a JSON body or an SSE stream.
pub fn pick_message(body: &str, id: u64) -> Option<Value> {
    let mut candidates: Vec<Value> = Vec::new();
    if let Ok(v) = serde_json::from_str::<Value>(body.trim()) {
        candidates.push(v);
    } else {
        for event in body.split("\n\n") {
            let data: Vec<&str> = event.lines().filter_map(|l| l.strip_prefix("data:")).map(str::trim_start).collect();
            if let Ok(v) = serde_json::from_str::<Value>(&data.join("\n")) {
                candidates.push(v);
            }
        }
    }
    candidates.into_iter().flat_map(|v| if let Value::Array(a) = v { a } else { vec![v] }).find(|m| m.get("id").and_then(Value::as_u64) == Some(id))
}

/// The text of an MCP tool result.
pub fn result_text(result: &Value) -> (bool, String) {
    let text = result.get("content").and_then(Value::as_array).map(|parts| {
        parts.iter().filter_map(|p| p.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
    }).unwrap_or_default();
    (result.get("isError").and_then(Value::as_bool) != Some(true), text)
}

pub struct Palace {
    pub url: String,
    pub token: String,
}

impl Palace {
    async fn post(&self, http: &reqwest::Client, session: Option<&str>, body: &Value) -> anyhow::Result<(Option<String>, String)> {
        let mut req = http.post(&self.url)
            .bearer_auth(&self.token)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-06-18")
            .timeout(std::time::Duration::from_secs(20))
            .json(body);
        if let Some(sid) = session {
            req = req.header("mcp-session-id", sid);
        }
        let res = req.send().await?;
        let sid = res.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_string);
        let status = res.status();
        let text = res.text().await?;
        if !status.is_success() {
            anyhow::bail!("work memory answered {status}: {}", text.chars().take(200).collect::<String>());
        }
        Ok((sid, text))
    }

    /// One tool call: initialize (a session if the server keeps one), then tools/call.
    pub async fn call(&self, http: &reqwest::Client, tool: &str, args: Value) -> anyhow::Result<(bool, String)> {
        let init = json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "alfred-gate", "version": "1" } } });
        let (sid, _) = self.post(http, None, &init).await?;
        let _ = self.post(http, sid.as_deref(), &json!({ "jsonrpc": "2.0", "method": "notifications/initialized" })).await;
        let (_, body) = self.post(http, sid.as_deref(), &json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": tool, "arguments": args } })).await?;
        let msg = pick_message(&body, 2).ok_or_else(|| anyhow::anyhow!("work memory gave no answer"))?;
        if let Some(e) = msg.get("error") {
            anyhow::bail!("work memory: {}", e.get("message").and_then(Value::as_str).unwrap_or("error"));
        }
        Ok(result_text(msg.get("result").unwrap_or(&Value::Null)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_refused_and_code_notes_pass() {
        assert!(looks_secret("the password is hunter2"));
        assert!(looks_secret("API_KEY=abc"));
        assert!(looks_secret("use sk-ant-api03-abcdefghijklmnopqrstuvwxyz"));
        assert!(looks_secret("token ghp_abcdefghijklmnopqrstuvwxyz0123"));
        assert!(looks_secret("-----BEGIN OPENSSH PRIVATE KEY-----"));
        assert!(looks_secret("card 4111 1111 1111 1111"));
        assert!(looks_secret("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig"));
        assert!(!looks_secret("run-alfred-e2e.sh needs Node 24; the first run installs DSH (~10 min)"));
        assert!(!looks_secret("the relay reads ALFRED_SECRET from the env; never print it"));
        assert!(!looks_secret("password fields in settings.ts are masked"));
        assert!(!looks_secret("commit 5f5b950 merged PR 46 at 16:06"));
    }

    #[test]
    fn rooms_and_messages() {
        assert_eq!(room_name("Build & Test!"), "build_test");
        assert_eq!(room_name("  "), "notes");
        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"hi\"}]}}\n\n";
        let m = pick_message(sse, 2).unwrap();
        assert_eq!(result_text(&m["result"]), (true, "hi".to_string()));
        assert!(pick_message("{\"id\":1}", 2).is_none());
    }
}
