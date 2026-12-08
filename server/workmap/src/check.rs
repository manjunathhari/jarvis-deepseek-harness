//! The checker: run every night (and on demand). It never changes the map; it lists what is
//! wrong so Dan can tell the user, and so the map cannot quietly go stale.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::{
    AREA_MAX_LINES, Files, MAP_FILE, MAP_MAX_LINES, MAX_AREAS, MAX_FILE_BYTES, Map, NOT_HERE, SECTIONS, Target, area_path,
};

/// What the relay found in Dan's folder on the PC, for the dan: targets.
#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DanFacts {
    /// Every dan: path the relay asked about, as written (without "dan:"), and whether it is there.
    #[serde(default)]
    pub found: BTreeMap<String, bool>,
    /// The folders at the top of Dan's folder; each should be on the map (or under "Not here").
    #[serde(default)]
    pub top: Option<Vec<String>>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Error,
    Warning,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Issue {
    pub level: Level,
    pub file: String,
    pub line: usize,
    pub message: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// No errors (warnings are allowed).
    pub ok: bool,
    pub exists: bool,
    pub areas: usize,
    pub entries: usize,
    pub errors: usize,
    pub warnings: usize,
    /// dan: targets that could not be checked (the PC was not connected).
    pub unchecked: usize,
    pub issues: Vec<Issue>,
}

/// The dan: paths a check needs to know about, so the relay can ask the PC.
pub fn dan_paths(files: &Files) -> Vec<String> {
    let map = Map::read(files);
    let mut set = BTreeSet::new();
    for (_, e) in map.entries() {
        if let Target::Dan { path } = &e.target {
            set.insert(path.clone());
        }
    }
    set.into_iter().collect()
}

