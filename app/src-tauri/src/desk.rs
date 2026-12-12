//! Window geometry for Jarvis's own task windows: named positions, snapping,
//! presets, layouts and clamping. Pure functions on physical pixels so they
//! can be tested without a desktop. `wm.rs` applies the results to real
//! windows.
//!
//! Conventions:
//! - Every `Rect` here is the *visible* window rectangle in physical desktop
//!   pixels (what the user sees, without Windows' invisible resize borders).
//! - What the brain sends and receives is in logical pixels (physical divided
//!   by the monitor's scale), relative to the top-left of that monitor's work
//!   area (the screen minus the taskbar). So 100%, 125% and 150% scaling give
//!   the same numbers for the same layout.

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

impl Rect {
    pub const fn new(x: i32, y: i32, w: i32, h: i32) -> Self {
        Rect { x, y, w, h }
    }
    fn right(&self) -> i32 {
        self.x + self.w
    }
    fn bottom(&self) -> i32 {
        self.y + self.h
    }
    fn overlap(&self, other: &Rect) -> i64 {
        let w = (self.right().min(other.right()) - self.x.max(other.x)).max(0) as i64;
        let h = (self.bottom().min(other.bottom()) - self.y.max(other.y)).max(0) as i64;
        w * h
    }
    pub fn center(&self) -> (i32, i32) {
        (self.x + self.w / 2, self.y + self.h / 2)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Screen {
    pub index: usize,
    pub name: String,
    pub primary: bool,
    /// Whole monitor, physical pixels.
    pub bounds: Rect,
    /// Monitor minus the taskbar, physical pixels.
    pub work: Rect,
    /// 1.0 = 100%, 1.25 = 125%, 1.5 = 150%.
    pub scale: f64,
}

impl Screen {
    pub fn px(&self, logical: f64) -> i32 {
        (logical * self.scale).round() as i32
    }
    pub fn dip(&self, physical: i32) -> i32 {
        (physical as f64 / self.scale).round() as i32
    }
    /// A visible rect as the brain sees it: logical, relative to the work area.
    pub fn to_logical(&self, r: Rect) -> Rect {
        Rect::new(self.dip(r.x - self.work.x), self.dip(r.y - self.work.y), self.dip(r.w), self.dip(r.h))
    }
    /// The reverse of `to_logical`.
    pub fn to_physical(&self, r: Rect) -> Rect {
        Rect::new(self.work.x + self.px(r.x as f64), self.work.y + self.px(r.y as f64), self.px(r.w as f64), self.px(r.h as f64))
    }
    pub fn min_size(&self) -> (i32, i32) {
        (self.px(MIN_W), self.px(MIN_H))
    }
}

/// Smallest size Jarvis will make a window, in logical pixels.
pub const MIN_W: f64 = 240.0;
pub const MIN_H: f64 = 160.0;
/// Size of a new window when nothing is remembered for its title.
pub const DEFAULT_SIZE: (f64, f64) = (560.0, 460.0);
/// A new Morning Room: room for three columns of tiles.
pub const ROOM_SIZE: (f64, f64) = (1180.0, 780.0);
const CASCADE_STEP: f64 = 32.0;

/// Size presets in logical pixels, smallest first.
pub const PRESETS: &[(&str, f64, f64)] = &[("small", 400.0, 300.0), ("medium", 640.0, 480.0), ("large", 960.0, 720.0)];

/// Keep a window inside the work area: shrink it if it is larger, never
/// smaller than the minimum (or the work area itself), then slide it back in.
pub fn clamp(r: Rect, s: &Screen) -> Rect {
    let (min_w, min_h) = s.min_size();
    let w = r.w.max(min_w).min(s.work.w).max(1);
    let h = r.h.max(min_h).min(s.work.h).max(1);
    let x = r.x.clamp(s.work.x, s.work.right() - w);
    let y = r.y.clamp(s.work.y, s.work.bottom() - h);
    Rect::new(x, y, w, h)
}

/// Named spots for move_window. Corners and center keep the window's size;
/// halves fill that half of the work area.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Spot {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
    Center,
    LeftHalf,
    RightHalf,
    TopHalf,
    BottomHalf,
    TopLeftQuarter,
    TopRightQuarter,
    BottomLeftQuarter,
    BottomRightQuarter,
}

impl Spot {
    pub fn parse_position(name: &str) -> Option<Spot> {
        Some(match name {
            "top-left" => Spot::TopLeft,
            "top-right" => Spot::TopRight,
            "bottom-left" => Spot::BottomLeft,
            "bottom-right" => Spot::BottomRight,
            "center" => Spot::Center,
            "left-half" => Spot::LeftHalf,
            "right-half" => Spot::RightHalf,
            "top-half" => Spot::TopHalf,
            "bottom-half" => Spot::BottomHalf,
            _ => return None,
        })
    }

