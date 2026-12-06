//! The path guard: every path Dan names is relative to the Dan folder, and
//! must stay inside it after symlinks and junctions are followed. The rules
//! here are the security boundary, so they refuse rather than repair.

use std::path::{Component, Path, PathBuf};

/// The audit log in the root folder. Dan may read it, never change it.
pub const AUDIT_LOG: &str = ".dan-audit.log";

const MAX_PATH: usize = 1_024;

/// Folder and file names that are never touched, compared without case.
const DENIED_NAMES: &[&str] = &[
    ".ssh", ".gnupg", ".aws", ".azure", ".kube", ".docker", ".git-credentials", ".netrc", ".npmrc", ".pypirc",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "known_hosts", "authorized_keys",
    "windows", "appdata", "user data", "login data", "cookies", "web data", "local state",
    "key3.db", "key4.db", "logins.json", "cert9.db", "credentials", "credentials.json",
    "wallet.dat",
];

/// File types that hold keys, certificates or password databases.
const DENIED_EXTENSIONS: &[&str] = &["key", "pem", "pfx", "p12", "ppk", "kdbx", "kdb", "keychain", "gpg", "jks", "keystore"];

/// Windows device names, which open a device instead of a file whatever the folder or extension.
const DEVICE_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "conin$", "conout$",
    "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
    "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

/// Why a name is off limits, or None when it is fine.
pub fn denied_name(name: &str) -> Option<&'static str> {
    let lower = name.to_lowercase();
    if DENIED_NAMES.contains(&lower.as_str()) {
        return Some("that is a protected system, key or browser folder");
    }
    if lower.starts_with(".env") {
        return Some(".env files hold secrets");
    }
    if lower.contains("password") || lower.contains("passwd") {
        return Some("password files are off limits");
    }
    if let Some((_, ext)) = lower.rsplit_once('.') {
        if DENIED_EXTENSIONS.contains(&ext) {
            return Some("key and certificate files are off limits");
        }
    }
    None
}

/// Split what Dan typed into plain folder and file names under the root.
/// Refuses absolute paths, drives, UNC shares, alternate data streams, "..",
/// device names, names Windows would silently change, and protected names.
pub fn split(input: &str) -> Result<Vec<String>, String> {
    let input = input.trim();
    if input.len() > MAX_PATH {
        return Err("the path is too long".into());
    }
    if input.chars().any(|c| c.is_control()) {
        return Err("the path has control characters".into());
    }
    // A colon is a drive (C:), an alternate data stream (file:stream) or a URL.
    if input.contains(':') {
        return Err("only paths inside the Dan folder are allowed (no drives, streams or addresses)".into());
    }
    if input.starts_with('/') || input.starts_with('\\') {
        return Err("only paths inside the Dan folder are allowed (no absolute paths or network shares)".into());
    }
    if input.starts_with('~') || input.contains('%') || input.contains('$') {
        return Err("only paths inside the Dan folder are allowed (no ~ or environment variables)".into());
    }
    let mut parts = Vec::new();
    for part in input.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return Err("\"..\" is not allowed: paths stay inside the Dan folder".into());
        }
        if part.ends_with('.') || part.ends_with(' ') || part.starts_with(' ') {
            return Err(format!("\"{part}\" is not a safe name (Windows would change it)"));
        }
        if part.chars().any(|c| "<>\"|?*".contains(c)) {
            return Err(format!("\"{part}\" has characters Windows does not allow"));
        }
        let stem = part.split('.').next().unwrap_or(part).to_lowercase();
        if DEVICE_NAMES.contains(&stem.as_str()) {
            return Err(format!("\"{part}\" is a Windows device name"));
        }
        if let Some(why) = denied_name(part) {
            return Err(format!("\"{part}\" is refused: {why}"));
        }
        parts.push(part.to_string());
    }
    Ok(parts)
}

/// The path as Dan's tools show it: forward slashes, relative to the root, "." for the root.
pub fn display(parts: &[String]) -> String {
    if parts.is_empty() {
        ".".into()
    } else {
        parts.join("/")
    }
}

/// The Dan folder, checked and resolved once.
#[derive(Clone, Debug)]
pub struct Root {
    /// As the user chose it.
    pub chosen: PathBuf,
    /// After following links (on Windows a \\?\ path), the form every check compares with.
    pub real: PathBuf,
}

