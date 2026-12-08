//! Window manager for Jarvis's own task windows: move, resize, snap, arrange,
//! window state, focus, the list of windows, and the screens. It only ever
//! touches windows it created (labels `w-…` registered here), never the orb
//! and never other apps.
//!
//! Geometry is worked out in `desk.rs`; this file reads monitors and windows
//! from Tauri and applies the result. On Windows, a decorated window has
//! invisible resize borders around it, so the "outer" rectangle Tauri reports
//! is wider than what you see. We measure those borders (DWM extended frame
//! bounds) so "top-right" really is flush with the corner.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

use crate::desk::{self, Layout, Rect, Screen, Spot};

/// Move/resize animation length and frame count (about 150 ms).
const ANIM_FRAMES: u32 = 9;
const ANIM_FRAME_MS: u64 = 16;
const MAX_PLACES: usize = 200;

struct Meta {
    seq: u64,
    title: String,
    /// Last visible rect while the window was neither minimized nor maximized.
    normal: Option<Rect>,
}

/// A remembered spot for a window title, logical and relative to the work
/// area of the named monitor.
#[derive(Clone, Serialize, Deserialize)]
struct Place {
    monitor: String,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    /// Pinned always on top (kept for Morning Room tiles out in their own windows).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    top: bool,
}

/// Where a remembered spot goes now: on its monitor if that is still connected, else on the
/// primary one, always inside the work area.
fn restore_rect(p: &Place, screens: &[Screen]) -> Option<Rect> {
    if screens.is_empty() {
        return None;
    }
    let s = screens.iter().find(|s| s.name == p.monitor).unwrap_or(&screens[primary_index(screens)]);
    Some(desk::clamp(s.to_physical(Rect::new(p.x, p.y, p.w, p.h)), s))
}

#[derive(Default)]
pub struct Desk {
    seq: Mutex<u64>,
    meta: Mutex<HashMap<String, Meta>>,
    last_focused: Mutex<Option<String>>,
    places: Mutex<HashMap<String, Place>>,
    places_path: Mutex<PathBuf>,
}

fn desk(app: &AppHandle) -> tauri::State<'_, Desk> {
    app.state::<Desk>()
}

// ── remembered places ────────────────────────────────────────────────────

pub fn load_places(app: &AppHandle, path: PathBuf) {
    let places = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<HashMap<String, Place>>(&bytes).ok())
        .unwrap_or_default();
    *desk(app).places.lock().unwrap() = places;
    *desk(app).places_path.lock().unwrap() = path;
}

fn save_places(app: &AppHandle) {
    let path = desk(app).places_path.lock().unwrap().clone();
    if path.as_os_str().is_empty() {
        return;
    }
    let bytes = serde_json::to_vec_pretty(&*desk(app).places.lock().unwrap()).unwrap_or_default();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, bytes);
}

fn remember(app: &AppHandle, label: &str, r: Rect, screens: &[Screen]) {
    let state = desk(app);
    let mut meta = state.meta.lock().unwrap();
    let Some(m) = meta.get_mut(label) else { return };
    m.normal = Some(r);
    let Some(s) = screens.get(desk::screen_of(r, screens)) else { return };
    let l = s.to_logical(r);
    let mut places = state.places.lock().unwrap();
    if places.len() >= MAX_PLACES && !places.contains_key(&m.title) {
        if let Some(k) = places.keys().next().cloned() {
            places.remove(&k);
        }
    }
    let top = places.get(&m.title).is_some_and(|p| p.top);
    places.insert(m.title.clone(), Place { monitor: s.name.clone(), x: l.x, y: l.y, w: l.w, h: l.h, top });
}

/// A pin (always on top) set or lifted by Dan: kept with the window's remembered spot.
fn remember_pin(app: &AppHandle, label: &str, on_top: bool) {
    let state = desk(app);
    let Some(title) = state.meta.lock().unwrap().get(label).map(|m| m.title.clone()) else { return };
    let mut places = state.places.lock().unwrap();
    if let Some(p) = places.get_mut(&title) {
        p.top = on_top;
    }
}

// ── screens ──────────────────────────────────────────────────────────────

