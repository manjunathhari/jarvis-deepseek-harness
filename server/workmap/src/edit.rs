//! Changes to the map, worked out here and written by the relay. Each change touches as few
//! lines as it can and keeps everything else in the files as the user wrote it.
//! Nothing is deleted: a thing that is finished is retired to its area's "Not here".

use serde::{Deserialize, Serialize};

use crate::text::squash;
use crate::{
    AREA_MAX_LINES, Files, MAP_FILE, MAX_AREAS, MAX_NAME, MAX_NOTE, Map, NOT_HERE, SECTIONS, Target, area_path, clean_line, link_line, parse_link,
    parse_target, slugify,
};

#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    AddArea { title: String, #[serde(default)] note: String },
    UpdateArea { area: String, #[serde(default)] title: Option<String>, #[serde(default)] note: Option<String> },
    Add { area: String, #[serde(default)] section: Option<String>, name: String, target: String, #[serde(default)] note: String },
    Update { area: String, name: String, #[serde(default)] new_name: Option<String>, #[serde(default)] target: Option<String>, #[serde(default)] note: Option<String> },
    Move { area: String, name: String, to_area: String, #[serde(default)] to_section: Option<String> },
    Retire { area: String, name: String, #[serde(default)] note: Option<String>, today: String },
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct Change {
    /// The files to write, whole, by path.
    pub files: Files,
    pub message: String,
}

pub const MAP_HEADER: &str = "# Work map\n\nOne line per area of work. This file holds no facts: each line points at an area file,\nand each area file says where things live.\n\n";

pub fn area_template(title: &str) -> String {
    let mut s = format!("# {title}\n");
    for sec in SECTIONS {
        s.push_str(&format!("\n## {sec}\n"));
    }
    s
}

fn section_name(s: Option<&str>) -> Result<&'static str, String> {
    let Some(s) = s.map(str::trim).filter(|s| !s.is_empty()) else { return Ok("Projects") };
    let q = squash(s);
    SECTIONS
        .iter()
        .find(|sec| squash(sec) == q || squash(sec).trim_end_matches('s') == q.trim_end_matches('s'))
        .copied()
        .ok_or_else(|| format!("the sections are {}", SECTIONS.join(", ")))
}

fn clean_name(s: &str) -> Result<String, String> {
    let n = clean_line(s, MAX_NAME + 1);
    if n.is_empty() {
        return Err("a name is needed".into());
    }
    if n.chars().count() > MAX_NAME {
        return Err(format!("a name is at most {MAX_NAME} characters"));
    }
    if n.contains(['[', ']']) {
        return Err("a name has no square brackets".into());
    }
    Ok(n)
}

fn clean_note(s: &str) -> Result<String, String> {
    let n = clean_line(s, MAX_NOTE + 1);
    if n.chars().count() > MAX_NOTE {
        return Err(format!("a note is at most {MAX_NOTE} characters: one line"));
    }
    Ok(n)
}

fn lines_of(text: &str) -> Vec<String> {
    text.lines().map(str::to_string).collect()
}

fn join(lines: &[String]) -> String {
    let mut s = lines.join("\n");
    s.push('\n');
    s
}

/// The heading line of a section and the line after its last line (exclusive).
fn section_range(lines: &[String], section: &str) -> Option<(usize, usize)> {
    let start = lines.iter().position(|l| l.trim().strip_prefix("## ").is_some_and(|h| h.trim().eq_ignore_ascii_case(section)))?;
    let end = lines[start + 1..].iter().position(|l| l.trim_start().starts_with("## ") || l.trim_start().starts_with("# ")).map_or(lines.len(), |i| start + 1 + i);
    Some((start, end))
}

/// Where a new line goes in a section: after its last list line, else right under the heading.
fn insert_at(lines: &[String], section: &str) -> Option<usize> {
    let (start, end) = section_range(lines, section)?;
    let last = (start + 1..end).rev().find(|i| lines[*i].trim_start().starts_with("- "));
    Some(last.map_or(start + 1, |i| i + 1))
}

/// The line (0-based) of the thing called `name` in an area's text: same name (case and
/// spaces ignored), else the only name that contains it.
fn find_line(lines: &[String], name: &str, area_title: &str) -> Result<usize, String> {
    let q = squash(name);
    let items: Vec<(usize, String)> = lines
        .iter()
        .enumerate()
        .filter(|(_, l)| l.trim_start().starts_with("- "))
        .filter_map(|(i, l)| parse_link(l).ok().map(|(n, _, _)| (i, n)))
        .collect();
    if let Some((i, _)) = items.iter().find(|(_, n)| squash(n) == q) {
        return Ok(*i);
    }
    let hits: Vec<&(usize, String)> = items.iter().filter(|(_, n)| !q.is_empty() && squash(n).contains(&q)).collect();
    match hits.len() {
        1 => Ok(hits[0].0),
        0 => Err(format!("{area_title} has nothing called \"{}\"", clean_line(name, 60))),
        _ => Err(format!("\"{}\" could be {}", clean_line(name, 60), hits.iter().map(|h| h.1.as_str()).collect::<Vec<_>>().join(" or "))),
    }
}

/// The section a line (0-based) sits in.
fn section_of(lines: &[String], at: usize) -> Option<String> {
    lines[..at].iter().rev().find_map(|l| l.trim().strip_prefix("## ").map(|h| h.trim().to_string()))
}

/// Where else (outside "Not here") this target already has its home.
fn home_of(map: &Map, target: &Target, except: Option<(&str, usize)>) -> Option<String> {
    if matches!(target, Target::Area { .. }) {
        return None;
    }
    let key = target.key();
    map.entries()
        .filter(|(_, e)| e.section != NOT_HERE && e.target.key() == key)
        .find(|(slug, e)| except != Some((*slug, e.line)))
        .map(|(slug, e)| format!("{} is already on the map as \"{}\" in {} ({}); every thing has one home", target.text(), e.name, map.title_of(slug), e.section))
}

fn checked_target(map: &Map, raw: &str) -> Result<Target, String> {
    let t = parse_target(raw)?;
    if let Target::Area { slug } = &t
        && !map.areas.contains_key(slug)
    {
        return Err(format!("there is no area {slug}"));
    }
    Ok(t)
}

fn area_text<'a>(files: &'a Files, slug: &str) -> Result<&'a String, String> {
    files.get(&area_path(slug)).ok_or_else(|| format!("{} has no area file yet", slug))
}

fn too_long(lines: &[String], title: &str) -> Result<(), String> {
    if lines.len() > AREA_MAX_LINES {
        return Err(format!("{title} would be over {AREA_MAX_LINES} lines; split it into two areas first"));
    }
    Ok(())
}

pub fn apply(files: &Files, op: &Op) -> Result<Change, String> {
    let map = Map::read(files);
    let mut out = Change::default();
    match op {
        Op::AddArea { title, note } => {
            let title = clean_name(title)?;
            let note = clean_note(note)?;
            let slug = slugify(&title);
            if slug.is_empty() {
                return Err("an area's name needs some letters or digits".into());
            }
            if map.areas.contains_key(&slug) || map.map.areas.iter().any(|a| a.slug == slug) {
                return Err(format!("there is already an area {}", map.title_of(&slug)));
            }
            if map.map.areas.len() >= MAX_AREAS {
                return Err(format!("the map holds at most {MAX_AREAS} areas"));
            }
            let mut lines = lines_of(files.get(MAP_FILE).map_or(MAP_HEADER, |s| s.as_str()));
            let at = lines.iter().rposition(|l| l.trim_start().starts_with("- ")).map_or(lines.len(), |i| i + 1);
            lines.insert(at, link_line(&title, &area_path(&slug), &note));
            out.files.insert(MAP_FILE.into(), join(&lines));
            out.files.insert(area_path(&slug), area_template(&title));
            out.message = format!("Added the area {title} ({}).", area_path(&slug));
        }
        Op::UpdateArea { area, title, note } => {
            let slug = map.find_area(area)?;
            let mut lines = lines_of(files.get(MAP_FILE).ok_or("there is no map yet")?);
            let i = lines
                .iter()
                .position(|l| parse_link(l).is_ok_and(|(_, t, _)| t == area_path(&slug)))
                .ok_or_else(|| format!("{slug} is not on the map"))?;
            let (old_title, target, old_note) = parse_link(&lines[i])?;
            let new_title = match title { Some(t) => clean_name(t)?, None => old_title.clone() };
            let new_note = match note { Some(n) => clean_note(n)?, None => old_note };
            lines[i] = link_line(&new_title, &target, &new_note);
            out.files.insert(MAP_FILE.into(), join(&lines));
            if new_title != old_title
                && let Ok(text) = area_text(files, &slug)
            {
                let mut al = lines_of(text);
                if let Some(h) = al.iter().position(|l| l.trim_start().starts_with("# ")) {
                    al[h] = format!("# {new_title}");
                    out.files.insert(area_path(&slug), join(&al));
                }
            }
            out.message = format!("Updated the area {new_title}.");
        }
        Op::Add { area, section, name, target, note } => {
            let slug = map.find_area(area)?;
            let section = section_name(section.as_deref())?;
            let name = clean_name(name)?;
            let note = clean_note(note)?;
            let t = checked_target(&map, target)?;
            if section != NOT_HERE
                && let Some(e) = home_of(&map, &t, None)
            {
                return Err(e);
            }
            let title = map.title_of(&slug);
            let mut lines = lines_of(area_text(files, &slug)?);
            let at = insert_at(&lines, section).ok_or_else(|| format!("{title} has no {section} section; run the check"))?;
            lines.insert(at, link_line(&name, &t.text(), &note));
            too_long(&lines, &title)?;
            out.files.insert(area_path(&slug), join(&lines));
            out.message = format!("Added {name} to {title}, {section}: {}.", t.text());
        }
        Op::Update { area, name, new_name, target, note } => {
            let slug = map.find_area(area)?;
            let title = map.title_of(&slug);
            let mut lines = lines_of(area_text(files, &slug)?);
            let i = find_line(&lines, name, &title)?;
            let (old_name, old_target, old_note) = parse_link(&lines[i])?;
            let n = match new_name { Some(x) => clean_name(x)?, None => old_name };
            let nt = match note { Some(x) => clean_note(x)?, None => old_note };
            let tg = match target {
                Some(x) => {
                    let t = checked_target(&map, x)?;
                    if section_of(&lines, i).as_deref() != Some(NOT_HERE)
                        && let Some(e) = home_of(&map, &t, Some((&slug, i + 1)))
                    {
                        return Err(e);
                    }
                    t.text()
                }
                None => old_target,
            };
            lines[i] = link_line(&n, &tg, &nt);
            out.files.insert(area_path(&slug), join(&lines));
            out.message = format!("Updated {n} in {title}.");
        }
        Op::Move { area, name, to_area, to_section } => {
            let from = map.find_area(area)?;
            let to = map.find_area(to_area)?;
            let from_title = map.title_of(&from);
            let to_title = map.title_of(&to);
            let mut src = lines_of(area_text(files, &from)?);
            let i = find_line(&src, name, &from_title)?;
            let line = src.remove(i);
            let old_section = section_of(&src, i).unwrap_or_else(|| "Projects".into());
            let section = match to_section { Some(s) => section_name(Some(s))?, None => section_name(Some(&old_section))? };
            if from == to {
                let at = insert_at(&src, section).ok_or_else(|| format!("{to_title} has no {section} section"))?;
                src.insert(at, line.trim_start().to_string());
                out.files.insert(area_path(&from), join(&src));
            } else {
                let mut dst = lines_of(area_text(files, &to)?);
                let at = insert_at(&dst, section).ok_or_else(|| format!("{to_title} has no {section} section"))?;
                dst.insert(at, line.trim_start().to_string());
                too_long(&dst, &to_title)?;
                out.files.insert(area_path(&from), join(&src));
                out.files.insert(area_path(&to), join(&dst));
            }
            let (n, _, _) = parse_link(&line)?;
            out.message = format!("Moved {n} from {from_title} to {to_title}, {section}.");
        }
        Op::Retire { area, name, note, today } => {
            let slug = map.find_area(area)?;
            let title = map.title_of(&slug);
            let mut lines = lines_of(area_text(files, &slug)?);
            let i = find_line(&lines, name, &title)?;
            if section_of(&lines, i).as_deref() == Some(NOT_HERE) {
                return Err(format!("{} is already under Not here", parse_link(&lines[i])?.0));
            }
            let (n, t, old) = parse_link(&lines.remove(i))?;
            let day: String = today.chars().filter(|c| c.is_ascii_digit() || *c == '-').take(10).collect();
            let why = match note { Some(x) => clean_note(x)?, None => old };
            let nt = clean_line(&format!("retired {day}{}{why}", if why.is_empty() { "" } else { ": " }), MAX_NOTE);
            let at = insert_at(&lines, NOT_HERE).ok_or_else(|| format!("{title} has no Not here section"))?;
            lines.insert(at, link_line(&n, &t, &nt));
            out.files.insert(area_path(&slug), join(&lines));
            out.message = format!("Retired {n} to {title}, Not here. Nothing was deleted.");
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::check::check;

    fn op(json: &str) -> Op {
        serde_json::from_str(json).unwrap()
    }

    fn run(files: &mut Files, json: &str) -> Result<String, String> {
        let c = apply(files, &op(json))?;
        files.extend(c.files);
        Ok(c.message)
    }

    #[test]
    fn builds_a_map_from_nothing() {
        let mut f = Files::new();
        run(&mut f, r#"{"op":"add_area","title":"Clinic & Registry","note":"surgical registry"}"#).unwrap();
        run(&mut f, r#"{"op":"add_area","title":"Writing"}"#).unwrap();
        run(&mut f, r#"{"op":"add","area":"clinic","name":"Registry app","target":"https://github.com/a/registry","note":"the app"}"#).unwrap();
        run(&mut f, r#"{"op":"add","area":"Writing","section":"skills","name":"Post style","target":"dan:writing/style.md"}"#).unwrap();
        run(&mut f, r#"{"op":"add","area":"writing","name":"Clinic link","target":"area:clinic-registry"}"#).unwrap();
        assert!(f["MAP.md"].contains("- [Clinic & Registry](areas/clinic-registry.md): surgical registry\n- [Writing](areas/writing.md)\n"), "{}", f["MAP.md"]);
        assert!(f["areas/writing.md"].contains("## Skills\n- [Post style](dan:writing/style.md)\n"), "{}", f["areas/writing.md"]);
        let r = check(&f, None);
        assert!(r.ok && r.issues.is_empty(), "{r:#?}");
        assert_eq!(r.entries, 3);
    }

    #[test]
    fn one_home_and_refusals() {
        let mut f = Files::new();
        run(&mut f, r#"{"op":"add_area","title":"A"}"#).unwrap();
        run(&mut f, r#"{"op":"add_area","title":"B"}"#).unwrap();
        run(&mut f, r#"{"op":"add","area":"a","name":"Site","target":"https://x.org/"}"#).unwrap();
        let e = run(&mut f, r#"{"op":"add","area":"b","name":"Same","target":"https://X.org"}"#).unwrap_err();
        assert!(e.contains("one home"), "{e}");
        run(&mut f, r#"{"op":"add","area":"b","section":"not here","name":"Same","target":"https://x.org","note":"lives in A"}"#).unwrap();
        assert!(run(&mut f, r#"{"op":"add_area","title":"a"}"#).unwrap_err().contains("already"));
        assert!(run(&mut f, r#"{"op":"add","area":"zzz","name":"x","target":"dan:x"}"#).unwrap_err().contains("no area"));
        assert!(run(&mut f, r#"{"op":"add","area":"a","name":"x","target":"dan:../x"}"#).is_err());
        assert!(run(&mut f, r#"{"op":"add","area":"a","name":"x","target":"area:nope"}"#).is_err());
        assert!(run(&mut f, r#"{"op":"add","area":"a","section":"Bogus","name":"x","target":"dan:x"}"#).is_err());
        assert!(run(&mut f, r#"{"op":"add","area":"a","name":"[x]","target":"dan:x"}"#).is_err());
        assert!(check(&f, None).issues.is_empty());
    }

    #[test]
    fn update_move_retire_keep_the_rest() {
        let mut f = Files::new();
        run(&mut f, r#"{"op":"add_area","title":"A"}"#).unwrap();
        run(&mut f, r#"{"op":"add_area","title":"B"}"#).unwrap();
        // The user's own words in the file stay as they are.
        let a = f["areas/a.md"].replace("## State\n", "## State\nKeep this sentence.\n");
        f.insert("areas/a.md".into(), a);
        run(&mut f, r#"{"op":"add","area":"a","name":"Plan","target":"dan:a/plan.md","note":"this week"}"#).unwrap();
        run(&mut f, r#"{"op":"update","area":"a","name":"plan","target":"dan:a/plan-v2.md"}"#).unwrap();
        assert!(f["areas/a.md"].contains("- [Plan](dan:a/plan-v2.md): this week"));
        run(&mut f, r#"{"op":"move","area":"a","name":"Plan","to_area":"b"}"#).unwrap();
        assert!(!f["areas/a.md"].contains("Plan") && f["areas/b.md"].contains("## Projects\n- [Plan]"));
        assert!(f["areas/a.md"].contains("Keep this sentence."));
        let m = run(&mut f, r#"{"op":"retire","area":"b","name":"Plan","today":"2026-12-08"}"#).unwrap();
        assert!(m.contains("Nothing was deleted"));
        assert!(f["areas/b.md"].contains("## Not here\n- [Plan](dan:a/plan-v2.md): retired 2026-12-08: this week"), "{}", f["areas/b.md"]);
        assert!(run(&mut f, r#"{"op":"retire","area":"b","name":"Plan","today":"2026-12-08"}"#).is_err());
        run(&mut f, r#"{"op":"update_area","area":"b","title":"Beta","note":"second"}"#).unwrap();
        assert!(f["MAP.md"].contains("- [Beta](areas/b.md): second") && f["areas/b.md"].starts_with("# Beta\n"));
        assert!(check(&f, None).issues.is_empty(), "{:#?}", check(&f, None));
    }

    #[test]
    fn an_area_cannot_grow_past_its_limit() {
        let mut f = Files::new();
        run(&mut f, r#"{"op":"add_area","title":"A"}"#).unwrap();
        let mut last = Ok(String::new());
        for i in 0..80 {
            last = run(&mut f, &format!(r#"{{"op":"add","area":"a","name":"n{i}","target":"dan:a/{i}.md"}}"#));
            if last.is_err() {
                break;
            }
        }
        assert!(last.unwrap_err().contains("split"));
    }
}
