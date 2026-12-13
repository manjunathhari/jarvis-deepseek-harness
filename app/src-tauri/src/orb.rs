//! The orb window itself: its three states (orb only, normal, maximized),
//! dragging it around and remembering where it was left, always on top, the
//! right-click menu, the tray icon, the show/hide shortcut, and the chat
//! panel's remembered dock side and size.
//!
//! Geometry lives in `desk.rs` (`orb_window`, `settle_orb`, `fit`), shared
//! with the task-window manager. What is remembered is where the orb's
//! *centre* is, in logical pixels from the top-left of that monitor's work
//! area, so it lands in the same spot at 100%, 125% or 150% scaling and stays
//! put when the window grows into the normal view or shrinks to the circle.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

use crate::desk::{self, OrbLayout, Rect, Screen, Side, ORB_MINI, ORB_NORMAL};
use crate::wm;

pub const LABEL: &str = "orb";
/// Wait this long after the last move event before settling the window, so
/// it is only snapped and saved once the drag is over.
const SETTLE_MS: u64 = 220;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Mini,
    #[default]
    Normal,
    Max,
}

impl Mode {
    fn parse(s: &str) -> Option<Mode> {
        match s {
            "mini" => Some(Mode::Mini),
            "normal" => Some(Mode::Normal),
            "max" => Some(Mode::Max),
            _ => None,
        }
    }
    /// The window's size and the orb's place in it. `extra` is the reply area's added height
    /// in the normal view (the grip under the reply), and `side` the tray pulled out beside it;
    /// the other views ignore both.
    fn layout(self, extra: f64, side: Option<Side>) -> OrbLayout {
        match self {
            Mode::Mini => ORB_MINI,
            Mode::Normal => desk::with_side(desk::orb_normal_with(extra), side),
            Mode::Max => ORB_NORMAL,
        }
    }
}

/// Where the orb's centre was left: logical px from the work-area top-left
/// of the named monitor.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Anchor {
    monitor: String,
    x: i32,
    y: i32,
}

/// The chat panel inside the maximized view. Checked before it is stored.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChatPrefs {
    /// left, right or bottom
    dock: String,
    /// Width when docked left or right, logical px.
    side_size: f64,
    /// Height when docked at the bottom, logical px.
    bottom_size: f64,
    /// open, collapsed, expanded or hidden
    state: String,
}

impl Default for ChatPrefs {
    fn default() -> Self {
        ChatPrefs { dock: "right".into(), side_size: 380.0, bottom_size: 300.0, state: "open".into() }
    }
}

impl ChatPrefs {
    fn checked(mut self) -> ChatPrefs {
        if !["left", "right", "bottom"].contains(&self.dock.as_str()) {
            self.dock = "right".into();
        }
        if !["open", "collapsed", "expanded", "hidden"].contains(&self.state.as_str()) {
            self.state = "open".into();
        }
        let size = |v: f64, d: f64| if v.is_finite() { v.clamp(160.0, 3000.0).round() } else { d };
        self.side_size = size(self.side_size, 380.0);
        self.bottom_size = size(self.bottom_size, 300.0);
        self
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Prefs {
    mode: Mode,
    anchor: Option<Anchor>,
    always_on_top: bool,
    /// "tray" or "quit" once the user ticked "don't ask again"; else ask.
    close_action: Option<String>,
    chat: ChatPrefs,
    user_name: String,
    /// How much taller the reply area is than the shipped normal view (the grip under it),
    /// logical px. Missing in files from older builds: `serde(default)` makes it 0.
    reply_extra: f64,
}

impl Default for Prefs {
    fn default() -> Self {
        Prefs { mode: Mode::Normal, anchor: None, always_on_top: true, close_action: None, chat: ChatPrefs::default(), user_name: "Manj".into(), reply_extra: 0.0 }
    }
}

#[derive(Default)]
pub struct Orb {
    prefs: Mutex<Prefs>,
    path: Mutex<PathBuf>,
    /// Bumped on every move event; a settle only runs if it is still current.
    move_gen: AtomicU64,
    /// Task windows we put on top for the maximized view, to put back after.
    raised: Mutex<Vec<String>>,
    /// Shown for the first time yet?
    shown: AtomicBool,
    /// The tray pulled out beside the normal view, and on which side. Not saved: it is pushed
    /// back in whenever the view changes, and on a restart.
    side_tray: Mutex<Option<Side>>,
}

fn side_tray(app: &AppHandle) -> Option<Side> {
    *orb(app).side_tray.lock().unwrap()
}

fn orb(app: &AppHandle) -> tauri::State<'_, Orb> {
    app.state::<Orb>()
}

fn window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(LABEL)
}

