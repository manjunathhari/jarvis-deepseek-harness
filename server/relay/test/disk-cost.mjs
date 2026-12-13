// What one durable save costs on this disk (write a temp file, fsync, rename, read back), so a
// speed test can hold the code to its budget without failing on a slow disk. On a laptop or a
// CI runner this is well under 1 ms; in Alfred's box (/tmp on an overlay) it was ~60 ms.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs'
import { join } from 'node:path'

/** The 90th percentile, in ms, of `rounds` durable saves of `bytes` bytes in `dir`. */
export function diskCost(dir, bytes = 30_000, rounds = 20) {
  mkdirSync(dir, { recursive: true })
  const body = 'x'.repeat(bytes)
  const file = join(dir, 'disk-cost.json')
  const times = []
  for (let i = 0; i < rounds; i++) {
    const t = performance.now()
    const fd = openSync(`${file}.tmp`, 'w')
    writeSync(fd, body)
    fsyncSync(fd)
    closeSync(fd)
    renameSync(`${file}.tmp`, file)
    readFileSync(file, 'utf8')
    times.push(performance.now() - t)
  }
  times.sort((a, b) => a - b)
  return times[Math.floor(times.length * 0.9)]
}
