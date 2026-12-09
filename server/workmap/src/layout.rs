//! Where every node of the brain sits in each view, worked out here (natively in tests, as
//! WebAssembly in the Work window's worker) so the page only draws. Coordinates are in a
//! unit square centred on 0,0: the outer ring is at radius 1.
//!
//! Six views of the same nodes (docs/work-window.md):
//! - rings: layers as bands. MAP.md in the middle with the area hubs round it, skills on a
//!   thin inner band, then the memory band where every thing and file of an area fills that
//!   area's wedge, row by row, then the routines ring and the apps ring.
//! - circle: every node on one ring, grouped by area; links cross the middle.
//! - areas: one tight cluster per area round MAP.md; routines and apps orbit the middle.
//! - links: the areas view loosened by a force layout, so links between areas show.
//! - timeline: things (top) and files (bottom) by when they last changed.
//! - orbit: a globe (x, y, z); the page turns and projects it.

use std::f64::consts::TAU;

use serde::{Deserialize, Serialize};

pub const R_HUBS: f64 = 0.17;
pub const R_SKILLS: f64 = 0.25;
pub const R_MEMORY_IN: f64 = 0.31;
pub const R_MEMORY_OUT: f64 = 0.74;
pub const R_ROUTINES: f64 = 0.84;
pub const R_APPS: f64 = 0.96;