    /// Windows-style snap targets. `None` for "maximize", which is a window state.
    pub fn parse_snap(name: &str) -> Option<Option<Spot>> {
        Some(Some(match name {
            "left" => Spot::LeftHalf,
            "right" => Spot::RightHalf,
            "top-left" => Spot::TopLeftQuarter,
            "top-right" => Spot::TopRightQuarter,
            "bottom-left" => Spot::BottomLeftQuarter,
            "bottom-right" => Spot::BottomRightQuarter,
            "maximize" => return Some(None),
            _ => return None,
        }))
    }
}

/// Where a window of `size` (physical) goes for `spot` on screen `s`.
pub fn place(spot: Spot, size: (i32, i32), s: &Screen) -> Rect {
    let wa = s.work;
    let (hw, hh) = (wa.w / 2, wa.h / 2);
    let sized = |x: i32, y: i32| {
        let r = clamp(Rect::new(0, 0, size.0, size.1), s);
        let x = match x {
            0 => wa.x,
            1 => wa.x + (wa.w - r.w) / 2,
            _ => wa.right() - r.w,
        };
        let y = match y {
            0 => wa.y,
            1 => wa.y + (wa.h - r.h) / 2,
            _ => wa.bottom() - r.h,
        };
        Rect::new(x, y, r.w, r.h)
    };
    match spot {
        Spot::TopLeft => sized(0, 0),
        Spot::TopRight => sized(2, 0),
        Spot::BottomLeft => sized(0, 2),
        Spot::BottomRight => sized(2, 2),
        Spot::Center => sized(1, 1),
        // The second half takes the odd pixel so the two halves meet exactly.
        Spot::LeftHalf => Rect::new(wa.x, wa.y, hw, wa.h),
        Spot::RightHalf => Rect::new(wa.x + hw, wa.y, wa.w - hw, wa.h),
        Spot::TopHalf => Rect::new(wa.x, wa.y, wa.w, hh),
        Spot::BottomHalf => Rect::new(wa.x, wa.y + hh, wa.w, wa.h - hh),
        Spot::TopLeftQuarter => Rect::new(wa.x, wa.y, hw, hh),
        Spot::TopRightQuarter => Rect::new(wa.x + hw, wa.y, wa.w - hw, hh),
        Spot::BottomLeftQuarter => Rect::new(wa.x, wa.y + hh, hw, wa.h - hh),
        Spot::BottomRightQuarter => Rect::new(wa.x + hw, wa.y + hh, wa.w - hw, wa.h - hh),
    }
}

/// Resolve a preset name to a logical size. "bigger" and "smaller" step to the
/// next preset that is noticeably (20%) wider or narrower than the window now.
pub fn preset_size(name: &str, current_logical_w: i32) -> Option<(&'static str, f64, f64)> {
    let cur = current_logical_w as f64;
    match name {
        "bigger" => Some(*PRESETS.iter().find(|p| p.1 > cur * 1.2).unwrap_or(PRESETS.last().unwrap())),
        "smaller" => Some(*PRESETS.iter().rev().find(|p| p.1 < cur / 1.2).unwrap_or(&PRESETS[0])),
        _ => PRESETS.iter().find(|p| p.0 == name).copied(),
    }
}

/// Resize keeping the top-left corner where it is, then keep it on screen.
pub fn resize(current: Rect, size: (i32, i32), s: &Screen) -> Rect {
    clamp(Rect::new(current.x, current.y, size.0, size.1), s)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layout {
    Cascade,
    /// Rows, one above the other (Windows' "tile horizontally").
    TileHorizontal,
    /// Columns, side by side (Windows' "tile vertically").
    TileVertical,
    Grid,
}

impl Layout {
    pub fn parse(name: &str) -> Option<Layout> {
        Some(match name {
            "cascade" => Layout::Cascade,
            "tile-horizontal" => Layout::TileHorizontal,
            "tile-vertical" => Layout::TileVertical,
            "grid" => Layout::Grid,
            _ => return None,
        })
    }
}

/// Split `total` pixels into `n` parts that add up exactly.
fn split(start: i32, total: i32, n: usize) -> Vec<(i32, i32)> {
    let n = n.max(1) as i32;
    (0..n).map(|i| (start + total * i / n, total * (i + 1) / n - total * i / n)).collect()
}

/// Rectangles for `n` windows on screen `s`, in window order.
pub fn arrange(layout: Layout, n: usize, s: &Screen) -> Vec<Rect> {
    if n == 0 {
        return Vec::new();
    }
    let wa = s.work;
    let (min_w, min_h) = s.min_size();
    match layout {
        Layout::Cascade => {
            let w = (wa.w * 3 / 5).max(min_w.min(wa.w));
            let h = (wa.h * 3 / 5).max(min_h.min(wa.h));
            let step = s.px(CASCADE_STEP).max(1);
            // Wrap back to the corner when the next window would leave the work area.
            let fit = (((wa.w - w).min(wa.h - h)) / step).max(0) as usize + 1;
            (0..n).map(|i| {
                let k = (i % fit) as i32;
                clamp(Rect::new(wa.x + k * step, wa.y + k * step, w, h), s)
            }).collect()
        }
        // Too many columns or rows to stay above the minimum size: use a grid.
        Layout::TileVertical if wa.w / n as i32 >= min_w => {
            split(wa.x, wa.w, n).into_iter().map(|(x, w)| Rect::new(x, wa.y, w, wa.h)).collect()
        }
        Layout::TileHorizontal if wa.h / n as i32 >= min_h => {
            split(wa.y, wa.h, n).into_iter().map(|(y, h)| Rect::new(wa.x, y, wa.w, h)).collect()
        }
        Layout::TileVertical | Layout::TileHorizontal | Layout::Grid => {
            let cols = (n as f64).sqrt().ceil() as usize;
            let rows = n.div_ceil(cols);
            let row_spans = split(wa.y, wa.h, rows);
            let mut out = Vec::with_capacity(n);
            for (r, (y, h)) in row_spans.into_iter().enumerate() {
                // The last row may hold fewer windows; they share its full width.
                let in_row = if r == rows - 1 { n - cols * (rows - 1) } else { cols };
                for (x, w) in split(wa.x, wa.w, in_row) {
                    out.push(Rect::new(x, y, w, h));
                }
            }
            out
        }
    }
}

/// Which screen a window is on: the one it overlaps most, else the nearest.
pub fn screen_of(r: Rect, screens: &[Screen]) -> usize {
    if let Some((i, area)) = screens.iter().enumerate().map(|(i, s)| (i, s.bounds.overlap(&r))).max_by_key(|&(_, a)| a) {
        if area > 0 {
            return i;
        }
    }
    let (cx, cy) = r.center();
    screens
        .iter()
        .enumerate()
        .min_by_key(|(_, s)| {
            let (sx, sy) = s.bounds.center();
            ((sx - cx) as i64).pow(2) + ((sy - cy) as i64).pow(2)
        })
        .map(|(i, _)| i)
        .unwrap_or(0)
}

/// Where a brand-new window goes: its remembered place if it still fits a
/// monitor, else centered on the primary monitor, nudged per open window.
pub fn initial_place(open_count: usize, s: &Screen) -> Rect {
    initial_place_sized(open_count, s, DEFAULT_SIZE)
}

/// The same, for a window of a given logical size (a Morning Room is bigger).
pub fn initial_place_sized(open_count: usize, s: &Screen, size: (f64, f64)) -> Rect {
    let size = (s.px(size.0), s.px(size.1));
    let base = place(Spot::Center, size, s);
    let step = s.px(CASCADE_STEP) * (open_count % 8) as i32;
    clamp(Rect::new(base.x + step, base.y + step, base.w, base.h), s)
}

/// One frame of a move/resize animation, `t` from 0 to 1, eased out.
pub fn tween(from: Rect, to: Rect, t: f64) -> Rect {
    let e = 1.0 - (1.0 - t.clamp(0.0, 1.0)).powi(3);
    let lerp = |a: i32, b: i32| a + ((b - a) as f64 * e).round() as i32;
    Rect::new(lerp(from.x, to.x), lerp(from.y, to.y), lerp(from.w, to.w), lerp(from.h, to.h))
}

// ── the orb window ───────────────────────────────────────────────────────
//
// The orb window is not a task window: it has its own sizes per state and no
// minimum size, and what we remember is where the *orb itself* is (its
// centre), so it stays put when the window grows into the normal view or
// shrinks back to just the circle.

/// One layout of the orb window, in logical pixels: the window size and where
/// the centre of the orb sits inside it. Keep these in step with `orb.css`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OrbLayout {
    pub size: (f64, f64),
    pub orb_center: (f64, f64),
}

/// Orb only: the glowing circle (84 px) plus 42 px round it, so its glow fades out round
/// instead of being cut off by the window's square edge.
pub const ORB_MINI: OrbLayout = OrbLayout { size: (168.0, 168.0), orb_center: (84.0, 84.0) };
/// Orb with its status line, reply, approval card and message box.
pub const ORB_NORMAL: OrbLayout = OrbLayout { size: (300.0, 440.0), orb_center: (150.0, 105.0) };
/// The most the grip under the reply can add to the normal view, logical px.
pub const REPLY_EXTRA_MAX: f64 = 600.0;
/// A reply height from the page or the prefs file, made safe: whole px in 0..=600, else 0.
pub fn reply_extra(v: f64) -> f64 {
    if v.is_finite() { v.clamp(0.0, REPLY_EXTRA_MAX).round() } else { 0.0 }
}
/// The normal orb layout with the reply area grown by `extra` logical px (0 = as shipped).
/// Only the height changes and the orb keeps its place, so the window grows downwards.
pub fn orb_normal_with(extra: f64) -> OrbLayout {
    OrbLayout { size: (ORB_NORMAL.size.0, ORB_NORMAL.size.1 + reply_extra(extra)), orb_center: ORB_NORMAL.orb_center }
}
/// The tray pulled out beside the normal view (tray.js): its width, logical px.
pub const SIDE_TRAY_W: f64 = 340.0;
/// Which side of the orb the tray is pulled out on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Left,
    Right,
}
impl Side {
    pub fn as_str(self) -> &'static str {
        match self {
            Side::Left => "left",
            Side::Right => "right",
        }
    }
}
/// A layout with the tray pulled out: the window is wider by the tray, and on the left the orb's
/// centre moves right by as much, so the orb stays where it is on screen and only the tray is new.
pub fn with_side(l: OrbLayout, side: Option<Side>) -> OrbLayout {
    match side {
        None => l,
        Some(Side::Left) => OrbLayout { size: (l.size.0 + SIDE_TRAY_W, l.size.1), orb_center: (l.orb_center.0 + SIDE_TRAY_W, l.orb_center.1) },
        Some(Side::Right) => OrbLayout { size: (l.size.0 + SIDE_TRAY_W, l.size.1), orb_center: l.orb_center },
    }
}
/// Pull out on the left (the orb usually sits at the right of the screen) when there is room
/// for the tray there, else on the right.
pub fn side_for(center: (i32, i32), l: &OrbLayout, s: &Screen) -> Side {
    let left_edge = center.0 - s.px(l.orb_center.0) - s.px(SIDE_TRAY_W);
    if left_edge >= s.work.x { Side::Left } else { Side::Right }
}
/// How close (logical px) to a screen edge the orb window snaps flush to it.
pub const ORB_SNAP: f64 = 20.0;

