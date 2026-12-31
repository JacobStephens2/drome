// Serves logs.harness.tsx and opens pages on it.
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))

/** Noon on Day 14 of a challenge that began June 21, 2026, in New York. */
export const NOON = 1783180800
export const TODAY = '2026-07-04'

export async function serveHarness() {
  const built = await build({
    entryPoints: [join(here, 'logs.harness.tsx')],
    outdir: '/out',
    write: false,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    define: { __PREVIEW__: 'true', __OFFLINE__: 'false', __CORE_GZ__: '""', __CORE_WASM__: '""' },
  })
  const file = (ext) => built.outputFiles.find((f) => f.path.endsWith(ext)).contents
  const wasm = readFileSync(join(here, '../../src/core/generated/core_bg.wasm'))
  const files = {
    '/': [
      'text/html',
      '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Drome</title><link rel="stylesheet" href="/h.css"><div id="app"></div><script type="module" src="/h.js"></script>',
    ],
    '/h.js': ['text/javascript', file('.js')],
    '/h.css': ['text/css', file('.css')],
    '/core.bin': ['application/octet-stream', gzipSync(wasm)],
    '/core.wasm': ['application/wasm', wasm],
  }
  const server = createServer((req, res) => {
    const [type, body] = files[req.url] ?? ['text/plain', '']
    res.writeHead(200, { 'content-type': type }).end(body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://localhost:${server.address().port}/`, close: () => server.close() }
}

/** `seed`: demo day (null keeps what is stored). `at`: the clock, epoch seconds. */
export async function openApp(context, url, { seed = 14, at = NOON } = {}) {
  const page = await context.newPage()
  page.problems = []
  page.on('pageerror', (error) => page.problems.push(String(error)))
  await page.addInitScript((at) => {
    window.clock = at
    window.__dromeClock = () => ({ epoch_secs: window.clock, tz_offset_secs: -14400 })
  }, at)
  await page.goto(url)
  await page.waitForFunction(() => window.test)
  await page.evaluate((seed) => window.test.open(seed), seed)
  return page
}
