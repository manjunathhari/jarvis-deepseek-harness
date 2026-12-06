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
    /// (name and a short reason) for Alfred to fix.
    pub async fn checks(&self, number: u64) -> anyhow::Result<(&'static str, String, Vec<serde_json::Value>)> {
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
        Ok((checks_summary(&runs), sha, failed))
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
