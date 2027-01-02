// hunt.mjs <minutes> <browsers at once> <busy processes> <out dir> [fast]
// Kills Chromium again and again while it logs (issue #46). Before every reopening it copies the
// storage files, so that a browser that forgets its days leaves behind the exact files it was given.
// `fast` skips that copy and reopens at once, as the app's own test does.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const web = process.env.WEB ?? join(import.meta.dirname, '../../web')
const { build } = await import(createRequire(join(web, 'package.json')).resolve('esbuild'))
const { chromium } = await import(join(web, 'test/browser/playwright.mjs'))
const [minutes, browsers, busy] = process.argv.slice(2, 5).map(Number)
const out = process.argv[5], fast = process.argv[6] === 'fast'
mkdirSync(out, { recursive: true })

const js = await build({ entryPoints: [join(web, 'test/browser/harness.ts')], bundle: true, format: 'esm', write: false, target: 'es2022' })
const wasm = readFileSync(join(web, 'src/core/generated/core_bg.wasm'))
const files = {
  '/': ['text/html', '<!doctype html><script type="module" src="/h.js"></script>'],
  '/h.js': ['text/javascript', js.outputFiles[0].contents],
  '/core.bin': ['application/octet-stream', gzipSync(wasm)],
  '/core.wasm': ['application/wasm', wasm],
}
const server = createServer((req, res) => {
  const [type, body] = files[req.url] ?? ['text/plain', '']
  res.writeHead(200, { 'content-type': type }).end(body)
})
await new Promise((r) => server.listen(Number(process.env.PORT ?? 46046), '127.0.0.1', r)) // Always the same, so saved files can be opened elsewhere.
const url = `http://localhost:${server.address().port}/`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// What the browser says about every opening of the database, its own "data loss" notice included.
const spy = () => {
  window.opens = []
  const open = IDBFactory.prototype.open
  IDBFactory.prototype.open = function (...args) {
    const t = performance.now(), request = open.apply(this, args)
    const note = (what, more) => window.opens.push({ what, ms: Math.round(performance.now() - t), ...more })
    request.addEventListener('upgradeneeded', (e) => note('upgradeneeded', { from: e.oldVersion, dataLoss: e.dataLoss, why: e.dataLossMessage }))
    request.addEventListener('success', () => note('success'))
    request.addEventListener('error', () => note('error', { error: String(request.error) }))
    request.addEventListener('blocked', () => note('blocked'))
    return request
  }
}
const launch = async (dir, log) => {
  const context = await chromium.launchPersistentContext(dir, { executablePath: process.env.CHROME, args: ['--enable-logging=stderr', '--v=0'], logger: { isEnabled: (n) => n === 'browser', log: (_n, _s, m) => void log.push(String(m).slice(0, 400)) } })
  await context.addInitScript(spy)
  return context
}
const open = async (context) => {
  const page = await context.newPage()
  await page.goto(url)
  await page.waitForFunction(() => window.open_)
  await page.evaluate(async () => void (await window.open_()))
  return page
}
const total = (page) => page.evaluate(() => (store.read.active_challenge() ? store.read.day_state({ now: at(0, 0), date: '2026-06-21' }).water_ml : null))
function kill(dir) {
  const pids = spawnSync('pgrep', ['-f', dir], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map(Number)
  for (const pid of pids) try { process.kill(pid, 'SIGKILL') } catch {}
  return pids
}

const until = Date.now() + minutes * 60_000
const count = { kills: 0, lives: 0, wiped: 0, forgot: 0, short: 0, errors: 0 }
let found = 0
async function life(name) {
  const dir = mkdtempSync(join(tmpdir(), 'drome-hunt-')), before = dir + '-before', older = dir + '-older'
  let context, saved = 0, round = 0, log = []
  count.lives++
  const listen = () => context.exposeBinding('reported', (_s, n) => void (saved = n))
  try {
    context = await launch(dir, log)
    let page = await open(context)
    await page.evaluate(() => store.write((c) => c.create_challenge({ challenge: { ruleset: 'flexible', start_date: '2026-06-21', length_days: 75, day_cutoff_minutes: 240, waking_start_minutes: 420, waking_end_minutes: 1320, initial_water_goal_ml: 3785, diet_description: null, current_book: null, created_at: at(0, 0) } })).then(() => 0))
    await listen()
    for (; round < 25 && Date.now() < until; round++) {
      const base = await total(page)
      await page.evaluate((base) => void (async () => {
        for (let i = 1; ; i++) { await store.write((c) => c.log_water({ ml: 10, now: at(0, 1 + (i % 3000)) })); void window.reported(base + i * 10) }
      })(), base)
      await sleep(Math.random() < 0.3 ? Math.random() * 60 : 40 + Math.random() * 400)
      const pids = kill(dir); count.kills++
      const alive = () => pids.filter((p) => { try { return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${p}/status`, 'utf8')) } catch { return false } })
      await context.close().catch(() => {})
      const stillAlive = alive()
      if (!fast) rmSync(older, { recursive: true, force: true }), existsSync(before) && renameSync(before, older), cpSync(dir, before, { recursive: true, filter: (f) => !/Singleton|Cache|LOCK$/.test(f) })
      log = []
      context = await launch(dir, log)
      await listen()
      page = await open(context)
      const now = await total(page)
      if ((await page.evaluate(() => window.opens)).some((o) => o.dataLoss === 'total')) count.wiped++ // The browser threw it away.
      if (now !== null && now >= saved) continue
      count[now === null ? 'forgot' : 'short']++
      const keep = join(out, `case-${process.pid}-${++found}`)
      mkdirSync(keep, { recursive: true })
      if (!fast) cpSync(before, join(keep, 'before'), { recursive: true })
      const report = { name, round, saved, now, stillAlive, durable: await page.evaluate(() => store.durable), opens: await page.evaluate(() => window.opens), log: log.slice(-80) }
      await context.close().catch(() => {}); await sleep(3000)
      if (existsSync(join(dir, 'Default'))) cpSync(dir, join(keep, 'after'), { recursive: true, filter: (f) => !/Singleton|Cache|LOCK$/.test(f) })
      context = await launch(dir, log = [])
      page = await open(context)
      report.later = { now: await total(page), opens: await page.evaluate(() => window.opens) }
      writeFileSync(join(keep, 'report.json'), JSON.stringify(report, null, 1))
      console.log('CASE', JSON.stringify(report))
      for (const [when, d] of fast ? [] : [['the kill before', older], ['this kill', before]]) {
        console.log(`-- ${when}`)
        console.log(spawnSync('sh', ['-c', 'cd "$0"/Default/IndexedDB/*.leveldb && ls -l && python3 "$1" *.log MANIFEST*; cat CURRENT; tail -n 8 LOG', d, join(import.meta.dirname, 'ldblog.py')], { encoding: 'utf8' }).stdout)
      }
      break
    }
  } catch (error) {
    count.errors++
    console.log('ERROR', name, round, String(error).slice(0, 600), JSON.stringify(log.slice(-8)))
  } finally {
    kill(dir); await context?.close().catch(() => {})
    for (const d of [dir, before, older]) try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) } catch (error) { console.log('left behind', d, error.code) }
  }
}
const load = Array.from({ length: busy }, () => spawn(process.execPath, ['-e', 'for(;;)Math.sqrt(Math.random())'], { stdio: 'ignore' }))
await Promise.all(Array.from({ length: browsers }, async (_, n) => { while (Date.now() < until && found < 6) await life(n) }))
load.forEach((p) => p.kill('SIGKILL'))
console.log('RESULT', JSON.stringify({ browsers, busy, fast, ...count }))
process.exit(0)
