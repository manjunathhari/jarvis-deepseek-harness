//! Dan's work map (docs/work-map.md).
//!
//! The map holds no facts. `MAP.md` lists the areas of the user's work, one line each,
//! pointing at an area file. Each area file (`areas/<slug>.md`) lists, under six fixed
//! sections, where things live: one line per thing, `- [name](target): note`. So any
//! document is two hops from the top.
//!
//! This crate is pure: it gets the map's files as text (and, for the checker, what the
//! relay found on the PC) and answers with JSON. It never touches the disk or the network,
//! so the same code can later run as WebAssembly.

pub mod brain;
pub mod check;
pub mod edit;
pub mod find;
pub mod graph;
pub mod layout;
pub mod text;

use std::collections::BTreeMap;

use serde::Serialize;

pub use text::clean_line;

pub const MAP_FILE: &str = "MAP.md";
pub const AREA_DIR: &str = "areas";
/// The sections of an area file, in this order.
pub const SECTIONS: [&str; 6] = ["Projects", "State", "Skills", "Memory", "Routines", "Not here"];
/// The section for things that belong to this area's past, or deliberately live elsewhere.
pub const NOT_HERE: &str = "Not here";
pub const MAP_MAX_LINES: usize = 60;
pub const AREA_MAX_LINES: usize = 80;
pub const MAX_AREAS: usize = 40;
pub const MAX_FILE_BYTES: usize = 64 * 1024;
pub const MAX_NAME: usize = 80;
pub const MAX_NOTE: usize = 160;

/// The map's files, by path relative to the map folder ("MAP.md", "areas/clinic.md").
pub type Files = BTreeMap<String, String>;

/// Where an entry points.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    /// A file or folder in Dan's folder on the PC (and the phone), relative to its root.
    Dan { path: String },
    /// A web address (a repository, a document, a site).
    Web { url: String },
    /// Another area of the map.
    Area { slug: String },
    /// Words to recall from Dan's long-term memory (MemPalace).
    Memory { query: String },
    /// One of Dan's artifacts, by id.
    Artifact { id: String },
}

impl Target {
    /// The text form, as written in the file ("dan:notes/a.md").
    pub fn text(&self) -> String {
        match self {
            Target::Dan { path } => format!("dan:{path}"),
            Target::Web { url } => url.clone(),
            Target::Area { slug } => format!("area:{slug}"),
            Target::Memory { query } => format!("memory:{query}"),
            Target::Artifact { id } => format!("artifact:{id}"),
        }
    }

    /// The same target, written in different ways, compares equal by this key.
    pub fn key(&self) -> String {
        match self {
            Target::Dan { path } => format!("dan:{}", path.trim_end_matches('/').to_lowercase()),
            Target::Web { url } => url.trim_end_matches('/').to_lowercase(),
            Target::Area { slug } => format!("area:{slug}"),
            Target::Memory { query } => format!("memory:{}", query.to_lowercase()),
            Target::Artifact { id } => format!("artifact:{id}"),
        }
    }
}

/// A slug: lowercase letters, digits and dashes, 1 to 40 characters, no dash at either end.
pub fn valid_slug(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 40
        && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !s.starts_with('-')
        && !s.ends_with('-')
}