fn save(app: &AppHandle) {
    let path = orb(app).path.lock().unwrap().clone();
    if path.as_os_str().is_empty() {
        return;
    }
    let bytes = serde_json::to_vec_pretty(&*orb(app).prefs.lock().unwrap()).unwrap_or_default();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, bytes);
}

/// The orb's window (physical) while it is on screen, and whether it is maximized.
pub fn window_rect(app: &AppHandle) -> Option<(Rect, bool)> {
    let win = app.get_webview_window(LABEL)?;
    if !win.is_visible().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
        return None;
    }
    Some((rect_of(&win)?, mode(app) == Mode::Max))
}

pub fn mode(app: &AppHandle) -> Mode {
    orb(app).prefs.lock().unwrap().mode
}

// ── geometry on the real window ──────────────────────────────────────────

fn rect_of(win: &WebviewWindow) -> Option<Rect> {
    let p = win.outer_position().ok()?;
    let s = win.outer_size().ok()?;
    Some(Rect::new(p.x, p.y, s.width as i32, s.height as i32))
}

fn apply(win: &WebviewWindow, r: Rect) {
    // Size first, then position, so a monitor change picks up the new DPI
    // before the final place is set.
    let _ = win.set_size(PhysicalSize::new(r.w.max(1) as u32, r.h.max(1) as u32));
    let _ = win.set_position(PhysicalPosition::new(r.x, r.y));
}

/// The orb's centre (physical) from the remembered anchor, else bottom-right
/// of the primary monitor.
fn anchor_point(app: &AppHandle, screens: &[Screen]) -> (i32, i32) {
    let anchor = orb(app).prefs.lock().unwrap().anchor.clone();
    let primary = screens.iter().find(|s| s.primary).unwrap_or(&screens[0]);
    match anchor {
        Some(a) => {
            let s = screens.iter().find(|s| s.name == a.monitor).unwrap_or(primary);
            (s.work.x + s.px(a.x as f64), s.work.y + s.px(a.y as f64))
        }
        None => {
            let c = ORB_NORMAL.orb_center;
            (primary.work.x + primary.work.w - primary.px(ORB_NORMAL.size.0 - c.0 + 24.0), primary.work.y + primary.work.h - primary.px(ORB_NORMAL.size.1 - c.1 + 24.0))
        }
    }
}

fn remember_anchor(app: &AppHandle, center: (i32, i32), screens: &[Screen]) {
    let s = &screens[desk::screen_at(center, screens)];
    let anchor = Anchor { monitor: s.name.clone(), x: s.dip(center.0 - s.work.x), y: s.dip(center.1 - s.work.y) };
    orb(app).prefs.lock().unwrap().anchor = Some(anchor);
}

/// Task windows float above the maximized view; put them back afterwards.
fn raise_task_windows(app: &AppHandle, up: bool) {
    let state = orb(app);
    let mut raised = state.raised.lock().unwrap();
    if up {
        for (id, _) in wm::windows(app) {
            if let Some(w) = app.get_webview_window(&id) {
                if !w.is_always_on_top().unwrap_or(false) && w.set_always_on_top(true).is_ok() {
                    raised.push(id);
                }
            }
        }
    } else {
        for id in raised.drain(..) {
            if let Some(w) = app.get_webview_window(&id) {
                let _ = w.set_always_on_top(false);
            }
        }
    }
}

/// Size and place the orb window for `mode`, keeping the orb where it was.
fn place(app: &AppHandle, win: &WebviewWindow, mode: Mode) {
    let screens = wm::screens(app);
    if screens.is_empty() {
        return;
    }
    let (on_top, extra) = {
        let state = orb(app);
        let p = state.prefs.lock().unwrap();
        (p.always_on_top, p.reply_extra)
    };
    let center = anchor_point(app, &screens);
    let s = &screens[desk::screen_at(center, &screens)];
    match mode {
        Mode::Max => {
            // The whole monitor the orb is on, minus the taskbar.
            let _ = win.set_always_on_top(false);
            apply(win, s.work);
            raise_task_windows(app, true);
        }
        Mode::Mini | Mode::Normal => {
            raise_task_windows(app, false);
            let r = desk::orb_window(center, &mode.layout(extra, side_tray(app)), s);
            apply(win, r);
            let _ = win.set_always_on_top(on_top);
        }
    }
}