/// What layout needs of a node (the page sends only this, not the whole brain).
#[derive(Deserialize, Clone, Debug)]
pub struct LNode {
    pub kind: String,
    pub area: String,
    pub layer: String,
    #[serde(default)]
    pub links: u32,
    /// Last change, unix seconds (0: not known). Only the timeline reads it.
    #[serde(default)]
    pub changed: i64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Wedge {
    pub area: String,
    pub a0: f64,
    pub a1: f64,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Band {
    pub layer: &'static str,
    pub r: f64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct Placed {
    /// x, y per node, in the brain's node order (flat: x0, y0, x1, y1, ...).
    pub xy: Vec<f32>,
    /// Dot radius per node, in unit lengths.
    pub size: Vec<f32>,
    pub wedges: Vec<Wedge>,
    pub bands: Vec<Band>,
    /// Depth per node for the orbit view (empty in the flat views).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub z: Vec<f32>,
    /// Words the view puts on the canvas (axis labels, section names).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub marks: Vec<Mark>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Mark {
    pub text: String,
    pub x: f32,
    pub y: f32,
    /// "title" for a section name, "tick" for an axis label.
    pub kind: &'static str,
}

fn dot_size(n: &LNode) -> f32 {
    match n.kind.as_str() {
        "root" => 0.045,
        "area" => 0.016,
        "file" => (0.0058 + 0.0010 * (n.links as f32).sqrt()).min(0.011),
        _ => 0.009,
    }
}

/// Positions for `count` dots filling an annular sector [a0, a1] x [r_in, r_out], row by row
/// from the inside, each row holding as many as its arc length allows at an even spacing.
fn fill_sector(count: usize, a0: f64, a1: f64, r_in: f64, r_out: f64) -> Vec<(f64, f64)> {
    if count == 0 {
        return vec![];
    }
    let span = (a1 - a0).max(1e-6);
    // Pick the spacing so the rows hold all the dots: total area / count, a bit less.
    let area = 0.5 * span * (r_out * r_out - r_in * r_in);
    let mut gap = (area / count as f64).sqrt() * 0.98;
    loop {
        let mut out = Vec::with_capacity(count);
        let mut r = r_in + gap / 2.0;
        while out.len() < count && r <= r_out + 1e-9 {
            let fit = ((span * r) / gap).floor().max(1.0) as usize;
            let n = fit.min(count - out.len());
            for k in 0..n {
                // Centre a short last row in the wedge.
                let a = a0 + span * (k as f64 + 0.5 + (fit - n) as f64 / 2.0) / fit as f64;
                out.push((r * a.cos(), r * a.sin()));
            }
            r += gap;
        }
        if out.len() == count {
            return out;
        }
        gap *= 0.95;
    }
}

/// Evenly round a ring, starting at the top.
fn ring(count: usize, r: f64) -> Vec<(f64, f64)> {
    (0..count).map(|i| {
        let a = -TAU / 4.0 + TAU * (i as f64 + 0.5) / count.max(1) as f64;
        (r * a.cos(), r * a.sin())
    }).collect()
}

/// The Rings view. `areas` gives the order of the wedges (the map's order).
pub fn rings(nodes: &[LNode], areas: &[String]) -> Placed {
    let n = nodes.len();
    let mut xy = vec![0f32; n * 2];
    let size: Vec<f32> = nodes.iter().map(dot_size).collect();
    let mut set = |i: usize, (x, y): (f64, f64)| {
        xy[i * 2] = x as f32;
        xy[i * 2 + 1] = y as f32;
    };

    // Wedges: each area's share of the circle follows its memory count, with a floor so a
    // small area still shows. Areas not in the list (none) get no wedge.
    let count_of = |slug: &str| nodes.iter().filter(|x| x.area == slug && x.layer == "memory").count();
    let weights: Vec<f64> = areas.iter().map(|a| (count_of(a) as f64).max(4.0)).collect();
    let total: f64 = weights.iter().sum::<f64>().max(1.0);
    let gap = if areas.len() > 1 { 0.035 } else { 0.0 };
    let mut a = -TAU / 4.0;
    let mut wedges = Vec::new();
    for (slug, w) in areas.iter().zip(&weights) {
        let span = TAU * w / total;
        wedges.push(Wedge { area: slug.clone(), a0: a + gap / 2.0, a1: a + span - gap / 2.0 });
        a += span;
    }
    let wedge_of = |slug: &str| wedges.iter().find(|w| w.area == slug);

    for (i, node) in nodes.iter().enumerate() {
        if node.kind == "root" {
            set(i, (0.0, 0.0));
        }
    }
    // Hubs: on a small ring, each at its wedge's middle.
    for (i, node) in nodes.iter().enumerate().filter(|(_, x)| x.kind == "area") {
        if let Some(w) = wedge_of(&node.area) {
            let m = (w.a0 + w.a1) / 2.0;
            set(i, (R_HUBS * m.cos(), R_HUBS * m.sin()));
        }
    }
    // Memory and skills: inside each area's wedge.
    for w in &wedges {
        for (layer, r_in, r_out) in [("memory", R_MEMORY_IN, R_MEMORY_OUT), ("skills", R_SKILLS - 0.025, R_SKILLS + 0.025)] {
            let ids: Vec<usize> = nodes.iter().enumerate().filter(|(_, x)| x.area == w.area && x.layer == layer && x.kind != "area").map(|(i, _)| i).collect();
            for (i, p) in ids.iter().zip(fill_sector(ids.len(), w.a0, w.a1, r_in, r_out)) {
                set(*i, p);
            }
        }
    }
    // Things with no area on the map (none should be), and the two outer rings.
    for (layer, r) in [("routines", R_ROUTINES), ("apps", R_APPS)] {
        let ids: Vec<usize> = nodes.iter().enumerate().filter(|(_, x)| x.layer == layer).map(|(i, _)| i).collect();
        for (i, p) in ids.iter().zip(ring(ids.len(), r)) {
            set(*i, p);
        }
    }
    let stray: Vec<usize> = nodes.iter().enumerate().filter(|(_, x)| (x.layer == "memory" || x.layer == "skills") && wedge_of(&x.area).is_none()).map(|(i, _)| i).collect();
    for (i, p) in stray.iter().zip(ring(stray.len(), R_MEMORY_OUT + 0.03)) {
        set(*i, p);
    }

    Placed {
        xy,
        size,
        wedges,
        bands: vec![
            Band { layer: "skills", r: R_SKILLS },
            Band { layer: "memory", r: R_MEMORY_OUT },
            Band { layer: "routines", r: R_ROUTINES },
            Band { layer: "apps", r: R_APPS },
        ],
        ..Default::default()
    }
}

/// The view names the window knows.
pub const VIEWS: &[&str] = &["rings", "circle", "areas", "links", "timeline", "orbit"];

/// One view by name. `links` are (source, target) node indexes; `now` is unix seconds.
pub fn view(name: &str, nodes: &[LNode], areas: &[String], links: &[(u32, u32)], now: i64) -> Result<Placed, String> {
    match name {
        "rings" => Ok(rings(nodes, areas)),
        "circle" => Ok(circle(nodes, areas)),
        "areas" => Ok(clusters(nodes, areas)),
        "links" => Ok(force(nodes, areas, links)),
        "timeline" => Ok(timeline(nodes, now)),
        "orbit" => Ok(orbit(nodes, areas)),
        _ => Err(format!("no view called {name}")),
    }
}

/// The nodes in the order the round views walk them: by the map's area order (areas not on
/// the list, such as the server's routines, last), hub first, then skills, things, files,
/// routines, apps. Stable, so the same brain always lands the same way.
fn area_order(nodes: &[LNode], areas: &[String]) -> Vec<Vec<usize>> {
    let rank = |k: &str| match k { "area" => 0, "skill" => 1, "file" => 3, "routine" => 4, "app" => 5, _ => 2 };
    let mut groups: Vec<Vec<usize>> = vec![Vec::new(); areas.len() + 1];
    for (i, n) in nodes.iter().enumerate() {
        if n.kind == "root" {
            continue;
        }
        let g = areas.iter().position(|a| *a == n.area).unwrap_or(areas.len());
        groups[g].push(i);
    }
    for g in &mut groups {
        g.sort_by_key(|&i| (rank(&nodes[i].kind), if nodes[i].kind == "file" { 1 } else { 0 }, i));
    }
    groups
}

fn base(nodes: &[LNode]) -> (Vec<f32>, Vec<f32>) {
    (vec![0f32; nodes.len() * 2], nodes.iter().map(dot_size).collect())
}
fn put(xy: &mut [f32], i: usize, (x, y): (f64, f64)) {
    xy[i * 2] = x as f32;
    xy[i * 2 + 1] = y as f32;
}

/// Circle: one ring, an arc per area sized by its count; hubs just inside their arc.
pub fn circle(nodes: &[LNode], areas: &[String]) -> Placed {
    let (mut xy, mut size) = base(nodes);
    let groups = area_order(nodes, areas);
    let total: usize = groups.iter().map(|g| g.iter().filter(|&&i| nodes[i].kind != "area").count().max(if g.is_empty() { 0 } else { 3 })).sum();
    let used = groups.iter().filter(|g| !g.is_empty()).count();
    let gap = if used > 1 { 0.05 } else { 0.0 };
    let free = TAU - gap * used as f64;
    let mut a = -TAU / 4.0;
    let mut wedges = Vec::new();
    // Dense arcs: three staggered rows when an area has many dots.
    let pitch = free / total.max(1) as f64;
    for (gi, g) in groups.iter().enumerate() {
        if g.is_empty() {
            continue;
        }
        let dots: Vec<usize> = g.iter().copied().filter(|&i| nodes[i].kind != "area").collect();
        let span = pitch * dots.len().max(3) as f64;
        let (a0, a1) = (a + gap / 2.0, a + span + gap / 2.0);
        for (k, &i) in dots.iter().enumerate() {
            let t = a0 + (a1 - a0) * (k as f64 + 0.5) / dots.len() as f64;
            let r = 0.9 + 0.035 * (k % 3) as f64 * if dots.len() > 60 { 1.0 } else { 0.0 };
            put(&mut xy, i, (r * t.cos(), r * t.sin()));
            if nodes[i].kind == "file" {
                size[i] = size[i].min(0.0075);
            }
        }
        for &i in g.iter().filter(|&&i| nodes[i].kind == "area") {
            let m = (a0 + a1) / 2.0;
            put(&mut xy, i, (0.78 * m.cos(), 0.78 * m.sin()));
        }
        if gi < areas.len() {
            wedges.push(Wedge { area: areas[gi].clone(), a0, a1 });
        }
        a += span + gap;
    }
    Placed { xy, size, wedges, ..Default::default() }
}

/// Golden-angle packing: dot k of a cluster at distance spacing * sqrt(k) from its centre.
fn sunflower(k: usize, spacing: f64) -> (f64, f64) {
    let r = spacing * ((k as f64) + 0.5).sqrt();
    let t = k as f64 * 2.399_963_229_728_653;
    (r * t.cos(), r * t.sin())
}

/// Areas: one cluster per area on a ring round MAP.md, each cluster's size following its
/// count; routines and apps with no area sit on two small rings round the middle.
pub fn clusters(nodes: &[LNode], areas: &[String]) -> Placed {
    let (mut xy, size) = base(nodes);
    let groups = area_order(nodes, areas);
    let counts: Vec<usize> = groups.iter().take(areas.len()).map(|g| g.iter().filter(|&&i| nodes[i].kind != "area").count()).collect();
    let biggest = counts.iter().copied().max().unwrap_or(1).max(1) as f64;
    // The biggest cluster gets a radius of 0.26; every cluster uses the same dot spacing.
    let spacing = 0.26 / biggest.sqrt();
    let n_areas = areas.len().max(1);
    let ring_r = if areas.len() <= 1 { 0.0 } else { 0.64 };
    for (gi, g) in groups.iter().enumerate().take(areas.len()) {
        let t = -TAU / 4.0 + TAU * (gi as f64 + 0.5) / n_areas as f64;
        let (cx, cy) = (ring_r * t.cos(), ring_r * t.sin());
        let mut k = 0;
        for &i in g {
            if nodes[i].kind == "area" {
                put(&mut xy, i, (cx, cy));
            } else {
                let (dx, dy) = sunflower(k + 2, spacing);
                put(&mut xy, i, (cx + dx, cy + dy));
                k += 1;
            }
        }
    }
    // Nodes of no known area (the server's routines): rings round the middle by kind.
    if let Some(rest) = groups.get(areas.len()) {
        for (layer_kind, r) in [("routine", 0.16), ("app", 0.24)] {
            let ids: Vec<usize> = rest.iter().copied().filter(|&i| nodes[i].kind == layer_kind).collect();
            for (i, p) in ids.iter().zip(ring(ids.len(), r)) {
                put(&mut xy, *i, p);
            }
        }
        let other: Vec<usize> = rest.iter().copied().filter(|&i| !matches!(nodes[i].kind.as_str(), "routine" | "app")).collect();
        for (i, p) in other.iter().zip(ring(other.len(), 0.30)) {
            put(&mut xy, *i, p);
        }
    }
    Placed { xy, size, ..Default::default() }
}

/// Links: start from the areas view and let links pull and dots push, so the things that
/// tie areas together drift between them. A grid keeps the push local, so a 3,000-dot brain
/// settles in a few tens of milliseconds. Deterministic: same brain, same picture.
pub fn force(nodes: &[LNode], areas: &[String], links: &[(u32, u32)]) -> Placed {
    let mut p = clusters(nodes, areas);
    let n = nodes.len();
    if n < 3 {
        return p;
    }
    let mut pos: Vec<(f64, f64)> = (0..n).map(|i| (p.xy[i * 2] as f64 * 1.15, p.xy[i * 2 + 1] as f64 * 1.15)).collect();
    let fixed = |i: usize| nodes[i].kind == "root";
    let cell = 0.06;
    let rest = 0.07;
    for step in 0..80 {
        let heat = 0.02 * (1.0 - step as f64 / 80.0) + 0.002;
        let mut push = vec![(0f64, 0f64); n];
        let mut grid: std::collections::HashMap<(i32, i32), Vec<usize>> = std::collections::HashMap::new();
        for (i, &(x, y)) in pos.iter().enumerate() {
            grid.entry(((x / cell).floor() as i32, (y / cell).floor() as i32)).or_default().push(i);
        }
        for (&(gx, gy), here) in &grid {
            for dx in -1..=1 {
                for dy in -1..=1 {
                    let Some(there) = grid.get(&(gx + dx, gy + dy)) else { continue };
                    for &i in here {
                        for &j in there {
                            if i >= j && (dx, dy) == (0, 0) || i == j {
                                continue;
                            }
                            let (ex, ey) = (pos[i].0 - pos[j].0, pos[i].1 - pos[j].1);
                            let d2 = (ex * ex + ey * ey).max(1e-6);
                            if d2 > cell * cell {
                                continue;
                            }
                            let f = 0.00004 / d2;
                            push[i].0 += ex * f; push[i].1 += ey * f;
                            if (dx, dy) == (0, 0) { push[j].0 -= ex * f; push[j].1 -= ey * f; }
                        }
                    }
                }
            }
        }
        for &(s, t) in links {
            let (s, t) = (s as usize, t as usize);
            if s >= n || t >= n {
                continue;
            }
            let (ex, ey) = (pos[t].0 - pos[s].0, pos[t].1 - pos[s].1);
            let d = (ex * ex + ey * ey).sqrt().max(1e-6);
            // MAP.md's links keep the hubs out on their ring; the rest pull close.
            let hub = nodes[s].kind == "root" || nodes[t].kind == "root";
            let f = if hub { (d - 0.72) * 0.02 / d } else { (d - rest) * 0.05 / d };
            push[s].0 += ex * f; push[s].1 += ey * f;
            push[t].0 -= ex * f; push[t].1 -= ey * f;
        }
        for i in 0..n {
            if fixed(i) {
                continue;
            }
            let (fx, fy) = push[i];
            let m = (fx * fx + fy * fy).sqrt();
            let k = if m > heat { heat / m } else { 1.0 };
            pos[i].0 += fx * k - pos[i].0 * 0.002;
            pos[i].1 += fy * k - pos[i].1 * 0.002;
        }
    }
    // Fit into the unit circle.
    let far = pos.iter().map(|&(x, y)| (x * x + y * y).sqrt()).fold(0.0, f64::max).max(1e-6);
    let k = 0.95 / far;
    for (i, (x, y)) in pos.into_iter().enumerate() {
        put(&mut p.xy, i, (x * k, y * k));
    }
    p
}

/// How many day columns the timeline shows; older and undated things go in a block at the left.
pub const TIMELINE_DAYS: i64 = 30;

/// Timeline: x is the day something last changed (the last 30 days), stacked away from the
/// axis: things on the map (skills, routines, apps, entries) above it, the PC's files below.
/// Anything older or with no date sits in a block of its own at the left.
pub fn timeline(nodes: &[LNode], now: i64) -> Placed {
    let (mut xy, mut size) = base(nodes);
    const BLOCK_LANES: usize = 8;
    const LANE: f64 = 0.016;
    let x0 = -0.66;
    let x1 = 0.96;
    let x_of = |c: i64| x0 + (x1 - x0) * (c as f64 + 0.5) / TIMELINE_DAYS as f64;
    // None: older or undated (the block); Some(c): the day column, today last.
    let col_of = |changed: i64| {
        if changed <= 0 || now <= 0 {
            return None;
        }
        let days_ago = (now - changed).max(0) / 86_400;
        (days_ago < TIMELINE_DAYS).then_some(TIMELINE_DAYS - 1 - days_ago)
    };
    let mut height: std::collections::HashMap<(bool, Option<i64>), usize> = std::collections::HashMap::new();
    let pitch = 0.026;
    let per = 34;
    for (i, n) in nodes.iter().enumerate() {
        match n.kind.as_str() {
            "root" | "area" => put(&mut xy, i, (-0.98, 0.0)),
            _ => {
                let file = n.kind == "file";
                let c = col_of(n.changed);
                let h = height.entry((file, c)).or_default();
                let (x, row) = match c {
                    // The block: rows of BLOCK_LANES, filled from the axis outwards.
                    None => (-0.95 + LANE * (*h % BLOCK_LANES) as f64, *h / BLOCK_LANES),
                    // A day column: a full column wraps into a second lane beside it.
                    Some(c) => (x_of(c) + (*h / per) as f64 * 0.012, *h % per),
                };
                let y = if file { 0.05 + row as f64 * pitch } else { -0.05 - row as f64 * pitch };
                put(&mut xy, i, (x, y.clamp(-0.98, 0.98)));
                size[i] = size[i].min(0.009);
                *h += 1;
            }
        }
    }
    let mut marks = vec![
        Mark { text: "THINGS ON THE MAP · by last change".into(), x: -0.95, y: -0.95, kind: "title" },
        Mark { text: "FILES ON THE PC · by last change".into(), x: -0.95, y: 0.95, kind: "title" },
        Mark { text: "older · no date".into(), x: (-0.95 + LANE * 3.5) as f32, y: 0.0, kind: "tick" },
        Mark { text: "today".into(), x: x_of(TIMELINE_DAYS - 1) as f32, y: 0.0, kind: "tick" },
    ];
    for d in [7, 14, 21, 28] {
        marks.push(Mark { text: format!("{d} d ago"), x: x_of(TIMELINE_DAYS - 1 - d) as f32, y: 0.0, kind: "tick" });
    }
    Placed { xy, size, marks, ..Default::default() }
}

/// Orbit: every node on a globe (the page turns it), areas in bands from pole to pole so an
/// area stays together; hubs just outside their band, routines and apps on a tilted ring
/// round the globe, MAP.md in the middle.
pub fn orbit(nodes: &[LNode], areas: &[String]) -> Placed {
    let (mut xy, size) = base(nodes);
    let mut z = vec![0f32; nodes.len()];
    let groups = area_order(nodes, areas);
    let globe: Vec<usize> = groups.iter().flatten().copied().filter(|&i| !matches!(nodes[i].kind.as_str(), "area" | "routine" | "app")).collect();
    let n = globe.len().max(1) as f64;
    let r = 0.62;
    let mut set3 = |i: usize, (x, y, d): (f64, f64, f64)| {
        xy[i * 2] = x as f32;
        xy[i * 2 + 1] = y as f32;
        z[i] = d as f32;
    };
    let mut band_mid = std::collections::HashMap::new();
    for (k, &i) in globe.iter().enumerate() {
        let y = -1.0 + 2.0 * (k as f64 + 0.5) / n;
        let rr = (1.0 - y * y).sqrt();
        let t = k as f64 * 2.399_963_229_728_653;
        set3(i, (r * rr * t.cos(), r * y, r * rr * t.sin()));
        band_mid.entry(nodes[i].area.clone()).or_insert_with(Vec::new).push(y);
    }
    for (k, (i, node)) in nodes.iter().enumerate().filter(|(_, x)| x.kind == "area").enumerate() {
        let ys = band_mid.get(&node.area);
        let y = ys.map(|v| v.iter().sum::<f64>() / v.len() as f64).unwrap_or(0.0);
        let rr = (1.0 - y * y).sqrt().max(0.3);
        let t = k as f64 * 1.9;
        set3(i, (r * 1.12 * rr * t.cos(), r * 1.12 * y, r * 1.12 * rr * t.sin()));
    }
    let ringed: Vec<usize> = nodes.iter().enumerate().filter(|(_, x)| matches!(x.kind.as_str(), "routine" | "app")).map(|(i, _)| i).collect();
    for (k, &i) in ringed.iter().enumerate() {
        let t = TAU * (k as f64 + 0.5) / ringed.len().max(1) as f64;
        let rr = if nodes[i].kind == "app" { 0.98 } else { 0.86 };
        set3(i, (rr * t.cos(), 0.0, rr * t.sin()));
    }
    Placed { xy, size, z, ..Default::default() }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(kind: &str, area: &str, layer: &str) -> LNode {
        LNode { kind: kind.into(), area: area.into(), layer: layer.into(), links: 1, changed: 0 }
    }

    #[test]
    fn sectors_hold_every_dot_inside() {
        for count in [1, 7, 140, 600] {
            let pts = fill_sector(count, 0.3, 1.4, R_MEMORY_IN, R_MEMORY_OUT);
            assert_eq!(pts.len(), count);
            for (x, y) in pts {
                let r = (x * x + y * y).sqrt();
                let a = y.atan2(x);
                assert!((R_MEMORY_IN - 1e-9..=R_MEMORY_OUT + 1e-9).contains(&r), "r {r}");
                assert!((0.3..=1.4).contains(&a), "a {a}");
            }
        }
    }

    #[test]
    fn rings_places_every_layer() {
        let mut nodes = vec![node("root", "", "core"), node("area", "a", "core"), node("area", "b", "core")];
        for _ in 0..300 { nodes.push(node("file", "a", "memory")); }
        for _ in 0..50 { nodes.push(node("file", "b", "memory")); }
        nodes.push(node("skill", "a", "skills"));
        nodes.push(node("routine", "", "routines"));
        nodes.push(node("app", "b", "apps"));
        let p = rings(&nodes, &["a".into(), "b".into()]);
        assert_eq!(p.xy.len(), nodes.len() * 2);
        assert_eq!((p.xy[0], p.xy[1]), (0.0, 0.0));
        let r = |i: usize| ((p.xy[i * 2] as f64).powi(2) + (p.xy[i * 2 + 1] as f64).powi(2)).sqrt();
        assert!((r(1) - R_HUBS).abs() < 1e-6);
        assert!((3..353).all(|i| r(i) >= R_MEMORY_IN - 1e-6 && r(i) <= R_MEMORY_OUT + 1e-6));
        assert!((r(nodes.len() - 2) - R_ROUTINES).abs() < 1e-6 && (r(nodes.len() - 1) - R_APPS).abs() < 1e-6);
        // The bigger area gets the bigger wedge; wedges do not overlap.
        let (wa, wb) = (&p.wedges[0], &p.wedges[1]);
        assert!(wa.a1 - wa.a0 > 4.0 * (wb.a1 - wb.a0));
        assert!(wa.a1 <= wb.a0);
        // No two dots of one wedge on the same spot.
        let mut pts: Vec<(i64, i64)> = (3..303).map(|i| ((p.xy[i * 2] * 1e4) as i64, (p.xy[i * 2 + 1] * 1e4) as i64)).collect();
        pts.sort();
        pts.dedup();
        assert_eq!(pts.len(), 300);
    }

    fn sample() -> (Vec<LNode>, Vec<String>, Vec<(u32, u32)>) {
        let mut nodes = vec![node("root", "", "core"), node("area", "a", "core"), node("area", "b", "core")];
        let mut links = vec![(0, 1), (0, 2)];
        for k in 0..200 {
            let mut f = node("file", if k % 4 == 0 { "b" } else { "a" }, "memory");
            f.changed = 10_000_000 - (k as i64 % 40) * 86_400;
            nodes.push(f);
            links.push((if k % 4 == 0 { 2 } else { 1 }, nodes.len() as u32 - 1));
        }
        nodes.push(node("skill", "a", "skills"));
        nodes.push(node("routine", "", "routines"));
        nodes.push(node("app", "b", "apps"));
        links.push((0, nodes.len() as u32 - 2));
        (nodes, vec!["a".into(), "b".into()], links)
    }

    #[test]
    fn every_view_places_every_node_in_the_unit_circle() {
        let (nodes, areas, links) = sample();
        for name in VIEWS {
            let p = view(name, &nodes, &areas, &links, 10_000_000).unwrap();
            assert_eq!(p.xy.len(), nodes.len() * 2, "{name}");
            assert_eq!(p.size.len(), nodes.len(), "{name}");
            for i in 0..nodes.len() {
                let (x, y) = (p.xy[i * 2] as f64, p.xy[i * 2 + 1] as f64);
                assert!(x.is_finite() && y.is_finite(), "{name} {i}");
                assert!((x * x + y * y).sqrt() <= 1.36, "{name} {i} at {x},{y}");
            }
        }
        assert!(view("pie", &nodes, &areas, &links, 0).is_err());
    }

    #[test]
    fn circle_keeps_areas_together_and_areas_view_clusters_them() {
        let (nodes, areas, _) = sample();
        let p = circle(&nodes, &areas);
        assert_eq!(p.wedges.len(), 2);
        assert!(p.wedges[0].a1 <= p.wedges[1].a0);
        let ang = |i: usize| (p.xy[i * 2 + 1] as f64).atan2(p.xy[i * 2] as f64).rem_euclid(TAU);
        let w = &p.wedges[1];
        for i in (3..203).filter(|i| (i - 3) % 4 == 0) {
            let a = ang(i);
            let (a0, a1) = (w.a0.rem_euclid(TAU), w.a1.rem_euclid(TAU));
            assert!(if a0 <= a1 { (a0..=a1).contains(&a) } else { a >= a0 || a <= a1 }, "dot {i} of b outside its arc");
        }
        let c = clusters(&nodes, &areas);
        let d = |i: usize, j: usize| ((c.xy[i * 2] - c.xy[j * 2]).powi(2) + (c.xy[i * 2 + 1] - c.xy[j * 2 + 1]).powi(2)).sqrt();
        // A file of area a is nearer its own hub than the other hub.
        assert!(d(4, 1) < d(4, 2));
        assert!(d(3, 2) < d(3, 1));
    }

    #[test]
    fn links_view_is_deterministic_and_spread() {
        let (nodes, areas, links) = sample();
        let a = force(&nodes, &areas, &links);
        let b = force(&nodes, &areas, &links);
        assert_eq!(a.xy, b.xy);
        let mut pts: Vec<(i64, i64)> = (0..nodes.len()).map(|i| ((a.xy[i * 2] * 1e3) as i64, (a.xy[i * 2 + 1] * 1e3) as i64)).collect();
        pts.sort();
        pts.dedup();
        assert!(pts.len() > nodes.len() * 9 / 10, "dots piled up: {} of {}", pts.len(), nodes.len());
    }

    #[test]
    fn timeline_puts_new_files_right_and_files_below_things() {
        let (nodes, _, _) = sample();
        let p = timeline(&nodes, 10_000_000);
        // File 3 changed today, file 4 a day earlier, file 3+39 39 days ago (the block at the left).
        assert!(p.xy[3 * 2] > p.xy[4 * 2]);
        assert!(p.xy[(3 + 39) * 2] < p.xy[(3 + 20) * 2]);
        assert!(p.xy[(3 + 39) * 2] < -0.8);
        assert!(p.xy[3 * 2 + 1] > 0.0, "files go below the axis");
        let skill = nodes.iter().position(|n| n.kind == "skill").unwrap();
        assert!(p.xy[skill * 2 + 1] < 0.0, "things go above");
        assert!(p.marks.iter().any(|m| m.text == "today"));
    }

    #[test]
    fn orbit_has_depth() {
        let (nodes, areas, _) = sample();
        let p = orbit(&nodes, &areas);
        assert_eq!(p.z.len(), nodes.len());
        assert!(p.z.iter().any(|&z| z > 0.3) && p.z.iter().any(|&z| z < -0.3));
        for i in 3..203 {
            let r = ((p.xy[i * 2] as f64).powi(2) + (p.xy[i * 2 + 1] as f64).powi(2) + (p.z[i] as f64).powi(2)).sqrt();
            assert!((r - 0.62).abs() < 1e-3, "globe dot {i} off the sphere: {r}");
        }
    }

    #[test]
    fn empty_and_tiny_maps() {
        for name in VIEWS {
            let p = view(name, &[node("root", "", "core")], &[], &[], 0).unwrap();
            assert_eq!(p.xy.len(), 2, "{name}");
        }
        let p = rings(&[node("root", "", "core")], &[]);
        assert_eq!(p.xy, vec![0.0, 0.0]);
        let p = rings(&[node("root", "", "core"), node("area", "a", "core")], &["a".into()]);
        assert!(p.xy[2].is_finite() && p.xy[3].is_finite());
    }
}
