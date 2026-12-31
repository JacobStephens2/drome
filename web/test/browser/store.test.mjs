// The storage promises of docs/WEB.md, in a real browser:
//   a log that was reported saved is still there after a SIGKILL,
//   a half-made change is never there, and two tabs never lose each other's.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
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
const open = async (context) => {
  const page = await context.newPage()
  await page.goto(url)
  await page.waitForFunction(() => window.open_)
  await page.evaluate(async () => void (await window.open_()))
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
  const pids = execFileSync('pgrep', ['-f', dir], { encoding: 'utf8' }).trim().split('\n').map(Number)
  for (const pid of pids) try { process.kill(pid, 'SIGKILL') } catch {}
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
  await Promise.all(
    [0, 1, 2].map(async () => {
      const dir = profile()
      let context = await launch(dir)
      let page = await open(context)
      await start(page)
      let saved = 0
      await context.exposeBinding('reported', (_source, n) => void (saved = n))
      for (let round = 0; round < rounds; round++) {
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
        await context.exposeBinding('reported', (_source, n) => void (saved = n))
        page = await open(context)
        const found = await total(page)
        assert.ok(found >= saved, `reported ${saved}, found ${found}`)
      }
      assert.ok(saved > 0)
      await context.close()
    }),
  )
})