pub fn screens(app: &AppHandle) -> Vec<Screen> {
    let primary = app.primary_monitor().ok().flatten().map(|m| (*m.position(), *m.size()));
    let mut list: Vec<Screen> = app
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let wa = m.work_area();
            Screen {
                index: 0,
                name: m.name().cloned().unwrap_or_default(),
                primary: primary == Some((*m.position(), *m.size())),
                bounds: Rect::new(m.position().x, m.position().y, m.size().width as i32, m.size().height as i32),
                work: Rect::new(wa.position.x, wa.position.y, wa.size.width as i32, wa.size.height as i32),
                scale: if m.scale_factor() > 0.0 { m.scale_factor() } else { 1.0 },
            }
        })
        .collect();
    list.sort_by_key(|s| (s.bounds.x, s.bounds.y));
    if !list.iter().any(|s| s.primary) {
        if let Some(s) = list.iter_mut().find(|s| s.bounds.x == 0 && s.bounds.y == 0) {
            s.primary = true;
        } else if let Some(s) = list.first_mut() {
            s.primary = true;
        }
    }
    for (i, s) in list.iter_mut().enumerate() {
        s.index = i;
        if s.name.is_empty() {
            s.name = format!("Monitor {}", i + 1);
        }
    }
    list
}

fn primary_index(screens: &[Screen]) -> usize {
    screens.iter().position(|s| s.primary).unwrap_or(0)
}

/// The optional `monitor` argument: an index, "primary", or absent.
fn pick_screen(screens: &[Screen], arg: Option<&Value>, fallback: usize) -> Result<usize, String> {
    match arg {
        None | Some(Value::Null) => Ok(fallback),
        Some(Value::String(s)) if s == "primary" => Ok(primary_index(screens)),
        Some(v) => {
            let i = v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())).ok_or("monitor must be a number or \"primary\"")?;
            if (i as usize) < screens.len() {
                Ok(i as usize)
            } else {
                Err(format!("there is no monitor {i} (monitors are 0 to {})", screens.len().saturating_sub(1)))
            }
        }
    }
}

fn screen_json(s: &Screen) -> Value {
    let wa = s.to_logical(s.work);
    json!({
        "index": s.index,
        "name": s.name,
        "primary": s.primary,
        "width": s.bounds.w,
        "height": s.bounds.h,
        "scalePercent": (s.scale * 100.0).round() as i32,
        "workArea": { "x": s.dip(s.work.x - s.bounds.x), "y": s.dip(s.work.y - s.bounds.y), "width": wa.w, "height": wa.h },
    })
}

// ── reading and setting a window's visible rectangle ─────────────────────

/// Invisible borders (left, top, right, bottom) between the outer rect and
/// what is drawn. Zero off Windows, and when DWM can't tell us.
#[cfg(windows)]
fn insets(win: &WebviewWindow) -> (i32, i32, i32, i32) {
    use windows_sys::Win32::Foundation::RECT;
    use windows_sys::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowRect;
    let Ok(hwnd) = win.hwnd() else { return (0, 0, 0, 0) };
    let hwnd = hwnd.0 as _;
    let mut outer = RECT { left: 0, top: 0, right: 0, bottom: 0 };
    let mut seen = outer;
    // SAFETY: valid HWND owned by this process; both RECTs live on the stack.
    let ok = unsafe {
        GetWindowRect(hwnd, &mut outer) != 0
            && DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS as u32,
                &mut seen as *mut RECT as *mut core::ffi::c_void,
                std::mem::size_of::<RECT>() as u32,
            ) == 0
    };
    if !ok {
        return (0, 0, 0, 0);
    }
    let i = (seen.left - outer.left, seen.top - outer.top, outer.right - seen.right, outer.bottom - seen.bottom);
    // Anything outside 0..=32 means a half-made or minimized window: ignore it.
    if [i.0, i.1, i.2, i.3].iter().all(|v| (0..=32).contains(v)) {
        i
    } else {
        (0, 0, 0, 0)
    }
}

#[cfg(not(windows))]
fn insets(_win: &WebviewWindow) -> (i32, i32, i32, i32) {
    (0, 0, 0, 0)
}