// ── the state changes ────────────────────────────────────────────────────

fn state_json(app: &AppHandle) -> Value {
    let p = orb(app).prefs.lock().unwrap().clone();
    json!({
        "mode": p.mode,
        "alwaysOnTop": p.always_on_top,
        "closeAction": p.close_action,
        "chat": p.chat,
        "userName": p.user_name,
        "replyExtra": p.reply_extra,
        "sideTray": side_tray(app).map(Side::as_str),
        "windows": windows_json(app),
    })
}

/// The task windows for the maximized view; an artifact window also names its artifact, so the
/// tray can bring an open one to the front instead of opening it twice.
fn windows_json(app: &AppHandle) -> Value {
    let contents = crate::shared(app);
    let contents = contents.windows.lock().unwrap();
    Value::Array(wm::windows(app).into_iter().map(|(id, title)| {
        let mut w = json!({ "windowId": id, "title": title });
        if let Some(a) = contents.get(&id).and_then(|c| c.artifact.as_ref()) {
            w["artifactId"] = json!(a.artifact_id);
        }
        w
    }).collect())
}

fn emit_state(app: &AppHandle) {
    let _ = app.emit_to(LABEL, "orb-state", state_json(app));
}

/// A task window opened, closed or was renamed: refresh the list in the
/// maximized view, and float a new one above it.
pub fn windows_changed(app: &AppHandle, opened: Option<&str>) {
    if let (Some(id), Mode::Max) = (opened, mode(app)) {
        if let Some(w) = app.get_webview_window(id) {
            if !w.is_always_on_top().unwrap_or(false) && w.set_always_on_top(true).is_ok() {
                orb(app).raised.lock().unwrap().push(id.to_string());
            }
        }
    }
    let _ = app.emit_to(LABEL, "orb-windows", windows_json(app));
}

pub fn set_mode(app: &AppHandle, mode: Mode) {
    let Some(win) = window(app) else { return };
    let state = orb(app);
    let (previous, extra) = {
        let mut p = state.prefs.lock().unwrap();
        (std::mem::replace(&mut p.mode, mode), p.reply_extra)
    };
    // Leaving the normal or mini view: note where the orb is first.
    if previous != Mode::Max {
        if let Some(r) = rect_of(&win) {
            let screens = wm::screens(app);
            if !screens.is_empty() {
                let s = &screens[desk::screen_of(r, &screens)];
                remember_anchor(app, desk::orb_center(r, &previous.layout(extra, side_tray(app)), s), &screens);
            }
        }
    }
    // Any other view pushes the pulled-out tray back in.
    if mode != previous {
        *state.side_tray.lock().unwrap() = None;
    }
    place(app, &win, mode);
    let _ = win.show();
    if mode != Mode::Mini {
        let _ = win.set_focus();
    }
    save(app);
    emit_state(app);
}

pub fn show(app: &AppHandle) {
    let Some(win) = window(app) else { return };
    // The monitors may have changed while it was hidden.
    place(app, &win, mode(app));
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
    let _ = app.emit_to(LABEL, "orb-shown", ());
}

pub fn hide(app: &AppHandle) {
    if let Some(win) = window(app) {
        raise_task_windows(app, false);
        let _ = win.hide();
    }
}

pub fn toggle_visible(app: &AppHandle) {
    let visible = window(app).is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
    if visible {
        hide(app);
    } else {
        show(app);
    }
}

fn set_on_top(app: &AppHandle, on: bool) {
    orb(app).prefs.lock().unwrap().always_on_top = on;
    if mode(app) != Mode::Max {
        if let Some(win) = window(app) {
            let _ = win.set_always_on_top(on);
        }
    }
    save(app);
    emit_state(app);
}

