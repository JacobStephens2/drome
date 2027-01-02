// Drome with no connection, and what a deploy does to people who are using it.
// Real builds, the real service worker, and a server that really goes away.
//
//   BROWSER=firefox node --test test/browser/offline.test.mjs   (or webkit)
//   DRIVER=/path/to/drive.cjs uses another way to launch a browser: the few
//   calls `launch` below returns.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { serve } from '../../serve.mjs'
import * as playwright from './playwright.mjs'

const web = join(dirname(fileURLToPath(import.meta.url)), '../..')
const dir = mkdtempSync(join(tmpdir(), 'drome-offline-'))
const engine = process.env.BROWSER ?? 'chromium'
const [one, two] = [join(dir, 'one'), join(dir, 'two')]

const launch = process.env.DRIVER
  ? createRequire(import.meta.url)(process.env.DRIVER).launch
  : async (name) => {
      const browser = await playwright[name].launch()
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
      const page = await context.newPage()
      page.setDefaultTimeout(8000)
      const run = (fn, ...args) => page.evaluate(`(${fn})(...${JSON.stringify(args)})`)
      return {
        goto: (url) => page.goto(url, { waitUntil: 'commit' }),
        eval: run,
        async waitFor(fn, { args = [] } = {}) {
          for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((r) => setTimeout(r, 40)))
            if (await run(fn, ...args).catch(() => false)) return
          throw new Error(`still waiting for ${fn} ${args}; the page says: ${await run(() => document.body.innerText)}`)
        },
        type: (selector, text) => page.locator(selector).pressSequentially(text),
        close: () => browser.close(),
      }
    }

before(async () => {
  const build = (out, note) => promisify(execFile)('node', ['build.mjs', '--out', out, '--note', note], { cwd: web })
  await Promise.all([build(one, 'one'), build(two, 'two')])
})
after(() => rmSync(dir, { recursive: true, force: true }))

const invite = { group_name: 'Tuesday crew', organizer_name: 'Maya', member_count: 4, season: null, start_date: null, full: false }
const api = (req, res) => {
  const known = req.url === '/v1/invites'
  res.writeHead(known ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(known ? invite : {}))
}

/** A browser with a page, and a site that can go away and come back. */
async function begin(t, root = one) {
  let site = await serve({ root, api })
  t.after(() => site.close().catch(() => {}))
  const browser = await launch(engine, {})
  t.after(() => browser.close())
  const { url, port } = site
  const see = (text) => browser.waitFor((text) => document.body.innerText.toLowerCase().includes(text.toLowerCase()), { args: [text] })
  return {
    browser,
    see,
    site: () => site,
    stop: () => site.close(),
    back: async (root) => void (site = await serve({ root, port, api })),
    open: (path = '/app/') => browser.goto(url + path),
    async tap(text) {
      const find = `[...document.querySelectorAll('button')].filter((b) => !b.disabled && ((b.getAttribute('aria-label') ?? '') + ' ' + b.innerText).includes(`
      await browser.waitFor(new Function('text', `return ${find}text)).length > 0`), { args: [text] })
      await browser.eval(new Function('text', `${find}text))[0].click()`), text)
    },
    /** The whole of version `note` is on the device and in charge. */
    ready: (note) =>
      browser.waitFor(
        async (note) => {
          const worker = await navigator.serviceWorker.getRegistration('/app/')
          if (worker?.active?.state !== 'activated' || worker.installing || worker.waiting) return false
          for (const key of await caches.keys()) {
            const cache = await caches.open(key)
            const page = await cache.match('/app/')
            if (page && (await cache.match('/app/whole')) && (await page.text()).includes(`content="${note}"`)) return true
          }
          return false
        },
        { args: [note] },
      ).catch(async (error) => {
        const state = await browser.eval(async () => {
          const r = await navigator.serviceWorker.getRegistration('/app/')
          const look = async () => {
            const kept = {}
            for (const key of await caches.keys())
              kept[key] = (await (await caches.open(key)).keys()).map((request) => new URL(request.url).pathname)
            return { active: r?.active?.state, installing: r?.installing?.state, waiting: r?.waiting?.state, kept }
          }
          const before = await look()
          const wait = (ms) => new Promise((done) => setTimeout(() => done('no answer'), ms))
          const asked = await Promise.race([r.update().then(() => 'fine', String), wait(5000)])
          const worker = r.installing
          const states = []
          worker?.addEventListener('statechange', () => states.push(worker.state))
          await wait(3000)
          return JSON.stringify({ before, asked, installing: !!worker, states, after: await look() }, null, 1)
        })
        throw new Error(`version ${note} never took over: ${state}\nrequests: ${JSON.stringify(site.asked, null, 1)}`, { cause: error })
      }),
    version: () => browser.eval(() => document.querySelector('meta[name=note]')?.content),
  }
}