/// Keep a window's size (shrinking only if it is bigger than the work area)
/// and slide it fully inside the work area.
pub fn fit(r: Rect, s: &Screen) -> Rect {
    let w = r.w.min(s.work.w).max(1);
    let h = r.h.min(s.work.h).max(1);
    Rect::new(r.x.clamp(s.work.x, s.work.right() - w), r.y.clamp(s.work.y, s.work.bottom() - h), w, h)
}

/// Pull a window flush against any work-area edge it is within `dist`
/// physical pixels of (outside the edge counts too).
pub fn snap_edges(r: Rect, s: &Screen, dist: i32) -> Rect {
    let wa = s.work;
    let mut out = r;
    if (r.x - wa.x).abs() <= dist {
        out.x = wa.x;
    } else if (wa.right() - r.right()).abs() <= dist {
        out.x = wa.right() - r.w;
    }
    if (r.y - wa.y).abs() <= dist {
        out.y = wa.y;
    } else if (wa.bottom() - r.bottom()).abs() <= dist {
        out.y = wa.bottom() - r.h;
    }
    out
}

/// The screen a point is on (or nearest to).
pub fn screen_at(p: (i32, i32), screens: &[Screen]) -> usize {
    screen_of(Rect::new(p.0, p.1, 1, 1), screens)
}

