//! The few GitHub calls the gate makes for Alfred: open or update a pull request,
//! read its checks, and (only when Dan's relay asks, after the user's yes) merge it.

use anyhow::{bail, Context};
use serde_json::{json, Value};

use crate::rules::{checks_summary, PullRequest};

pub struct GitHub {
    pub api: String,
    pub repo: String,
    pub base: String,
    token: Option<String>,
    http: reqwest::Client,
}

impl GitHub {
    pub fn new(api: String, repo: String, base: String, token: Option<String>, http: reqwest::Client) -> Self {
        Self { api: api.trim_end_matches('/').to_string(), repo, base, token, http }
    }

    fn req(&self, method: reqwest::Method, path: &str) -> anyhow::Result<reqwest::RequestBuilder> {
        let Some(token) = &self.token else { bail!("ALFRED_GITHUB_TOKEN is not set on the server") };
        Ok(self.http.request(method, format!("{}/repos/{}{}", self.api, self.repo, path))
            .bearer_auth(token)
            .header("accept", "application/vnd.github+json")
            .header("x-github-api-version", "2022-11-28")
            .header("user-agent", "alfred-gate"))
    }

    async fn send(&self, rb: reqwest::RequestBuilder) -> anyhow::Result<(u16, Value)> {
        let res = rb.send().await.context("GitHub did not answer")?;
        let status = res.status().as_u16();
        let body = res.json::<Value>().await.unwrap_or(Value::Null);
        Ok((status, body))
    }

    fn message(body: &Value) -> String {
        body.get("message").and_then(|m| m.as_str()).unwrap_or("no message").chars().take(200).collect()
    }

    /// Open a pull request from `branch` into the base branch (or find the open one).
    pub async fn open_pr(&self, branch: &str, title: &str, body: &str) -> anyhow::Result<PullRequest> {
        let rb = self.req(reqwest::Method::POST, "/pulls")?
            .json(&json!({ "title": title, "head": branch, "base": self.base, "body": body, "maintainer_can_modify": false }));
        let (status, v) = self.send(rb).await?;
        if status == 201 {
            return Ok(Self::pr(&v)?);
        }
        if status == 422 {
            let owner = self.repo.split('/').next().unwrap_or("");
            let rb = self.req(reqwest::Method::GET, &format!("/pulls?state=open&head={owner}:{branch}"))?;
            let (s2, list) = self.send(rb).await?;
            if s2 == 200 {
                if let Some(first) = list.as_array().and_then(|a| a.first()) {
                    return Ok(Self::pr(first)?);
                }
            }
        }
        bail!("GitHub refused the pull request ({status}): {}", Self::message(&v))
    }

    fn pr(v: &Value) -> anyhow::Result<PullRequest> {
        Ok(PullRequest {
            number: v.get("number").and_then(|n| n.as_u64()).context("no PR number")?,
            url: v.get("html_url").and_then(|n| n.as_str()).unwrap_or("").to_string(),
        })
    }

    pub async fn get_pr(&self, number: u64) -> anyhow::Result<Value> {
        let (status, v) = self.send(self.req(reqwest::Method::GET, &format!("/pulls/{number}"))?).await?;
        if status != 200 {
            bail!("GitHub: pull request {number} ({status}): {}", Self::message(&v));
        }
        Ok(v)
    }

    pub async fn update_pr_body(&self, number: u64, body: &str) -> anyhow::Result<()> {
        let rb = self.req(reqwest::Method::PATCH, &format!("/pulls/{number}"))?.json(&json!({ "body": body }));
        let (status, v) = self.send(rb).await?;
        if status != 200 {
            bail!("GitHub refused the update ({status}): {}", Self::message(&v));
        }
        Ok(())
    }