fn visible_rect(win: &WebviewWindow) -> Result<Rect, String> {
    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let (l, t, r, b) = insets(win);
    Ok(Rect::new(pos.x + l, pos.y + t, size.width as i32 - l - r, size.height as i32 - t - b))
}

fn apply_rect(win: &WebviewWindow, r: Rect) -> Result<(), String> {
    let (l, t, rr, b) = insets(win);
    let outer = win.outer_size().map_err(|e| e.to_string())?;
    let inner = win.inner_size().map_err(|e| e.to_string())?;
    let (dw, dh) = (outer.width as i32 - inner.width as i32, outer.height as i32 - inner.height as i32);
    win.set_position(PhysicalPosition::new(r.x - l, r.y - t)).map_err(|e| e.to_string())?;
    let w = (r.w + l + rr - dw).max(1) as u32;
    let h = (r.h + t + b - dh).max(1) as u32;
    win.set_size(PhysicalSize::new(w, h)).map_err(|e| e.to_string())
}

/// Leave minimized or maximized so the window can be moved or sized.
fn make_normal(win: &WebviewWindow) {
    if win.is_minimized().unwrap_or(false) {
        let _ = win.unminimize();
    }
    if win.is_maximized().unwrap_or(false) {
        let _ = win.unmaximize();
    }
}

/// Glide to `to` in about 150 ms. Across monitors with different scaling the
/// window jumps instead, then gets its size set again once Windows has
/// applied the new monitor's DPI.
async fn animate(win: &WebviewWindow, to: Rect, screens: &[Screen]) -> Result<(), String> {
    let from = visible_rect(win)?;
    let same_screen = desk::screen_of(from, screens) == desk::screen_of(to, screens);
    if same_screen && from != to {
        for frame in 1..ANIM_FRAMES {
            apply_rect(win, desk::tween(from, to, frame as f64 / ANIM_FRAMES as f64))?;
            tokio::time::sleep(Duration::from_millis(ANIM_FRAME_MS)).await;
        }
    }
    apply_rect(win, to)?;
    if !same_screen {
        tokio::time::sleep(Duration::from_millis(60)).await;
        apply_rect(win, to)?;
    }
    Ok(())
}

// ── which windows are ours ───────────────────────────────────────────────

/// Called on the main thread right after a task window is built (hidden).
/// Puts it at its remembered place for this title, else near the center.
/// An artifact panel: registered like any task window (so snap, arrange and the
/// rest work), but placed docked beside the orb's chat instead of a remembered spot.
pub fn adopt_docked(app: &AppHandle, win: &WebviewWindow, title: &str) {
    let state = desk(app);
    let seq = {
        let mut s = state.seq.lock().unwrap();
        *s += 1;
        *s
    };
    state.meta.lock().unwrap().insert(win.label().to_string(), Meta { seq, title: title.to_string(), normal: None });
    let target = dock_rect(app);
    if let Some(r) = target {
        let _ = apply_rect(win, r);
    }
    let _ = win.show();
    let _ = win.set_focus();
    if let Some(r) = target {
        let _ = apply_rect(win, r);
    }
}

/// Beside the orb's window (physical), or centered when the orb is hidden.
fn dock_rect(app: &AppHandle) -> Option<Rect> {
    let screens = screens(app);
    if screens.is_empty() {
        return None;
    }
    match crate::orb::window_rect(app) {
        Some((orb, maximized)) => {
            let s = &screens[desk::screen_at(orb.center(), &screens)];
            Some(desk::dock_beside(orb, maximized, s))
        }
        None => Some(desk::initial_place(0, &screens[primary_index(&screens)])),
    }
}

/// Put a panel back beside the orb (the panel's Dock button).
pub fn dock(app: &AppHandle, win: &WebviewWindow) -> Result<(), String> {
    if win.is_maximized().unwrap_or(false) {
        let _ = win.unmaximize();
    }
    if win.is_minimized().unwrap_or(false) {
        let _ = win.unminimize();
    }
    let r = dock_rect(app).ok_or("no screen found")?;
    apply_rect(win, r)?;
    let _ = win.set_focus();
    Ok(())
}