/// The window was moved (by a drag, by Windows when a monitor went away, or
/// by us). Once it has been still for a moment and the mouse is up, snap it
/// to nearby edges, keep it on screen and remember the spot.
pub fn on_moved(app: &AppHandle) {
    if mode(app) == Mode::Max {
        return;
    }
    let gen = orb(app).move_gen.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_millis(SETTLE_MS)).await;
            if orb(&app).move_gen.load(Ordering::SeqCst) != gen {
                return; // a newer move will settle it
            }
            if !mouse_button_down() {
                break;
            }
        }
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || settle(&app2));
    });
}

fn settle(app: &AppHandle) {
    let m = mode(app);
    let Some(win) = window(app) else { return };
    if m == Mode::Max || !win.is_visible().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
        return;
    }
    let screens = wm::screens(app);
    let Some(r) = rect_of(&win) else { return };
    if screens.is_empty() {
        return;
    }
    // Which monitor: the one the orb's centre is on, using that monitor's scale.
    let rough = &screens[desk::screen_of(r, &screens)];
    let layout = m.layout(orb(app).prefs.lock().unwrap().reply_extra, side_tray(app));
    let center = desk::orb_center(r, &layout, rough);
    let s = &screens[desk::screen_at(center, &screens)];
    let target = desk::settle_orb(r, &layout, s);
    if target != r {
        apply(&win, target);
    }
    remember_anchor(app, desk::orb_center(target, &layout, s), &screens);
    save(app);
}

/// Is a mouse button held (the drag still going)? Both buttons are checked
/// because Windows reports physical buttons, and they may be swapped.
#[cfg(windows)]
fn mouse_button_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
    // SAFETY: plain Win32 call with no pointers.
    unsafe { (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0 || (GetAsyncKeyState(VK_RBUTTON as i32) as u16 & 0x8000) != 0 }
}

#[cfg(not(windows))]
fn mouse_button_down() -> bool {
    false
}

// ── start-up ─────────────────────────────────────────────────────────────

pub fn load(app: &AppHandle, path: PathBuf) {
    let mut prefs: Prefs = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    prefs.chat = prefs.chat.checked();
    prefs.reply_extra = desk::reply_extra(prefs.reply_extra);
    *orb(app).prefs.lock().unwrap() = prefs;
    *orb(app).path.lock().unwrap() = path;
}

/// Put the orb where it was left, in the state it was left in. It is shown
/// once the page has drawn that state (`orb_ready`), or after 3 s anyway.
pub fn restore(app: &AppHandle) {
    let Some(win) = window(app) else { return };
    place(app, &win, mode(app));
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(3)).await;
        first_show(&app);
    });
}

fn first_show(app: &AppHandle) {
    if orb(app).shown.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(win) = window(app) {
        let _ = win.show();
        if mode(app) != Mode::Mini {
            let _ = win.set_focus();
        }
    }
}

pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "tray:show", "Show Jarvis", true, Some("Super+Shift+J"))?,
            &MenuItem::with_id(app, "tray:hide", "Hide Jarvis", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "tray:quit", "Quit Jarvis", true, None::<&str>)?,
        ],
    )?;
    let mut tray = TrayIconBuilder::with_id("jarvis").tooltip("Jarvis").menu(&menu).show_menu_on_left_click(false).on_tray_icon_event(|tray, event| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
            toggle_visible(tray.app_handle());
        }
    });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

// ── the right-click menu ─────────────────────────────────────────────────

fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let p = orb(app).prefs.lock().unwrap().clone();
    let dock = |id: &str, label: &str| CheckMenuItem::with_id(app, format!("orb:dock:{id}"), label, true, p.chat.dock == id, None::<&str>);
    let dock_menu = Submenu::with_items(app, "Dock chat", true, &[&dock("left", "Left")?, &dock("right", "Right")?, &dock("bottom", "Bottom")?])?;
    let max_label = if p.mode == Mode::Max { "Restore" } else { "Maximize" };
    Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "orb:minimize", "Minimize", p.mode != Mode::Mini, Some("Esc"))?,
            &MenuItem::with_id(app, "orb:maximize", max_label, true, Some("Ctrl+Shift+M"))?,
            &dock_menu,
            &CheckMenuItem::with_id(app, "orb:ontop", "Always on top", true, p.always_on_top, None::<&str>)?,
            &CheckMenuItem::with_id(app, "orb:fs-pause", "Pause Dan's file access", true, crate::files::paused(app), None::<&str>)?,
            &CheckMenuItem::with_id(app, "orb:pc-control", "Let Dan use this PC", true, crate::pc_control::is_on(app), None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "orb:settings", "Settings", true, None::<&str>)?,
            &MenuItem::with_id(app, "orb:close", "Close", true, None::<&str>)?,
        ],
    )
}

