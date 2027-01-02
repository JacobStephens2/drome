// The storage promises of docs/WEB.md, in a real browser:
//   a log that was reported saved is still there after a SIGKILL,
//   a half-made change is never there, and two tabs never lose each other's.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, statSync, truncateSync } from 'node:fs'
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
// CHROME: another build to test with.
const launch = (dir) => chromium.launchPersistentContext(dir, { executablePath: process.env.CHROME })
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

const forget = (page) =>
  page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.deleteDatabase('drome')
        request.onsuccess = resolve
        request.onerror = () => reject(request.error)
      }).then(() => undefined),
  )
const water = (page, ml, secs) =>
  page.evaluate(([ml, secs]) => store.write((c) => c.log_water({ ml, now: at(0, secs) })).then(() => undefined), [ml, secs])
const picture = (page, ref, size) =>
  page.evaluate(
    ([ref, size]) => store.write(() => undefined, { photos: { put: [{ ref, bytes: new Uint8Array(size).fill(7).buffer, type: 'image/jpeg' }] } }).then(() => undefined),
    [ref, size],
  )
const held = (page) =>
  page.evaluate(async () => ({
    ml: store.read.active_challenge() && store.read.day_state({ now: at(0, 0), date: '2026-06-21' }).water_ml,
    key: await store.setting('guestKey'),
    name: await store.setting('name'),
    refs: (await store.photoRefs()).sort(),
    photo: await store.photo('a.jpg').then((p) => p && [p.type, p.bytes.byteLength, new Uint8Array(p.bytes)[0]]),
  }))

test('a browser that throws its database away gets everything back', async () => {
  const context = await launch(profile())
  let page = await open(context)
  await start(page)
  await page.evaluate(() => store.setSetting('guestKey', 'k'))
  await picture(page, 'a.jpg', 5000)
  await picture(page, 'b.jpg', 10)
  await water(page, 700, 1)
  await page.evaluate(() => store.write(() => undefined, { kv: { name: 'Sam' } }))
  const everything = { ml: 700, key: 'k', name: 'Sam', refs: ['a.jpg', 'b.jpg'], photo: ['image/jpeg', 5000, 7] }
  assert.deepEqual(await held(page), everything)

  // While the app is closed, twice in a row.
  for (let n = 0; n < 2; n++) {
    await forget(page)
    await page.close()
    page = await open(context, true)
    assert.deepEqual(await held(page), everything)
  }
  // While it is open, before a read, a setting and a log.
  await forget(page)
  assert.equal(await page.evaluate(() => store.setting('guestKey')), 'k')
  await forget(page)
  await page.evaluate(() => store.setSetting('name', 'Alex'))
  await forget(page)
  await water(page, 50, 2)
  assert.deepEqual(await held(page), { ...everything, ml: 750, name: 'Alex' })
  await page.close()
  page = await open(context, true)
  assert.deepEqual(await held(page), { ...everything, ml: 750, name: 'Alex' })
  await context.close()
})

test('a database that comes back behind is brought level', async () => {
  const context = await launch(profile())
  let page = await open(context)
  await start(page)
  await water(page, 100, 1)
  await page.evaluate(async () => {
    const db = await new Promise((r) => (indexedDB.open('drome').onsuccess = (e) => r(e.target.result)))
    const kv = () => db.transaction('kv', 'readwrite').objectStore('kv')
    const get = (key) => new Promise((r) => (kv().get(key).onsuccess = (e) => r(e.target.result)))
    const old = { image: await get('image'), line: await get('line') }
    await store.write((c) => c.log_water({ ml: 30, now: at(0, 2) }))
    await store.setSetting('name', 'Sam')
    for (const [key, value] of Object.entries(old)) await new Promise((r) => (kv().put(value, key).onsuccess = r))
    await new Promise((r) => (kv().delete('name').onsuccess = r))
    db.close()
  })
  await page.close()
  page = await open(context, true)
  const now = await held(page)
  assert.deepEqual([now.ml, now.name], [130, 'Sam'])
  await context.close()
})

