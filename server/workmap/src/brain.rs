//! brain.json: the Work window's graph (docs/work-window.md). Every thing on the map is a
//! node, and so is every file the nightly walk found under a dan: folder on the map, so the
//! brain shows the whole of the user's work, not only the signposts. Links follow the map:
//! MAP.md -> area -> thing -> files under it, and area: targets across.
//!
//! Layers (the Rings view draws them as bands): core (MAP.md and the area hubs), skills,
//! memory (things and files, one wedge per area), routines, apps (web pages and artifacts).

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::text::clean_line;
use crate::{Map, NOT_HERE, Target};

pub const MAX_NODES: usize = 3000;
/// Files the walk may add under one thing, and in all.
pub const MAX_FILES_PER_THING: usize = 400;
pub const MAX_FILES: usize = 2500;

/// One file or folder the PC listed under a dan: target (paths relative to Dan's folder).
#[derive(Deserialize, Clone, Debug)]
pub struct Walked {
    pub path: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub modified: Option<i64>,
}

/// A routine the server runs (the harness scheduler), shown on the routines ring.
#[derive(Deserialize, Clone, Debug)]
pub struct RoutineIn {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub last: Option<i64>,
}

#[derive(Deserialize, Default, Debug)]
pub struct BrainInput {
    /// What the PC listed, by the dan: path asked about (as written, without "dan:").
    #[serde(default)]
    pub walk: BTreeMap<String, Vec<Walked>>,
    #[serde(default)]
    pub routines: Vec<RoutineIn>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Node {
    pub id: String,
    /// root, area, file, skill, routine, app
    pub kind: &'static str,
    pub label: String,
    /// The area's slug ("" for the server's own routines and the root).
    pub area: String,
    /// core, skills, memory, routines, apps
    pub layer: &'static str,
    /// Where it points (dan:..., https://..., area:...), or "" for hubs.
    pub path: String,
    pub note: String,
    /// Last change, unix seconds (0 when not known).
    pub changed: i64,
    /// How many links touch it (the dot's size).
    pub links: u32,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Link {
    pub s: u32,
    pub t: u32,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct AreaInfo {
    pub slug: String,
    pub title: String,
    /// Nodes in the area (its hub not counted).
    pub count: u32,
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct Brain {
    pub nodes: Vec<Node>,
    /// Links by node index (smaller than ids on the wire: a full brain has thousands).
    pub links: Vec<Link>,
    pub areas: Vec<AreaInfo>,
    /// Files the walk found but the caps left out.
    pub dropped: u32,
}

fn file_name(path: &str) -> String {
    clean_line(path.trim_end_matches('/').rsplit('/').next().unwrap_or(path), 80)
}

/// A walked path that is really under the folder asked about (the PC answers with paths
/// relative to Dan's folder; anything else is ignored).
fn under(folder: &str, path: &str) -> bool {
    let f = folder.trim_end_matches('/').to_lowercase();
    let p = path.trim_end_matches('/').to_lowercase();
    p == f || p.starts_with(&format!("{f}/"))
}

pub fn build(map: &Map, input: &BrainInput) -> Brain {
    let mut b = Brain::default();
    let mut index: HashMap<String, u32> = HashMap::new();
    let mut add = |b: &mut Brain, n: Node| -> Option<u32> {
        if b.nodes.len() >= MAX_NODES || index.contains_key(&n.id) {
            return index.get(&n.id).copied();
        }
        let i = b.nodes.len() as u32;
        index.insert(n.id.clone(), i);
        b.nodes.push(n);
        Some(i)
    };
    let root = add(&mut b, Node { id: "root".into(), kind: "root", label: crate::MAP_FILE.into(), area: String::new(), layer: "core", path: String::new(), note: String::new(), changed: 0, links: 0 }).unwrap_or(0);

    let mut hubs: HashMap<String, u32> = HashMap::new();
    for a in &map.map.areas {
        if let Some(i) = add(&mut b, Node { id: format!("area:{}", a.slug), kind: "area", label: a.title.clone(), area: a.slug.clone(), layer: "core", path: a.file.clone(), note: a.note.clone(), changed: 0, links: 0 }) {
            hubs.insert(a.slug.clone(), i);
            b.links.push(Link { s: root, t: i });
        }
    }

    let mut files_total = 0usize;
    let mut seen_files: HashSet<String> = HashSet::new();
    let mut cross: Vec<(u32, String)> = Vec::new();
    for a in &map.map.areas {
        let Some(file) = map.areas.get(&a.slug) else { continue };
        let hub = hubs[&a.slug];
        for e in file.entries.iter().filter(|e| e.section != NOT_HERE) {
            let (kind, layer) = match (e.section.as_str(), &e.target) {
                ("Skills", _) => ("skill", "skills"),
                ("Routines", _) => ("routine", "routines"),
                (_, Target::Web { .. } | Target::Artifact { .. }) => ("app", "apps"),
                _ => ("file", "memory"),
            };
            let Some(i) = add(&mut b, Node {
                id: format!("{}:{}", a.slug, e.line), kind, label: e.name.clone(), area: a.slug.clone(), layer,
                path: e.target.text(), note: e.note.clone(), changed: 0, links: 0,
            }) else { continue };
            b.links.push(Link { s: hub, t: i });
            if let Target::Area { slug } = &e.target {
                cross.push((i, slug.clone()));
            }
            // Every file the walk found under this thing's folder.
            if let Target::Dan { path } = &e.target {
                let Some(list) = input.walk.get(path) else { continue };
                let mut here = 0usize;
                for w in list {
                    if w.kind == "folder" || !under(path, &w.path) || w.path.eq_ignore_ascii_case(path) {
                        continue;
                    }
                    let key = w.path.to_lowercase();
                    if seen_files.contains(&key) {
                        continue;
                    }
                    if here >= MAX_FILES_PER_THING || files_total >= MAX_FILES {
                        b.dropped += 1;
                        continue;
                    }
                    seen_files.insert(key);
                    if let Some(f) = add(&mut b, Node {
                        id: format!("f:{}", w.path), kind: "file", label: file_name(&w.path), area: a.slug.clone(), layer: "memory",
                        path: format!("dan:{}", w.path), note: String::new(), changed: w.modified.unwrap_or(0), links: 0,
                    }) {
                        b.links.push(Link { s: i, t: f });
                        here += 1;
                        files_total += 1;
                    } else {
                        b.dropped += 1;
                    }
                }
            }
        }
    }
    for (from, slug) in cross {
        if let Some(&hub) = hubs.get(&slug) {
            b.links.push(Link { s: from, t: hub });
        }
    }
    for r in &input.routines {
        if let Some(i) = add(&mut b, Node {
            id: format!("routine:{}", clean_line(&r.id, 60)), kind: "routine", label: clean_line(&r.name, 60), area: String::new(), layer: "routines",
            path: String::new(), note: clean_line(&r.note, 160), changed: r.last.unwrap_or(0), links: 0,
        }) {
            b.links.push(Link { s: root, t: i });
        }
    }

    for l in &b.links {
        b.nodes[l.s as usize].links += 1;
        b.nodes[l.t as usize].links += 1;
    }
    b.areas = map
        .map
        .areas
        .iter()
        .map(|a| AreaInfo { slug: a.slug.clone(), title: a.title.clone(), count: b.nodes.iter().filter(|n| n.area == a.slug && n.kind != "area").count() as u32 })
        .collect();
    b
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Files;

    fn map() -> Map {
        let mut f = Files::new();
        f.insert("MAP.md".into(), "- [Clinic](areas/clinic.md)\n- [Writing](areas/writing.md)\n".into());
        f.insert(
            "areas/clinic.md".into(),
            "# Clinic\n## Projects\n- [Audit](dan:clinic/audit)\n- [Registry](https://github.com/a/r)\n## State\n## Skills\n- [Stats](dan:skills/stats.md)\n## Memory\n## Routines\n- [Bills](dan:clinic/bills.md)\n## Not here\n- [Old](dan:old)\n".into(),
        );
        f.insert("areas/writing.md".into(), "# Writing\n## Projects\n- [See clinic](area:clinic)\n## State\n## Skills\n## Memory\n## Routines\n## Not here\n".into());
        Map::read(&f)
    }

    #[test]
    fn builds_layers_files_and_links() {
        let input: BrainInput = serde_json::from_str(
            r#"{"walk":{"clinic/audit":[{"path":"clinic/audit/a.md","kind":"file","modified":5},{"path":"clinic/audit/sub","kind":"folder"},{"path":"clinic/audit/sub/b.csv","kind":"file"},{"path":"elsewhere/x.md","kind":"file"}]},
                "routines":[{"id":"morning-review","name":"morning-review","note":"07:30","last":9}]}"#,
        )
        .unwrap();
        let b = build(&map(), &input);
        let by = |id: &str| b.nodes.iter().find(|n| n.id == id).unwrap();
        assert_eq!(by("root").layer, "core");
        assert_eq!(by("area:clinic").kind, "area");
        assert_eq!(by("clinic:4").kind, "app");
        assert_eq!(by("clinic:7").layer, "skills");
        assert_eq!(by("clinic:10").kind, "routine");
        assert_eq!(by("f:clinic/audit/a.md").changed, 5);
        assert_eq!(by("f:clinic/audit/sub/b.csv").label, "b.csv");
        assert!(!b.nodes.iter().any(|n| n.id.contains("elsewhere") || n.id.contains("old")), "outside paths and Not here are left out");
        assert_eq!(by("routine:morning-review").layer, "routines");
        // root-area x2, area-thing x5, thing-file x2, writing -> clinic, root-routine
        assert_eq!(b.links.len(), 2 + 5 + 2 + 1 + 1);
        assert_eq!(by("area:clinic").links, 1 + 4 + 1);
        assert_eq!(b.areas[0].count, 6);
        assert_eq!(b.areas[1].count, 1);
    }

    #[test]
    fn caps_hold() {
        let files: Vec<String> = (0..MAX_FILES_PER_THING + 50).map(|i| format!(r#"{{"path":"clinic/audit/{i}.md","kind":"file"}}"#)).collect();
        let input: BrainInput = serde_json::from_str(&format!(r#"{{"walk":{{"clinic/audit":[{}]}}}}"#, files.join(","))).unwrap();
        let b = build(&map(), &input);
        assert_eq!(b.nodes.iter().filter(|n| n.id.starts_with("f:")).count(), MAX_FILES_PER_THING);
        assert_eq!(b.dropped, 50);
    }
}
