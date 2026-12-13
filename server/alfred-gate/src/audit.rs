//! The gate's own audit log, read back for Dan's relay only (`GET /board/audit`): the model
//! calls, pushes, pull requests and GitHub reads of one job, or of all jobs, newest first.
//! Read-only: the log is opened for reading, never written, moved or truncated here, and at
//! most its last `MAX_READ_BYTES` are read, so a large log never loads whole.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use serde::Deserialize;
use serde_json::{json, Value};

use crate::rules::valid_job;

/// The most of the log one read takes, from its end.
pub const MAX_READ_BYTES: u64 = 8 * 1024 * 1024;
/// The most entries one answer returns.
pub const MAX_ENTRIES: usize = 200;
/// The most characters of an entry's detail sent back (the relay shows fewer).
pub const MAX_DETAIL_CHARS: usize = 300;

#[derive(Deserialize, Default)]
pub struct AuditQuery {
    #[serde(default)]
    pub job: String,
    /// Only entries at or after this time, as the log writes it (2026-12-12T10:54:03Z).
    #[serde(default)]
    pub since: String,
    /// A part of the action's name, any case ("push", "llm").
    #[serde(default)]
    pub tool: String,
    pub limit: Option<usize>,
}

/// The checked query, or a one-line refusal.
pub struct Checked {
    pub job: Option<String>,
    pub since: String,
    pub tool: String,
    pub limit: usize,
}

/// "2026-12-12T10:54:03Z": the only time form the gate writes, so times compare as text.
pub fn valid_time(t: &str) -> bool {
    let b = t.as_bytes();
    b.len() == 20
        && b.iter().enumerate().all(|(i, c)| match i {
            4 | 7 => *c == b'-',
            10 => *c == b'T',
            13 | 16 => *c == b':',
            19 => *c == b'Z',
            _ => c.is_ascii_digit(),
        })
}

pub fn check(q: &AuditQuery) -> Result<Checked, &'static str> {
    let job = q.job.trim();
    if !job.is_empty() && !valid_job(job) {
        return Err("job must be a job id such as j19");
    }
    let since = q.since.trim();
    if !since.is_empty() && !valid_time(since) {
        return Err("since must be a time such as 2026-12-12T10:54:03Z");
    }
    let tool = q.tool.trim().to_ascii_lowercase();
    if tool.chars().count() > 40 || tool.chars().any(|c| c.is_control()) {
        return Err("tool must be at most 40 characters on one line");
    }
    Ok(Checked {
        job: (!job.is_empty()).then(|| job.to_string()),
        since: since.to_string(),
        tool,
        limit: q.limit.unwrap_or(40).clamp(1, MAX_ENTRIES),
    })
}

/// The last `max` bytes of the file as whole lines (a line cut at the start is dropped), and
/// whether the file was longer than what was read. A missing file is `Ok(None)`.
pub fn read_tail(path: &Path, max: u64) -> std::io::Result<Option<(Vec<String>, bool, u64)>> {
    let mut f = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let size = f.metadata()?.len();
    let start = size.saturating_sub(max);
    f.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::with_capacity((size - start) as usize);
    f.take(max).read_to_end(&mut buf)?;
    let mut text = String::from_utf8_lossy(&buf).into_owned();
    if start > 0 {
        // The read began inside a line: keep only what follows its end.
        text = match text.find('\n') {
            Some(i) => text[i + 1..].to_string(),
            None => String::new(),
        };
    }
    Ok(Some((text.lines().filter(|l| !l.trim().is_empty()).map(str::to_string).collect(), start > 0, size)))
}