/// A slug made from an area's title ("Clinic & Registry" -> "clinic-registry").
pub fn slugify(title: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in title.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_alphanumeric() {
            if dash && !out.is_empty() {
                out.push('-');
            }
            out.push(c);
            dash = false;
        } else {
            dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    out.trim_end_matches('-').to_string()
}

/// Reads a target as written. Paths in Dan's folder use `/`, are relative, and never climb.
pub fn parse_target(raw: &str) -> Result<Target, String> {
    let s = raw.trim();
    if s.chars().any(char::is_control) {
        return Err("a target has no control characters".into());
    }
    if let Some(path) = s.strip_prefix("dan:") {
        let path = path.trim();
        if path.is_empty() {
            return Err("dan: needs a path in Dan's folder".into());
        }
        if path.len() > 300 {
            return Err("that path is too long".into());
        }
        if path.contains('\\') {
            return Err("write paths in Dan's folder with / (notes/plan.md)".into());
        }
        if path.starts_with('/') || path.contains(':') || path.starts_with('~') || path.contains('%') {
            return Err("a dan: path is relative to Dan's folder (no drive, no leading /)".into());
        }
        if path.split('/').any(|p| p == ".." || p == ".") {
            return Err("a dan: path cannot use . or ..".into());
        }
        if path.contains("//") {
            return Err("a dan: path has an empty part".into());
        }
        return Ok(Target::Dan { path: path.to_string() });
    }
    if s.starts_with("https://") || s.starts_with("http://") {
        let rest = s.split_once("://").map(|x| x.1).unwrap_or("");
        let host = rest.split(['/', '?', '#']).next().unwrap_or("");
        if host.is_empty() || host.contains('@') {
            return Err("a web address needs a host (and no user name)".into());
        }
        if s.len() > 500 || s.contains(char::is_whitespace) || s.contains(['<', '>', '"']) {
            return Err("that web address is not usable".into());
        }
        return Ok(Target::Web { url: s.to_string() });
    }
    if let Some(slug) = s.strip_prefix("area:") {
        return if valid_slug(slug) { Ok(Target::Area { slug: slug.to_string() }) } else { Err("area: needs an area's short name".into()) };
    }
    if let Some(q) = s.strip_prefix("memory:") {
        let q = clean_line(q, 120);
        return if q.is_empty() { Err("memory: needs words to recall".into()) } else { Ok(Target::Memory { query: q }) };
    }
    if let Some(id) = s.strip_prefix("artifact:") {
        let ok = !id.is_empty() && id.len() <= 80 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
        return if ok { Ok(Target::Artifact { id: id.to_string() }) } else { Err("artifact: needs an artifact id".into()) };
    }
    Err("a target starts with dan:, https://, area:, memory: or artifact:".into())
}

/// One list line, split up: `- [name](target): note`. The target may be in angle brackets
/// when it has spaces or brackets (`[Plan](<dan:My Notes/plan (v2).md>)`).
pub fn parse_link(line: &str) -> Result<(String, String, String), String> {
    let s = line.trim_start().strip_prefix("- ").ok_or("a list line starts with \"- \"")?;
    let s = s.strip_prefix('[').ok_or("a list line is - [name](target): note")?;
    let close = s.find("](").ok_or("a list line is - [name](target): note")?;
    let name = &s[..close];
    if name.contains('[') || name.contains(']') {
        return Err("a name has no square brackets".into());
    }
    let rest = &s[close + 2..];
    let (target, after) = if let Some(r) = rest.strip_prefix('<') {
        let end = r.find(">)").ok_or("a target in <...> must end with >)")?;
        (&r[..end], &r[end + 2..])
    } else {
        let end = rest.find(')').ok_or("a list line is - [name](target): note")?;
        (&rest[..end], &rest[end + 1..])
    };
    let after = after.trim();
    let note = if after.is_empty() {
        ""
    } else if let Some(n) = after.strip_prefix(':') {
        n.trim()
    } else {
        return Err("after the link comes \": note\" or nothing".into());
    };
    let name = clean_line(name, MAX_NAME);
    if name.is_empty() {
        return Err("a list line needs a name".into());
    }
    Ok((name, target.trim().to_string(), clean_line(note, MAX_NOTE)))
}

/// Writes one list line.
pub fn link_line(name: &str, target: &str, note: &str) -> String {
    let t = if target.contains(char::is_whitespace) || target.contains(['(', ')']) { format!("<{target}>") } else { target.to_string() };
    if note.is_empty() { format!("- [{name}]({t})") } else { format!("- [{name}]({t}): {note}") }
}

/// A line of MAP.md: one area.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct AreaLine {
    pub title: String,
    pub slug: String,
    pub file: String,
    pub note: String,
    pub line: usize,
}

/// A line of an area file: one thing and where it lives.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Entry {
    pub name: String,
    pub target: Target,
    pub note: String,
    pub section: String,
    pub line: usize,
}