test('what was deleted stays deleted, and a new start never meets the old days', async () => {
  const context = await launch(profile())
  let page = await open(context)
  const copies = () => page.evaluate(async () => (await (await caches.open('days-copy')).keys()).map((r) => new URL(r.url).pathname.split('/').slice(2, 3)[0]).sort())
  await start(page)
  await picture(page, 'a.jpg', 10)
  await picture(page, 'b.jpg', 10)
  await page.evaluate(() => store.write(() => undefined, { photos: { remove: ['a.jpg'] } }))
  await forget(page)
  await page.reload()
  await page.waitForFunction(() => window.open_)
  await page.evaluate(async () => void (await window.open_(true)))
  assert.deepEqual((await held(page)).refs, ['b.jpg'])

  await page.evaluate(() => store.write((c) => c.reset_all_data(), { kv: { guestKey: undefined }, photos: { removeAll: true } }))
  assert.deepEqual(await copies(), ['image', 'settings'])
  await forget(page)
  await page.close()
  page = await open(context, true)
  const after = await held(page)
  assert.deepEqual([after.ml, after.refs, after.key], [null, [], undefined])
  await context.close()
})

test('a copy that fails or never answers holds nothing up for long', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  const took = await page.evaluate(async () => {
    const put = Cache.prototype.put
    const time = async (ml, secs) => {
      const from = performance.now()
      await store.write((c) => c.log_water({ ml, now: at(0, secs) }))
      return performance.now() - from
    }
    Cache.prototype.put = () => Promise.reject(new DOMException('full', 'QuotaExceededError'))
    const refused = await time(10, 1)
    Cache.prototype.put = () => new Promise(() => {})
    const silent = [await time(20, 2), await time(40, 3)]
    Cache.prototype.put = put
    const well = await time(80, 4)
    return { refused, silent, well }
  })
  assert.ok(took.refused < 1000 && took.silent[0] < 6000 && took.silent[1] < 1000 && took.well < 1000, JSON.stringify(took))
  assert.equal(await total(page), 150)
  // The next opening brings the copy level.
  await page.evaluate(async () => {
    await window.open_(true)
    for (let n = 0; n < 100; n++) {
      const names = (await (await caches.open('days-copy')).keys()).filter((r) => r.url.includes('/image/'))
      if (names.length === 1) return
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error('the copy is still behind')
  })
  await forget(page)
  assert.equal((await held(page)).ml, 150)
  await context.close()
})

// Chrome 153 writes a record in two steps. Killed between them, it goes on
// after the torn record at the next opening, and at the one after that it calls
// the database corrupt and starts an empty one (issue #46). Newer ones do not.
test('a save torn in two by a kill costs nothing, however often it is opened again', async () => {
  const dir = profile()
  let context = await launch(dir)
  let page = await open(context)
  await start(page)
  for (let i = 1; i <= 6; i++) await water(page, 10, i)
  kill(dir)
  await context.close().catch(() => {})

  const log = readdirSync(dir, { recursive: true }).filter((f) => /IndexedDB.*leveldb.*\.log$/.test(f)).map((f) => join(dir, f)).sort().at(-1)
  const bytes = readFileSync(log)
  const starts = [] // Each record: a 7-byte header, then the rest. None crosses 32 KB.
  for (let at = 0; at + 7 <= bytes.length; ) {
    const left = 32768 - (at % 32768)
    if (left < 7 || bytes[at + 6] === 0) at += left
    else starts.push(at), (at += 7 + bytes.readUInt16LE(at + 4))
  }
  truncateSync(log, starts.at(-1) + 7)

  let expected = 0
  for (let n = 0; n < 4; n++) {
    context = await launch(dir)
    page = await open(context, true)
    const found = await total(page)
    assert.ok(n === 0 ? found === 60 : found === expected, `opening ${n + 1}: expected ${expected || 60}, found ${found}; ${page.said}`)
    await water(page, 10, 100 + n)
    expected = found + 10
    kill(dir)
    await context.close().catch(() => {})
  }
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

test('a page that is left holds no storage open, and goes on if the person comes back', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  const got = await page.evaluate(async () => {
    // A transaction that is open and was not handed over stays open in a
    // page that Safari has frozen, and locks every other page out.
    const held = new Set()
    const begin = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = begin.apply(this, args)
      held.add(tx)
      tx.addEventListener('complete', () => held.delete(tx))
      tx.addEventListener('abort', () => held.delete(tx))
      for (const end of ['commit', 'abort']) {
        const call = tx[end]
        tx[end] = () => {
          held.delete(tx) // Also when this throws: then the browser is ending it already.
          call.call(tx)
        }
      }
      return tx
    }
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const go = (type) => dispatchEvent(new PageTransitionEvent(type, { persisted: true }))
    const open = []
    const jobs = []
    for (let n = 0; n < 24; n++) {
      jobs.push(store.write((c) => c.log_water({ ml: 10, now: at(0, n) })), store.setSetting('n' + n, n), store.setting('n'), store.photo('none'), store.catchUp())
      await wait(n / 2)
      go('pagehide')
      open.push(held.size)
      await wait(n % 3 ? 0 : 90) // Long enough for the next try, if it did not wait.
      open.push(held.size)
      go('pageshow')
    }
    const failed = (await Promise.allSettled(jobs)).filter((job) => job.status === 'rejected').map((job) => String(job.reason))
    return { open: open.filter(Boolean).length, failed, logs: store.read.water_log({ now: at(0, 30), date: '2026-06-21' }).length, settings: (await Promise.all(jobs.keys().map((n) => store.setting('n' + n)))).filter((n) => n !== undefined).length }
  })
  assert.deepEqual(got, { open: 0, failed: [], logs: 24, settings: 24 })
  await context.close()
})

