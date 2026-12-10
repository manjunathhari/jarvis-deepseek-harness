//! The free tile board. No fixed slots: tiles can be added, removed, moved,
//! resized, expanded, collapsed and restored, by Dan (room_tile) or by hand.
//!
//! The PC board is 12 columns wide with rows of about 80 px. After any change
//! the tile that was acted on keeps its place, others that now overlap it move
//! down, and then every tile floats up into free space (so there are no holes).
//! The phone board is one column: tiles stack in order, and "move" picks a
//! position in that order.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::types::{clean_scope, Layout, Tile, TileKind, TileState};
use crate::text::clean_text;

pub const COLS: u32 = 12;
pub const MAX_ROWS: u32 = 12;
pub const MAX_TILES: usize = 24;
/// At most three YouTube players: t-player, t-player-2 and t-player-3.
pub const MAX_PLAYERS: usize = 3;
pub const PLAYER_IDS: [&str; MAX_PLAYERS] = ["t-player", "t-player-2", "t-player-3"];
/// The bottom of the board; nothing is placed below this row.
pub const MAX_Y: u32 = 200;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Device {
    Pc,
    Phone,
}

/// One change to the board.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum LayoutOp {
    Add {
        #[serde(rename = "type")]
        kind: TileKind,
        #[serde(default)]
        scope: Option<String>,
        #[serde(default)]
        title: Option<String>,
        #[serde(default)]
        x: Option<u32>,
        #[serde(default)]
        y: Option<u32>,
        #[serde(default)]
        w: Option<u32>,
        #[serde(default)]
        h: Option<u32>,
    },
    Remove { tile: String },
    Move { tile: String, x: u32, y: u32 },
    Resize { tile: String, w: u32, h: u32 },
    Expand { tile: String },
    Collapse { tile: String },
    Restore { tile: String },
    Reset,
}

#[allow(clippy::too_many_arguments)]
fn tile(id: &str, kind: TileKind, scope: &str, title: &str, x: u32, y: u32, w: u32, h: u32) -> Tile {
    Tile { id: id.into(), kind, title: title.into(), scope: scope.into(), x, y, w, h, state: TileState::Normal }
}

/// The starting arrangement, and what "reset" goes back to. Two players: one international
/// (player 1), one Indian (player 2), side by side on the PC.
pub fn default_layout(device: Device) -> Layout {
    let pc = vec![
        tile("t-weather", TileKind::Weather, "", "Weather", 0, 0, 3, 4),
        tile("t-top", TileKind::TopStory, "", "Most covered", 3, 0, 5, 4),
        tile("t-world", TileKind::Headlines, "world", "World", 8, 0, 4, 4),
        tile("t-india", TileKind::Headlines, "india", "India", 0, 4, 6, 4),
        tile("t-local", TileKind::Headlines, "local", "Bengaluru & Karnataka", 6, 4, 6, 4),
        tile("t-player", TileKind::Player, "", "YouTube 1", 0, 8, 6, 6),
        tile("t-player-2", TileKind::Player, "", "YouTube 2", 6, 8, 6, 6),
        tile("t-ticker", TileKind::Ticker, "", "Latest", 0, 14, 12, 1),
        // Sport headlines: the existing sport scope, at the end so nothing already there moves.
        tile("t-sport", TileKind::Headlines, "sport", "Sport", 0, 15, 4, 4),
    ];
    match device {
        Device::Pc => Layout { tiles: pc },
        Device::Phone => {
            // weather, top story, India, local, the players; world, the ticker and sport below.
            let order = ["t-weather", "t-top", "t-india", "t-local", "t-player", "t-player-2", "t-world", "t-ticker", "t-sport"];
            let mut tiles: Vec<Tile> = order.iter().filter_map(|id| pc.iter().find(|t| t.id == *id).cloned()).collect();
            for t in &mut tiles {
                if t.id == "t-india" || t.id == "t-local" {
                    t.h = 5;
                } else if t.kind != TileKind::Ticker {
                    t.h = 4;
                }
            }
            stack_phone(&mut tiles);
            Layout { tiles }
        }
    }
}