/// The entries that match, newest first, at most `limit`, and how many matched in all.
pub fn select(lines: &[String], c: &Checked) -> (Vec<Value>, usize) {
    let mut out = Vec::new();
    let mut matched = 0;
    for line in lines.iter().rev() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let time = v.get("time").and_then(Value::as_str).unwrap_or("");
        let job = v.get("job").and_then(Value::as_str).unwrap_or("");
        let action = v.get("action").and_then(Value::as_str).unwrap_or("");
        if !valid_time(time) || c.job.as_deref().is_some_and(|j| j != job) {
            continue;
        }
        if !c.since.is_empty() && time < c.since.as_str() {
            continue;
        }
        if !c.tool.is_empty() && !action.to_ascii_lowercase().contains(&c.tool) {
            continue;
        }
        matched += 1;
        if out.len() < c.limit {
            let detail = v.get("detail").map(|d| d.to_string()).unwrap_or_default();
            out.push(json!({
                "time": time,
                "job": job,
                "action": action,
                "ok": v.get("ok").and_then(Value::as_bool).unwrap_or(true),
                "detail": detail.chars().take(MAX_DETAIL_CHARS).collect::<String>(),
            }));
        }
    }
    (out, matched)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn line(time: &str, job: &str, action: &str) -> String {
        json!({ "time": time, "job": job, "action": action, "ok": true, "detail": { "branch": "alfred/j19-x" } }).to_string()
    }

    fn q(job: &str, since: &str, tool: &str, limit: Option<usize>) -> AuditQuery {
        AuditQuery { job: job.into(), since: since.into(), tool: tool.into(), limit }
    }

    #[test]
    fn queries() {
        assert!(check(&q("j19", "2026-12-12T10:54:03Z", "push", Some(10))).is_ok());
        assert!(check(&q("", "", "", None)).is_ok());
        assert_eq!(check(&q("", "", "", Some(5000))).ok().map(|c| c.limit), Some(MAX_ENTRIES));
        for bad in ["../x", "j19/../../etc", "/etc/passwd", "x1", "j", "j1x"] {
            assert!(check(&q(bad, "", "", None)).is_err(), "{bad:?} refused");
        }
        for bad in ["yesterday", "2026-12-12 10:54:03Z", "2026-12-12T10:54:03"] {
            assert!(check(&q("", bad, "", None)).is_err(), "{bad:?} refused");
        }
        assert!(check(&q("", "", "a\nb", None)).is_err());
    }

    #[test]
    fn newest_first_by_job_time_and_action() {
        let lines = vec![
            line("2026-12-12T08:00:00Z", "j19", "llm"),
            line("2026-12-12T09:00:00Z", "j18", "git.push"),
            line("2026-12-12T10:00:00Z", "j19", "git.push"),
            "not json".to_string(),
            line("2026-12-12T11:00:00Z", "j19", "llm"),
        ];
        let c = check(&q("j19", "2026-12-12T09:30:00Z", "", None)).ok().unwrap();
        let (got, n) = select(&lines, &c);
        assert_eq!(n, 2);
        assert_eq!(got[0]["time"], "2026-12-12T11:00:00Z");
        assert_eq!(got[1]["action"], "git.push");
        let c = check(&q("", "", "PUSH", Some(1))).ok().unwrap();
        let (got, n) = select(&lines, &c);
        assert_eq!((got.len(), n), (1, 2));
        assert_eq!(got[0]["job"], "j19");
    }

    #[test]
    fn reads_only_the_tail() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("audit.log");
        assert!(read_tail(&p, 100).unwrap().is_none());
        let mut f = File::create(&p).unwrap();
        for i in 0..50 {
            writeln!(f, "{}", line(&format!("2026-12-12T10:{i:02}:00Z"), "j1", "llm")).unwrap();
        }
        drop(f);
        let (all, cut, size) = read_tail(&p, MAX_READ_BYTES).unwrap().unwrap();
        assert_eq!((all.len(), cut), (50, false));
        let (tail, cut, _) = read_tail(&p, size / 5).unwrap().unwrap();
        assert!(cut && tail.len() < 11 && !tail.is_empty());
        // Every kept line is whole.
        assert!(tail.iter().all(|l| serde_json::from_str::<Value>(l).is_ok()));
        assert!(tail.last().unwrap().contains("10:49:00Z"));
        assert_eq!(std::fs::metadata(&p).unwrap().len(), size, "the log is never changed");
    }
}