/// The window rect (physical) that puts the orb's centre at `center`
/// (physical) for `layout` on `s`, kept fully on screen.
pub fn orb_window(center: (i32, i32), layout: &OrbLayout, s: &Screen) -> Rect {
    let (w, h) = (s.px(layout.size.0), s.px(layout.size.1));
    let (ox, oy) = (s.px(layout.orb_center.0), s.px(layout.orb_center.1));
    fit(Rect::new(center.0 - ox, center.1 - oy, w, h), s)
}

/// Where the orb's centre is for a window rect in `layout` on `s`.
pub fn orb_center(r: Rect, layout: &OrbLayout, s: &Screen) -> (i32, i32) {
    (r.x + s.px(layout.orb_center.0), r.y + s.px(layout.orb_center.1))
}

/// After a drag: give the window its proper size for this monitor's
/// scaling, snap it to nearby edges and keep it fully on screen.
pub fn settle_orb(r: Rect, layout: &OrbLayout, s: &Screen) -> Rect {
    let sized = Rect::new(r.x, r.y, s.px(layout.size.0), s.px(layout.size.1));
    fit(snap_edges(sized, s, s.px(ORB_SNAP)), s)
}

/// Size of an artifact panel when it opens, logical px.
pub const DOCK_SIZE: (f64, f64) = (720.0, 640.0);
const DOCK_GAP: f64 = 8.0;