/// An older saved layout with one player gets the second one, once (at the bottom).
pub fn add_second_player(layout: &Layout, device: Device) -> Option<Layout> {
    let players = layout.tiles.iter().filter(|t| t.kind == TileKind::Player).count();
    if players != 1 {
        return None;
    }
    apply(layout, &LayoutOp::Add { kind: TileKind::Player, scope: None, title: None, x: None, y: None, w: None, h: None }, device).ok()
}

/// Check and tidy a layout from outside (a saved file, a hand change from an app):
/// sizes and positions clamped, ids unique, at most 24 tiles, one tile expanded at most,
/// overlaps resolved.
pub fn validate_layout(layout: &Layout, device: Device) -> Result<Layout, String> {
    if layout.tiles.len() > MAX_TILES {
        return Err(format!("a room holds at most {MAX_TILES} tiles"));
    }
    let mut seen = HashSet::new();
    let mut expanded = false;
    let mut tiles = Vec::with_capacity(layout.tiles.len());
    for t in &layout.tiles {
        let id = clean_id(&t.id);
        if id.is_empty() || !seen.insert(id.clone()) {
            return Err("every tile needs its own id".into());
        }
        if t.kind == TileKind::Player && !PLAYER_IDS.contains(&id.as_str()) {
            return Err(format!("a player tile is {}", PLAYER_IDS.join(", ")));
        }
        let mut t = t.clone();
        t.id = id;
        t.title = clean_text(&t.title, 40);
        t.scope = if t.kind == TileKind::Headlines { clean_scope(&t.scope) } else { String::new() };
        if t.kind == TileKind::Headlines && t.scope.is_empty() {
            t.scope = "world".into();
        }
        if t.state == TileState::Expanded {
            if expanded {
                t.state = TileState::Normal;
            }
            expanded = true;
        }
        clamp(&mut t);
        tiles.push(t);
    }
    match device {
        Device::Pc => settle(&mut tiles, None),
        Device::Phone => {
            tiles.sort_by_key(|t| (t.y, t.x));
            stack_phone(&mut tiles);
        }
    }
    Ok(Layout { tiles })
}

