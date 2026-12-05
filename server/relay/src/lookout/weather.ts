/**
 * lookout_weather: Open-Meteo (free, no key). Geocode the place, then ask for
 * the forecast in the place's own time zone, so "today" is today there.
 * Output is shaped for the planned stat and chart blocks.
 */

import { fetchJson, LookoutError, type Fetcher } from './net.ts'

export type Units = 'metric' | 'imperial'

/** WMO weather interpretation codes, in plain words. */
const WMO: Record<number, string> = {
  0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'light freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'light freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers', 82: 'violent showers',
  85: 'light snow showers', 86: 'snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail',
}
export const condition = (code: number | undefined): string => (code === undefined ? 'unknown' : WMO[code] ?? `code ${code}`)

export interface Weather {
  place: { name: string; region: string; country: string; latitude: number; longitude: number }
  timezone: string
  timezone_abbreviation: string
  local_time: string
  today: string
  units: { temperature: string; wind: string }
  current: { temperature: number; feels_like: number; humidity: number; wind_speed: number; wind_direction: number; condition: string; is_day: boolean }
  hourly_today: Array<{ time: string; temperature: number; rain_chance: number; condition: string }>
  daily: Array<{ date: string; high: number; low: number; rain_chance: number; condition: string; sunrise: string; sunset: string }>
  source: string
}

interface GeoResult { name: string; latitude: number; longitude: number; country?: string; country_code?: string; admin1?: string }

export async function geocode(fetcher: Fetcher, place: string, signal?: AbortSignal): Promise<GeoResult> {
  const [name, ...rest] = place.split(',').map(s => s.trim()).filter(Boolean)
  if (name === undefined) throw new LookoutError('http', 'no place given')
  const params = new URLSearchParams({ name, count: '10', language: 'en', format: 'json' })
  const data = await fetchJson<{ results?: GeoResult[] }>(fetcher, `https://geocoding-api.open-meteo.com/v1/search?${params}`, { signal })
  const results = data.results ?? []
  if (results.length === 0) throw new LookoutError('http', `could not find a place called "${place}"`)
  const hint = rest.join(' ').toLowerCase()
  if (hint !== '') {
    const match = results.find(r => [r.country, r.country_code, r.admin1].some(v => v !== undefined && v.toLowerCase().includes(hint))
      || [r.country, r.admin1].some(v => v !== undefined && hint.includes(v.toLowerCase())))
    if (match !== undefined) return match
  }
  return results[0] as GeoResult
}

type Series = Record<string, Array<number | string | null> | undefined>

const num = (v: unknown): number => (typeof v === 'number' ? Math.round(v * 10) / 10 : Number.NaN)

export async function getWeather(fetcher: Fetcher, place: string, days: number, units: Units, signal?: AbortSignal): Promise<Weather> {
  const geo = await geocode(fetcher, place, signal)
  const forecastDays = Math.max(1, Math.min(7, Math.round(days)))
  const params = new URLSearchParams({
    latitude: String(geo.latitude),
    longitude: String(geo.longitude),
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,wind_direction_10m,weather_code,is_day',
    hourly: 'temperature_2m,precipitation_probability,weather_code',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset',
    timezone: 'auto',
    forecast_days: String(forecastDays),
    ...(units === 'imperial' ? { temperature_unit: 'fahrenheit', wind_speed_unit: 'mph' } : { wind_speed_unit: 'kmh' }),
  })
  const f = await fetchJson<{
    timezone: string; timezone_abbreviation?: string
    current?: Record<string, number | string>; hourly?: Series; daily?: Series
  }>(fetcher, `https://api.open-meteo.com/v1/forecast?${params}`, { signal })
  const daily = f.daily ?? {}
  const hourly = f.hourly ?? {}
  const today = String(daily.time?.[0] ?? String(f.current?.time ?? '').slice(0, 10))
  const hourlyToday: Weather['hourly_today'] = []
  for (const [i, t] of (hourly.time ?? []).entries()) {
    if (typeof t !== 'string' || !t.startsWith(today)) continue
    hourlyToday.push({
      time: t.slice(11, 16),
      temperature: num(hourly.temperature_2m?.[i]),
      rain_chance: num(hourly.precipitation_probability?.[i]),
      condition: condition(hourly.weather_code?.[i] as number | undefined),
    })
  }
  const c = f.current ?? {}
  return {
    place: { name: geo.name, region: geo.admin1 ?? '', country: geo.country ?? '', latitude: geo.latitude, longitude: geo.longitude },
    timezone: f.timezone,
    timezone_abbreviation: f.timezone_abbreviation ?? '',
    local_time: String(c.time ?? ''),
    today,
    units: units === 'imperial' ? { temperature: '°F', wind: 'mph' } : { temperature: '°C', wind: 'km/h' },
    current: {
      temperature: num(c.temperature_2m),
      feels_like: num(c.apparent_temperature),
      humidity: num(c.relative_humidity_2m),
      wind_speed: num(c.wind_speed_10m),
      wind_direction: num(c.wind_direction_10m),
      condition: condition(c.weather_code as number | undefined),
      is_day: c.is_day === 1,
    },
    hourly_today: hourlyToday,
    daily: (daily.time ?? []).map((d, i) => ({
      date: String(d),
      high: num(daily.temperature_2m_max?.[i]),
      low: num(daily.temperature_2m_min?.[i]),
      rain_chance: num(daily.precipitation_probability_max?.[i]),
      condition: condition(daily.weather_code?.[i] as number | undefined),
      sunrise: String(daily.sunrise?.[i] ?? '').slice(11, 16),
      sunset: String(daily.sunset?.[i] ?? '').slice(11, 16),
    })),
    source: 'https://open-meteo.com/',
  }
}

/** One spoken-friendly line plus the facts. */
export function describeWeather(w: Weather): string {
  const t = w.units.temperature
  const today = w.daily[0]
  const where = [w.place.name, w.place.country].filter(Boolean).join(', ')
  const lines = [
    `${where}: ${w.current.condition}, ${w.current.temperature}${t} (feels like ${w.current.feels_like}${t}), humidity ${w.current.humidity}%, wind ${w.current.wind_speed} ${w.units.wind}.`,
    `Local time there ${w.local_time.replace('T', ' ')} (${w.timezone}${w.timezone_abbreviation !== '' ? `, ${w.timezone_abbreviation}` : ''}). "Today" there is ${w.today}.`,
  ]
  if (today !== undefined) lines.push(`Today: high ${today.high}${t}, low ${today.low}${t}, rain chance up to ${today.rain_chance}%.`)
  for (const d of w.daily.slice(1)) lines.push(`${d.date}: ${d.condition}, ${d.low}–${d.high}${t}, rain ${d.rain_chance}%.`)
  return lines.join('\n')
}