/// Menu and tray clicks. Anything that animates in the page goes to the page.
pub fn on_menu(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    match id {
        "tray:show" => show(app),
        "tray:hide" => hide(app),
        "tray:quit" => { crate::pc_control::stop(app, "the app closed"); crate::link_goodbye(app); app.exit(0) }
        "orb:pc-control" => crate::pc_control::toggle(app),
        "orb:fs-pause" => crate::files::set_paused(app, !crate::files::paused(app)),
        "orb:ontop" => {
            let on = !orb(app).prefs.lock().unwrap().always_on_top;
            set_on_top(app, on);
        }
        _ if id.starts_with("orb:") => {
            let _ = app.emit_to(LABEL, "orb-action", &id[4..]);
        }
        _ => {}
    }
}

// ── commands the orb page may call ───────────────────────────────────────

#[tauri::command]
pub fn orb_state(app: AppHandle) -> Value {
    state_json(&app)
}

/// The page has drawn the remembered state: show the window.
#[tauri::command]
pub fn orb_ready(app: AppHandle) {
    first_show(&app);
}

#[tauri::command]
pub fn orb_set_mode(app: AppHandle, mode: String) -> Result<(), String> {
    let mode = Mode::parse(&mode).ok_or("mode must be mini, normal or max")?;
    set_mode(&app, mode);
    Ok(())
}

#[tauri::command]
pub fn orb_set_on_top(app: AppHandle, on: bool) {
    set_on_top(&app, on);
}

