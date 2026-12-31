// The storage promises of docs/WEB.md, in a real browser:
//   a log that was reported saved is still there after a SIGKILL,
//   a half-made change is never there, and two tabs never lose each other's.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { chromium } from './playwright.mjs'

const here = dirname(fileURLToPath(import.meta.url))
let url
let server

before(async () => {
  const js = await build({ entryPoints: [join(here, 'harness.ts')], bundle: true, format: 'esm', write: false, target: 'es2022' })
  const wasm = readFileSync(join(here, '../../src/core/generated/core_bg.wasm'))
  const files = {
    '/': ['text/html', '<!doctype html><script type="module" src="/h.js"></script>'],
    '/h.js': ['text/javascript', js.outputFiles[0].contents],
    '/core.bin': ['application/octet-stream', gzipSync(wasm)],
    '/core.wasm': ['application/wasm', wasm],
  }
  server = createServer((req, res) => {
    const [type, body] = files[req.url] ?? ['text/plain', '']
    res.writeHead(200, { 'content-type': type }).end(body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  url = `http://localhost:${server.address().port}/`
})
after(() => server.close())

const profile = () => mkdtempSync(join(tmpdir(), 'drome-store-'))
const launch = (dir) => chromium.launchPersistentContext(dir)
const open = async (context, expectDays = false) => {
  const page = await context.newPage()
  page.on('console', (message) => (page.said ??= []).push(message.text()))
  await page.goto(url)
  await page.waitForFunction(() => window.open_)
  await page.evaluate(async (expectDays) => void (await window.open_(expectDays)), expectDays)
  return page
}
const start = (page) =>
  page.evaluate(() =>
    store
      .write((c) =>
        c.create_challenge({
          challenge: {
            ruleset: 'flexible', start_date: '2026-06-21', length_days: 75, day_cutoff_minutes: 240,
            waking_start_minutes: 420, waking_end_minutes: 1320, initial_water_goal_ml: 3785,
            diet_description: null, current_book: null, created_at: at(0, 0),
          },
        }),
      )
      .then(() => undefined),
  )
const total = (page) => page.evaluate(() => store.read.day_state({ now: at(0, 0), date: '2026-06-21' }).water_ml)

/** Kills every process of this browser at once, the way a phone does. */
function kill(dir) {
  const { stdout } = spawnSync('pgrep', ['-f', dir], { encoding: 'utf8' })
  const pids = stdout.trim().split('\n').filter(Boolean).map(Number)
  for (const pid of pids) try { process.kill(pid, 'SIGKILL') } catch {}
}

/** What a browser that has lost its days has on disk, and whether they come back. */
async function autopsy(dir, context, page) {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && /indexeddb/i.test(f.parentPath))
    .map((f) => join(f.parentPath, f.name))
  const report = {
    said: page?.said,
    durable: await page?.evaluate(() => window.store?.durable).catch(String),
    files: files.map((f) => `${f.slice(dir.length)} ${statSync(f).size}`),
    logs: files.filter((f) => /\/LOG(\.old)?$/.test(f)).map((f) => readFileSync(f, 'utf8').slice(-1500)),
  }
  await context?.close().catch(() => {})
  await new Promise((r) => setTimeout(r, 3000))
  context = await launch(dir)
  report.openedAgain = await open(context, true).then(total).catch(String)
  await context.close().catch(() => {})
  return report
}

test('a refused call and a failed group of calls leave nothing behind', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  const code = await page.evaluate(() =>
    store.write((c) => {
      c.log_water({ ml: 500, now: at(0, 1) })
      c.log_water({ ml: -5, now: at(0, 2) })
    }).catch((e) => e.code))
  assert.equal(code, 'invalid_argument')
  assert.equal(await total(page), 0)
  await page.evaluate(() => store.write((c) => c.log_water({ ml: 250, now: at(0, 3) })).then(() => undefined))
  assert.equal(await total(page), 250)
  await context.close()
})

test('two tabs logging at the same time keep every log', async () => {
  const context = await launch(profile())
  const [a, b] = [await open(context), await open(context)]
  await start(a)
  const burst = (page, from) =>
    page.evaluate(async (from) => {
      for (let i = 0; i < 40; i++) await store.write((c) => c.log_water({ ml: 10, now: at(0, from + i * 2) }))
    }, from)
  await Promise.all([burst(a, 1), burst(b, 2)])
  await Promise.all([a, b].map((p) => p.evaluate(() => store.catchUp())))
  assert.deepEqual([await total(a), await total(b)], [800, 800])
  await context.close()
})

test('killed at any moment, every reported log survives', async () => {
  const rounds = Number(process.env.KILLS ?? 12)
  let failed
  const life = async (name) => {
    const dir = profile()
    let context
    let page
    let round = 0
    let saved = 0
    const listen = () => context.exposeBinding('reported', (_source, n) => void (saved = n))
    try {
      context = await launch(dir)
      page = await open(context)
      await start(page)
      await listen()
      for (; round < rounds && !failed; round++) {
        const base = await total(page)
        assert.equal(base % 10, 0)
        await page.evaluate((base) => {
          void (async () => {
            for (let i = 1; ; i++) {
              await store.write((c) => c.log_water({ ml: 10, now: at(0, 1 + (i % 3000)) }))
              void window.reported(base + i * 10)
            }
          })()
        }, base)
        await new Promise((r) => setTimeout(r, 40 + Math.random() * 400))
        kill(dir)
        await context.close().catch(() => {})
        context = await launch(dir)
        await listen()
        page = await open(context, true)
        const found = await total(page)
        assert.ok(found >= saved, `LOST A LOG: reported ${saved}, found ${found}`)
      }
      assert.ok(saved > 0 || failed)
    } catch (error) {
      // Said at once: a run that is cut short prints no summary.
      console.error(`browser ${name}, kill ${round}, reported ${saved}:`, error)
      console.error(JSON.stringify(await autopsy(dir, context, page).catch(String), null, 1))
      failed ??= error
    } finally {
      kill(dir)
      await context?.close().catch(() => {})
    }
  }
  await Promise.all([1, 2, 3].map(life))
  if (failed) throw failed
})

test('storage that fails once at the start, or for good, never hides the days', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  await page.evaluate(() => store.write((c) => c.log_water({ ml: 700, now: at(0, 1) })).then(() => undefined))
  const outcomes = await page.evaluate(async () => {
    const real = IDBFactory.prototype.open
    let failing = 1
    IDBFactory.prototype.open = function (...args) {
      if (failing-- > 0) throw new DOMException('not now', 'UnknownError')
      return real.apply(this, args)
    }
    await window.open_(true)
    const once = [store.durable, store.read.day_state({ now: at(0, 0), date: '2026-06-21' }).water_ml]
    failing = Infinity
    const forGood = await window.open_(true).then(() => 'opened empty', () => 'refused')
    const newcomer = (await window.open_(false)).durable
    IDBFactory.prototype.open = real
    return { once, forGood, newcomer }
  })
  assert.deepEqual(outcomes, { once: [true, 700], forGood: 'refused', newcomer: false })
  await context.close()
})