pub fn check(files: &Files, dan: Option<&DanFacts>) -> Report {
    let map = Map::read(files);
    let mut issues = Vec::new();
    let mut push = |level: Level, file: &str, line: usize, message: String| issues.push(Issue { level, file: file.to_string(), line, message });

    for (path, text) in files {
        if text.len() > MAX_FILE_BYTES {
            push(Level::Error, path, 0, format!("the file is over {} KB; split the area", MAX_FILE_BYTES / 1024));
        }
    }
    if !map.exists {
        push(Level::Error, MAP_FILE, 0, "there is no map yet".into());
    }
    if map.map.lines > MAP_MAX_LINES {
        push(Level::Warning, MAP_FILE, 0, format!("the map has {} lines; keep it under {MAP_MAX_LINES}", map.map.lines));
    }
    if map.map.areas.len() > MAX_AREAS {
        push(Level::Error, MAP_FILE, 0, format!("at most {MAX_AREAS} areas"));
    }
    for p in &map.map.problems {
        push(Level::Error, MAP_FILE, p.line, p.message.clone());
    }

    // Every area in MAP.md has a file, once; every area file is in MAP.md.
    let mut listed = BTreeSet::new();
    for a in &map.map.areas {
        if !listed.insert(a.slug.clone()) {
            push(Level::Error, MAP_FILE, a.line, format!("{} is listed twice", a.title));
        }
        if !map.areas.contains_key(&a.slug) {
            push(Level::Error, MAP_FILE, a.line, format!("{} points at {}, which does not exist", a.title, a.file));
        }
    }
    for slug in map.areas.keys() {
        if !listed.contains(slug) {
            push(Level::Warning, &area_path(slug), 0, "this area file is not on the map (add it to MAP.md or retire it)".into());
        }
    }

    // Each area: six sections in order, good lines, not too long.
    let mut homes: BTreeMap<String, Vec<(String, usize, String)>> = BTreeMap::new();
    let mut unchecked = 0;
    let mut named_dan: Vec<String> = Vec::new();
    for (slug, a) in &map.areas {
        let file = area_path(slug);
        if a.sections != SECTIONS {
            let missing: Vec<&str> = SECTIONS.iter().copied().filter(|s| !a.sections.iter().any(|h| h == s)).collect();
            let msg = if !missing.is_empty() {
                format!("missing section{} {}", if missing.len() > 1 { "s" } else { "" }, missing.join(", "))
            } else {
                format!("the sections must be in this order, once each: {}", SECTIONS.join(", "))
            };
            push(Level::Error, &file, 0, msg);
        }
        if a.lines > AREA_MAX_LINES {
            push(Level::Warning, &file, 0, format!("{} lines; keep an area under {AREA_MAX_LINES} (split it)", a.lines));
        }
        for p in &a.problems {
            push(Level::Error, &file, p.line, p.message.clone());
        }
        for e in &a.entries {
            match &e.target {
                Target::Area { slug: to } => {
                    if !map.areas.contains_key(to) {
                        push(Level::Error, &file, e.line, format!("{} points at area {to}, which does not exist", e.name));
                    }
                    continue;
                }
                Target::Dan { path } => {
                    named_dan.push(path.trim_end_matches('/').to_lowercase());
                    match dan.and_then(|d| d.found.get(path)) {
                        Some(true) => {}
                        Some(false) => push(Level::Error, &file, e.line, format!("{} points at dan:{path}, which is not in Dan's folder (moved?)", e.name)),
                        None => unchecked += 1,
                    }
                }
                _ => {}
            }
            if e.section != NOT_HERE {
                homes.entry(e.target.key()).or_default().push((file.clone(), e.line, e.name.clone()));
            }
        }
    }

    // One home per thing.
    for (key, places) in &homes {
        if places.len() > 1 {
            let (file, line, name) = &places[0];
            let others: Vec<String> = places[1..].iter().map(|(f, l, _)| format!("{f}:{l}")).collect();
            push(Level::Warning, file, *line, format!("{name} ({key}) is also listed at {}; give it one home", others.join(", ")));
        }
    }

    // Every top folder of Dan's folder is somewhere on the map.
    if let Some(top) = dan.and_then(|d| d.top.as_ref()) {
        for folder in top {
            let f = folder.trim_end_matches('/').to_lowercase();
            if f.starts_with('.') || f.is_empty() {
                continue;
            }
            let on_map = named_dan.iter().any(|p| *p == f || p.starts_with(&format!("{f}/")));
            if !on_map {
                push(Level::Warning, MAP_FILE, 0, format!("the folder {folder} in Dan's folder is on no area (add it, or list it under Not here)"));
            }
        }
    }

    issues.sort_by(|a, b| a.level.cmp(&b.level).then(a.file.cmp(&b.file)).then(a.line.cmp(&b.line)));
    let errors = issues.iter().filter(|i| i.level == Level::Error).count();
    Report {
        ok: errors == 0,
        exists: map.exists,
        areas: map.map.areas.len(),
        entries: map.areas.values().map(|a| a.entries.len()).sum(),
        errors,
        warnings: issues.len() - errors,
        unchecked,
        issues,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area(title: &str, body: &str) -> String {
        format!("# {title}\n\n## Projects\n{body}\n## State\n\n## Skills\n\n## Memory\n\n## Routines\n\n## Not here\n")
    }

    fn files(pairs: &[(&str, String)]) -> Files {
        pairs.iter().map(|(k, v)| (k.to_string(), v.clone())).collect()
    }

    #[test]
    fn a_good_map_passes() {
        let f = files(&[
            ("MAP.md", "# Work map\n\n- [Clinic](areas/clinic.md): registry and clinic\n".into()),
            ("areas/clinic.md", area("Clinic", "- [Registry](https://github.com/a/registry): the app\n- [Notes](dan:clinic/notes.md)")),
        ]);
        let mut d = DanFacts::default();
        d.found.insert("clinic/notes.md".into(), true);
        d.top = Some(vec!["clinic".into(), ".dan-bin".into()]);
        let r = check(&f, Some(&d));
        assert!(r.ok && r.issues.is_empty(), "{r:#?}");
        assert_eq!((r.areas, r.entries, r.unchecked), (1, 2, 0));
    }

    #[test]
    fn finds_what_is_wrong() {
        let f = files(&[
            ("MAP.md", "- [Clinic](areas/clinic.md)\n- [Gone](areas/gone.md)\n- [Bad](notes.md)\n".into()),
            ("areas/clinic.md", "# Clinic\n## State\n## Projects\n- [Moved](dan:old/plan.md)\n- [Twice](https://x.org/a)\n- broken line\n".into()),
            ("areas/stray.md", area("Stray", "- [Twice again](https://x.org/a/)\n- [Link](area:nowhere)")),
        ]);
        let mut d = DanFacts::default();
        d.found.insert("old/plan.md".into(), false);
        d.top = Some(vec!["old".into(), "music".into()]);
        let r = check(&f, Some(&d));
        assert!(!r.ok);
        let text: Vec<&str> = r.issues.iter().map(|i| i.message.as_str()).collect();
        let has = |s: &str| text.iter().any(|t| t.contains(s));
        assert!(has("areas/gone.md, which does not exist"), "{text:#?}");
        assert!(has("must point at an area file"));
        assert!(has("missing sections"));
        assert!(has("not in Dan's folder (moved?)"));
        assert!(has("a list line is"));
        assert!(has("area nowhere, which does not exist"));
        assert!(has("not on the map"));
        assert!(has("give it one home"));
        assert!(has("the folder music"));
        assert!(!has("the folder old"));
        assert_eq!(r.issues[0].level, Level::Error);
    }

    #[test]
    fn no_map_and_offline_pc() {
        let r = check(&Files::new(), None);
        assert!(!r.ok && r.issues[0].message.contains("no map yet"));
        let f = files(&[("MAP.md", "- [A](areas/a.md)\n".into()), ("areas/a.md", area("A", "- [N](dan:a/n.md)"))]);
        let r = check(&f, None);
        assert!(r.ok);
        assert_eq!(r.unchecked, 1);
        assert_eq!(dan_paths(&f), vec!["a/n.md".to_string()]);
    }

    #[test]
    fn not_here_is_not_a_second_home() {
        let f = files(&[
            ("MAP.md", "- [A](areas/a.md)\n- [B](areas/b.md)\n".into()),
            ("areas/a.md", area("A", "- [Site](https://x.org)")),
            ("areas/b.md", "# B\n## Projects\n## State\n## Skills\n## Memory\n## Routines\n## Not here\n- [Site](https://x.org): lives in A\n".into()),
        ]);
        assert!(check(&f, None).issues.is_empty());
    }
}