pub fn adopt(app: &AppHandle, win: &WebviewWindow, title: &str) {
    adopt_sized(app, win, title, desk::DEFAULT_SIZE);
}

/// Adopt a window whose first size (when nothing is remembered for its title) is `size`.
pub fn adopt_sized(app: &AppHandle, win: &WebviewWindow, title: &str, size: (f64, f64)) {
    let state = desk(app);
    let seq = {
        let mut s = state.seq.lock().unwrap();
        *s += 1;
        *s
    };
    let open = state.meta.lock().unwrap().len();
    state.meta.lock().unwrap().insert(win.label().to_string(), Meta { seq, title: title.to_string(), normal: None });
    let screens = screens(app);
    let target = (!screens.is_empty()).then(|| {
        let remembered = state.places.lock().unwrap().get(title).cloned();
        match remembered {
            Some(p) => {
                let s = screens.iter().find(|s| s.name == p.monitor).unwrap_or(&screens[primary_index(&screens)]);
                desk::clamp(s.to_physical(Rect::new(p.x, p.y, p.w, p.h)), s)
            }
            None => desk::initial_place_sized(open, &screens[primary_index(&screens)], size),
        }
    });
    if let Some(r) = target {
        let _ = apply_rect(win, r);
    }
    let _ = win.show();
    let _ = win.set_focus();
    // The invisible borders are only known once the window is on screen.
    if let Some(r) = target {
        let _ = apply_rect(win, r);
    }
}

/// A Morning Room tile out in its own window joins the windows Dan can place (list, move,
/// resize, snap, focus and pin, state). It goes where it was last put, pinned if it was, else
/// it stays where the app opened it (its spot in the room). Call before showing it.
#[cfg(desktop)]
pub fn adopt_tile(app: &AppHandle, win: &WebviewWindow, title: &str) {
    let state = desk(app);
    let seq = {
        let mut s = state.seq.lock().unwrap();
        *s += 1;
        *s
    };
    state.meta.lock().unwrap().insert(win.label().to_string(), Meta { seq, title: title.to_string(), normal: None });
    let place = state.places.lock().unwrap().get(title).cloned();
    if let Some(p) = place {
        if let Some(r) = restore_rect(&p, &screens(app)) {
            let _ = apply_rect(win, r);
        }
        if p.top {
            let _ = win.set_always_on_top(true);
        }
    }
}

/// After a tile window is shown: the invisible borders are only known on screen.
#[cfg(desktop)]
pub fn settle_tile(app: &AppHandle, win: &WebviewWindow) {
    let place = desk(app).meta.lock().unwrap().get(win.label()).map(|m| m.title.clone()).and_then(|t| desk(app).places.lock().unwrap().get(&t).cloned());
    if let Some(r) = place.and_then(|p| restore_rect(&p, &screens(app))) {
        let _ = apply_rect(win, r);
    }
}

pub fn retitle(app: &AppHandle, label: &str, title: &str) {
    if let Some(m) = desk(app).meta.lock().unwrap().get_mut(label) {
        m.title = title.to_string();
    }
}

pub fn forget(app: &AppHandle, label: &str) {
    let state = desk(app);
    state.meta.lock().unwrap().remove(label);
    let mut last = state.last_focused.lock().unwrap();
    if last.as_deref() == Some(label) {
        *last = None;
    }
    drop(last);
    save_places(app);
}

pub fn on_focus(app: &AppHandle, label: &str) {
    if desk(app).meta.lock().unwrap().contains_key(label) {
        *desk(app).last_focused.lock().unwrap() = Some(label.to_string());
    }
}

/// The user dragged or resized a window by hand (or we did): remember it.
pub fn on_geometry(app: &AppHandle, win: &WebviewWindow) {
    if win.is_minimized().unwrap_or(true) || win.is_maximized().unwrap_or(true) || !win.is_visible().unwrap_or(false) {
        return;
    }
    if let Ok(r) = visible_rect(win) {
        remember(app, win.label(), r, &screens(app));
    }
}

