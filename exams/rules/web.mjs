// Browser half: replays every frame from the native half (par) through web/src/core/generated (core.js + core_bg.wasm)
// and compares answers byte for byte. On a share of histories the third opinion (model.mjs) judges both.
//   node web.mjs <bulk|step|fuzz> <first seed> <count> [--model every] [--par path] [--core dir] [--show n]
import { spawn } from 'node:child_process'
import { readFileSync, appendFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { judge } from './judge.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const [mode, first, count, ...rest] = process.argv.slice(2)
const opt = (k, d) => (rest.includes(k) ? rest[rest.indexOf(k) + 1] : d)
const every = Number(opt('--model', 5)), show = Number(opt('--show', 5))
const coreDir = resolve(opt('--core', join(here, 'core')))
const only = rest.includes('--dump')

// Same UUID stream as the native half. Requests that are not a UUID (SQLite's own) do not advance it.
let rng = 1
Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues(b) {
  if (b.length !== 16) { for (let i = 0; i < b.length; i++) b[i] = Math.random() * 256; return b }
  for (let i = 0; i < 16; i += 4) {
    rng = (rng + 0x6d2b79f5) >>> 0
    let t = Math.imul(rng ^ (rng >>> 15), 1 | rng); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; t = (t ^ (t >>> 14)) >>> 0
    b[i] = t; b[i + 1] = t >>> 8; b[i + 2] = t >>> 16; b[i + 3] = t >>> 24
  }
  return b
} } })
const wasm = new WebAssembly.Module(readFileSync(join(coreDir, 'core_bg.wasm')))
let gen = 0, Core
const load = async () => { const m = await import(pathToFileURL(join(coreDir, 'core.js')).href + `?${gen++}`); m.initSync({ module: wasm }); Core = m.Core; const c = new Core(null); c.free() }
await load()

const child = spawn(opt('--par', join(here, 'target/release/par')), [mode, first, count], { stdio: ['ignore', 'pipe', 'inherit'] })
const stats = { histories: 0, calls: 0, errors: 0, mismatches: 0, modelled: 0, judged: 0, opinions: 0, panics: 0, codes: {}, methods: {} }
const reasons = {}
let shown = 0
const complain = (what, seed, detail) => { reasons[what] = (reasons[what] ?? 0) + 1; if (reasons[what] <= show && shown++ < 60) console.log(JSON.stringify({ what, mode, seed, ...detail })) }
const clip = (s) => (s.length > 1500 ? s.slice(0, 1500) + `…(${s.length})` : s)
const firstDiff = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return { at: i, native: a.slice(Math.max(0, i - 80), i + 80), browser: b.slice(Math.max(0, i - 80), i + 80) } }

const dec = new TextDecoder('utf-8', { ignoreBOM: true })
async function history(seed, n, buf) {
  rng = Number((BigInt(seed) * 2654435761n) & 0xffffffffn)
  let core = new Core(null), o = 0, bad = false
  const str = () => { const l = buf.readUInt32LE(o); o += 4; const s = l < 4096 && l > 0 ? buf.toString('utf8', o, o + l) : dec.decode(buf.subarray(o, o + l)); o += l; return s }
  const calls = []
  for (let i = 0; i < n; i++) {
    const m = str(), a = str(), want = str()
    if (m === '#reopen') { const img = core.image(); core.free(); core = new Core(img); calls.push([m, a, want]); continue }
    if (m === '#poisoned') { stats.poisoned = (stats.poisoned ?? 0) + 1; const k = a.split(' ')[0] + ':' + want, key = k + (k.startsWith('apply') ? ':' + (/"kind":"(\w+)"/.exec(a)?.[1] ?? 'config') : ''); complain('store unreadable after an accepted ' + key, seed, { a: clip(a) }); continue }
    let got
    try { got = core.call(m, a) } catch (e) { got = 'PANIC'; if (want !== 'PANIC') console.log('browser threw', String(e)); await load(); core = new Core(null) }
    stats.calls++; stats.methods[m] = (stats.methods[m] ?? 0) + 1
    if (want.startsWith('{"err"')) { stats.errors++; const c = /"code":"(\w+)"/.exec(want)?.[1]; stats.codes[`${m}:${c}`] = (stats.codes[`${m}:${c}`] ?? 0) + 1 }
    if (want === 'PANIC') { stats.panics++; complain('panic on both', seed, { call: i, m, a: clip(a) }) }
    if (got !== want && !bad) { bad = true; stats.mismatches++; complain('native != browser', seed, { call: i, m, a: clip(a), ...firstDiff(want, got) }) }
    calls.push([m, a, want])
  }
  core.free()
  stats.histories++
  if (only) for (const [i, c] of calls.entries()) console.log(i, c[0], clip(c[1]), '\n   =>', clip(c[2]))
  if (every && Number(seed) % every === 0) {
    stats.modelled++
    const verdict = judge(calls)
    stats.judged += verdict.judged
    for (const d of verdict.disagree) { stats.opinions++; complain('third opinion: ' + d.what, seed, d) }
  }
}

const t0 = performance.now()
let chunks = [], have = 0, need = 16, head = null
const take = (n) => { let b = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks); const r = b.subarray(0, n); chunks = b.length > n ? [b.subarray(n)] : []; have -= n; return r }
for await (const c of child.stdout) {
  chunks.push(c); have += c.length
  while (have >= need) {
    if (!head) { const h = take(16); head = { len: h.readUInt32LE(0), n: h.readUInt32LE(4), seed: h.readBigUInt64LE(8) }; need = head.len }
    else { const b = take(need); const h = head; head = null; need = 16; await history(h.seed.toString(), h.n, b) }
  }
}
const secs = (performance.now() - t0) / 1000
const line = { mode, first: Number(first), count: Number(count), ...stats, reasons, secs: Math.round(secs), per_sec: Math.round(stats.histories / secs) }
if (stats.histories !== Number(count)) line.INCOMPLETE = true
if (!rest.includes('--full')) { delete line.codes; delete line.methods }
console.log('RESULT ' + JSON.stringify(line))
if (opt('--log')) appendFileSync(opt('--log'), JSON.stringify(line) + '\n')
process.exitCode = stats.poisoned || stats.mismatches || stats.panics || stats.opinions || line.INCOMPLETE ? 1 : 0
