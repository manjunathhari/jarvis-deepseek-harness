//! The map as a graph (brain.json for the Work board's graph tile later), and as short text.

use serde::Serialize;

use crate::{Map, NOT_HERE, Target};

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Node {
    pub id: String,
    /// root, area, project, note, skill, memory, routine, retired
    pub kind: &'static str,
    pub label: String,
    pub area: String,
    pub target: String,
    pub note: String,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Link {
    pub s: String,
    pub t: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub links: Vec<Link>,
}

fn kind_of(section: &str) -> &'static str {
    match section {
        "Projects" => "project",
        "State" => "note",
        "Skills" => "skill",
        "Memory" => "memory",
        "Routines" => "routine",
        _ => "retired",
    }
}

pub fn graph(map: &Map) -> Graph {
    let mut g = Graph::default();
    g.nodes.push(Node { id: "root".into(), kind: "root", label: "Work map".into(), area: String::new(), target: crate::MAP_FILE.into(), note: String::new() });
    for a in &map.map.areas {
        let id = format!("area:{}", a.slug);
        g.nodes.push(Node { id: id.clone(), kind: "area", label: a.title.clone(), area: a.slug.clone(), target: a.file.clone(), note: a.note.clone() });
        g.links.push(Link { s: "root".into(), t: id });
    }
    for (slug, e) in map.entries() {
        let id = format!("{slug}:{}", e.line);
        let target = e.target.text();
        g.nodes.push(Node { id: id.clone(), kind: kind_of(&e.section), label: e.name.clone(), area: slug.to_string(), target, note: e.note.clone() });
        g.links.push(Link { s: format!("area:{slug}"), t: id.clone() });
        if let Target::Area { slug: to } = &e.target {
            g.links.push(Link { s: id, t: format!("area:{to}") });
        }
    }
    // Only links whose ends exist (an area file not on the map has no node).
    let ids: std::collections::HashSet<String> = g.nodes.iter().map(|n| n.id.clone()).collect();
    g.links.retain(|l| ids.contains(&l.s) && ids.contains(&l.t));
    g
}

/// The map, or one area, as short text for Dan to read.
pub fn outline(map: &Map, area: Option<&str>) -> Result<String, String> {
    if !map.exists {
        return Ok("There is no work map yet.".into());
    }
    match area {
        None => {
            let mut s = format!("Work map: {} areas.\n", map.map.areas.len());
            for a in &map.map.areas {
                let n = map.areas.get(&a.slug).map_or(0, |f| f.entries.iter().filter(|e| e.section != NOT_HERE).count());
                s.push_str(&format!("- {} ({}): {} thing{}{}\n", a.title, a.slug, n, if n == 1 { "" } else { "s" }, if a.note.is_empty() { String::new() } else { format!(". {}", a.note) }));
            }
            Ok(s.trim_end().to_string())
        }
        Some(name) => {
            let slug = map.find_area(name)?;
            let f = map.areas.get(&slug).ok_or_else(|| format!("{slug} has no area file"))?;
            let mut s = format!("{} ({}):", map.title_of(&slug), crate::area_path(&slug));
            for sec in crate::SECTIONS {
                let es: Vec<_> = f.entries.iter().filter(|e| e.section == sec).collect();
                if es.is_empty() {
                    continue;
                }
                s.push_str(&format!("\n{sec}:"));
                for e in es {
                    s.push_str(&format!("\n- {}: {}{}", e.name, e.target.text(), if e.note.is_empty() { String::new() } else { format!(" ({})", e.note) }));
                }
            }
            if f.entries.is_empty() {
                s.push_str(" nothing listed yet.");
            }
            Ok(s)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Files;

    #[test]
    fn graph_and_outline() {
        let mut f = Files::new();
        f.insert("MAP.md".into(), "- [A](areas/a.md): first\n- [B](areas/b.md)\n".into());
        f.insert("areas/a.md".into(), "# A\n## Projects\n- [P](dan:a/p.md): main\n- [To B](area:b)\n## State\n## Skills\n## Memory\n## Routines\n## Not here\n".into());
        f.insert("areas/b.md".into(), "# B\n## Projects\n## State\n## Skills\n## Memory\n## Routines\n## Not here\n".into());
        let m = Map::read(&f);
        let g = graph(&m);
        assert_eq!(g.nodes.len(), 5);
        assert!(g.links.iter().any(|l| l.t == "area:b" && l.s.starts_with("a:")));
        let o = outline(&m, None).unwrap();
        assert!(o.contains("- A (a): 2 things. first"), "{o}");
        let o = outline(&m, Some("a")).unwrap();
        assert!(o.contains("Projects:\n- P: dan:a/p.md (main)"), "{o}");
        assert!(outline(&Map::default(), None).unwrap().contains("no work map"));
    }
}
