//! Find: answer "where is X?" from the map alone, in two hops (map -> area -> thing).
//! Plain word matching, no model and no index: the map is small, so this takes microseconds.

use serde::Serialize;

use crate::Map;
use crate::text::{squash, words};

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    /// "entry" (a thing in an area) or "area" (a whole area).
    pub kind: &'static str,
    pub area: String,
    pub area_title: String,
    pub section: String,
    pub name: String,
    pub target: String,
    pub target_kind: String,
    pub note: String,
    pub file: String,
    pub line: usize,
    pub score: u32,
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub exists: bool,
    pub hits: Vec<Hit>,
    /// How many query words there were (after little words are dropped).
    pub words: usize,
}

fn score_words(query: &[String], text: &str, exact: u32, prefix: u32) -> (u32, Vec<bool>) {
    let ws = words(text);
    let mut score = 0;
    let mut matched = vec![false; query.len()];
    for (i, q) in query.iter().enumerate() {
        if ws.iter().any(|w| w == q) {
            score += exact;
            matched[i] = true;
        } else if q.chars().count() >= 3 && ws.iter().any(|w| w.starts_with(q.as_str()) || (w.chars().count() >= 4 && q.starts_with(w.as_str()))) {
            score += prefix;
            matched[i] = true;
        }
    }
    (score, matched)
}

pub fn find(map: &Map, query: &str, limit: usize) -> Found {
    let q = words(query);
    let mut out = Found { exists: map.exists, words: q.len(), ..Default::default() };
    if q.is_empty() {
        return out;
    }
    let whole = squash(query);
    let mut hits = Vec::new();
    for a in &map.map.areas {
        let (s, m) = score_words(&q, &format!("{} {}", a.title, a.note), 3, 2);
        if s > 0 && m.iter().filter(|x| **x).count() * 2 >= q.len() {
            hits.push(Hit {
                kind: "area", area: a.slug.clone(), area_title: a.title.clone(), section: String::new(), name: a.title.clone(), target: a.file.clone(),
                target_kind: "area".into(), note: a.note.clone(), file: crate::MAP_FILE.into(), line: a.line, score: s,
            });
        }
    }
    for (slug, e) in map.entries() {
        let area_title = map.title_of(slug);
        let target = e.target.text();
        let parts: [(&str, u32, u32); 5] = [(&e.name, 5, 3), (&e.note, 3, 2), (&target, 2, 1), (&e.section, 1, 1), (&area_title, 1, 1)];
        let mut score = 0;
        let mut matched = vec![false; q.len()];
        for (text, exact, prefix) in parts {
            let (s, m) = score_words(&q, text, exact, prefix);
            score += s;
            for (i, hit) in m.into_iter().enumerate() {
                matched[i] |= hit;
            }
        }
        if whole.len() >= 4 && squash(&e.name).contains(&whole) {
            score += 4;
        }
        let n = matched.iter().filter(|x| **x).count();
        // Half the words (rounded up) must land somewhere: a spoken question has extra words.
        let need = q.len().div_ceil(2);
        if score == 0 || n < need {
            continue;
        }
        let kind = match &e.target {
            crate::Target::Dan { .. } => "dan",
            crate::Target::Web { .. } => "web",
            crate::Target::Area { .. } => "area",
            crate::Target::Memory { .. } => "memory",
            crate::Target::Artifact { .. } => "artifact",
        };
        // Things kept under "Not here" are found, but after the live ones.
        if e.section == crate::NOT_HERE {
            score = score.div_ceil(2);
        }
        hits.push(Hit {
            kind: "entry", area: slug.to_string(), area_title, section: e.section.clone(), name: e.name.clone(), target, target_kind: kind.into(),
            note: e.note.clone(), file: crate::area_path(slug), line: e.line, score,
        });
    }
    hits.sort_by(|a, b| b.score.cmp(&a.score).then(a.file.cmp(&b.file)).then(a.line.cmp(&b.line)));
    hits.truncate(limit.clamp(1, 20));
    out.hits = hits;
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Files;

    fn map() -> Map {
        let mut f = Files::new();
        f.insert("MAP.md".into(), "- [Clinic](areas/clinic.md): surgical registry and clinic admin\n- [Writing](areas/writing.md): posts and talks\n".into());
        f.insert(
            "areas/clinic.md".into(),
            "# Clinic\n## Projects\n- [Registry app](https://github.com/a/registry): the surgical registry\n## State\n## Skills\n## Memory\n## Routines\n## Not here\n- [Old forms](dan:clinic/old-forms): paper forms, archived\n".into(),
        );
        f.insert(
            "areas/writing.md".into(),
            "# Writing\n## Projects\n- [LinkedIn rules](dan:writing/linkedin-banned-words.md): words I never use in LinkedIn posts\n## State\n## Skills\n## Memory\n## Routines\n## Not here\n".into(),
        );
        Map::read(&f)
    }

    #[test]
    fn finds_in_two_hops() {
        let m = map();
        let r = find(&m, "Which words am I never allowed to use in a LinkedIn post?", 5);
        assert_eq!(r.hits[0].name, "LinkedIn rules");
        assert_eq!(r.hits[0].target, "dan:writing/linkedin-banned-words.md");
        assert_eq!(r.hits[0].area_title, "Writing");
        let r = find(&m, "registry", 5);
        assert_eq!(r.hits[0].name, "Registry app");
        assert!(r.hits.iter().any(|h| h.kind == "area" && h.area == "clinic"));
    }

    #[test]
    fn not_here_comes_after_and_misses_are_empty() {
        let m = map();
        assert!(find(&m, "quantum gravity", 5).hits.is_empty());
        assert!(find(&m, "the", 5).hits.is_empty());
        let r = find(&m, "forms", 5);
        assert_eq!(r.hits[0].section, "Not here");
    }
}