/// Where an artifact panel opens: docked beside the orb's window (its chat), on the
/// right if it fits, else on the left, else on the wider side, shrunk to fit. With
/// the orb maximized (chat filling the screen) it takes the right 45% of the screen.
pub fn dock_beside(orb: Rect, maximized: bool, s: &Screen) -> Rect {
    let work = s.work;
    if maximized {
        let w = ((work.w as f64 * 0.45) as i32).max(s.px(480.0)).min(work.w);
        return Rect::new(work.x + work.w - w, work.y, w, work.h);
    }
    let gap = s.px(DOCK_GAP);
    let want_w = s.px(DOCK_SIZE.0);
    let h = orb.h.max(s.px(DOCK_SIZE.1)).min(work.h);
    let right_room = work.x + work.w - (orb.x + orb.w + gap);
    let left_room = orb.x - gap - work.x;
    let (x, w) = if right_room >= want_w {
        (orb.x + orb.w + gap, want_w)
    } else if left_room >= want_w {
        (orb.x - gap - want_w, want_w)
    } else if right_room >= left_room {
        let w = right_room.max(s.px(MIN_W));
        (orb.x + orb.w + gap, w)
    } else {
        let w = left_room.max(s.px(MIN_W));
        (orb.x - gap - w, w)
    };
    // Top aligned with the orb's window, kept on screen.
    clamp(Rect::new(x, orb.y, w, h), s)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 1920x1080 at 100% with a 48 px taskbar at the bottom.
    fn screen100() -> Screen {
        Screen { index: 0, name: "A".into(), primary: true, bounds: Rect::new(0, 0, 1920, 1080), work: Rect::new(0, 0, 1920, 1032), scale: 1.0 }
    }
    /// 2560x1440 at 150% to the right of it, taskbar 72 px (48 logical).
    fn screen150() -> Screen {
        Screen { index: 1, name: "B".into(), primary: false, bounds: Rect::new(1920, 0, 2560, 1440), work: Rect::new(1920, 0, 2560, 1368), scale: 1.5 }
    }

    #[test]
    fn top_right_is_flush_with_the_corner() {
        let s = screen100();
        let r = place(Spot::TopRight, (400, 300), &s);
        assert_eq!(r, Rect::new(1520, 0, 400, 300));
        assert_eq!(s.to_logical(r), Rect::new(1520, 0, 400, 300));
    }

    #[test]
    fn bottom_corners_leave_the_taskbar_alone() {
        let s = screen100();
        assert_eq!(place(Spot::BottomLeft, (400, 300), &s), Rect::new(0, 732, 400, 300));
        let s = screen150();
        let r = place(Spot::BottomRight, (600, 450), &s);
        assert_eq!(r.x + r.w, 1920 + 2560);
        assert_eq!(r.y + r.h, 1368);
    }

    #[test]
    fn halves_and_quarters_cover_the_work_area_exactly() {
        let mut s = screen100();
        s.work = Rect::new(0, 0, 1921, 1033); // odd sizes
        let l = place(Spot::LeftHalf, (1, 1), &s);
        let r = place(Spot::RightHalf, (1, 1), &s);
        assert_eq!(l.w + r.w, 1921);
        assert_eq!(l.x + l.w, r.x);
        let tl = place(Spot::TopLeftQuarter, (1, 1), &s);
        let br = place(Spot::BottomRightQuarter, (1, 1), &s);
        assert_eq!((tl.w + br.w, tl.h + br.h), (1921, 1033));
    }

    #[test]
    fn clamp_brings_windows_back_on_screen_and_enforces_minimum() {
        let s = screen100();
        assert_eq!(clamp(Rect::new(-500, -20, 400, 300), &s), Rect::new(0, 0, 400, 300));
        assert_eq!(clamp(Rect::new(1800, 1000, 400, 300), &s), Rect::new(1520, 732, 400, 300));
        assert_eq!(clamp(Rect::new(10, 10, 5, 5), &s), Rect::new(10, 10, 240, 160));
        assert_eq!(clamp(Rect::new(0, 0, 5000, 5000), &s), Rect::new(0, 0, 1920, 1032));
        let s = screen150();
        assert_eq!(clamp(Rect::new(1920, 0, 10, 10), &s), Rect::new(1920, 0, 360, 240));
    }

    #[test]
    fn logical_coordinates_are_the_same_at_any_scale() {
        let s = screen150();
        let logical = Rect::new(100, 50, 400, 300);
        let phys = s.to_physical(logical);
        assert_eq!(phys, Rect::new(2070, 75, 600, 450));
        assert_eq!(s.to_logical(phys), logical);
        let s125 = Screen { scale: 1.25, ..screen100() };
        assert_eq!(s125.to_logical(s125.to_physical(logical)), logical);
    }

    #[test]
    fn presets_step_up_and_down() {
        assert_eq!(preset_size("medium", 0).unwrap().0, "medium");
        assert_eq!(preset_size("bigger", 560).unwrap().0, "large");
        assert_eq!(preset_size("bigger", 400).unwrap().0, "medium");
        assert_eq!(preset_size("bigger", 960).unwrap().0, "large");
        assert_eq!(preset_size("smaller", 560).unwrap().0, "small");
        assert_eq!(preset_size("smaller", 960).unwrap().0, "medium");
        assert!(preset_size("huge", 0).is_none());
    }

    #[test]
    fn resize_keeps_the_corner_and_stays_on_screen() {
        let s = screen100();
        assert_eq!(resize(Rect::new(100, 100, 400, 300), (640, 480), &s), Rect::new(100, 100, 640, 480));
        assert_eq!(resize(Rect::new(1500, 900, 400, 300), (960, 720), &s), Rect::new(960, 312, 960, 720));
    }

    #[test]
    fn tile_vertical_puts_windows_side_by_side() {
        let s = screen100();
        let r = arrange(Layout::TileVertical, 3, &s);
        assert_eq!(r, vec![Rect::new(0, 0, 640, 1032), Rect::new(640, 0, 640, 1032), Rect::new(1280, 0, 640, 1032)]);
        let r = arrange(Layout::TileHorizontal, 2, &s);
        assert_eq!(r, vec![Rect::new(0, 0, 1920, 516), Rect::new(0, 516, 1920, 516)]);
    }

    #[test]
    fn too_many_columns_falls_back_to_a_grid() {
        let s = screen100();
        let r = arrange(Layout::TileVertical, 9, &s);
        assert_eq!(r.len(), 9);
        assert!(r.iter().all(|w| w.w == 640 && w.h >= 344));
    }

    #[test]
    fn grid_fills_the_last_row() {
        let s = screen100();
        let r = arrange(Layout::Grid, 5, &s);
        assert_eq!(r.len(), 5);
        assert_eq!(r[3], Rect::new(0, 516, 960, 516));
        assert_eq!(r[4], Rect::new(960, 516, 960, 516));
    }

    #[test]
    fn cascade_stays_on_screen() {
        let s = screen100();
        let r = arrange(Layout::Cascade, 40, &s);
        assert_eq!(r[1].x - r[0].x, 32);
        assert!(r.iter().all(|w| clamp(*w, &s) == *w));
    }

    #[test]
    fn finds_the_monitor_a_window_is_on() {
        let screens = vec![screen100(), screen150()];
        assert_eq!(screen_of(Rect::new(100, 100, 400, 300), &screens), 0);
        assert_eq!(screen_of(Rect::new(1800, 100, 400, 300), &screens), 1);
        assert_eq!(screen_of(Rect::new(-32000, -32000, 160, 28), &screens), 0);
    }

    #[test]
    fn snap_names() {
        assert_eq!(Spot::parse_snap("left"), Some(Some(Spot::LeftHalf)));
        assert_eq!(Spot::parse_snap("maximize"), Some(None));
        assert_eq!(Spot::parse_snap("middle"), None);
        assert_eq!(Spot::parse_position("top-right"), Some(Spot::TopRight));
    }

    #[test]
    fn tween_ends_on_target() {
        let a = Rect::new(0, 0, 100, 100);
        let b = Rect::new(100, 50, 200, 300);
        assert_eq!(tween(a, b, 0.0), a);
        assert_eq!(tween(a, b, 1.0), b);
    }

    #[test]
    fn orb_window_is_never_off_screen() {
        let s = screen100();
        // Orb centre dragged past the top-right corner: the window slides back in.
        let r = orb_window((1990, -40), &ORB_NORMAL, &s);
        assert_eq!(r, Rect::new(1920 - 300, 0, 300, 440));
        // Below the taskbar: back above it.
        let r = orb_window((500, 1075), &ORB_MINI, &s);
        assert_eq!(r.bottom(), 1032);
    }

    #[test]
    fn orb_stays_put_between_mini_and_normal() {
        let s = screen150();
        let center = (3000, 600);
        let normal = orb_window(center, &ORB_NORMAL, &s);
        assert_eq!(orb_center(normal, &ORB_NORMAL, &s), center);
        let mini = orb_window(orb_center(normal, &ORB_NORMAL, &s), &ORB_MINI, &s);
        assert_eq!(orb_center(mini, &ORB_MINI, &s), center);
        // Sizes follow the monitor's scaling: 168 logical = 252 physical at 150%.
        assert_eq!((mini.w, mini.h), (252, 252));
        assert_eq!((normal.w, normal.h), (450, 660));
    }

    #[test]
    fn side_tray_keeps_the_orb_in_place() {
        let s = screen100();
        let n = orb_normal_with(0.0);
        let center = (1700, 500);
        assert_eq!(side_for(center, &n, &s), Side::Left);
        let left = with_side(n, Some(Side::Left));
        let r = orb_window(center, &left, &s);
        assert_eq!(r.w, 640);
        assert_eq!(orb_center(r, &left, &s), center, "the orb does not move");
        assert_eq!(r.x + r.w, orb_window(center, &n, &s).x + 300, "the window grows to the left");
        let near_left = (200, 500);
        assert_eq!(side_for(near_left, &n, &s), Side::Right);
        let right = with_side(n, Some(Side::Right));
        let r = orb_window(near_left, &right, &s);
        assert_eq!(orb_center(r, &right, &s), near_left);
        assert_eq!(r.x, near_left.0 - 150);
        assert_eq!(with_side(n, None), n);
    }

    #[test]
    fn reply_extra_is_clamped_and_whole() {
        assert_eq!(reply_extra(-5.0), 0.0);
        assert_eq!(reply_extra(f64::NAN), 0.0);
        assert_eq!(reply_extra(f64::INFINITY), 0.0);
        assert_eq!(reply_extra(99999.0), REPLY_EXTRA_MAX);
        assert_eq!(reply_extra(120.4), 120.0);
        assert_eq!(orb_normal_with(1e9).size.1, ORB_NORMAL.size.1 + REPLY_EXTRA_MAX);
    }

    #[test]
    fn reply_grip_grows_the_window_downwards_only() {
        let s = screen150();
        let center = (3000, 300);
        let normal = orb_window(center, &ORB_NORMAL, &s);
        let tall = orb_normal_with(200.0);
        let grown = orb_window(center, &tall, &s);
        // Same top-left and orb centre; only the bottom edge moved (200 logical = 300 physical).
        assert_eq!((grown.x, grown.y, grown.w), (normal.x, normal.y, normal.w));
        assert_eq!(grown.h, normal.h + 300);
        assert_eq!(orb_center(grown, &tall, &s), center);
        // A settle after a drag keeps the grown size.
        let settled = settle_orb(grown, &tall, &s);
        assert_eq!((settled.w, settled.h), (grown.w, grown.h));
    }

    #[test]
    fn reply_grip_near_the_taskbar_keeps_the_window_on_screen() {
        let s = screen100();
        let r = orb_window((500, 900), &orb_normal_with(600.0), &s);
        // 1040 logical asked, 1032 of work area: it is cut to fit, never pushed under the taskbar.
        assert_eq!(r.h, 1032);
        assert!(r.y >= s.work.y && r.bottom() <= s.work.bottom(), "{r:?}");
    }

    #[test]
    fn top_right_corner_round_trips_through_logical_coordinates() {
        // What a restart does: remember the centre in logical px from the
        // work area, then turn it back into physical on the same monitor.
        for s in [screen100(), screen150()] {
            let r = settle_orb(Rect::new(s.work.right() - 290, s.work.y + 6, 1, 1), &ORB_NORMAL, &s);
            assert_eq!((r.right(), r.y), (s.work.right(), s.work.y), "snapped flush to the corner");
            let c = orb_center(r, &ORB_NORMAL, &s);
            let logical = (s.dip(c.0 - s.work.x), s.dip(c.1 - s.work.y));
            let back = (s.work.x + s.px(logical.0 as f64), s.work.y + s.px(logical.1 as f64));
            assert_eq!(orb_window(back, &ORB_NORMAL, &s), r);
        }
    }

    #[test]
    fn snaps_only_near_edges() {
        let s = screen100();
        let near = snap_edges(Rect::new(15, 400, 120, 120), &s, 20);
        assert_eq!(near.x, 0);
        let far = snap_edges(Rect::new(60, 400, 120, 120), &s, 20);
        assert_eq!(far, Rect::new(60, 400, 120, 120));
        let bottom = snap_edges(Rect::new(600, 1032 - 120 - 12, 120, 120), &s, 20);
        assert_eq!(bottom.y, 1032 - 120);
    }

    #[test]
    fn a_point_between_monitors_finds_one() {
        let screens = [screen100(), screen150()];
        assert_eq!(screen_at((2500, 300), &screens), 1);
        assert_eq!(screen_at((-50, 300), &screens), 0);
    }

    #[test]
    fn artifact_panel_docks_beside_the_orb() {
        let s = screen100();
        // Orb (with its chat) on the left: panel to its right, top aligned, 720 wide.
        let orb = Rect::new(100, 200, 300, 440);
        let r = dock_beside(orb, false, &s);
        assert_eq!((r.x, r.y, r.w), (408, 200, 720));
        assert!(r.h >= 640 && r.y + r.h <= 1032);
        // Orb at the bottom right (the default): no room on the right, so on the left.
        let orb = Rect::new(1596, 568, 300, 440);
        let r = dock_beside(orb, false, &s);
        assert_eq!(r.x + r.w, 1596 - 8);
        assert!(r.y >= 0 && r.y + r.h <= 1032, "kept on screen: {r:?}");
        // Orb in the middle of a small screen: the wider side (left here), shrunk.
        let small = Screen { work: Rect::new(0, 0, 1280, 680), bounds: Rect::new(0, 0, 1280, 720), ..screen100() };
        let r = dock_beside(Rect::new(500, 100, 300, 440), false, &small);
        assert_eq!((r.x, r.x + r.w), (0, 492));
        let r = dock_beside(Rect::new(460, 100, 300, 440), false, &small);
        assert_eq!((r.x, r.x + r.w), (768, 1280));
        assert_eq!(r.h, 640);
        // Chat maximized: the right 45% of the screen.
        let r = dock_beside(s.work, true, &s);
        assert_eq!((r.x + r.w, r.y, r.h), (1920, 0, 1032));
        assert_eq!(r.w, 864);
        // 150% scaling: logical sizes scale.
        let b = screen150();
        let r = dock_beside(Rect::new(1920 + 100, 100, 450, 660), false, &b);
        assert_eq!(r.w, 1080);
        assert_eq!(r.x, 1920 + 100 + 450 + 12);
    }
}