    /// "passed", "failed", "pending" or "none" for the pull request's latest commit.
    /// The PR head's check runs: a summary, the head commit, and the failed runs
    /// (name and a short reason) for Alfred to fix, and how many runs are still going.
    pub async fn checks(&self, number: u64) -> anyhow::Result<(&'static str, String, Vec<serde_json::Value>, usize)> {
        let pr = self.get_pr(number).await?;
        let sha = pr.pointer("/head/sha").and_then(|s| s.as_str()).context("no head commit")?.to_string();
        let (status, v) = self.send(self.req(reqwest::Method::GET, &format!("/commits/{sha}/check-runs?per_page=100"))?).await?;
        if status != 200 {
            bail!("GitHub: checks ({status}): {}", Self::message(&v));
        }
        let runs = v.get("check_runs").and_then(|r| r.as_array()).cloned().unwrap_or_default();
        let failed = runs.iter().filter(|r| {
            r.get("status").and_then(|s| s.as_str()) == Some("completed")
                && !matches!(r.get("conclusion").and_then(|s| s.as_str()).unwrap_or(""), "success" | "neutral" | "skipped")
        }).map(|r| {
            let text = |p: &str| r.pointer(p).and_then(|s| s.as_str()).unwrap_or("").chars().take(1500).collect::<String>();
            serde_json::json!({ "name": text("/name"), "conclusion": text("/conclusion"), "title": text("/output/title"), "summary": text("/output/summary") })
        }).collect();
        let pending = runs.iter().filter(|r| r.get("status").and_then(|s| s.as_str()) != Some("completed")).count();
        Ok((checks_summary(&runs), sha, failed, pending))
    }

    /// Squash-merge, only an open pull request whose head is exactly `branch`.
    pub async fn merge(&self, number: u64, branch: &str) -> anyhow::Result<String> {
        let pr = self.get_pr(number).await?;
        let head = pr.pointer("/head/ref").and_then(|s| s.as_str()).unwrap_or("");
        let base = pr.pointer("/base/ref").and_then(|s| s.as_str()).unwrap_or("");
        let state = pr.get("state").and_then(|s| s.as_str()).unwrap_or("");
        if head != branch || base != self.base || state != "open" {
            bail!("pull request {number} is not the open {branch} -> {} pull request", self.base);
        }
        let sha = pr.pointer("/head/sha").and_then(|s| s.as_str()).unwrap_or("").to_string();
        let rb = self.req(reqwest::Method::PUT, &format!("/pulls/{number}/merge"))?
            .json(&json!({ "merge_method": "squash", "sha": sha }));
        let (status, v) = self.send(rb).await?;
        if status != 200 {
            bail!("GitHub refused the merge ({status}): {}", Self::message(&v));
        }
        Ok(v.get("sha").and_then(|s| s.as_str()).unwrap_or("").to_string())
    }
}

impl GitHub {
    pub fn token_set(&self) -> bool {
        self.token.is_some()
    }

    /// One GET of this repository's API for the board, with the token's expiry as GitHub
    /// states it (`github-authentication-token-expiration`; absent for tokens with no expiry).
    async fn board_get(&self, path: &str) -> anyhow::Result<(u16, Value, Option<String>)> {
        let res = self.req(reqwest::Method::GET, path)?.send().await.context("GitHub did not answer")?;
        let status = res.status().as_u16();
        let expiry = res.headers().get("github-authentication-token-expiration").and_then(|v| v.to_str().ok()).map(|v| v.chars().take(40).collect());
        let body = res.json::<Value>().await.unwrap_or(Value::Null);
        Ok((status, body, expiry))
    }

    /// The token's expiry, by asking GitHub for the repository (the cheapest read).
    pub async fn token_expiry(&self) -> anyhow::Result<(u16, Option<String>)> {
        let (status, _, expiry) = self.board_get("").await?;
        Ok((status, expiry))
    }

    /// The latest workflow runs on the base branch: name, status, conclusion, start and end.
    pub async fn recent_runs(&self) -> anyhow::Result<Vec<Value>> {
        let (status, v, _) = self.board_get(&format!("/actions/runs?branch={}&per_page=40", self.base)).await?;
        if status != 200 {
            bail!("GitHub: workflow runs ({status}): {}", Self::message(&v));
        }
        Ok(runs_summary(&v))
    }
}

