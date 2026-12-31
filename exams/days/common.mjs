import { createRequire } from 'node:module'; import { spawn } from 'node:child_process'; import { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync, rmSync } from 'node:fs'; import { createInterface } from 'node:readline'; import { join } from 'node:path'; import { createServer } from 'node:net'; import { randomUUID } from 'node:crypto'
export { mkdirSync, readFileSync, writeFileSync, existsSync, appendFileSync, rmSync, join, randomUUID }
export const C = import.meta.dirname
export const { launch } = createRequire(import.meta.url)('../browsers/drive.cjs')
export const { serve } = await import(C + '/../../web/serve.mjs')
export const SITE = process.env.SITE ?? C + '/../../deploy/web'
export const page = readFileSync(C + '/../storage/user.js', 'utf8') + '\n' + readFileSync(C + '/person.js', 'utf8')
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const random = (seed) => { let s = seed >>> 0; return () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 } }
export const ml = (oz) => Math.round(oz * 29.5735), oz = (m) => Math.max(0, Math.round(m / 29.5735))
/** The iPhone's own core, as a process. */
export function phone() {
  const p = spawn(C + '/target/release/phone'), lines = createInterface({ input: p.stdout }), waiting = []; lines.on('line', (l) => waiting.shift()(l))
  const ask = (line) => new Promise((r) => { waiting.push(r); p.stdin.write(JSON.stringify(line) + '\n') })
  const call = async (m, a = {}) => { const o = JSON.parse(await ask({ m, a })); if (o.err) throw Object.assign(new Error(`${m}: ${o.err.code} ${o.err.message}`), { code: o.err.code }); return o.ok }
  return { call, open: async (file) => { const o = JSON.parse(await ask({ open: file })); if (o.err) throw new Error(o.err.message) }, save: (file) => ask({ save: file }), end: () => p.stdin.end() }
}
/** Everything the core can say about a store at one moment. */
export async function everything(core, now) {
  const c = await core.call('active_challenge'), length = c.length_days, days = Array.from({ length }, (_, i) => new Date(Date.parse(c.start_date) + i * 864e5).toISOString().slice(0, 10))
  const out = { board: await core.call('day_board_snapshot', { now, include_history: true }), calendar: await core.call('calendar', { now, from_date: days[0], to_date: days.at(-1) }), days: {}, pours: {}, cards: {}, csv: await core.call('export_csv', { now }), export: await core.call('export_json', { now }) }
  for (const date of days) { out.days[date] = await core.call('day_state', { now, date }); out.pours[date] = await core.call('water_log', { now, date }); try { out.cards[date] = await core.call('share_card', { now, date }) } catch (e) { out.cards[date] = e.code } }
  return out
}
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
/** Random names replaced by the order they first appear in; picture names by their day. */
export const plain = (x) => { const names = new Map(); return JSON.stringify(x).replace(/(\d{4}-\d\d-\d\d)-[0-9a-f]{16}\.jpg/g, '$1.jpg').replace(ID, (id) => names.get(id) ?? (names.set(id, `#${names.size}`), names.get(id))) }
/** The same, in no order and without names: for stores that learned of the events in another order. */
export const loose = (x) => { const strip = (v) => Array.isArray(v) ? v.map(strip).map((e) => JSON.stringify(e)).sort() : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !/uuid|^id$|challenge_id|exported_at/.test(k)).map(([k, e]) => [k, k === 'payload' && e?.event_uuid ? 'revoke' : strip(e)])) : v; const { export: ex, csv, ...rest } = x; const j = JSON.parse(ex); return JSON.stringify({ rest: strip(rest), events: strip(j.events) }).replace(/\\*"photo_ref\\*":(null|\\*"[^"\\]*\\*")/g, 'photo_ref') } // Picture names stay on their device by design (docs/PHASE2.md).
export function firstDifference(a, b) { let i = 0; while (i < a.length && a[i] === b[i]) i++; return { at: i, here: a.slice(Math.max(0, i - 160), i + 140), there: b.slice(Math.max(0, i - 160), i + 140) } }
export const freePort = () => new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)) }) })
