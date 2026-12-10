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

/// The board's read-only look at the code (Sightglass `code`): the base branch as the mirror
/// holds it. Only `ls-tree`, `grep` and `cat-file`/`show` run; nothing is checked out, written
/// or executed from the repository.
impl Mirror {
    fn tree(&self) -> String {
        format!("refs/heads/{}", self.base)
    }

    /// The commit the answers are read from (short).
    pub async fn head(&self) -> anyhow::Result<String> {
        Ok(self.run(Some(&self.dir), &["rev-parse", "--short=10", &self.tree()]).await?.trim().to_string())
    }

    /// Up to `max` file paths under `prefix` ("" for all), and how many there are in all.
    pub async fn files(&self, prefix: &str, max: usize) -> anyhow::Result<(Vec<String>, usize)> {
        let tree = self.tree();
        let mut args = vec!["ls-tree", "-r", "--name-only", tree.as_str()];
        if !prefix.is_empty() {
            args.push("--");
            args.push(prefix);
        }
        let out = self.run(Some(&self.dir), &args).await?;
        let all: Vec<&str> = out.lines().filter(|l| !l.is_empty()).collect();
        Ok((all.iter().take(max).map(|s| s.to_string()).collect(), all.len()))
    }

    /// Lines holding `text` (a fixed string, case-insensitive), as (path, line number, line),
    /// at most `max`, plus how many matched in all.
    pub async fn grep(&self, text: &str, path: &str, max: usize) -> anyhow::Result<(Vec<(String, u64, String)>, usize)> {
        let tree = self.tree();
        let mut args = vec!["grep", "-n", "-I", "-F", "-i", "--no-color", "-e", text, tree.as_str(), "--"];
        if !path.is_empty() {
            args.push(path);
        }
        let out = self.git(Some(&self.dir)).args(&args).output().await.context("could not run git")?;
        // 1 = nothing matched; anything else non-zero is a failure.
        match out.status.code() {
            Some(0) => {}
            Some(1) => return Ok((Vec::new(), 0)),
            _ => bail!("git grep failed"),
        }
        let text_out = String::from_utf8_lossy(&out.stdout);
        let prefix = format!("{tree}:");
        let mut hits = Vec::new();
        let mut total = 0usize;
        for line in text_out.lines() {
            let Some(rest) = line.strip_prefix(&prefix) else { continue };
            let mut it = rest.splitn(3, ':');
            let (Some(p), Some(n), Some(l)) = (it.next(), it.next(), it.next()) else { continue };
            let Ok(n) = n.parse::<u64>() else { continue };
            total += 1;
            if hits.len() < max {
                hits.push((p.to_string(), n, l.chars().take(240).collect()));
            }
        }
        Ok((hits, total))
    }

    /// A file's lines `from..=to` (1-based), its line count, and its size; refused over `max_bytes`.
    pub async fn read(&self, path: &str, from: usize, to: usize, max_bytes: u64) -> anyhow::Result<(Vec<String>, usize)> {
        let spec = format!("{}:{}", self.tree(), path);
        let kind = self.git(Some(&self.dir)).args(["cat-file", "-t", &spec]).output().await.context("could not run git")?;
        if !kind.status.success() {
            bail!("no such file on {}", self.base);
        }
        if String::from_utf8_lossy(&kind.stdout).trim() != "blob" {
            bail!("that is a folder, not a file");
        }
        let size: u64 = self.run(Some(&self.dir), &["cat-file", "-s", &spec]).await?.trim().parse().unwrap_or(u64::MAX);
        if size > max_bytes {
            bail!("the file is {size} bytes, over the {max_bytes} the board reads");
        }
        let body = self.run(Some(&self.dir), &["cat-file", "blob", &spec]).await?;
        if body.contains('\0') {
            bail!("that is a binary file");
        }
        let lines: Vec<&str> = body.lines().collect();
        let total = lines.len();
        let start = from.max(1);
        let end = to.min(total);
        let shown = if start > end { Vec::new() } else { lines[start - 1..end].iter().map(|l| l.chars().take(300).collect()).collect() };
        Ok((shown, total))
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

    #[tokio::test]
    async fn board_reads_files_grep_and_lines_only() {
        let t = tempfile::tempdir().unwrap();
        let origin = t.path().join("origin.git");
        let seed = t.path().join("seed");
        std::fs::create_dir_all(seed.join("server/morning")).unwrap();
        sh(t.path(), &["init", "--bare", "--quiet", "-b", "main", origin.to_str().unwrap()]).await;
        sh(&seed, &["init", "--quiet", "-b", "main"]).await;
        std::fs::write(seed.join("server/morning/tiles.ts"), "const a = 1\nexport const SPORT = 't-sport'\nconst b = 2\n").unwrap();
        std::fs::write(seed.join("README.md"), "hello\n").unwrap();
        sh(&seed, &["add", "."]).await;
        sh(&seed, &["commit", "--quiet", "-m", "one"]).await;
        sh(&seed, &["push", "--quiet", origin.to_str().unwrap(), "main"]).await;

        let m = Mirror::new(&t.path().join("gate"), origin.to_string_lossy().into_owned(), "main".into(), None);
        m.refresh().await.unwrap();
        let (files, total) = m.files("", 10).await.unwrap();
        assert_eq!(total, 2);
        assert!(files.contains(&"server/morning/tiles.ts".to_string()));
        let (only, _) = m.files("server", 10).await.unwrap();
        assert_eq!(only, vec!["server/morning/tiles.ts".to_string()]);
        let (hits, n) = m.grep("T-SPORT", "", 10).await.unwrap();
        assert_eq!(n, 1);
        assert_eq!(hits[0].0, "server/morning/tiles.ts");
        assert_eq!(hits[0].1, 2);
        assert!(hits[0].2.contains("'t-sport'"));
        let (none, zero) = m.grep("not in it", "", 10).await.unwrap();
        assert!(none.is_empty() && zero == 0);
        let (lines, count) = m.read("server/morning/tiles.ts", 2, 3, 1000).await.unwrap();
        assert_eq!(count, 3);
        assert_eq!(lines, vec!["export const SPORT = 't-sport'".to_string(), "const b = 2".to_string()]);
        assert!(m.read("server/morning/tiles.ts", 1, 3, 10).await.is_err(), "over the byte cap");
        assert!(m.read("server", 1, 3, 1000).await.is_err(), "a folder is not a file");
        assert!(m.read("nope.md", 1, 3, 1000).await.is_err());
        // Nothing was written: the mirror is bare and still at the same commit.
        assert!(!t.path().join("gate/mirror.git/server").exists());
    }
}