/// Jarvis's open task windows, oldest first: (window id, title).
pub fn windows(app: &AppHandle) -> Vec<(String, String)> {
    let state = desk(app);
    let meta = state.meta.lock().unwrap();
    let mut list: Vec<(u64, String, String)> = meta.iter().map(|(k, m)| (m.seq, k.clone(), m.title.clone())).collect();
    list.sort();
    list.into_iter().map(|(_, id, title)| (id, title)).collect()
}

fn ids_in_order(app: &AppHandle) -> Vec<String> {
    let state = desk(app);
    let mut ids: Vec<(u64, String)> = state.meta.lock().unwrap().iter().map(|(k, m)| (m.seq, k.clone())).collect();
    ids.sort();
    ids.into_iter().map(|(_, k)| k).collect()
}

/// Resolve a window id, or "focused" for the Jarvis window in front (else the
/// one used last, else the newest). Only Jarvis's own windows resolve.
fn resolve(app: &AppHandle, id: &str) -> Result<(String, WebviewWindow), String> {
    let id = if id == "focused" {
        let ids = ids_in_order(app);
        if ids.is_empty() {
            return Err("no Jarvis windows are open".into());
        }
        let front = ids.iter().find(|i| app.get_webview_window(i).is_some_and(|w| w.is_focused().unwrap_or(false))).cloned();
        let last = desk(app).last_focused.lock().unwrap().clone().filter(|l| ids.contains(l));
        front.or(last).unwrap_or_else(|| ids.last().unwrap().clone())
    } else {
        id.to_string()
    };
    if !desk(app).meta.lock().unwrap().contains_key(&id) {
        return Err(format!("no Jarvis window {id}"));
    }
    let win = app.get_webview_window(&id).ok_or_else(|| format!("no Jarvis window {id}"))?;
    Ok((id, win))
}

fn state_of(win: &WebviewWindow) -> &'static str {
    if win.is_minimized().unwrap_or(false) {
        "minimized"
    } else if win.is_maximized().unwrap_or(false) {
        "maximized"
    } else {
        "normal"
    }
}

fn info(app: &AppHandle, id: &str, win: &WebviewWindow, screens: &[Screen]) -> Value {
    let state = state_of(win);
    let mut rect = visible_rect(win).unwrap_or_default();
    if state == "minimized" {
        rect = desk(app).meta.lock().unwrap().get(id).and_then(|m| m.normal).unwrap_or(rect);
    }
    let m = desk::screen_of(rect, screens);
    let l = screens.get(m).map(|s| s.to_logical(rect)).unwrap_or(rect);
    let title = desk(app).meta.lock().unwrap().get(id).map(|m| m.title.clone()).unwrap_or_default();
    json!({
        "windowId": id,
        "title": title,
        "x": l.x, "y": l.y, "width": l.w, "height": l.h,
        "state": state,
        "monitor": m,
        "focused": win.is_focused().unwrap_or(false),
        "alwaysOnTop": win.is_always_on_top().unwrap_or(false),
    })
}

// ── the commands the brain can send ──────────────────────────────────────

fn arg_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str)
}

fn arg_num(args: &Value, key: &str) -> Option<f64> {
    args.get(key).and_then(Value::as_f64).filter(|v| v.is_finite())
}

