// Where the user is, as Dan should hear it: rounded coordinates from the device turned into a
// town name here on the server, from an offline GeoNames list (data/places.tsv.gz). No outside
// geocoding service sees the user's position, and nothing here keeps the coordinates.
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import type { Clock, Screen } from './protocol.ts'

export interface Place { name: string; country: string; lat: number; lon: number; population: number }

/** What the device says about where it is (see the `where` field of `say`). */
export type Where =
  | { mode: 'off' }
  | { mode: 'city' | 'precise'; lat: number; lon: number }
  | { mode: 'set'; city: string }

let places: Place[] | undefined
let loadError: string | undefined

export function parsePlaces(tsv: string): Place[] {
  const out: Place[] = []
  for (const line of tsv.split('\n')) {
    const [name, country, lat, lon, population] = line.split('\t')
    if (!name || !country || lat === undefined || lon === undefined) continue
    const p = { name, country, lat: Number(lat), lon: Number(lon), population: Number(population) || 0 }
    if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) out.push(p)
  }
  return out
}

function loadPlaces(): Place[] {
  if (places !== undefined) return places
  try {
    // dist/index.js and src/place.ts both sit one folder below data/.
    places = parsePlaces(gunzipSync(readFileSync(new URL('../data/places.tsv.gz', import.meta.url))).toString('utf8'))
  } catch (error) {
    loadError = error instanceof Error ? error.message : String(error)
    places = []
  }
  return places
}

export function placesStatus(): string {
  const n = loadPlaces().length
  return n > 0 ? `${n} places` : `no place list (${loadError ?? 'empty'})`
}

/** Distance in km (equirectangular; plenty for "which town is this"). */
function km(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180
  let dLon = Math.abs(lon2 - lon1)
  if (dLon > 180) dLon = 360 - dLon
  const x = dLon * rad * Math.cos(((lat1 + lat2) / 2) * rad)
  const y = (lat2 - lat1) * rad
  return 6371 * Math.sqrt(x * x + y * y)
}

/**
 * The town for a position. City level names the biggest place within 25 km (people say
 * "Bengaluru", not the suburb); precise names the nearest place. Undefined far from any town.
 */
export function placeFor(lat: number, lon: number, precise: boolean, list: Place[] = loadPlaces()): Place | undefined {
  let nearest: Place | undefined, nearestKm = Infinity
  let biggest: Place | undefined
  for (const p of list) {
    if (Math.abs(p.lat - lat) > 1) continue
    const d = km(lat, lon, p.lat, p.lon)
    if (d < nearestKm) { nearest = p; nearestKm = d }
    if (d <= 25 && (biggest === undefined || p.population > biggest.population)) biggest = p
  }
  if (nearest === undefined || nearestKm > 80) return undefined
  return precise ? nearest : (biggest ?? nearest)
}

/** Round a position to what the mode allows: about 11 km for a city, about 110 m for precise. */
export function rounded(where: { mode: 'city' | 'precise'; lat: number; lon: number }): { lat: number; lon: number } {
  const step = where.mode === 'precise' ? 1000 : 10
  return { lat: Math.round(where.lat * step) / step, lon: Math.round(where.lon * step) / step }
}

/** The loc: part of the device line. */
export function describeWhere(where: Where | undefined, list?: Place[]): string {
  if (where === undefined || where.mode === 'off') return 'unknown'
  // A typed town must not be able to close the device line or add lines of its own.
  if (where.mode === 'set') return `${where.city.replace(/[[\]\r\n\t]/g, ' ').trim().slice(0, 80)} (set by the user)`
  const { lat, lon } = rounded(where)
  const place = placeFor(lat, lon, where.mode === 'precise', list)
  // Coordinates never go in the line: it is kept in the conversation on the server.
  if (where.mode === 'precise') return place ? `near ${place.name}, ${place.country}` : 'unknown'
  return place ? `${place.name}, ${place.country} (approx)` : 'unknown'
}

/**
 * The line put in front of each request so Dan knows where the user is and what time it is
 * there, for example [device: phone, portrait 412x915, local: 2026-12-06 07:30,
 * tz: Asia/Kolkata, loc: Bengaluru, IN (approx)].
 */
export function deviceLine(phone: boolean, screen?: Screen, clock?: Clock, where?: Where): string {
  const parts = [phone ? 'phone' : 'pc']
  if (screen !== undefined) parts.push(`${screen.orientation} ${screen.width}x${screen.height}`)
  if (clock !== undefined) parts.push(`local: ${clock.local}`, `tz: ${clock.tz}`)
  if (clock !== undefined || where !== undefined) parts.push(`loc: ${describeWhere(where)}`)
  return `[device: ${parts.join(', ')}]`
}