/// Apply one change and return the new board. The input is not changed.
pub fn apply(layout: &Layout, op: &LayoutOp, device: Device) -> Result<Layout, String> {
    let mut tiles = validate_layout(layout, device)?.tiles;
    let find = |tiles: &[Tile], id: &str| tiles.iter().position(|t| t.id == id).ok_or_else(|| format!("no tile {}", clean_id(id)));
    let mut pinned: Option<String> = None;
    match op {
        LayoutOp::Reset => return Ok(default_layout(device)),
        LayoutOp::Add { kind, scope, title, x, y, w, h } => {
            if tiles.len() >= MAX_TILES {
                return Err(format!("the room is full ({MAX_TILES} tiles); remove one first"));
            }
            if *kind == TileKind::Player && tiles.iter().filter(|t| t.kind == TileKind::Player).count() >= MAX_PLAYERS {
                return Err("the room holds three players; remove one first".into());
            }
            let scope = if *kind == TileKind::Headlines { clean_scope(scope.as_deref().unwrap_or("world")) } else { String::new() };
            let base = format!("t-{}{}", kind.name(), if scope.is_empty() { String::new() } else { format!("-{}", scope.replace(':', "-")) });
            let id = (1..).map(|n| if n == 1 { base.clone() } else { format!("{base}-{n}") }).find(|c| !tiles.iter().any(|t| &t.id == c)).unwrap();
            let (dw, dh) = kind.default_size();
            let title = title.as_deref().map(|t| clean_text(t, 40)).filter(|t| !t.is_empty()).unwrap_or_else(|| match *kind {
                TileKind::Player => format!("YouTube {}", PLAYER_IDS.iter().position(|p| *p == id).map_or(1, |n| n + 1)),
                _ => default_title(*kind, &scope),
            });
            let bottom = tiles.iter().map(|t| t.y + t.rows()).max().unwrap_or(0);
            let mut t = tile(&id, *kind, &scope, &title, x.unwrap_or(0), y.unwrap_or(bottom), w.unwrap_or(dw), h.unwrap_or(dh));
            clamp(&mut t);
            pinned = Some(t.id.clone());
            match device {
                Device::Pc => tiles.push(t),
                Device::Phone => {
                    let at = y.map(|y| (y as usize).min(tiles.len())).unwrap_or(tiles.len());
                    tiles.insert(at, t);
                }
            }
        }
        LayoutOp::Remove { tile } => {
            let i = find(&tiles, tile)?;
            tiles.remove(i);
        }
        LayoutOp::Move { tile, x, y } => {
            let i = find(&tiles, tile)?;
            match device {
                Device::Pc => {
                    let t = &mut tiles[i];
                    t.x = *x;
                    t.y = *y;
                    clamp(t);
                    pinned = Some(t.id.clone());
                }
                Device::Phone => {
                    let t = tiles.remove(i);
                    let at = (*y as usize).min(tiles.len());
                    tiles.insert(at, t);
                }
            }
        }
        LayoutOp::Resize { tile, w, h } => {
            let i = find(&tiles, tile)?;
            let t = &mut tiles[i];
            t.w = *w;
            t.h = *h;
            if t.state == TileState::Collapsed {
                t.state = TileState::Normal;
            }
            clamp(t);
            pinned = Some(t.id.clone());
        }
        LayoutOp::Expand { tile } => {
            let i = find(&tiles, tile)?;
            for t in &mut tiles {
                if t.state == TileState::Expanded {
                    t.state = TileState::Normal;
                }
            }
            tiles[i].state = TileState::Expanded;
        }
        LayoutOp::Collapse { tile } => {
            let i = find(&tiles, tile)?;
            tiles[i].state = TileState::Collapsed;
        }
        LayoutOp::Restore { tile } => {
            let i = find(&tiles, tile)?;
            tiles[i].state = TileState::Normal;
        }
    }
    match device {
        Device::Pc => settle(&mut tiles, pinned.as_deref()),
        Device::Phone => stack_phone(&mut tiles),
    }
    Ok(Layout { tiles })
}

fn default_title(kind: TileKind, scope: &str) -> String {
    match kind {
        TileKind::Weather => "Weather".into(),
        TileKind::TopStory => "Most covered".into(),
        TileKind::Ticker => "Latest".into(),
        TileKind::Player => "YouTube".into(),
        TileKind::Search => "YouTube search".into(),
        TileKind::Headlines => match scope {
            "world" => "World".into(),
            "india" => "India".into(),
            "local" => "Bengaluru & Karnataka".into(),
            "sport" => "Sport".into(),
            other => other.trim_start_matches("region:").to_uppercase(),
        },
    }
}

fn clean_id(id: &str) -> String {
    id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(40).collect()
}

fn clamp(t: &mut Tile) {
    t.w = t.w.clamp(1, COLS);
    t.h = t.h.clamp(1, MAX_ROWS);
    t.x = t.x.min(COLS - t.w);
    t.y = t.y.min(MAX_Y);
}

fn overlaps(a: &Tile, b: &Tile) -> bool {
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.rows() && b.y < a.y + a.rows()
}

/// Resolve overlaps (the pinned tile keeps its place, others move down), then float
/// every tile up as far as it goes, keeping the reading order.
fn settle(tiles: &mut Vec<Tile>, pinned: Option<&str>) {
    let mut order: Vec<Tile> = std::mem::take(tiles);
    order.sort_by_key(|t| (Some(t.id.as_str()) != pinned, t.y, t.x));
    let mut placed: Vec<Tile> = Vec::with_capacity(order.len());
    for mut t in order {
        while placed.iter().any(|p| overlaps(p, &t)) && t.y < MAX_Y {
            t.y += 1;
        }
        placed.push(t);
    }
    // Float up: in reading order, each tile rises while the space above is free.
    placed.sort_by_key(|t| (t.y, t.x));
    let mut settled: Vec<Tile> = Vec::with_capacity(placed.len());
    for mut t in placed {
        while t.y > 0 {
            let mut up = t.clone();
            up.y -= 1;
            if settled.iter().any(|p| overlaps(p, &up)) {
                break;
            }
            t = up;
        }
        settled.push(t);
    }
    settled.sort_by_key(|t| (t.y, t.x));
    *tiles = settled;
}

