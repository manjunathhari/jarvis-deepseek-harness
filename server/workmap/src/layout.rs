//! Where every node of the brain sits in each view, worked out here (natively in tests, as
//! WebAssembly in the Work window's worker) so the page only draws. Coordinates are in a
//! unit square centred on 0,0: the outer ring is at radius 1.
//!
//! Phase 1: the Rings view. Layers are bands: MAP.md in the middle with the area hubs round
//! it, skills on a thin inner band, then the memory band where every thing and file of an
//! area fills that area's wedge, row by row, then the routines ring and the apps ring.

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
}

fn dot_size(n: &LNode) -> f32 {
    match n.kind.as_str() {
        "root" => 0.045,
        "area" => 0.016,
        "file" => (0.0045 + 0.0012 * (n.links as f32).sqrt()).min(0.011),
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(kind: &str, area: &str, layer: &str) -> LNode {
        LNode { kind: kind.into(), area: area.into(), layer: layer.into(), links: 1 }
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

    #[test]
    fn empty_and_tiny_maps() {
        let p = rings(&[node("root", "", "core")], &[]);
        assert_eq!(p.xy, vec![0.0, 0.0]);
        let p = rings(&[node("root", "", "core"), node("area", "a", "core")], &["a".into()]);
        assert!(p.xy[2].is_finite() && p.xy[3].is_finite());
    }
}