test('a dropped connection never makes something saved look missing', async () => {
  const context = await launch(profile())
  const page = await open(context)
  // Hands the test every connection, and can keep the storage from opening.
  await page.evaluate(async () => {
    window.dbs = []
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (...args) {
      if (window.shut) throw new DOMException('shut', 'UnknownError')
      const request = open.apply(this, args)
      request.addEventListener('success', () => window.dbs.push(request.result))
      return request
    }
    window.cut = () => window.dbs.forEach((db) => db.close())
    await window.open_()
  })
  await start(page)
  const seen = await page.evaluate(async () => {
    await store.write(() => undefined, { kv: { guestKey: 'k' }, photos: { put: [{ ref: 'a.jpg', bytes: new ArrayBuffer(3), type: 'image/jpeg' }] } })
    const tried = (job) => job().then((value) => value ?? 'nothing', () => 'threw')
    cut()
    const photo = await tried(() => store.photo('a.jpg').then((p) => p?.bytes.byteLength))
    cut()
    const key = await tried(() => store.setting('guestKey'))
    cut()
    const kept = await tried(() => store.setSetting('name', 'Sam').then(() => store.setting('name')))
    cut()
    window.shut = true
    const shut = [await tried(() => store.photo('a.jpg')), await tried(() => store.setting('guestKey')), await tried(() => store.setSetting('x', 1))]
    window.shut = false
    return { photo, key, kept, shut, after: await tried(() => store.setting('guestKey')), absent: await tried(() => store.photo('b.jpg')) }
  })
  assert.deepEqual(seen, { photo: 3, key: 'k', kept: 'Sam', shut: ['threw', 'threw', 'threw'], after: 'k', absent: 'nothing' })
  await context.close()
})

test('a save whose answer is lost is neither lost nor saved twice', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  const got = await page.evaluate(async () => {
    const begin = IDBDatabase.prototype.transaction
    // It commits, but the page only hears that the connection closed.
    let deaf = 1
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = begin.apply(this, args)
      if (args[1] !== 'readwrite' || deaf-- <= 0) return tx
      let heard
      Object.defineProperty(tx, 'oncomplete', { set: (f) => (heard = f), get: () => heard })
      tx.addEventListener('complete', () => this.dispatchEvent(new Event('close')))
      return tx
    }
    const first = await store.write((c) => c.log_water({ ml: 300, now: at(0, 1) }))
    // The connection goes before anything is written.
    IDBDatabase.prototype.transaction = begin
    const second = store.write((c) => c.log_water({ ml: 40, now: at(0, 2) }))
    await Promise.resolve()
    const closed = IDBDatabase.prototype.transaction
    let cut = 1
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = closed.apply(this, args)
      if (args[1] === 'readwrite' && cut-- > 0) queueMicrotask(() => tx.abort())
      return tx
    }
    const { event_uuid } = await second
    IDBDatabase.prototype.transaction = closed
    const log = store.read.water_log({ now: at(0, 3), date: '2026-06-21' })
    return { uuids: [first.event_uuid, event_uuid], log: log.map((e) => [e.event_uuid, e.ml]) }
  })
  assert.deepEqual(got.log.sort((a, b) => b[1] - a[1]), [[got.uuids[0], 300], [got.uuids[1], 40]])
  assert.equal(await total(page), 340)
  await context.close()
})
