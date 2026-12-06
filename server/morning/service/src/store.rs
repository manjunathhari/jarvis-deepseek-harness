//! What the service keeps on its volume: the daily budget (calls per host,
//! YouTube quota units), the tile layouts for the PC and the phone, and the
//! last good data, so a restart starts warm.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use chrono::{Datelike, Duration, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};

use morning_core::{default_layout, validate_layout, Device, Layout};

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
}

/// Daily limits with a hard stop. Kept on disk so a restart does not reset them.
pub struct Budget {
    state: Mutex<BudgetState>,
    path: Option<PathBuf>,
    per_host: u32,
    host_caps: HashMap<String, u32>,
    youtube_units: u32,
    live_searches: u32,
}

impl Budget {
    pub fn load(path: PathBuf, per_host: u32, youtube_units: u32, live_searches: u32) -> Budget {
        let state = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        Budget { state: Mutex::new(state), path: Some(path), per_host, host_caps: HashMap::new(), youtube_units, live_searches }
    }

    pub fn in_memory(per_host: u32, youtube_units: u32, live_searches: u32) -> Budget {
        Budget { state: Mutex::new(BudgetState::default()), path: None, per_host, host_caps: HashMap::new(), youtube_units, live_searches }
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

    /// (YouTube units used today, the cap).
    pub fn youtube(&self) -> (u32, u32) {
        let mut s = self.state.lock().unwrap();
        Self::roll(&mut s);
        (s.youtube_units, self.youtube_units)
    }
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Layouts {
    pc: Option<Layout>,
    phone: Option<Layout>,
}

/// The tile layouts, one for the PC and one for the phone.
pub struct LayoutStore {
    path: Option<PathBuf>,
    layouts: Mutex<Layouts>,
}

impl LayoutStore {
    pub fn load(path: Option<PathBuf>) -> LayoutStore {
        let layouts = path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        LayoutStore { path, layouts: Mutex::new(layouts) }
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
        if let (Some(path), Ok(text)) = (&self.path, serde_json::to_vec_pretty(&*l))
            && let Err(e) = write_atomic(path, &text) {
                println!("layout: could not save: {e}");
            }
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
}
