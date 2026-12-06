// Decode all-the-cities' cities.pbf (GeoNames cities1000, CC BY 4.0) into data/places.tsv.gz:
// name \t country \t lat \t lon \t population, biggest first. Reads the file as data only.
import { readFileSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
const [src, out, minPop] = process.argv.slice(2)
const buf = readFileSync(src)
let pos = 0
const varint = () => { let r = 0n, s = 0n, b; do { b = buf[pos++]; r |= BigInt(b & 0x7f) << s; s += 7n } while (b & 0x80); return r }
const svarint = () => { const v = varint(); return Number((v >> 1n) ^ -(v & 1n)) }
let lastLat = 0, lastLon = 0
const rows = []
while (pos < buf.length) {
  const len = Number(varint()); const end = pos + len
  const c = { name: '', country: '', pop: 0, lat: 0, lon: 0 }
  while (pos < end) {
    const key = Number(varint()); const tag = key >> 3, wire = key & 7
    if (wire === 2) { const l = Number(varint()); const s = buf.toString('utf8', pos, pos + l); pos += l; if (tag === 2) c.name = s; else if (tag === 3) c.country = s }
    else if (wire === 0) {
      if (tag === 1) svarint()
      else if (tag === 9) c.pop = Number(varint())
      else if (tag === 10) { lastLon += svarint(); c.lon = lastLon / 1e5 }
      else if (tag === 11) { lastLat += svarint(); c.lat = lastLat / 1e5 }
      else varint()
    } else throw new Error(`wire ${wire} at ${pos}`)
  }
  if (c.pop >= Number(minPop) && c.name && !/[\t\n]/.test(c.name)) rows.push(c)
}
rows.sort((a, b) => b.pop - a.pop)
const tsv = rows.map(c => [c.name, c.country, c.lat.toFixed(3), c.lon.toFixed(3), c.pop].join('\t')).join('\n') + '\n'
writeFileSync(out, gzipSync(tsv, { level: 9 }))
console.log(rows.length, 'places,', tsv.length, 'bytes raw')