/// A problem found while reading, with its line (1-based; 0 for the whole file).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct LineProblem {
    pub line: usize,
    pub message: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct MapFile {
    pub areas: Vec<AreaLine>,
    pub problems: Vec<LineProblem>,
    pub lines: usize,
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct AreaFile {
    pub slug: String,
    pub file: String,
    pub title: String,
    /// The section headings in the order the file has them.
    pub sections: Vec<String>,
    pub entries: Vec<Entry>,
    pub problems: Vec<LineProblem>,
    pub lines: usize,
}

/// The slug of an area file path ("areas/clinic.md" -> "clinic").
pub fn area_slug(path: &str) -> Option<&str> {
    let slug = path.strip_prefix("areas/")?.strip_suffix(".md")?;
    valid_slug(slug).then_some(slug)
}

pub fn area_path(slug: &str) -> String {
    format!("{AREA_DIR}/{slug}.md")
}

/// Reads MAP.md.
pub fn parse_map(text: &str) -> MapFile {
    let mut out = MapFile { lines: text.lines().count(), ..Default::default() };
    for (i, raw) in text.lines().enumerate() {
        let line = i + 1;
        if !raw.trim_start().starts_with("- ") {
            continue;
        }
        match parse_link(raw) {
            Err(e) => out.problems.push(LineProblem { line, message: e }),
            Ok((title, target, note)) => match area_slug(&target) {
                None => out.problems.push(LineProblem { line, message: format!("\"{title}\" must point at an area file, areas/<short-name>.md") }),
                Some(slug) => out.areas.push(AreaLine { title, slug: slug.to_string(), file: target.clone(), note, line }),
            },
        }
    }
    out
}

/// Reads one area file.
pub fn parse_area(slug: &str, text: &str) -> AreaFile {
    let mut out = AreaFile { slug: slug.to_string(), file: area_path(slug), lines: text.lines().count(), ..Default::default() };
    let mut section: Option<String> = None;
    for (i, raw) in text.lines().enumerate() {
        let line = i + 1;
        let t = raw.trim();
        if let Some(h) = t.strip_prefix("# ") {
            if out.title.is_empty() {
                out.title = clean_line(h, MAX_NAME);
            }
            continue;
        }
        if let Some(h) = t.strip_prefix("## ") {
            let h = h.trim();
            match SECTIONS.iter().find(|s| s.eq_ignore_ascii_case(h)) {
                Some(s) => {
                    out.sections.push((*s).to_string());
                    section = Some((*s).to_string());
                }
                None => {
                    out.problems.push(LineProblem { line, message: format!("\"{h}\" is not one of the sections ({})", SECTIONS.join(", ")) });
                    section = None;
                }
            }
            continue;
        }
        if !t.starts_with("- ") {
            continue;
        }
        let Some(sec) = section.clone() else {
            out.problems.push(LineProblem { line, message: "a list line must sit under one of the sections".into() });
            continue;
        };
        match parse_link(raw).and_then(|(name, target, note)| parse_target(&target).map(|t| (name, t, note))) {
            Ok((name, target, note)) => out.entries.push(Entry { name, target, note, section: sec, line }),
            Err(e) => out.problems.push(LineProblem { line, message: e }),
        }
    }
    if out.title.is_empty() {
        out.title = slug.to_string();
    }
    out
}

/// The whole map, read.
#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct Map {
    pub exists: bool,
    pub map: MapFile,
    /// Area files by slug (every areas/*.md, listed in MAP.md or not).
    pub areas: BTreeMap<String, AreaFile>,
}

impl Map {
    pub fn read(files: &Files) -> Map {
        let mut m = Map { exists: files.contains_key(MAP_FILE), ..Default::default() };
        if let Some(t) = files.get(MAP_FILE) {
            m.map = parse_map(t);
        }
        for (path, text) in files {
            if let Some(slug) = area_slug(path) {
                m.areas.insert(slug.to_string(), parse_area(slug, text));
            }
        }
        m
    }

    /// The area's title as MAP.md names it, else its file's heading.
    pub fn title_of(&self, slug: &str) -> String {
        self.map
            .areas
            .iter()
            .find(|a| a.slug == slug)
            .map(|a| a.title.clone())
            .or_else(|| self.areas.get(slug).map(|a| a.title.clone()))
            .unwrap_or_else(|| slug.to_string())
    }