/// One column: full width, stacked in the given order.
fn stack_phone(tiles: &mut [Tile]) {
    let mut y = 0;
    for t in tiles {
        t.x = 0;
        t.w = COLS;
        t.y = y;
        y += t.rows();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn no_overlaps(l: &Layout) -> bool {
        l.tiles.iter().enumerate().all(|(i, a)| l.tiles.iter().skip(i + 1).all(|b| !overlaps(a, b)))
    }

    fn get<'a>(l: &'a Layout, id: &str) -> &'a Tile {
        l.tiles.iter().find(|t| t.id == id).unwrap()
    }

    #[test]
    fn default_boards_are_valid() {
        let pc = default_layout(Device::Pc);
        assert!(no_overlaps(&pc));
        assert_eq!(validate_layout(&pc, Device::Pc).unwrap(), pc);
        let phone = default_layout(Device::Phone);
        let order: Vec<&str> = phone.tiles.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(&order[..5], ["t-weather", "t-top", "t-india", "t-local", "t-player"]);
        assert!(phone.tiles.iter().all(|t| t.w == COLS && t.x == 0));
    }

    #[test]
    fn search_tile_can_be_added_on_both_boards() {
        for device in [Device::Pc, Device::Phone] {
            let base = default_layout(device);
            let op = LayoutOp::Add { kind: TileKind::Search, scope: None, title: None, x: Some(0), y: Some(0), w: None, h: None };
            let l = apply(&base, &op, device).unwrap();
            let t = get(&l, "t-search");
            assert_eq!(t.kind, TileKind::Search);
            assert_eq!(t.title, "YouTube search");
            assert!(no_overlaps(&l));
            assert_eq!(validate_layout(&l, device).unwrap(), l);
        }
    }

    #[test]
    fn moving_weather_to_top_right_pushes_others_aside() {
        let pc = default_layout(Device::Pc);
        let l = apply(&pc, &LayoutOp::Move { tile: "t-weather".into(), x: 8, y: 0 }, Device::Pc).unwrap();
        let w = get(&l, "t-weather");
        assert_eq!((w.x, w.y), (8, 0));
        assert!(no_overlaps(&l));
        assert_eq!(l.tiles.len(), 9);
    }

    #[test]
    fn both_default_boards_end_with_a_sport_tile() {
        let pc = default_layout(Device::Pc);
        let sport = get(&pc, "t-sport");
        assert_eq!((sport.kind, sport.scope.as_str(), sport.title.as_str()), (TileKind::Headlines, "sport", "Sport"));
        assert_eq!((sport.w, sport.h), (4, 4));
        // It is last: below every tile that was already there.
        let lowest = pc.tiles.iter().filter(|t| t.id != "t-sport").map(|t| t.y + t.rows()).max().unwrap();
        assert!(sport.y >= lowest);
        assert!(no_overlaps(&pc));
        assert_eq!(validate_layout(&pc, Device::Pc).unwrap(), pc);
        // On the phone it is the last tile in the one-column stack, full width.
        let phone = default_layout(Device::Phone);
        let last = phone.tiles.last().unwrap();
        assert_eq!((last.id.as_str(), last.scope.as_str()), ("t-sport", "sport"));
        assert!(last.x == 0 && last.w == COLS);
        assert!(no_overlaps(&phone));
        // Adding one by hand (room_tile add type sport) makes the same kind of tile, titled Sport.
        let without = Layout { tiles: pc.tiles.into_iter().filter(|t| t.id != "t-sport").collect() };
        let l = apply(&without, &LayoutOp::Add { kind: TileKind::Headlines, scope: Some("sport".into()), title: None, x: None, y: None, w: None, h: None }, Device::Pc).unwrap();
        let added = get(&l, "t-headlines-sport");
        assert_eq!((added.scope.as_str(), added.title.as_str()), ("sport", "Sport"));
        assert!(no_overlaps(&l));
    }

    #[test]
    fn two_players_by_default_side_by_side_on_the_pc() {
        let pc = default_layout(Device::Pc);
        let (a, b) = (get(&pc, "t-player"), get(&pc, "t-player-2"));
        assert_eq!((a.y, b.y, a.w, b.w), (b.y, a.y, 6, 6));
        assert_eq!((a.x, b.x), (0, 6));
        assert_eq!((a.title.as_str(), b.title.as_str()), ("YouTube 1", "YouTube 2"));
        assert!(no_overlaps(&pc));
        let phone = default_layout(Device::Phone);
        let ids: Vec<&str> = phone.tiles.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(&ids[4..6], ["t-player", "t-player-2"]);
        assert!(no_overlaps(&phone));
    }

    #[test]
    fn a_third_player_is_added_and_a_fourth_refused() {
        for device in [Device::Pc, Device::Phone] {
            let add = LayoutOp::Add { kind: TileKind::Player, scope: None, title: None, x: None, y: None, w: None, h: None };
            let l = apply(&default_layout(device), &add, device).unwrap();
            let third = get(&l, "t-player-3");
            assert_eq!(third.title, "YouTube 3");
            // The first two are untouched apart from where they sit.
            assert_eq!(get(&l, "t-player").title, "YouTube 1");
            let err = apply(&l, &add, device).unwrap_err();
            assert!(err.contains("three players"), "{err}");
            // Removing one frees its id for the next.
            let l = apply(&l, &LayoutOp::Remove { tile: "t-player-2".into() }, device).unwrap();
            let l = apply(&l, &add, device).unwrap();
            assert!(l.tiles.iter().any(|t| t.id == "t-player-2"));
            assert_eq!(validate_layout(&l, device).unwrap(), l);
        }
    }

    #[test]
    fn player_tiles_have_known_ids() {
        let mut pc = default_layout(Device::Pc);
        pc.tiles.iter_mut().find(|t| t.id == "t-player-2").unwrap().id = "t-player-9".into();
        assert!(validate_layout(&pc, Device::Pc).is_err());
    }

    #[test]
    fn an_old_one_player_layout_gets_the_second_player_once() {
        for device in [Device::Pc, Device::Phone] {
            let mut old = default_layout(device);
            old.tiles.retain(|t| t.id != "t-player-2");
            let l = add_second_player(&old, device).unwrap();
            assert_eq!(l.tiles.iter().filter(|t| t.kind == TileKind::Player).count(), 2);
            assert!(l.tiles.iter().any(|t| t.id == "t-player-2"));
            assert!(no_overlaps(&l));
            assert!(add_second_player(&l, device).is_none());
            // A layout without any player stays as the user left it.
            old.tiles.retain(|t| t.kind != TileKind::Player);
            assert!(add_second_player(&old, device).is_none());
        }
    }

    #[test]
    fn resize_and_expand() {
        let pc = default_layout(Device::Pc);
        let l = apply(&pc, &LayoutOp::Resize { tile: "t-player".into(), w: 8, h: 8 }, Device::Pc).unwrap();
        let p = get(&l, "t-player");
        assert_eq!((p.w, p.h), (8, 8));
        assert!(no_overlaps(&l));
        let l = apply(&l, &LayoutOp::Expand { tile: "t-player".into() }, Device::Pc).unwrap();
        let l = apply(&l, &LayoutOp::Expand { tile: "t-top".into() }, Device::Pc).unwrap();
        assert_eq!(l.tiles.iter().filter(|t| t.state == TileState::Expanded).count(), 1);
        assert_eq!(get(&l, "t-top").state, TileState::Expanded);
        let l = apply(&l, &LayoutOp::Restore { tile: "t-top".into() }, Device::Pc).unwrap();
        assert!(l.tiles.iter().all(|t| t.state == TileState::Normal));
    }

    #[test]
    fn oversize_values_are_clamped() {
        let pc = default_layout(Device::Pc);
        let l = apply(&pc, &LayoutOp::Resize { tile: "t-top".into(), w: 99, h: 99 }, Device::Pc).unwrap();
        let t = get(&l, "t-top");
        assert_eq!((t.x, t.w, t.h), (0, 12, MAX_ROWS));
        assert!(no_overlaps(&l));
    }

    #[test]
    fn add_remove_and_collapse() {
        let pc = default_layout(Device::Pc);
        let l = apply(&pc, &LayoutOp::Add { kind: TileKind::Headlines, scope: Some("region:JP".into()), title: None, x: None, y: Some(0), w: None, h: None }, Device::Pc).unwrap();
        let jp = l.tiles.iter().find(|t| t.scope == "region:jp").unwrap();
        assert_eq!(jp.id, "t-headlines-region-jp");
        assert_eq!(jp.title, "JP");
        assert!(no_overlaps(&l));
        let l = apply(&l, &LayoutOp::Add { kind: TileKind::Headlines, scope: Some("region:JP".into()), title: None, x: None, y: None, w: None, h: None }, Device::Pc).unwrap();
        assert!(l.tiles.iter().any(|t| t.id == "t-headlines-region-jp-2"));
        let l = apply(&l, &LayoutOp::Remove { tile: "t-ticker".into() }, Device::Pc).unwrap();
        assert!(!l.tiles.iter().any(|t| t.id == "t-ticker"));
        let l = apply(&l, &LayoutOp::Collapse { tile: "t-weather".into() }, Device::Pc).unwrap();
        assert_eq!(get(&l, "t-weather").rows(), 1);
        assert!(no_overlaps(&l));
        assert!(apply(&l, &LayoutOp::Remove { tile: "t-nope".into() }, Device::Pc).is_err());
        assert_eq!(apply(&l, &LayoutOp::Reset, Device::Pc).unwrap(), default_layout(Device::Pc));
    }

    #[test]
    fn phone_moves_reorder() {
        let phone = default_layout(Device::Phone);
        let l = apply(&phone, &LayoutOp::Move { tile: "t-player".into(), x: 0, y: 0 }, Device::Phone).unwrap();
        assert_eq!(l.tiles[0].id, "t-player");
        assert_eq!(l.tiles[1].id, "t-weather");
        assert!(no_overlaps(&l));
    }

    #[test]
    fn bad_layouts_are_refused_or_tidied() {
        let mut pc = default_layout(Device::Pc);
        pc.tiles[1].id = pc.tiles[0].id.clone();
        assert!(validate_layout(&pc, Device::Pc).is_err());
        let mut pc = default_layout(Device::Pc);
        for t in &mut pc.tiles {
            t.x = 0;
            t.y = 0;
            t.state = TileState::Expanded;
        }
        let l = validate_layout(&pc, Device::Pc).unwrap();
        assert!(no_overlaps(&l));
        assert_eq!(l.tiles.iter().filter(|t| t.state == TileState::Expanded).count(), 1);
    }

    #[test]
    fn ops_parse_from_json() {
        let op: LayoutOp = serde_json::from_str(r#"{"action":"move","tile":"t-weather","x":8,"y":0}"#).unwrap();
        assert_eq!(op, LayoutOp::Move { tile: "t-weather".into(), x: 8, y: 0 });
        let op: LayoutOp = serde_json::from_str(r#"{"action":"add","type":"headlines","scope":"india"}"#).unwrap();
        assert!(matches!(op, LayoutOp::Add { kind: TileKind::Headlines, .. }));
        assert!(serde_json::from_str::<LayoutOp>(r#"{"action":"explode"}"#).is_err());
    }
}