test('when storage stays away, a save never claims more than it knows', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  const got = await page.evaluate(async () => {
    const [begin, openDb] = [IDBDatabase.prototype.transaction, IDBFactory.prototype.open]
    const away = async (ms, write) => {
      // It lands, the page hears only that the connection closed, and for
      // a while nothing opens: the browser's storage process was restarted.
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = begin.apply(this, args)
        if (args[1] !== 'readwrite') return tx
        IDBDatabase.prototype.transaction = begin
        IDBFactory.prototype.open = () => {
          throw new DOMException('away', 'UnknownError')
        }
        setTimeout(() => (IDBFactory.prototype.open = openDb), ms)
        Object.defineProperty(tx, 'oncomplete', { set() {} })
        tx.addEventListener('complete', () => this.dispatchEvent(new Event('close')))
        return tx
      }
      return write().then(() => 'saved', (error) => error.message)
    }
    const pour = (minute) => () => store.write((c) => c.log_water({ ml: 10, now: at(0, minute) }))
    const short = await away(1500, pour(1))
    const long = await away(9000, pour(2))
    await new Promise((resolve) => setTimeout(resolve, 4000))
    await store.catchUp()
    return { short, long, logs: store.read.water_log({ now: at(0, 3), date: '2026-06-21' }).length }
  })
  assert.equal(got.short, 'saved')
  assert.match(got.long, /can’t tell whether that was saved/)
  assert.equal(got.logs, 2)
  await context.close()
})

test('a browser that restarts its storage gets a fresh page, and only a tap that is lost is called lost', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  /** Safari from then on, for this page only. `after`: the save has landed by then. */
  const restart = (after, tap) =>
    page.evaluate(
      async ([after, tap]) => {
        const begin = IDBDatabase.prototype.transaction
        IDBFactory.prototype.open = () => {
          const request = Object.create(IDBRequest.prototype)
          const error = new DOMException('Connection to Indexed Database server lost. Refresh the page to try again', 'UnknownError')
          Object.defineProperties(request, { error: { value: error }, onsuccess: { writable: true }, onerror: { writable: true }, onupgradeneeded: { writable: true }, onblocked: { writable: true } })
          setTimeout(() => request.onerror())
          return request
        }
        IDBDatabase.prototype.transaction = function (...args) {
          if (!after) throw new DOMException('The database connection is closing.', 'InvalidStateError')
          const tx = begin.apply(this, args)
          Object.defineProperty(tx, 'oncomplete', { set() {} })
          tx.addEventListener('complete', () => this.dispatchEvent(new Event('close')))
          return tx
        }
        void store.write((c) => c.log_water({ ml: 100, now: at(0, 1) }), { tap })
      },
      [after, tap],
    )
  const again = async () => {
    await page.waitForEvent('load')
    await page.waitForFunction(() => window.open_)
    return page.evaluate(async () => {
      await open_(true)
      return { lostTap: store.lostTap, ml: store.read.day_state({ now: at(0, 2), date: '2026-06-21' }).water_ml, left: history.state?.dromeRestart ?? null }
    })
  }
  for (const [after, tap, expected] of [
    [true, true, { lostTap: false, ml: 100, left: null }],
    [false, true, { lostTap: true, ml: 100, left: null }],
    [false, false, { lostTap: false, ml: 100, left: null }],
  ]) {
    const [seen] = await Promise.all([again(), restart(after, tap)])
    assert.deepEqual(seen, expected)
    await page.reload() // By hand, so that it is not taken for a page that reloads in circles.
    await page.waitForFunction(() => window.open_)
    await page.evaluate(() => open_(true).then(() => undefined))
  }

  // Nobody is tapping: at once, but not while something is half typed.
  await page.evaluate(() => {
    window.asked = 0
    store.mayRestart = () => (window.asked++, false)
    IDBFactory.prototype.open = () => {
      throw new DOMException('Connection to Indexed Database server lost. Refresh the page to try again', 'UnknownError')
    }
    IDBDatabase.prototype.transaction = () => {
      throw new DOMException('closing', 'InvalidStateError')
    }
  })
  await page.evaluate(() => store.catchUp())
  await page.waitForTimeout(100)
  assert.ok(await page.evaluate(() => window.asked) > 0)
  const loaded = page.waitForEvent('load')
  await page.evaluate(() => ((store.mayRestart = () => true), void store.catchUp()))
  await loaded
  await context.close()
})