/// Run one `desk.command` and return its data for `desk.result`.
pub async fn command(app: &AppHandle, op: &str, args: &Value) -> Result<Value, String> {
    let screens = screens(app);
    if screens.is_empty() {
        return Err("could not read the screens".into());
    }
    let result = match op {
        "screens" => Ok(json!({ "screens": screens.iter().map(screen_json).collect::<Vec<_>>() })),
        "list" => {
            let windows: Vec<Value> = ids_in_order(app)
                .iter()
                .filter_map(|id| app.get_webview_window(id).map(|w| info(app, id, &w, &screens)))
                .collect();
            Ok(json!({ "windows": windows }))
        }
        "move" | "resize" | "snap" | "state" | "focus" => {
            let (id, win) = resolve(app, arg_str(args, "windowId").unwrap_or("focused"))?;
            single(app, op, &id, &win, args, &screens).await.map(|extra| {
                let mut out = json!({ "window": info(app, &id, &win, &screens) });
                if let Some(extra) = extra {
                    out["preset"] = Value::String(extra);
                }
                out
            })
        }
        "arrange" => {
            let layout = arg_str(args, "layout").and_then(Layout::parse).ok_or("layout must be cascade, tile-horizontal, tile-vertical or grid")?;
            let si = pick_screen(&screens, args.get("monitor"), primary_index(&screens))?;
            let ids = ids_in_order(app);
            if ids.is_empty() {
                return Err("no Jarvis windows are open".into());
            }
            let wins: Vec<(String, WebviewWindow)> = ids.into_iter().filter_map(|id| app.get_webview_window(&id).map(|w| (id, w))).collect();
            let rects = desk::arrange(layout, wins.len(), &screens[si]);
            for (_, w) in &wins {
                make_normal(w);
            }
            let moves = wins.iter().zip(rects.iter()).map(|((_, w), r)| animate(w, *r, &screens));
            for r in futures_util::future::join_all(moves).await {
                r?;
            }
            for (id, w) in &wins {
                remember(app, id, visible_rect(w).unwrap_or_default(), &screens);
            }
            let windows: Vec<Value> = wins.iter().map(|(id, w)| info(app, id, w, &screens)).collect();
            Ok(json!({ "windows": windows, "monitor": si }))
        }
        _ => Err(format!("unknown window command {op}")),
    };
    save_places(app);
    // The brain names the monitor in its reply only when there is more than one.
    result.map(|mut data| {
        data["screenCount"] = json!(screens.len());
        data
    })
}

