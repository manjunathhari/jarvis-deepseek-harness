//! What the service keeps on its volume: the daily budget (calls per host,
//! YouTube quota units), the tile layouts for the PC and the phone, and the
//! last good data, so a restart starts warm.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{Datelike, Duration, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};

use morning_core::{add_second_player, default_layout, validate_layout, Device, Layout};

pub fn now_s() -> i64 {
    Utc::now().timestamp()
}

/// Write a file whole, through a temporary file, so a crash never leaves half of it.
pub fn write_atomic(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, data)?;
    std::fs::rename(tmp, path)
}

fn nth_sunday(year: i32, month: u32, n: u32) -> NaiveDate {
    let first = NaiveDate::from_ymd_opt(year, month, 1).unwrap();
    let to_sunday = (7 - first.weekday().num_days_from_sunday()) % 7;
    first + Duration::days(i64::from(to_sunday + 7 * (n - 1)))
}

/// Today's date in US Pacific time, when YouTube's daily quota resets.
pub fn pacific_day(now: chrono::DateTime<Utc>) -> String {
    let y = now.year();
    // Daylight time: second Sunday of March 02:00 PST (10:00 UTC) to first Sunday of November 02:00 PDT (09:00 UTC).
    let start = Utc.from_utc_datetime(&nth_sunday(y, 3, 2).and_hms_opt(10, 0, 0).unwrap());
    let end = Utc.from_utc_datetime(&nth_sunday(y, 11, 1).and_hms_opt(9, 0, 0).unwrap());
    let offset = if now >= start && now < end { 7 } else { 8 };
    (now - Duration::hours(offset)).format("%Y-%m-%d").to_string()
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
struct BudgetState {
    utc_day: String,
    hosts: HashMap<String, u32>,
    pacific_day: String,
    youtube_units: u32,
    live_searches: u32,
    searches: u32,
}

/// Daily limits with a hard stop. Kept on disk so a restart does not reset them.
pub struct Budget {
    state: Mutex<BudgetState>,
    path: Option<PathBuf>,
    per_host: u32,
    host_caps: HashMap<String, u32>,
    youtube_units: u32,
    live_searches: u32,
    searches: u32,
}

impl Budget {
    pub fn load(path: PathBuf, per_host: u32, youtube_units: u32, live_searches: u32) -> Budget {
        let state = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        Budget { state: Mutex::new(state), path: Some(path), per_host, host_caps: HashMap::new(), youtube_units, live_searches, searches: 50 }
    }

    pub fn in_memory(per_host: u32, youtube_units: u32, live_searches: u32) -> Budget {
        Budget { state: Mutex::new(BudgetState::default()), path: None, per_host, host_caps: HashMap::new(), youtube_units, live_searches, searches: 50 }
    }

    /// The daily cap on the user's searches.
    pub fn with_search_cap(mut self, searches: u32) -> Budget {
        self.searches = searches;
        self
    }

    /// Raise (or lower) the daily cap for particular hosts.
    pub fn with_host_caps(mut self, caps: HashMap<String, u32>) -> Budget {
        self.host_caps = caps;
        self
    }

    fn roll(state: &mut BudgetState) {
        let now = Utc::now();
        let day = now.format("%Y-%m-%d").to_string();
        if state.utc_day != day {
            state.utc_day = day;
            state.hosts.clear();
        }
        let pday = pacific_day(now);
        if state.pacific_day != pday {
            state.pacific_day = pday;
            state.youtube_units = 0;
            state.live_searches = 0;
            state.searches = 0;
        }
    }

    fn save(&self, state: &BudgetState) {
        if let Some(path) = &self.path
            && let Ok(text) = serde_json::to_vec(state) {
                let _ = write_atomic(path, &text);
            }
    }

    /// Count one call to `host` costing `units` of YouTube quota, or refuse it.
    pub fn spend(&self, host: &str, units: u32) -> Result<(), String> {
        let mut s = self.state.lock().unwrap();
        Self::roll(&mut s);
        let calls = s.hosts.get(host).copied().unwrap_or(0);
        let cap = self.host_caps.get(host).copied().unwrap_or(self.per_host);
        if calls >= cap {
            println!("budget: daily limit of {cap} calls to {host} reached, refusing until tomorrow (UTC)");
            return Err(format!("the daily budget for {host} is used up"));
        }
        if units > 0 && s.youtube_units + units > self.youtube_units {
            println!("budget: YouTube quota cap of {} units reached, refusing until midnight Pacific", self.youtube_units);
            return Err("today's YouTube quota is used up".into());
        }
        s.hosts.insert(host.to_string(), calls + 1);
        s.youtube_units += units;
        let snapshot = s.clone();
        drop(s);
        self.save(&snapshot);
        Ok(())
    }

    /// Count one live search (100 units, checked separately so Phase 2's search cap stays intact).
    pub fn spend_live_search(&self) -> Result<(), String> {
        let mut s = self.state.lock().unwrap();
        Self::roll(&mut s);
        if s.live_searches >= self.live_searches {
            return Err("no live lookups left today".into());
        }
        s.live_searches += 1;
        Ok(())
    }

    /// Count one of the user's searches (checked before the 100-unit call), or refuse it.
    pub fn spend_search(&self) -> Result<(), String> {
        let mut s = self.state.lock().unwrap();
        Self::roll(&mut s);
        if s.searches >= self.searches {
            return Err(format!("today's YouTube search limit ({}) is used up", self.searches));
        }
        // Leave room for the search itself in the unit cap, so the refusal comes here, clearly.
        if s.youtube_units + 101 > self.youtube_units {
            return Err("today's YouTube quota is used up".into());
        }
        s.searches += 1;
        let snapshot = s.clone();
        drop(s);
        self.save(&snapshot);
        Ok(())
    }

    /// (searches today, the cap).
    pub fn searches(&self) -> (u32, u32) {
        let mut s = self.state.lock().unwrap();
        Self::roll(&mut s);
        (s.searches, self.searches)
    }

    /// (YouTube units used today, the cap).
    pub fn youtube(&self) -> (u32, u32) {
        let mut s = self.state.lock().unwrap();
        Self::roll(&mut s);
        (s.youtube_units, self.youtube_units)
    }
}

/// The most channels the user may save.
pub const MAX_MY_CHANNELS: usize = 20;

/// A channel the user saved.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct MyChannel {
    pub key: String,
    pub name: String,
    pub handle: String,
    pub id: String,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct ChannelLists {
    pub mine: Vec<MyChannel>,
    /// Built-in channels the user removed.
    pub hidden: Vec<String>,
}

/// The user's own channels and the built-ins they hid, on the volume (PC and phone share them).
pub struct ChannelStore {
    path: Option<PathBuf>,
    lists: Mutex<ChannelLists>,
}

impl ChannelStore {
    pub fn load(path: Option<PathBuf>) -> ChannelStore {
        let mut lists: ChannelLists =
            path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        lists.mine.retain(|c| crate::youtube::valid_channel_id(&c.id) && !c.key.is_empty());
        lists.mine.truncate(MAX_MY_CHANNELS);
        ChannelStore { path, lists: Mutex::new(lists) }
    }

    pub fn get(&self) -> ChannelLists {
        self.lists.lock().unwrap().clone()
    }

    /// Change the lists and save them; `f` returns its answer or a refusal.
    pub fn update<T>(&self, f: impl FnOnce(&mut ChannelLists) -> Result<T, String>) -> Result<T, String> {
        let mut l = self.lists.lock().unwrap();
        let mut next = l.clone();
        let out = f(&mut next)?;
        if let (Some(path), Ok(text)) = (&self.path, serde_json::to_vec_pretty(&next))
            && let Err(e) = write_atomic(path, &text)
        {
            println!("channels: could not save: {e}");
        }
        *l = next;
        Ok(out)
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Layouts {
    pc: Option<Layout>,
    phone: Option<Layout>,
    /// Saved layouts that already got the second player (done once, so removing it sticks).
    #[serde(rename = "secondPlayer")]
    second_player: Vec<Device>,
}

/// The tile layouts, one for the PC and one for the phone.
pub struct LayoutStore {
    path: Option<PathBuf>,
    layouts: Mutex<Layouts>,
}

impl LayoutStore {
    pub fn load(path: Option<PathBuf>) -> LayoutStore {
        let mut layouts: Layouts = path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let mut changed = false;
        for device in [Device::Pc, Device::Phone] {
            if layouts.second_player.contains(&device) {
                continue;
            }
            let saved = match device {
                Device::Pc => &mut layouts.pc,
                Device::Phone => &mut layouts.phone,
            };
            if let Some(next) = saved.as_ref().and_then(|l| validate_layout(l, device).ok()).and_then(|l| add_second_player(&l, device)) {
                println!("layout: added the second player to the saved {device:?} layout");
                *saved = Some(next);
            }
            layouts.second_player.push(device);
            changed = true;
        }
        let store = LayoutStore { path, layouts: Mutex::new(layouts) };
        if changed {
            store.save(&store.layouts.lock().unwrap());
        }
        store
    }

    fn save(&self, l: &Layouts) {
        if let (Some(path), Ok(text)) = (&self.path, serde_json::to_vec_pretty(l))
            && let Err(e) = write_atomic(path, &text) {
                println!("layout: could not save: {e}");
            }
    }

    pub fn get(&self, device: Device) -> Layout {
        let l = self.layouts.lock().unwrap();
        let saved = match device {
            Device::Pc => l.pc.clone(),
            Device::Phone => l.phone.clone(),
        };
        saved.and_then(|s| validate_layout(&s, device).ok()).unwrap_or_else(|| default_layout(device))
    }

    pub fn set(&self, device: Device, layout: Layout) {
        let mut l = self.layouts.lock().unwrap();
        match device {
            Device::Pc => l.pc = Some(layout),
            Device::Phone => l.phone = Some(layout),
        }
        self.save(&l);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pacific_day_follows_daylight_time() {
        // 2026-12-06 07:00 UTC is 2026-12-05 23:00 PST.
        let t = Utc.with_ymd_and_hms(2026, 12, 6, 7, 0, 0).unwrap();
        assert_eq!(pacific_day(t), "2026-12-05");
        // 2026-07-01 07:30 UTC is 00:30 PDT on July 1.
        let t = Utc.with_ymd_and_hms(2026, 7, 1, 7, 30, 0).unwrap();
        assert_eq!(pacific_day(t), "2026-07-01");
        assert_eq!(nth_sunday(2026, 3, 2), NaiveDate::from_ymd_opt(2026, 3, 8).unwrap());
        assert_eq!(nth_sunday(2026, 11, 1), NaiveDate::from_ymd_opt(2026, 11, 1).unwrap());
    }

    #[test]
    fn saved_layouts_get_the_second_player_once() {
        let dir = std::env::temp_dir().join(format!("morning-layouts-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("layouts.json");
        let mut old = default_layout(Device::Pc);
        old.tiles.retain(|t| t.id != "t-player-2");
        std::fs::write(&path, serde_json::to_vec(&serde_json::json!({ "pc": old })).unwrap()).unwrap();
        let players = |s: &LayoutStore| s.get(Device::Pc).tiles.iter().filter(|t| t.id.starts_with("t-player")).count();
        let store = LayoutStore::load(Some(path.clone()));
        assert_eq!(players(&store), 2);
        // The user removes it again: a restart does not bring it back.
        let mut one = store.get(Device::Pc);
        one.tiles.retain(|t| t.id != "t-player-2");
        store.set(Device::Pc, one);
        assert_eq!(players(&LayoutStore::load(Some(path.clone()))), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn budget_stops_hard_and_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("morning-budget-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("budget.json");
        let b = Budget::load(path.clone(), 2, 150, 1);
        assert!(b.spend("a.example", 0).is_ok());
        assert!(b.spend("a.example", 0).is_ok());
        assert!(b.spend("a.example", 0).is_err());
        assert!(b.spend("www.googleapis.com", 100).is_ok());
        assert!(b.spend("www.googleapis.com", 100).is_err(), "over the unit cap");
        let again = Budget::load(path, 2, 150, 1);
        assert!(again.spend("a.example", 0).is_err(), "the count survived the restart");
        assert_eq!(again.youtube().0, 100);
        assert!(again.spend_live_search().is_ok());
        assert!(again.spend_live_search().is_err());
    }

    #[test]
    fn search_cap_is_hard_and_kept() {
        let dir = std::env::temp_dir().join(format!("morning-search-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("budget.json");
        let b = Budget::load(path.clone(), 100, 9000, 1).with_search_cap(2);
        assert!(b.spend_search().is_ok());
        assert!(b.spend_search().is_ok());
        assert!(b.spend_search().unwrap_err().contains("limit (2)"));
        let again = Budget::load(path, 100, 9000, 1).with_search_cap(2);
        assert_eq!(again.searches(), (2, 2));
        let tight = Budget::in_memory(100, 150, 1).with_search_cap(50);
        tight.spend("www.googleapis.com", 100).unwrap();
        assert!(tight.spend_search().unwrap_err().contains("quota"));
    }
}