#[tauri::command]
pub fn orb_menu(app: AppHandle) -> Result<(), String> {
    let win = window(&app).ok_or("no orb window")?;
    let menu = build_menu(&app).map_err(|e| e.to_string())?;
    win.popup_menu(&menu).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiPrefs {
    chat: Option<ChatPrefs>,
    user_name: Option<String>,
}

/// The page saves the chat panel's dock, size and state, and the name shown
/// on your messages.
#[tauri::command]
pub fn orb_save_prefs(app: AppHandle, prefs: UiPrefs) {
    {
        let state = orb(&app);
        let mut p = state.prefs.lock().unwrap();
        if let Some(chat) = prefs.chat {
            p.chat = chat.checked();
        }
        if let Some(name) = prefs.user_name {
            let name: String = name.trim().chars().filter(|c| !c.is_control()).take(32).collect();
            p.user_name = if name.is_empty() { "You".into() } else { name };
        }
    }
    save(&app);
}

/// The grip under the reply: how much taller the normal view is than the shipped 560 px.
/// The window keeps the orb where it is and grows downwards, and the page's reply area takes
/// the room. While the grip is dragged (`done` false) only the window is resized; on release
/// the height is saved with the orb's settings and the page is told.
///
/// `async` so it runs off the main thread (WebView2 calls sync commands from its message
/// handler there, and resizing a window from that spot can freeze the app: see PR 76). The
/// page sends the next height only after this one returns, so calls never overtake each other.
#[tauri::command]
pub async fn orb_reply_size(app: AppHandle, height: f64, done: Option<bool>) -> Result<(), String> {
    let done = done.unwrap_or(true);
    let extra = desk::reply_extra(height);
    let changed = {
        let state = orb(&app);
        let mut p = state.prefs.lock().unwrap();
        let changed = p.reply_extra != extra;
        p.reply_extra = extra;
        changed
    };
    if changed && mode(&app) == Mode::Normal {
        if let Some(win) = window(&app) {
            if win.is_visible().unwrap_or(false) {
                place(&app, &win, Mode::Normal);
            }
        }
    }
    if done {
        save(&app);
        emit_state(&app);
    }
    Ok(())
}

/// The tray button in the normal view: pull the tray out beside the orb (the window grows by
/// the tray's width; the orb stays where it is), or push it back in. Answers the side it is on
/// ("left" or "right"), or null once it is in. Only in the normal view.
///
/// `async` for the same reason as `orb_reply_size`: resizing from the message handler can freeze.
#[tauri::command]
pub async fn orb_side_tray(app: AppHandle, open: bool) -> Result<Option<String>, String> {
    if mode(&app) != Mode::Normal {
        return Err("the tray pulls out only in the normal view".into());
    }
    let win = window(&app).ok_or("no orb window")?;
    let side = if open {
        if let Some(s) = side_tray(&app) {
            return Ok(Some(s.as_str().into()));
        }
        let screens = wm::screens(&app);
        if screens.is_empty() {
            return Err("no screen".into());
        }
        let r = rect_of(&win).ok_or("no window size")?;
        let extra = orb(&app).prefs.lock().unwrap().reply_extra;
        let layout = Mode::Normal.layout(extra, None);
        let rough = &screens[desk::screen_of(r, &screens)];
        let center = desk::orb_center(r, &layout, rough);
        let s = &screens[desk::screen_at(center, &screens)];
        Some(desk::side_for(center, &layout, s))
    } else {
        None
    };
    *orb(&app).side_tray.lock().unwrap() = side;
    place(&app, &win, Mode::Normal);
    emit_state(&app);
    Ok(side.map(|s| s.as_str().to_string()))
}

/// X: hide to the tray, or quit. `remember` skips the question next time.
#[tauri::command]
pub fn orb_close(app: AppHandle, action: String, remember: bool) -> Result<(), String> {
    if action != "tray" && action != "quit" {
        return Err("action must be tray or quit".into());
    }
    if remember {
        orb(&app).prefs.lock().unwrap().close_action = Some(action.clone());
        save(&app);
    }
    if action == "quit" {
        save(&app);
        crate::pc_control::stop(&app, "the app closed");
        crate::link_goodbye(&app);
        app.exit(0);
    } else {
        hide(&app);
    }
    Ok(())
}

/// A click on a window's chip in the maximized view brings it to the front.
#[tauri::command]
pub fn orb_focus_window(app: AppHandle, window_id: String) -> Result<(), String> {
    if !wm::windows(&app).iter().any(|(id, _)| *id == window_id) {
        return Err("no such window".into());
    }
    let w = app.get_webview_window(&window_id).ok_or("no such window")?;
    let _ = w.unminimize();
    let _ = w.show();
    w.set_focus().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_prefs_are_checked() {
        let p = ChatPrefs { dock: "top".into(), side_size: f64::NAN, bottom_size: 99999.0, state: "weird".into() }.checked();
        assert_eq!(p.dock, "right");
        assert_eq!(p.state, "open");
        assert_eq!(p.side_size, 380.0);
        assert_eq!(p.bottom_size, 3000.0);
    }

    #[test]
    fn old_or_partial_prefs_files_still_load() {
        let p: Prefs = serde_json::from_str(r#"{"mode":"mini","chat":{"dock":"bottom"}}"#).unwrap();
        assert_eq!(p.mode, Mode::Mini);
        assert!(p.always_on_top);
        assert_eq!(p.chat.dock, "bottom");
        assert_eq!(p.chat.side_size, 380.0);
        // Files from before the reply grip have no replyExtra: the shipped height.
        assert_eq!(p.reply_extra, 0.0);
    }

    #[test]
    fn reply_extra_round_trips_in_the_prefs_file() {
        let p = Prefs { reply_extra: 240.0, ..Prefs::default() };
        let text = serde_json::to_string(&p).unwrap();
        assert!(text.contains("\"replyExtra\":240"), "{text}");
        let back: Prefs = serde_json::from_str(&text).unwrap();
        assert_eq!(back.reply_extra, 240.0);
    }

    #[test]
    fn only_the_normal_view_grows_with_the_reply() {
        assert_eq!(Mode::Normal.layout(120.0, None).size, (300.0, 680.0));
        assert_eq!(Mode::Normal.layout(120.0, None).orb_center, ORB_NORMAL.orb_center);
        assert_eq!(Mode::Mini.layout(120.0, None).size, ORB_MINI.size);
        assert_eq!(Mode::Max.layout(120.0, None).size, ORB_NORMAL.size);
        assert_eq!(Mode::Normal.layout(0.0, None).size, ORB_NORMAL.size);
    }
}