    /// Finds an area by slug, or by title (case and spaces ignored), or by a unique part of either.
    pub fn find_area(&self, name: &str) -> Result<String, String> {
        let q = text::squash(name);
        if q.is_empty() {
            return Err("which area?".into());
        }
        let mut slugs: Vec<String> = self.areas.keys().cloned().collect();
        for a in &self.map.areas {
            if !slugs.contains(&a.slug) {
                slugs.push(a.slug.clone());
            }
        }
        if let Some(s) = slugs.iter().find(|s| text::squash(s) == q || text::squash(&self.title_of(s)) == q) {
            return Ok(s.clone());
        }
        let hits: Vec<&String> = slugs.iter().filter(|s| text::squash(s).contains(&q) || text::squash(&self.title_of(s)).contains(&q)).collect();
        match hits.len() {
            1 => Ok(hits[0].clone()),
            0 => Err(format!("there is no area called \"{}\" (areas: {})", clean_line(name, 60), self.area_names())),
            _ => Err(format!("\"{}\" could be {}", clean_line(name, 60), hits.iter().map(|s| self.title_of(s)).collect::<Vec<_>>().join(" or "))),
        }
    }

    pub fn area_names(&self) -> String {
        if self.map.areas.is_empty() {
            return "none yet".into();
        }
        self.map.areas.iter().map(|a| a.title.clone()).collect::<Vec<_>>().join(", ")
    }

    /// Every entry, with the slug of its area.
    pub fn entries(&self) -> impl Iterator<Item = (&str, &Entry)> {
        self.areas.iter().flat_map(|(slug, a)| a.entries.iter().map(move |e| (slug.as_str(), e)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links() {
        assert_eq!(parse_link("- [Plan](dan:work/plan.md): this week").unwrap(), ("Plan".into(), "dan:work/plan.md".into(), "this week".into()));
        assert_eq!(parse_link("- [Plan](<dan:My Notes/plan (v2).md>)").unwrap().1, "dan:My Notes/plan (v2).md");
        assert!(parse_link("- Plan: dan:x").is_err());
        assert!(parse_link("- [Plan](dan:x) trailing").is_err());
        assert_eq!(link_line("Plan", "dan:My Notes/a.md", ""), "- [Plan](<dan:My Notes/a.md>)");
        let l = link_line("Plan", "dan:My Notes/plan (v2).md", "n");
        assert_eq!(parse_link(&l).unwrap().1, "dan:My Notes/plan (v2).md");
    }

    #[test]
    fn targets() {
        assert_eq!(parse_target("dan:work/a.md").unwrap(), Target::Dan { path: "work/a.md".into() });
        for bad in ["dan:../x", "dan:/etc/passwd", "dan:C:/x", "dan:a\\b", "dan:", "dan:a//b", "ftp://x", "https://", "https://u@h/", "area:Bad Slug", "memory:", "artifact:a b", "javascript:alert(1)"] {
            assert!(parse_target(bad).is_err(), "{bad}");
        }
        assert_eq!(parse_target("https://github.com/a/b").unwrap().key(), "https://github.com/a/b");
        assert_eq!(parse_target("dan:Work/").unwrap().key(), parse_target("dan:work").unwrap().key());
    }

    #[test]
    fn slugs() {
        assert_eq!(slugify("Clinic & Registry"), "clinic-registry");
        assert_eq!(slugify("  Dan (Jarvis) "), "dan-jarvis");
        assert!(valid_slug("a-1") && !valid_slug("-a") && !valid_slug("A") && !valid_slug(""));
        assert_eq!(area_slug("areas/clinic.md"), Some("clinic"));
        assert_eq!(area_slug("areas/../x.md"), None);
    }

    #[test]
    fn reads_an_area() {
        let a = parse_area("clinic", "# Clinic\n\n## Projects\n- [Registry](https://github.com/a/registry): the app\n## State\nfree text\n## Bogus\n- [x](dan:x)\n");
        assert_eq!(a.title, "Clinic");
        assert_eq!(a.entries.len(), 1);
        assert_eq!(a.entries[0].section, "Projects");
        assert_eq!(a.problems.len(), 2);
    }
}
