//! What the gate tells Sightglass (the board) for Dan's relay, and only for it: read-only
//! looks at the code on the base branch, the latest CI runs, and whether its keys are set
//! and when the GitHub token expires. No key value ever leaves here, and nothing here
//! writes, pushes or runs anything from the repository.

use serde::Deserialize;

/// The most the board reads of one file, in bytes.
pub const MAX_FILE_BYTES: u64 = 400 * 1024;
/// The most lines one read returns.
pub const MAX_READ_LINES: usize = 200;
/// The most file names, and the most matching lines, one answer lists.
pub const MAX_LIST: usize = 80;
pub const MAX_HITS: usize = 40;
/// How long a mirror refresh counts as fresh for the board.
pub const FRESH_SECS: u64 = 600;

#[derive(Deserialize, Default)]
pub struct CodeQuery {
    #[serde(default)]
    pub op: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub text: String,
    pub from: Option<usize>,
    pub to: Option<usize>,
}

/// A path inside the repository: relative, no `..`, no option-like start, plain characters.
pub fn valid_path(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= 200
        && !p.starts_with('/')
        && !p.starts_with('-')
        && !p.split('/').any(|part| part.is_empty() || part == "." || part == "..")
        && p.chars().all(|c| c.is_ascii_alphanumeric() || "._-/@+ ".contains(c))
}

/// Text to look for: 2 to 100 characters on one line.
pub fn valid_text(t: &str) -> bool {
    let n = t.chars().count();
    (2..=100).contains(&n) && !t.chars().any(|c| c.is_control())
}

/// "48,57" as pull request numbers: 1 to 10 of them, each a plain positive number.
pub fn pr_numbers(s: &str) -> Option<Vec<u64>> {
    let out: Vec<u64> = s.split(',').map(|p| p.trim().parse::<u64>().ok().filter(|n| *n > 0)).collect::<Option<Vec<_>>>()?;
    if out.is_empty() || out.len() > 10 {
        return None;
    }
    Some(out)
}

/// The checked request, or a one-line refusal.
pub enum Code {
    Files { prefix: String },
    Grep { text: String, path: String },
    Read { path: String, from: usize, to: usize },
}

pub fn check(q: &CodeQuery) -> Result<Code, &'static str> {
    match q.op.as_str() {
        "files" => {
            if !q.path.is_empty() && !valid_path(&q.path) {
                return Err("path must be a plain relative path inside the repository");
            }
            Ok(Code::Files { prefix: q.path.clone() })
        }
        "grep" => {
            if !valid_text(&q.text) {
                return Err("text must be 2 to 100 characters on one line");
            }
            if !q.path.is_empty() && !valid_path(&q.path) {
                return Err("path must be a plain relative path inside the repository");
            }
            Ok(Code::Grep { text: q.text.clone(), path: q.path.clone() })
        }
        "read" => {
            if !valid_path(&q.path) {
                return Err("read needs path: a plain relative path inside the repository");
            }
            let from = q.from.unwrap_or(1).max(1);
            let to = q.to.unwrap_or(from + MAX_READ_LINES - 1);
            if to < from {
                return Err("to must not be before from");
            }
            Ok(Code::Read { path: q.path.clone(), from, to: to.min(from + MAX_READ_LINES - 1) })
        }
        _ => Err("the board only reads code: op must be files, grep or read; it never writes or runs anything"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(op: &str, path: &str, text: &str) -> CodeQuery {
        CodeQuery { op: op.into(), path: path.into(), text: text.into(), from: None, to: None }
    }

    #[test]
    fn paths() {
        assert!(valid_path("server/relay/src/morning.ts"));
        assert!(valid_path("docs/sightglass.md"));
        for bad in ["", "/etc/passwd", "../x", "a/../b", "a//b", "-c", "a/./b", "a\nb", "a;b", "a$(b)"] {
            assert!(!valid_path(bad), "{bad:?} refused");
        }
    }

    #[test]
    fn pr_number_lists() {
        assert_eq!(pr_numbers("48,57"), Some(vec![48, 57]));
        assert_eq!(pr_numbers(" 7 "), Some(vec![7]));
        for bad in ["", "0", "a", "1,,2", "-3", "1;2", "1,2,3,4,5,6,7,8,9,10,11"] {
            assert_eq!(pr_numbers(bad), None, "{bad:?} refused");
        }
    }

    #[test]
    fn only_reads() {
        assert!(matches!(check(&q("files", "", "")), Ok(Code::Files { .. })));
        assert!(matches!(check(&q("grep", "", "t-sport")), Ok(Code::Grep { .. })));
        assert!(matches!(check(&q("read", "README.md", "")), Ok(Code::Read { from: 1, to: 200, .. })));
        for op in ["write", "run", "exec", "push", ""] {
            assert!(check(&q(op, "x", "yy")).is_err(), "{op} refused");
        }
        assert!(check(&q("grep", "", "a")).is_err());
        assert!(check(&q("grep", "", "a\nb")).is_err());
        assert!(check(&q("read", "", "")).is_err());
        let wide = CodeQuery { from: Some(10), to: Some(5000), ..q("read", "a.md", "") };
        assert!(matches!(check(&wide), Ok(Code::Read { from: 10, to: 209, .. })));
    }
}