/** Day 1, from the first screen. */
async function start(b) {
  await b.tap('Start Day 1')
  await b.see('Day 1 of 75')
}
const logDiet = async (b) => {
  await b.tap('Attest diet kept today')
  await dietLogged(b)
}
/** The board is up, the diet is on it, and the junk tile still waits. */
const dietLogged = (b) =>
  b.browser.waitFor(() => {
    const labels = [...document.querySelectorAll('button')].map((button) => button.getAttribute('aria-label') ?? '')
    return labels.includes('Attest no junk or alcohol today') && !labels.includes('Attest diet kept today')
  })

test('opened once, it starts a challenge, logs and reopens with no connection', async (t) => {
  const b = await begin(t)
  await b.open()
  await b.see('Start Day 1')
  await b.ready('one')
  await b.stop()
  await b.open()
  await start(b)
  await logDiet(b)
  await b.open()
  await dietLogged(b)
  // Nothing the server says is ever kept.
  const kept = await b.browser.eval(async () => {
    const all = []
    for (const key of await caches.keys()) if (key !== 'days-copy') for (const r of await (await caches.open(key)).keys()) all.push(new URL(r.url).pathname)
    return all
  })
  assert.ok(kept.length > 8)
  assert.deepEqual(kept.filter((path) => !path.startsWith('/app/')), [])
  // Icons and the season come along; only the core this browser does not need stays behind.
  const built = readdirSync(join(one, 'app/a')).filter((name) => !name.endsWith('.wasm'))
  for (const name of built) assert.ok(kept.includes(`/app/a/${name}`), `${name} is not on the device`)
})

test('a friend who came by invite can reopen with no connection', async (t) => {
  const b = await begin(t)
  await b.open('/j/#CAMEL234')
  await b.see('Tuesday crew')
  await b.browser.type('#join-name', 'Sam')
  await start(b)
  await b.ready('one')
  await b.stop()
  await b.open()
  await b.see('Day 1 of 75')
})

test('a new version waits for the next opening and never breaks an open tab', async (t) => {
  const b = await begin(t)
  await b.open()
  await start(b)
  await b.ready('one')
  const chunk = readdirSync(join(one, 'app/a')).find((name) => name.startsWith('lent-'))
  assert.ok(!readdirSync(join(two, 'app/a')).includes(chunk), 'the two builds should differ')
  b.site().root = two
  await b.open() // Finds the new version, and is still the old one.
  assert.equal(await b.version(), 'one')
  await b.see('Day 1 of 75')
  await b.ready('two')
  // The tab that was open keeps saving, and gets files the server has deleted.
  await logDiet(b)
  assert.equal(await b.browser.eval((path) => fetch(path, { cache: 'reload' }).then((r) => r.status), `/app/a/${chunk}`), 200)
  assert.equal(await b.version(), 'one')
  await b.open()
  assert.equal(await b.version(), 'two')
  await dietLogged(b)
  // And the new one, too, needs no connection.
  await b.stop()
  await b.open()
  assert.equal(await b.version(), 'two')
  await dietLogged(b)
})