test('storage that never answers at the start is an error, not an app that saves nothing', async () => {
  const context = await launch(profile())
  const page = await context.newPage()
  await page.clock.install()
  await page.goto(url)
  await page.waitForFunction(() => window.open_)
  const opened = page.evaluate(() => {
    IDBFactory.prototype.open = () => Object.create(IDBRequest.prototype, Object.fromEntries(['onsuccess', 'onerror', 'onupgradeneeded', 'onblocked'].map((on) => [on, { writable: true }])))
    return open_(false).then(() => 'opened', (error) => error.name)
  })
  for (let n = 0; n < 30; n++) await page.clock.runFor(1000)
  assert.equal(await opened, 'TimeoutError')
  await context.close()
})

test('a browser that restarts its storage while Drome is opening gets a fresh page too', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  await page.evaluate(() => store.write((c) => c.log_water({ ml: 300, now: at(0, 1) })).then(() => undefined))
  // Before the database is open, and between that and the first read; for
  // someone with days here and for a newcomer.
  for (const [at_, expectDays] of [['open', true], ['open', false], ['read', true]]) {
    await page.reload() // By hand, so that it is not taken for a page that reloads in circles.
    await page.waitForFunction(() => window.open_)
    const loaded = page.waitForEvent('load', { timeout: 5000 })
    await page.evaluate(
      ([at_, expectDays]) => {
        const lost = () => {
          throw new DOMException('Connection to Indexed Database server lost. Refresh the page to try again', 'UnknownError')
        }
        if (at_ === 'open') IDBFactory.prototype.open = lost
        else
          IDBDatabase.prototype.transaction = () => {
            IDBFactory.prototype.open = lost
            throw new DOMException('The database connection is closing.', 'InvalidStateError')
          }
        void open_(expectDays).catch(() => {})
      },
      [at_, expectDays],
    )
    await loaded
    await page.waitForFunction(() => window.open_)
    const ml = await page.evaluate(() => open_(true).then(() => store.read.day_state({ now: at(0, 2), date: '2026-06-21' }).water_ml))
    assert.equal(ml, 300, at_)
  }
  await context.close()
})

test('a full disk is called a full disk, soon, also when the browser closes the storage over it', async () => {
  const context = await launch(profile())
  const page = await open(context)
  await start(page)
  const seen = await page.evaluate(async () => {
    // What Chromium does: the save fails, and nothing opens until there is room.
    const real = [IDBFactory.prototype.open, IDBDatabase.prototype.transaction]
    const fill = () => {
      IDBFactory.prototype.open = () => {
        throw new DOMException('Encountered full disk while opening backing store for indexedDB.open.', 'QuotaExceededError')
      }
      IDBDatabase.prototype.transaction = function (...args) {
        const tx = real[1].apply(this, args)
        IDBDatabase.prototype.transaction = () => {
          throw new DOMException('The database connection is closing.', 'InvalidStateError')
        }
        setTimeout(() => tx.abort())
        tx.commit = () => {}
        return tx
      }
    }
    fill()
    const before = performance.now()
    const error = await store.write((c) => c.log_water({ ml: 100, now: at(0, 1) })).then(() => null, (e) => e)
    const took = performance.now() - before
    ;[IDBFactory.prototype.open, IDBDatabase.prototype.transaction] = real
    await store.write((c) => c.log_water({ ml: 30, now: at(0, 2) }))
    return { name: error?.name, message: error?.message, took, ml: store.read.day_state({ now: at(0, 3), date: '2026-06-21' }).water_ml }
  })
  assert.equal(seen.name, 'SaveError')
  assert.match(seen.message, /out of storage space/)
  assert.ok(seen.took < 2000, `${seen.took} ms`)
  assert.equal(seen.ml, 30)
  await context.close()
})