/// Commands on one window. Returns the preset name used by resize, if any.
async fn single(app: &AppHandle, op: &str, id: &str, win: &WebviewWindow, args: &Value, screens: &[Screen]) -> Result<Option<String>, String> {
    match op {
        "state" => {
            match arg_str(args, "state") {
                Some("minimized") => win.minimize(),
                Some("maximized") => {
                    let _ = win.unminimize();
                    win.maximize()
                }
                Some("normal") | Some("restored") => {
                    let _ = win.unminimize();
                    win.unmaximize()
                }
                _ => return Err("state must be normal, minimized, maximized or restored".into()),
            }
            .map_err(|e| e.to_string())?;
            Ok(None)
        }
        "focus" => {
            let _ = win.unminimize();
            let _ = win.show();
            if let Some(on_top) = args.get("alwaysOnTop").and_then(Value::as_bool) {
                win.set_always_on_top(on_top).map_err(|e| e.to_string())?;
                remember_pin(app, id, on_top);
            }
            win.set_focus().map_err(|e| e.to_string())?;
            *desk(app).last_focused.lock().unwrap() = Some(id.to_string());
            Ok(None)
        }
        "snap" => {
            let spot = arg_str(args, "to").and_then(Spot::parse_snap).ok_or("snap must be left, right, top-left, top-right, bottom-left, bottom-right or maximize")?;
            make_normal(win);
            let current = visible_rect(win)?;
            let si = pick_screen(screens, args.get("monitor"), desk::screen_of(current, screens))?;
            match spot {
                None => {
                    if si != desk::screen_of(current, screens) {
                        animate(win, desk::place(Spot::Center, (current.w, current.h), &screens[si]), screens).await?;
                    }
                    win.maximize().map_err(|e| e.to_string())?;
                }
                Some(spot) => {
                    animate(win, desk::place(spot, (0, 0), &screens[si]), screens).await?;
                    remember(app, id, visible_rect(win)?, screens);
                }
            }
            Ok(None)
        }
        "move" => {
            make_normal(win);
            let current = visible_rect(win)?;
            let from = desk::screen_of(current, screens);
            let si = pick_screen(screens, args.get("monitor"), from)?;
            let s = &screens[si];
            // Keep the logical size when moving to a monitor with other scaling.
            let size = (s.px(screens[from].dip(current.w) as f64), s.px(screens[from].dip(current.h) as f64));
            let target = match (arg_str(args, "position"), arg_num(args, "x"), arg_num(args, "y")) {
                (Some(name), _, _) => {
                    let spot = Spot::parse_position(name).ok_or("position must be top-left, top-right, bottom-left, bottom-right, center, left-half, right-half, top-half or bottom-half")?;
                    desk::place(spot, size, s)
                }
                (None, x, y) if x.is_some() || y.is_some() => {
                    let cur = s.to_logical(Rect::new(current.x, current.y, size.0, size.1));
                    let x = x.map(|v| v.round() as i32).unwrap_or(if si == from { cur.x } else { 0 });
                    let y = y.map(|v| v.round() as i32).unwrap_or(if si == from { cur.y } else { 0 });
                    desk::clamp(s.to_physical(Rect::new(x, y, cur.w, cur.h)), s)
                }
                _ if si != from => desk::place(Spot::Center, size, s),
                _ => return Err("give x and y, a position, or a monitor".into()),
            };
            animate(win, target, screens).await?;
            remember(app, id, visible_rect(win)?, screens);
            Ok(None)
        }
        "resize" => {
            make_normal(win);
            let current = visible_rect(win)?;
            let s = &screens[desk::screen_of(current, screens)];
            let (size, preset) = match arg_str(args, "preset") {
                Some(name) => {
                    let (n, w, h) = desk::preset_size(name, s.dip(current.w)).ok_or("preset must be small, medium, large, bigger or smaller")?;
                    ((s.px(w), s.px(h)), Some(n.to_string()))
                }
                None => {
                    let cur = s.to_logical(current);
                    let w = arg_num(args, "width").map(|v| v.round() as i32).unwrap_or(cur.w);
                    let h = arg_num(args, "height").map(|v| v.round() as i32).unwrap_or(cur.h);
                    if arg_num(args, "width").is_none() && arg_num(args, "height").is_none() {
                        return Err("give width and height, or a preset".into());
                    }
                    ((s.px(w as f64), s.px(h as f64)), None)
                }
            };
            animate(win, desk::resize(current, size, s), screens).await?;
            remember(app, id, visible_rect(win)?, screens);
            Ok(preset)
        }
        _ => Err(format!("unknown window command {op}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen(index: usize, name: &str, primary: bool, x: i32, scale: f64) -> Screen {
        let (w, h) = ((1920.0 * scale) as i32, (1080.0 * scale) as i32);
        Screen { index, name: name.into(), primary, bounds: Rect::new(x, 0, w, h), work: Rect::new(x, 0, w, h - (48.0 * scale) as i32), scale }
    }

    #[test]
    fn a_tile_goes_back_where_it_was_put_on_its_own_monitor() {
        let screens = [screen(0, "A", true, 0, 1.0), screen(1, "B", false, 1920, 1.5)];
        let p = Place { monitor: "B".into(), x: 1400, y: 600, w: 480, h: 360, top: true };
        let r = restore_rect(&p, &screens).unwrap();
        assert_eq!((r.x, r.y, r.w, r.h), (1920 + 2100, 900, 720, 540));
    }

    #[test]
    fn a_tile_saved_on_a_monitor_that_is_gone_comes_back_on_the_primary_and_on_screen() {
        let screens = [screen(0, "A", true, 0, 1.0)];
        let p = Place { monitor: "B".into(), x: 1700, y: 900, w: 480, h: 360, top: false };
        let r = restore_rect(&p, &screens).unwrap();
        let work = screens[0].work;
        assert!(r.x >= work.x && r.y >= work.y && r.x + r.w <= work.x + work.w && r.y + r.h <= work.y + work.h, "inside the work area: {r:?}");
        assert_eq!((r.w, r.h), (480, 360));
        assert!(restore_rect(&p, &[]).is_none());
    }

    #[test]
    fn a_pin_is_saved_only_when_set() {
        let p = Place { monitor: "A".into(), x: 0, y: 0, w: 10, h: 10, top: false };
        assert!(!serde_json::to_string(&p).unwrap().contains("top"));
        let old: Place = serde_json::from_str(r#"{"monitor":"A","x":1,"y":2,"w":3,"h":4}"#).unwrap();
        assert!(!old.top, "places saved before pins load unpinned");
        let pinned = Place { top: true, ..p };
        assert!(serde_json::from_str::<Place>(&serde_json::to_string(&pinned).unwrap()).unwrap().top);
    }
}
