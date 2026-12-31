// How long a friend waits (docs/WEB.md, "Budgets"): a mid-range phone on slow
// 4G that has never opened Drome. 1.6 Mbps down, 750 kbps up, 150 ms for every
// answer, a processor four times slower than this machine's.
//
//   node --test test/browser/speed.test.mjs     checks the budget
//   node test/browser/speed.test.mjs [runs]     prints every step
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { serve } from '../../serve.mjs'
import { chromium } from './playwright.mjs'

const web = join(dirname(fileURLToPath(import.meta.url)), '../..')
const KB = 1024

const invite = { group_name: 'Tuesday crew', organizer_name: 'Maya', member_count: 4, season: null, start_date: null, full: false }
const api = (req, res) => {
  const known = req.url === '/v1/invites'
  res.writeHead(known ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(known ? invite : { error: 'unavailable' }))
}

async function visit(browser, url) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'en-US' })
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: (1600 * 1000) / 8, uploadThroughput: (750 * 1000) / 8 })
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  const sizes = new Map()
  const names = new Map()
  const began = performance.now()
  cdp.on('Network.responseReceived', (e) => names.set(e.requestId, new URL(e.response.url).pathname))
  cdp.on('Network.loadingFinished', (e) => sizes.set(names.get(e.requestId) ?? e.requestId, [e.encodedDataLength, performance.now() - began]))
  // Seen by the page itself, at the frame where the button is drawn.
  await page.addInitScript(() => {
    const look = () => {
      const button = [...document.querySelectorAll('button')].find((b) => /Start Day 1/.test(b.textContent) && !b.disabled)
      if (!button) return requestAnimationFrame(look)
      requestAnimationFrame(() => setTimeout(() => (window.usableAt = performance.now())))
    }
    requestAnimationFrame(look)
  })
  await page.goto(url, { waitUntil: 'commit' })
  await page.waitForFunction(() => window.usableAt)
  const usableAt = await page.evaluate(() => window.usableAt)
  // The quickest a person could be: a name and a tap, at once.
  const name = page.getByLabel('Your first name')
  if (await name.count()) await name.fill('Sam')
  await page.getByRole('button', { name: /Start Day 1/ }).first().click()
  await page.getByRole('tab', { name: 'Today' }).waitFor()
  await page.getByText('DAY 1', { exact: true }).waitFor()
  const dayOne = await page.evaluate(() => performance.now())
  await context.close()
  const early = [...sizes].filter(([name, [, at]]) => !/core|\/v1\//.test(name) && at <= usableAt + 50)
  const total = (files) => files.reduce((sum, [, [bytes]]) => sum + bytes, 0)
  const picture = ([name]) => /\.(svg|png)$/.test(name)
  // The budget is HTML + JS + CSS; Jerome's pictures are reported beside it.
  return { usable: usableAt, dayOne, first: total(early.filter((f) => !picture(f))), pictures: total(early.filter(picture)), sizes }
}

const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]

async function measure(runs) {
  const given = process.env.SITE
  const dir = given ?? mkdtempSync(join(tmpdir(), 'drome-speed-'))
  if (!given) execFileSync('node', ['build.mjs', '--out', dir], { cwd: web })
  const site = await serve({ root: dir, api })
  const browser = await chromium.launch()
  const results = {}
  try {
    for (const path of ['/j/#CAMEL234', '/app/']) {
      const visits = []
      for (let i = 0; i < runs; i++) visits.push(await visit(browser, site.url + path))
      results[path] = {
        usable: median(visits.map((v) => v.usable)),
        dayOne: median(visits.map((v) => v.dayOne)),
        first: visits[0].first,
        pictures: visits[0].pictures,
        sizes: visits[0].sizes,
      }
    }
  } finally {
    await browser.close()
    await site.close()
    if (!given) rmSync(dir, { recursive: true, force: true })
  }
  return results
}

const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`

if (process.env.NODE_TEST_CONTEXT) {
  test('usable in under 3 s and on Day 1 well under 10 s, on slow 4G', async (t) => {
    const results = await measure(3)
    for (const [path, r] of Object.entries(results)) {
      t.diagnostic(`${path} usable ${seconds(r.usable)}, Day 1 ${seconds(r.dayOne)}, first screen ${(r.first / KB).toFixed(0)} KB and ${(r.pictures / KB).toFixed(0)} KB of pictures`)
      assert.ok(r.usable < 3000, `${path} usable after ${seconds(r.usable)}`)
      assert.ok(r.dayOne < 7000, `${path} on Day 1 after ${seconds(r.dayOne)}`)
      assert.ok(r.first < 90 * KB, `${path} first screen is ${(r.first / KB).toFixed(0)} KB`)
      const core = [...r.sizes].find(([name]) => name.includes('/core'))
      assert.ok(core && core[1][0] < 650 * KB, 'the core is over 650 KB')
    }
  })
} else {
  for (const [path, r] of Object.entries(await measure(Number(process.argv[2] ?? 3)))) {
    console.log(`\n${path}  usable ${seconds(r.usable)}, Day 1 ${seconds(r.dayOne)}`)
    for (const [name, [bytes, at]] of [...r.sizes].sort((a, b) => a[1][1] - b[1][1])) console.log(`  ${seconds(at).padStart(7)} ${(bytes / KB).toFixed(1).padStart(6)} KB  ${name}`)
  }
}