test('an update that stops half way, or is not the real thing, changes nothing', async (t) => {
  const b = await begin(t)
  await b.open()
  await start(b)
  await b.ready('one')
  let refused = 0
  const fresh = readdirSync(join(two, 'app/a')).find((name) => /^main-.*js$/.test(name))
  for (const kind of ['cut off', 'a sign-in page']) {
    refused = 0
    b.site().root = two
    b.site().intercept = (req, res) => {
      if (!req.url.endsWith(fresh)) return false
      refused++
      if (kind === 'cut off') {
        res.writeHead(200, { 'content-type': 'text/javascript', 'content-length': 200_000 })
        res.write('/* two */ ')
        setTimeout(() => res.destroy(), 50)
      } else res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Welcome to Airport Wi-Fi</h1>')
      return true
    }
    await b.open()
    for (let i = 0; i < 80 && refused < (kind === 'cut off' ? 1 : 2); i++) await new Promise((r) => setTimeout(r, 100))
    assert.ok(refused > 0, `${kind}: the update was never tried`)
    await new Promise((r) => setTimeout(r, 400))
    await b.stop()
    await b.open()
    assert.equal(await b.version(), 'one', kind)
    await b.see('Day 1 of 75')
    await b.back(two)
  }
  // With a good connection it arrives after all, even where the browser has
  // kept the broken copy and hands that out unless asked for a fresh one.
  let broken = 0
  b.site().intercept = (req, res) => {
    if (!req.url.endsWith(fresh) || /no-cache/.test(req.headers['cache-control'])) return false
    broken++
    res.writeHead(200, { 'content-type': 'text/javascript', 'content-length': 200_000 })
    res.write('/* two */ ')
    setTimeout(() => res.destroy(), 50)
    return true
  }
  await b.open()
  await b.ready('two')
  assert.ok(broken > 0)
  b.site().intercept = undefined
  await b.open()
  assert.equal(await b.version(), 'two')
  await b.see('Day 1 of 75')
})

test('a store that says yes and keeps nothing is replaced', async (t) => {
  // What WebKit did after an interrupted update, in every engine.
  const broken = `{
    const { put } = Cache.prototype, { delete: remove } = CacheStorage.prototype
    let lossy = true
    Cache.prototype.put = async function (path, file) { if (!lossy || /main/.test(path)) return put.call(this, path, file) }
    CacheStorage.prototype.delete = function (name) { lossy = false; return remove.call(this, name) }
  }\n`
  const b = await begin(t)
  b.site().intercept = (req, res) => {
    if (req.url !== '/app/sw.js') return false
    res.writeHead(200, { 'content-type': 'text/javascript' }).end(broken + readFileSync(join(one, 'app/sw.js')))
    return true
  }
  await b.open()
  await start(b)
  await b.ready('one')
  await b.stop()
  await b.open()
  await b.see('Day 1 of 75')
})

test('files the browser has lost come back at the next opening', async (t) => {
  const b = await begin(t)
  await b.open()
  await start(b)
  await b.ready('one')
  const lose = () =>
    b.browser.eval(async () => {
      const key = (await caches.keys()).find((key) => key.startsWith('drome-'))
      const cache = await caches.open(key)
      const files = (await cache.keys()).filter(({ url }) => !url.endsWith('/whole') && !/main/.test(url))
      for (const file of files) await cache.delete(file)
      return files.length
    })
  assert.ok((await lose()) > 5)
  await b.open()
  await b.browser.waitFor(async () => (await (await caches.open((await caches.keys()).find((key) => key.startsWith('drome-')))).keys()).length > 12)
  await b.stop()
  await b.open()
  await b.see('Day 1 of 75')
})

