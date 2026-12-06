//! The gate's own mirror of the connected repo. Alfred never holds the GitHub token:
//! he gets the code as a git bundle, and hands his branch back as a bundle, which the
//! gate checks, takes into its mirror under a private ref, and pushes, never with force.
//!
//! git runs with no system or user configuration, hooks off, and the token passed
//! through the environment (GIT_CONFIG_*), never on a command line.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use anyhow::{bail, Context};
use base64::Engine;
use tokio::process::Command;

pub struct Mirror {
    pub dir: PathBuf,
    pub remote: String,
    pub base: String,
    token: Option<String>,
    home: PathBuf,
}

impl Mirror {
    pub fn new(data: &Path, remote: String, base: String, token: Option<String>) -> Self {
        Self { dir: data.join("mirror.git"), remote, base, token, home: data.join("git-home") }
    }

    fn git(&self, cwd: Option<&Path>) -> Command {
        let mut c = Command::new("git");
        if let Some(d) = cwd {
            c.current_dir(d);
        }
        c.env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()))
            .env("HOME", &self.home)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", "/bin/false")
            .args(["-c", "core.hooksPath=/dev/null", "-c", "protocol.file.allow=always", "-c", "transfer.fsckObjects=true"])
            .stdin(Stdio::null());
        if let Some(t) = &self.token {
            let basic = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{t}"));
            c.env("GIT_CONFIG_COUNT", "1")
                .env("GIT_CONFIG_KEY_0", "http.extraHeader")
                .env("GIT_CONFIG_VALUE_0", format!("Authorization: Basic {basic}"));
        }
        c
    }

    async fn run(&self, cwd: Option<&Path>, args: &[&str]) -> anyhow::Result<String> {
        let out = self.git(cwd).args(args).output().await.context("could not run git")?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr);
            // Never echo anything that could hold the token.
            let clean: String = err.lines().filter(|l| !l.contains("Authorization")).take(6).collect::<Vec<_>>().join("; ");
            bail!("git {} failed: {}", args.first().unwrap_or(&""), clean.trim());
        }
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// Bring the mirror up to date with the connected repo (cloning it the first time).
    pub async fn refresh(&self) -> anyhow::Result<()> {
        std::fs::create_dir_all(&self.home)?;
        if !self.dir.join("HEAD").exists() {
            let dir = self.dir.to_string_lossy().into_owned();
            self.run(None, &["init", "--bare", "--quiet", &dir]).await?;
        }
        // HEAD names the base branch, so a clone of the bundle checks it out.
        let head = format!("refs/heads/{}", self.base);
        self.run(Some(&self.dir), &["symbolic-ref", "HEAD", &head]).await?;
        let spec = format!("+refs/heads/{0}:refs/heads/{0}", self.base);
        // Alfred's own earlier branches too (read-only for him), so a job can carry on from one.
        self.run(Some(&self.dir), &["fetch", "--quiet", "--no-tags", "--prune", &self.remote, &spec, "+refs/heads/alfred/*:refs/heads/alfred/*"]).await?;
        Ok(())
    }

    /// A bundle of the base branch and Alfred's earlier `alfred/*` branches, for his checkout.
    pub async fn bundle_base(&self, out: &Path) -> anyhow::Result<()> {
        self.refresh().await?;
        let out_s = out.to_string_lossy().into_owned();
        self.run(Some(&self.dir), &["bundle", "create", "--quiet", &out_s, "HEAD", &self.base, "--branches=alfred/*"]).await?;
        Ok(())
    }

    /// Take `refs/heads/<branch>` from Alfred's bundle and push it to the connected
    /// repo under the same name, fast-forward only. Returns the pushed commit.
    pub async fn push_bundle(&self, job: &str, branch: &str, bundle: &Path) -> anyhow::Result<String> {
        self.refresh().await?;
        let b = bundle.to_string_lossy().into_owned();
        self.run(Some(&self.dir), &["bundle", "verify", "--quiet", &b]).await?;
        let heads = self.run(Some(&self.dir), &["bundle", "list-heads", &b]).await?;
        let want = format!("refs/heads/{branch}");
        if !heads.lines().any(|l| l.split_whitespace().nth(1) == Some(want.as_str())) {
            bail!("the bundle has no {want}");
        }
        let private = format!("refs/alfred/{job}");
        self.run(Some(&self.dir), &["fetch", "--quiet", "--no-tags", &b, &format!("+{want}:{private}")]).await?;
        let commit = self.run(Some(&self.dir), &["rev-parse", &private]).await?.trim().to_string();
        // No leading '+': GitHub refuses anything that is not a fast-forward of the branch.
        self.run(Some(&self.dir), &["push", "--quiet", "--no-verify", &self.remote, &format!("{private}:{want}")]).await?;
        Ok(commit)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn sh(dir: &Path, args: &[&str]) {
        let ok = Command::new("git").current_dir(dir).args(args)
            .env("GIT_AUTHOR_NAME", "t").env("GIT_AUTHOR_EMAIL", "t@t").env("GIT_COMMITTER_NAME", "t").env("GIT_COMMITTER_EMAIL", "t@t")
            .status().await.unwrap().success();
        assert!(ok, "git {args:?}");
    }

    #[tokio::test]
    async fn bundle_out_and_fast_forward_push_back() {
        let t = tempfile::tempdir().unwrap();
        let origin = t.path().join("origin.git");
        let seed = t.path().join("seed");
        std::fs::create_dir_all(&seed).unwrap();
        sh(t.path(), &["init", "--bare", "--quiet", "-b", "main", origin.to_str().unwrap()]).await;
        sh(&seed, &["init", "--quiet", "-b", "main"]).await;
        std::fs::write(seed.join("a.txt"), "one").unwrap();
        sh(&seed, &["add", "."]).await;
        sh(&seed, &["commit", "--quiet", "-m", "one"]).await;
        sh(&seed, &["push", "--quiet", origin.to_str().unwrap(), "main"]).await;

        let data = t.path().join("gate");
        let m = Mirror::new(&data, origin.to_string_lossy().into_owned(), "main".into(), None);
        let base = t.path().join("base.bundle");
        m.bundle_base(&base).await.unwrap();

        // Alfred's side: clone the bundle, branch, commit, bundle the branch.
        let work = t.path().join("work");
        sh(t.path(), &["clone", "--quiet", base.to_str().unwrap(), work.to_str().unwrap()]).await;
        sh(&work, &["checkout", "--quiet", "-b", "alfred/j1-test"]).await;
        std::fs::write(work.join("b.txt"), "two").unwrap();
        sh(&work, &["add", "."]).await;
        sh(&work, &["commit", "--quiet", "-m", "two"]).await;
        let out = t.path().join("out.bundle");
        sh(&work, &["bundle", "create", "--quiet", out.to_str().unwrap(), "alfred/j1-test"]).await;

        let commit = m.push_bundle("j1", "alfred/j1-test", &out).await.unwrap();
        assert_eq!(commit.len(), 40);
        let check = Command::new("git").args(["--git-dir", origin.to_str().unwrap(), "rev-parse", "refs/heads/alfred/j1-test"]).output().await.unwrap();
        assert_eq!(String::from_utf8_lossy(&check.stdout).trim(), commit);

        // The next job's bundle carries j1's branch, so it can carry on from it.
        let next = t.path().join("next.bundle");
        m.bundle_base(&next).await.unwrap();
        let heads = Command::new("git").args(["bundle", "list-heads", next.to_str().unwrap()]).output().await.unwrap();
        let heads = String::from_utf8_lossy(&heads.stdout).into_owned();
        assert!(heads.contains(&format!("{commit} refs/heads/alfred/j1-test")), "{heads}");
        assert!(heads.contains("refs/heads/main"), "{heads}");

        // A thin bundle (only the commits past the checkout's base) is enough: the mirror
        // already holds the base, so the worker never sends the whole history.
        std::fs::write(work.join("c.txt"), "three").unwrap();
        sh(&work, &["add", "."]).await;
        sh(&work, &["commit", "--quiet", "-m", "three"]).await;
        let thin = t.path().join("thin.bundle");
        sh(&work, &["bundle", "create", "--quiet", thin.to_str().unwrap(), "alfred/j1-test", "^main"]).await;
        let thin_commit = m.push_bundle("j1", "alfred/j1-test", &thin).await.unwrap();
        assert_ne!(thin_commit, commit);
        let check = Command::new("git").args(["--git-dir", origin.to_str().unwrap(), "rev-parse", "refs/heads/alfred/j1-test"]).output().await.unwrap();
        assert_eq!(String::from_utf8_lossy(&check.stdout).trim(), thin_commit);

        // A bundle without the named branch is refused.
        assert!(m.push_bundle("j1", "alfred/j1-other", &out).await.unwrap_err().to_string().contains("no refs/heads/alfred/j1-other"));

        // A rewritten history (not a fast-forward) is refused by the remote.
        sh(&work, &["commit", "--quiet", "--amend", "-m", "rewritten"]).await;
        sh(&work, &["bundle", "create", "--quiet", out.to_str().unwrap(), "alfred/j1-test"]).await;
        assert!(m.push_bundle("j1", "alfred/j1-test", &out).await.is_err());
    }
}
