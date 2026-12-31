import { createRequire } from 'node:module'; import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { DatabaseSync } from 'node:sqlite'
export const H = import.meta.dirname
export const { launch } = createRequire(import.meta.url)('../browsers/drive.cjs')
export const { serve } = await import(H + '/src/web/serve.mjs')
export const page = readFileSync(H + '/user.js', 'utf8'), pilot = readFileSync(H + '/pilot.js', 'utf8')
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const random = (seed) => { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
export const clock = (epoch, tz) => `window.__T = [${epoch}, ${tz}]; window.__dromeClock = () => ({ epoch_secs: window.__T[0], tz_offset_secs: window.__T[1] });`
/** Opens the stored image with a SQLite of our own: is it whole, and what is in it. */
export function inspect(image) {
  if (!image) return { ok: 'ok', events: [] }
  const dir = mkdtempSync(join(tmpdir(), 'img-')), file = join(dir, 'x.db')
  try { writeFileSync(file, Buffer.from(image, 'base64')); const db = new DatabaseSync(file)
    const ok = db.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]).join(); const events = db.prepare('SELECT * FROM events ORDER BY rowid').all(); db.close()
    return { ok, events } } catch (e) { return { ok: String(e), events: [] } } finally { rmSync(dir, { recursive: true, force: true }) }
}
