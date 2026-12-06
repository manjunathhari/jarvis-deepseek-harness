//! The user's local time and rough whereabouts, sent with each request so Dan can greet by
//! the hour and answer "weather here" without asking. Coordinates are rounded here, before
//! they leave the device (about 11 km for "city only", about 110 m for "precise"); the
//! server turns them into a town name from its own offline list and keeps no coordinates.
use serde_json::{json, Value};

/// The page's clock: local time to the minute ("2026-12-06 07:30") and its IANA zone.
#[derive(serde::Deserialize)]
pub struct Clock {
    local: String,
    tz: String,
}

/// Where the device is, as the user's Location setting allows.
#[derive(serde::Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum Place {
    Off,
    Set { city: String },
    City { lat: f64, lon: f64 },
    Precise { lat: f64, lon: f64 },
}

fn local_ok(s: &str) -> bool {
    s.len() == 16
        && s.char_indices().all(|(i, c)| match i {
            4 | 7 => c == '-',
            10 => c == ' ',
            13 => c == ':',
            _ => c.is_ascii_digit(),
        })
}

pub fn clock_json(clock: Option<Clock>) -> Option<Value> {
    let c = clock?;
    let tz_ok = !c.tz.is_empty() && c.tz.len() <= 64 && c.tz.chars().all(|ch| ch.is_ascii_alphanumeric() || "/_+-".contains(ch));
    (local_ok(&c.local) && tz_ok).then(|| json!({ "local": c.local, "tz": c.tz }))
}

fn round(v: f64, step: f64) -> f64 {
    (v * step).round() / step
}

pub fn place_json(place: Option<Place>) -> Option<Value> {
    let ok = |lat: f64, lon: f64| lat.is_finite() && lon.is_finite() && lat.abs() <= 90.0 && lon.abs() <= 180.0;
    match place? {
        Place::Off => Some(json!({ "mode": "off" })),
        Place::Set { city } => {
            let city: String = city.chars().filter(|c| !matches!(c, '[' | ']' | '\r' | '\n' | '\t')).take(80).collect();
            let city = city.trim().to_string();
            (!city.is_empty()).then(|| json!({ "mode": "set", "city": city }))
        }
        Place::City { lat, lon } if ok(lat, lon) => Some(json!({ "mode": "city", "lat": round(lat, 10.0), "lon": round(lon, 10.0) })),
        Place::Precise { lat, lon } if ok(lat, lon) => Some(json!({ "mode": "precise", "lat": round(lat, 1000.0), "lon": round(lon, 1000.0) })),
        _ => None,
    }
}

#[derive(serde::Serialize)]
pub struct Position {
    lat: f64,
    lon: f64,
    accuracy: f64,
}

/// The PC's position from Windows location (Settings > Privacy > Location, "Let desktop apps
/// access your location"). Errors when it is off or unavailable; the orb then falls back to
/// the town typed in its Settings.
#[cfg(desktop)]
#[tauri::command]
pub async fn device_position(precise: bool) -> Result<Position, String> {
    tauri::async_runtime::spawn_blocking(move || windows_position(precise))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(all(desktop, windows))]
fn windows_position(precise: bool) -> Result<Position, String> {
    use windows::Devices::Geolocation::{GeolocationAccessStatus, Geolocator, PositionAccuracy};
    let fail = |e: windows::core::Error| format!("Windows location: {}", e.message());
    let access = Geolocator::RequestAccessAsync().and_then(|op| op.join()).map_err(fail)?;
    if access != GeolocationAccessStatus::Allowed {
        return Err("Location is off in Windows settings (Privacy > Location).".into());
    }
    let locator = Geolocator::new().map_err(fail)?;
    locator
        .SetDesiredAccuracy(if precise { PositionAccuracy::High } else { PositionAccuracy::Default })
        .map_err(fail)?;
    let coordinate = locator.GetGeopositionAsync().and_then(|op| op.join()).and_then(|p| p.Coordinate()).map_err(fail)?;
    let point = coordinate.Point().and_then(|p| p.Position()).map_err(fail)?;
    let accuracy = coordinate.Accuracy().unwrap_or(0.0);
    Ok(Position { lat: point.Latitude, lon: point.Longitude, accuracy })
}

#[cfg(all(desktop, not(windows)))]
fn windows_position(_precise: bool) -> Result<Position, String> {
    Err("Location is only read from Windows; set your town in Settings.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_before_sending() {
        let city = place_json(Some(Place::City { lat: 12.971234, lon: 77.594567 })).unwrap();
        assert_eq!(city, json!({ "mode": "city", "lat": 13.0, "lon": 77.6 }));
        let precise = place_json(Some(Place::Precise { lat: 12.971234, lon: 77.594567 })).unwrap();
        assert_eq!(precise, json!({ "mode": "precise", "lat": 12.971, "lon": 77.595 }));
        assert!(place_json(Some(Place::City { lat: 91.0, lon: 0.0 })).is_none());
    }

    #[test]
    fn checks_the_clock_and_typed_town() {
        assert!(clock_json(Some(Clock { local: "2026-12-06 07:30".into(), tz: "Asia/Kolkata".into() })).is_some());
        assert!(clock_json(Some(Clock { local: "7:30".into(), tz: "Asia/Kolkata".into() })).is_none());
        assert_eq!(place_json(Some(Place::Set { city: " Mysuru]\n".into() })).unwrap(), json!({ "mode": "set", "city": "Mysuru" }));
    }
}
