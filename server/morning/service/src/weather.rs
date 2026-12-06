//! Weather for the user's city from Open-Meteo (no key), every 30 minutes.

use serde::Deserialize;

use morning_core::{DayWeather, Weather};

use crate::config::Place;
use crate::net::Fetcher;
use crate::store::now_s;

pub const WEATHER_TTL: i64 = 1800;

pub fn url(place: &Place) -> String {
    format!(
        "https://api.open-meteo.com/v1/forecast?latitude={:.2}&longitude={:.2}&current=temperature_2m,apparent_temperature,weather_code\
         &daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset&timezone={}&forecast_days=2",
        place.lat,
        place.lon,
        place.timezone.replace('/', "%2F")
    )
}

/// Plain words for a WMO weather code.
pub fn condition(code: u32) -> &'static str {
    match code {
        0 => "Clear",
        1 => "Mainly clear",
        2 => "Partly cloudy",
        3 => "Overcast",
        45 | 48 => "Fog",
        51 | 53 | 55 => "Drizzle",
        56 | 57 => "Freezing drizzle",
        61 => "Light rain",
        63 => "Rain",
        65 => "Heavy rain",
        66 | 67 => "Freezing rain",
        71 | 73 | 75 | 77 => "Snow",
        80 => "Light showers",
        81 => "Showers",
        82 => "Heavy showers",
        85 | 86 => "Snow showers",
        95 => "Thunderstorm",
        96 | 99 => "Thunderstorm with hail",
        _ => "Unknown",
    }
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Answer {
    current: Current,
    daily: Daily,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Current {
    temperature_2m: f64,
    apparent_temperature: f64,
    weather_code: u32,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Daily {
    temperature_2m_max: Vec<Option<f64>>,
    temperature_2m_min: Vec<Option<f64>>,
    precipitation_probability_max: Vec<Option<f64>>,
    sunrise: Vec<String>,
    sunset: Vec<String>,
}

fn day(d: &Daily, i: usize) -> DayWeather {
    DayWeather {
        high: d.temperature_2m_max.get(i).copied().flatten().unwrap_or(0.0),
        low: d.temperature_2m_min.get(i).copied().flatten().unwrap_or(0.0),
        rain_chance: d.precipitation_probability_max.get(i).copied().flatten().unwrap_or(0.0).round().clamp(0.0, 100.0) as u32,
    }
}

/// "2026-12-06T06:31" -> "06:31".
fn clock(s: Option<&String>) -> String {
    s.and_then(|s| s.split('T').nth(1)).map(|t| t.chars().take(5).collect()).unwrap_or_default()
}

pub fn parse(bytes: &[u8], place: &str) -> Result<Weather, String> {
    let a: Answer = serde_json::from_slice(bytes).map_err(|_| "Open-Meteo did not answer with JSON".to_string())?;
    if a.daily.temperature_2m_max.is_empty() {
        return Err("Open-Meteo gave no forecast".into());
    }
    let mut w = Weather {
        place: place.to_string(),
        temp: a.current.temperature_2m,
        feels_like: a.current.apparent_temperature,
        code: a.current.weather_code,
        condition: condition(a.current.weather_code).into(),
        today: day(&a.daily, 0),
        tomorrow: day(&a.daily, 1),
        sunrise: clock(a.daily.sunrise.first()),
        sunset: clock(a.daily.sunset.first()),
        stale: false,
        as_of: now_s(),
    };
    w.sanitize();
    Ok(w)
}

pub async fn fetch(fetcher: &Fetcher, place: &Place) -> Result<Weather, String> {
    let bytes = fetcher.get_fresh(&url(place), 0).await.map_err(|e| e.0)?;
    parse(&bytes, &place.name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_open_meteo() {
        let j = br#"{"current":{"temperature_2m":24.3,"apparent_temperature":25.1,"weather_code":2},
          "daily":{"temperature_2m_max":[28.0,27.5],"temperature_2m_min":[17.2,16.9],"precipitation_probability_max":[20,65],
          "sunrise":["2026-12-06T06:31","2026-12-07T06:32"],"sunset":["2026-12-06T17:54","2026-12-07T17:54"]}}"#;
        let w = parse(j, "Bengaluru").unwrap();
        assert_eq!(w.condition, "Partly cloudy");
        assert_eq!(w.tomorrow.rain_chance, 65);
        assert_eq!(w.sunrise, "06:31");
        assert_eq!(w.sunset, "17:54");
        assert!(parse(b"{}", "x").is_err());
        assert!(url(&Place { name: "B".into(), lat: 12.97, lon: 77.59, timezone: "Asia/Kolkata".into() }).contains("timezone=Asia%2FKolkata"));
    }
}