test('a browser that loses the days brings them back, with no connection', async (t) => {
  const b = await begin(t)
  await b.open()
  await start(b)
  await logDiet(b)
  await b.ready('one')
  await b.stop()
  // Three times: what was put back must itself be safe. First with the app
  // still open, as when a browser closes the connection under it. Then while it
  // is closed, so that opening it has to notice.
  for (let n = 0; n < 3; n++) {
    if (n > 0) {
      await b.back(one)
      await b.open('/privacy/')
      await b.browser.waitFor(() => location.pathname === '/privacy/' && document.readyState === 'complete')
      await b.stop()
    }
    const gone = await b.browser.eval(
      () =>
        new Promise((resolve) => {
          const request = indexedDB.deleteDatabase('drome')
          request.onsuccess = () => resolve('gone')
          request.onerror = () => resolve(String(request.error))
        }),
    )
    assert.equal(gone, 'gone')
    if (n === 0) {
      // The open page puts it back as soon as it looks. (Left in the middle of
      // that, Safari's engine would hold the new database shut: issue 47.)
      await b.browser.eval(() => void document.dispatchEvent(new Event('visibilitychange')))
      await b.browser.waitFor(async () => {
        if (!(await indexedDB.databases()).some(({ name }) => name === 'drome')) return false
        const ask = (request) => new Promise((resolve, reject) => ((request.onsuccess = () => resolve(request.result)), (request.onerror = reject)))
        const db = await ask(indexedDB.open('drome'))
        const kv = db.transaction('kv').objectStore('kv')
        const [image, line] = await Promise.all([ask(kv.get('image')), ask(kv.get('line'))])
        db.close()
        return image && line && !line.restoring
      })
    }
    await b.open('/app/?again=' + n)
    await dietLogged(b)
  }
  const bothLogged = () =>
    b.browser.waitFor(() => {
      const labels = [...document.querySelectorAll('button')].map((button) => button.getAttribute('aria-label') ?? '')
      return labels.some((label) => label.startsWith('Un-mark no junk')) && labels.some((label) => label.startsWith('Un-mark diet'))
    })
  await b.tap('Attest no junk or alcohol today')
  await bothLogged()
  await b.open()
  await bothLogged()
})

test('a page that is left while it saves does not lock the next one out', async (t) => {
  const b = await begin(t)
  await b.open()
  await start(b)
  await b.ready('one')
  for (let n = 0; n < 14; n++) {
    // Tap, and leave while that is being saved. The page after it must work.
    await b.browser.eval(
      (ms) => {
        ;[...document.querySelectorAll('button')].find((button) => / diet /.test(button.getAttribute('aria-label') ?? '')).click()
        setTimeout(() => (location.href = '/privacy/'), ms)
      },
      n,
    )
    await b.browser.waitFor(() => location.pathname === '/privacy/' && document.readyState === 'complete')
    await b.open()
    await b.see('Day 1 of 75')
    const was = await b.browser.eval(() => document.body.innerText)
    await b.browser.eval(() => [...document.querySelectorAll('button')].find((button) => / junk /.test(button.getAttribute('aria-label') ?? '')).click())
    await b.browser.waitFor((was) => document.body.innerText !== was, { args: [was] })
  }
})

test('when the browser restarts its storage, Drome comes back by itself and says which tap was lost', async (t) => {
  const b = await begin(t)
  await b.open()
  await start(b)
  await b.ready('one')
  await b.stop()
  // What Safari does to a page whose storage process ended. Only a reload cures it.
  const cut = (tap) =>
    b.browser.eval((tap) => {
      const error = (name, text) => () => {
        throw new DOMException(text, name)
      }
      IDBFactory.prototype.open = error('UnknownError', 'Connection to Indexed Database server lost. Refresh the page to try again')
      IDBDatabase.prototype.transaction = error('InvalidStateError', 'The database connection is closing.')
      window.stale = true
      if (tap) [...document.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === 'Attest diet kept today').click()
      else document.dispatchEvent(new Event('visibilitychange'))
    }, tap)
  const fresh = () => b.browser.waitFor(() => !window.stale && document.readyState === 'complete')

  await cut(false) // Coming back to it is enough.
  await fresh()
  await b.see('Day 1 of 75')
  assert.equal(await b.browser.eval(() => document.querySelector('dialog[open]')), null)

  await b.open() // By hand, so that it is not taken for a page that reloads in circles.
  await b.see('Day 1 of 75')
  await cut(true)
  await fresh()
  await b.see('Your last tap wasn’t saved')
  await b.tap('OK')
  await logDiet(b)
})

test('a page kept from before a deploy finds its way to the new one', async (t) => {
  const b = await begin(t)
  const old = readFileSync(join(one, 'j/index.html'))
  b.site().root = two // The files the old page asks for are gone.
  let served = 0
  b.site().intercept = (req, res) => {
    if (req.url !== '/j/' || served++) return false
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(old)
    return true
  }
  await b.open('/j/#CAMEL234')
  await b.see('Tuesday crew')
  assert.equal(await b.version(), 'two')
  assert.equal(served, 2)
})