impl Root {
    /// Create the folder if needed, then check it is a sensible place for Dan.
    pub fn open(chosen: &Path, home: Option<&Path>) -> Result<Root, String> {
        if !chosen.is_absolute() {
            return Err("the Dan folder must be a full path".into());
        }
        if chosen.parent().is_none() {
            return Err("a whole drive cannot be the Dan folder".into());
        }
        std::fs::create_dir_all(chosen).map_err(|e| format!("could not create {}: {e}", chosen.display()))?;
        let real = std::fs::canonicalize(chosen).map_err(|e| format!("could not open {}: {e}", chosen.display()))?;
        if real.parent().is_none() {
            return Err("a whole drive cannot be the Dan folder".into());
        }
        if let Some(home) = home {
            if let Ok(home) = std::fs::canonicalize(home) {
                if real == home || home.starts_with(&real) {
                    return Err("the Dan folder must be a folder of its own, not your whole user folder".into());
                }
            }
        }
        for c in real.components() {
            if let Component::Normal(name) = c {
                let name = name.to_string_lossy();
                if let Some(why) = denied_name(&name) {
                    return Err(format!("the Dan folder cannot be inside \"{name}\": {why}"));
                }
            }
        }
        Ok(Root { chosen: chosen.to_path_buf(), real })
    }

    /// The parts of a resolved path below the root, or None if it is outside.
    fn below(&self, real: &Path) -> Option<Vec<String>> {
        let rest = real.strip_prefix(&self.real).ok()?;
        let mut out = Vec::new();
        for c in rest.components() {
            match c {
                Component::Normal(n) => out.push(n.to_string_lossy().into_owned()),
                _ => return None,
            }
        }
        Some(out)
    }

    /// Check a fully resolved path: inside the root, and no protected name on the way.
    fn inside(&self, real: &Path) -> Result<Vec<String>, String> {
        let parts = self.below(real).ok_or("that path leads outside the Dan folder (through a link or junction)")?;
        for p in &parts {
            if let Some(why) = denied_name(p) {
                return Err(format!("\"{p}\" is refused: {why}"));
            }
        }
        Ok(parts)
    }

    /// Resolve a path that must exist. Links are followed, then checked.
    pub fn existing(&self, input: &str) -> Result<Resolved, String> {
        let parts = split(input)?;
        let joined = parts.iter().fold(self.real.clone(), |p, n| p.join(n));
        if std::fs::symlink_metadata(&joined).is_err() {
            return Err(format!("{} does not exist", display(&parts)));
        }
        let real = std::fs::canonicalize(&joined).map_err(|e| format!("could not open {}: {e}", display(&parts)))?;
        let real_parts = self.inside(&real)?;
        Ok(Resolved { path: real, shown: display(&real_parts), is_root: real_parts.is_empty() })
    }

    /// Resolve a path that may not exist yet (a new file or folder): the
    /// nearest existing folder above it must resolve inside the root.
    pub fn target(&self, input: &str) -> Result<Resolved, String> {
        let parts = split(input)?;
        let joined = parts.iter().fold(self.real.clone(), |p, n| p.join(n));
        if std::fs::symlink_metadata(&joined).is_ok() {
            return self.existing(input);
        }
        let mut existing = parts.len();
        while existing > 0 {
            let above = parts[..existing].iter().fold(self.real.clone(), |p, n| p.join(n));
            if std::fs::symlink_metadata(&above).is_ok() {
                break;
            }
            existing -= 1;
        }
        let above = parts[..existing].iter().fold(self.real.clone(), |p, n| p.join(n));
        let real_above = std::fs::canonicalize(&above).map_err(|e| format!("could not open {}: {e}", display(&parts[..existing])))?;
        let mut real_parts = self.inside(&real_above)?;
        let mut real = real_above;
        for n in &parts[existing..] {
            real = real.join(n);
            real_parts.push(n.clone());
        }
        Ok(Resolved { path: real, shown: display(&real_parts), is_root: real_parts.is_empty() })
    }

    /// The parts of an entry found while walking a folder, if it may be shown.
    pub fn shown_entry(&self, path: &Path) -> Option<String> {
        let parts = self.below(path)?;
        if parts.iter().any(|p| denied_name(p).is_some()) {
            return None;
        }
        Some(display(&parts))
    }
}

/// A path that passed the guard.
#[derive(Debug, Clone)]
pub struct Resolved {
    pub path: PathBuf,
    /// Relative to the root, with forward slashes.
    pub shown: String,
    pub is_root: bool,
}

impl Resolved {
    pub fn is_audit_log(&self) -> bool {
        self.shown.eq_ignore_ascii_case(AUDIT_LOG)
    }
}