/// The few fields the board shows of each workflow run; nothing else leaves the gate.
pub fn runs_summary(v: &Value) -> Vec<Value> {
    let s = |r: &Value, k: &str| r.get(k).and_then(|x| x.as_str()).map(|x| x.chars().take(80).collect::<String>());
    v.get("workflow_runs").and_then(|a| a.as_array()).map(|a| a.iter().map(|r| json!({
        "name": s(r, "name"),
        "status": s(r, "status"),
        "conclusion": s(r, "conclusion"),
        "event": s(r, "event"),
        "sha": s(r, "head_sha").map(|x| x.chars().take(7).collect::<String>()),
        "started": s(r, "run_started_at"),
        "updated": s(r, "updated_at"),
        "number": r.get("run_number").and_then(|x| x.as_u64()),
    })).collect()).unwrap_or_default()
}

/// What Alfred may read from GitHub (GET only, this repository only): pull requests and their
/// comments, reviews, files and commits; issues and their comments; check runs, their
/// annotations and commit statuses; workflow runs, jobs and job logs. Nothing else.
pub fn read_allowed(path_and_query: &str) -> bool {
    let (path, query) = path_and_query.split_once('?').unwrap_or((path_and_query, ""));
    let parts: Vec<&str> = path.trim_matches('/').split('/').collect();
    let num = |s: &str| !s.is_empty() && s.len() <= 12 && s.chars().all(|c| c.is_ascii_digit());
    let sha = |s: &str| (7..=40).contains(&s.len()) && s.chars().all(|c| c.is_ascii_hexdigit());
    let ok_path = match parts.as_slice() {
        ["pulls"] | ["issues"] | ["actions", "runs"] => true,
        ["pulls", n] | ["issues", n] | ["check-runs", n] | ["actions", "runs", n] | ["actions", "jobs", n] => num(n),
        ["pulls", n, "comments" | "reviews" | "files" | "commits"] => num(n),
        ["issues", n, "comments"] => num(n),
        ["check-runs", n, "annotations"] => num(n),
        ["actions", "runs", n, "jobs"] => num(n),
        ["actions", "jobs", n, "logs"] => num(n),
        ["commits", c, "check-runs" | "status" | "statuses"] => sha(c),
        _ => false,
    };
    let ok_query = query.is_empty() || query.split('&').all(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        matches!(k, "per_page" | "page" | "state" | "branch" | "status" | "event" | "head_sha" | "filter" | "sort" | "direction")
            && v.len() <= 60 && v.chars().all(|c| c.is_ascii_alphanumeric() || "-_.:/".contains(c))
    });
    ok_path && ok_query
}

impl GitHub {
    /// One allowed read (see `read_allowed`), as text, cut to the last `max` bytes for logs and the first for JSON.
    pub async fn read(&self, path_and_query: &str, max: usize) -> anyhow::Result<(u16, String)> {
        if !read_allowed(path_and_query) {
            bail!("not a read Alfred may make");
        }
        let res = self.req(reqwest::Method::GET, &format!("/{}", path_and_query.trim_start_matches('/')))?
            .send().await.context("GitHub did not answer")?;
        let status = res.status().as_u16();
        let text = res.text().await.unwrap_or_default();
        let cut = if text.len() <= max {
            text
        } else if path_and_query.contains("/logs") {
            let mut start = text.len() - max;
            while !text.is_char_boundary(start) { start += 1; }
            format!("[... first {} bytes cut]\n{}", start, &text[start..])
        } else {
            let mut end = max;
            while !text.is_char_boundary(end) { end -= 1; }
            format!("{}\n[... cut at {} bytes]", &text[..end], end)
        };
        Ok((status, cut))
    }
}

#[cfg(test)]
mod read_tests {
    use super::read_allowed;

    #[test]
    fn only_listed_reads() {
        for ok in ["pulls/42", "pulls/42/comments", "pulls/42/reviews?per_page=50", "issues/7/comments", "check-runs/123/annotations",
                   "commits/5f5b950/check-runs", "actions/runs/47672693489/jobs", "actions/jobs/123/logs", "actions/runs?branch=alfred/j4-x&per_page=5"] {
            assert!(read_allowed(ok), "{ok}");
        }
        for bad in ["", "pulls/42/merge", "contents/.env", "actions/secrets", "git/refs", "pulls/abc", "hooks", "collaborators",
                    "pulls/42?access_token=x", "actions/runs/1/rerun", "../users/x", "pulls/42/comments?q=a%20b"] {
            assert!(!read_allowed(bad), "{bad}");
        }
    }
}

