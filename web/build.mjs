// Builds the browser app into deploy/web (committed: see docs/WEB.md, "Layout").
//
//   node build.mjs                      deploy/web/app, deploy/web/j
//   node build.mjs --out DIR --single   one folder with relative addresses and
//                                       no service worker, for a hosted preview
//   node build.mjs --note TEXT          a build that differs from the last one, for
//                                       trying an update (test/browser/offline.test.mjs)
//   node build.mjs --serve [port]       build, then serve deploy/web and pass
//                                       /v1 to a local drome-server on :8080
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'
import { shorten } from './outline.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name, fallback) => (flag(name) ? args[args.indexOf(name) + 1] : fallback)

const single = flag('--single')
const note = option('--note', '')
const out = resolve(option('--out', join(repo, 'deploy/web')))
const appDir = single ? out : join(out, 'app')
const assetDir = join(appDir, 'a')

const read = (...path) => readFileSync(join(here, ...path))
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 10)
const files = new Map() // name in a/ -> bytes
const asset = (name, bytes) => {
  const [stem, ...ext] = name.split('.')
  const named = `${stem}-${hash(bytes)}.${ext.join('.')}`
  files.set(named, Buffer.from(bytes))
  return named
}

// The core, twice: gzipped (what browsers load) and plain (for old ones).
const wasm = read('src/core/generated/core_bg.wasm')
const packed = read('src/core/generated/core_bg.wasm.gz')
if (!gunzipSync(packed).equals(wasm)) throw new Error('core_bg.wasm.gz is not core_bg.wasm: run ./build-core.sh')
const coreGz = asset('core.bin', packed)
const coreWasm = asset('core.wasm', wasm)

// Jerome, as drawn (assets/melissa-jerome/README.md).
const drawing = (name) => {
  const dir = join(repo, 'ios/Drome/Assets.xcassets', `${name}.imageset`)
  const file = readdirSync(dir).find((f) => !f.endsWith('.json'))
  const bytes = readFileSync(join(dir, file))
  return file.endsWith('.svg') ? Buffer.from(shorten(String(bytes))) : bytes
}
const jerome = {
  mask: asset('jerome-fill.png', drawing('JeromeFillMask')),
  trace: asset('jerome-trace.svg', drawing('JeromeTrace')),
  eye: asset('jerome-eye.svg', drawing('JeromeEye')),
}

const result = await build({
  // esbuild hashes paths too: relative ones name the files alike everywhere.
  absWorkingDir: here,
  entryPoints: ['src/main.tsx'],
  outdir: 'out',
  write: false,
  bundle: true,
  format: 'esm',
  splitting: true,
  minify: true,
  target: ['es2022', 'safari15.4', 'firefox110', 'chrome100'],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  loader: { '.svg': 'file', '.png': 'file' },
  entryNames: '[name]-[hash]',
  chunkNames: '[name]-[hash]',
  define: {
    __CORE_GZ__: JSON.stringify(`./${coreGz}`),
    __CORE_WASM__: JSON.stringify(`./${coreWasm}`),
    __OFFLINE__: JSON.stringify(!single),
    __PREVIEW__: JSON.stringify(single),
    'import.meta.env': 'undefined',
  },
  metafile: true,
  legalComments: 'none',
  ...(note && { banner: { js: `/* ${note} */` } }),
})
// Preview-only code must not reach drome.day.
if (!single)
  for (const [name, file] of Object.entries(result.metafile.outputs))
    for (const [input, { bytesInOutput }] of Object.entries(file.inputs))
      if (bytesInOutput && /src\/(demo|preview)\.ts$/.test(input)) throw new Error(`${input} is in ${name}`)
if (result.outputFiles.filter((file) => file.path.endsWith('.css')).length !== 1)
  throw new Error('expected one stylesheet: esbuild does not load the CSS of a lazy chunk')

let entryJs = ''
let entryCss = ''
for (const file of result.outputFiles) {
  const name = file.path.split('/').pop()
  let bytes = Buffer.from(file.contents)
  if (name.startsWith('main-') && name.endsWith('.js')) entryJs = name
  if (name.endsWith('.css')) {
    const vars = `:root{--jerome-mask:url(./${jerome.mask});--jerome-trace:url(./${jerome.trace});--jerome-eye:url(./${jerome.eye})}`
    bytes = Buffer.from(vars + bytes)
    entryCss = `main-${hash(bytes)}.css`
    files.set(entryCss, bytes)
    continue
  }
  files.set(name, bytes)
}

// Pages
const base = single ? './' : '/app/'
// The one inline script, allowed by its hash. A page the browser kept from
// before a deploy can ask for files that are gone: load the page itself again,
// once.
const again = `addEventListener("error",e=>{try{const t=e.target;if((t.tagName==="SCRIPT"||t.rel==="stylesheet")&&!(Date.now()-sessionStorage.dromeAgain<6e4)){sessionStorage.dromeAgain=Date.now();location.reload()}}catch{}},true)`
const csp = [
  "default-src 'none'",
  `script-src 'self' 'wasm-unsafe-eval' 'sha256-${createHash('sha256').update(again).digest('base64')}'`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "connect-src 'self'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ')
const page = ({ title, description, robots } = {}) => {
  const head = [
    single ? '' : `<meta http-equiv="Content-Security-Policy" content="${csp}">\n<script>${again}</script>`,
    note && `<meta name="note" content="${note}">`,
    robots ? '<meta name="robots" content="noindex">' : '',
    // In the order they are needed. The core is most of the download and would
    // share the line with the first screen, so it is not here: the script asks
    // for it once that screen is drawn (measured: usable 0.35 s sooner).
    `<link rel="stylesheet" href="${base}a/${entryCss}">`,
    `<link rel="modulepreload" href="${base}a/${entryJs}">`,
    ...[jerome.trace, jerome.mask].map((file) => `<link rel="preload" href="${base}a/${file}" as="image" crossorigin>`),
    single ? '' : `<link rel="manifest" href="${base}manifest.webmanifest">`,
    single ? '' : `<link rel="icon" href="${base}icon-192.png"><link rel="apple-touch-icon" href="${base}icon-180.png">`,
    title
      ? `<meta property="og:title" content="${title}"><meta property="og:description" content="${description}"><meta property="og:image" content="https://drome.day/app/share.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:type" content="website"><meta name="twitter:card" content="summary_large_image">`
      : '',
  ].filter(Boolean)
  return String(read('static/index.html'))
    .replace('<!--HEAD-->', head.join('\n'))
    .replace('<!--SCRIPT-->', `<script type="module" src="${base}a/${entryJs}"></script>`)
}

mkdirSync(assetDir, { recursive: true })
for (const [name, bytes] of files) writeFileSync(join(assetDir, name), bytes)
// Earlier builds' files. Only ever this script's own output folder.
for (const name of readdirSync(assetDir)) if (!files.has(name)) rmSync(join(assetDir, name))

const index = page()
writeFileSync(join(appDir, 'index.html'), index)

if (!single) {
  const extras = new Map(readdirSync(join(here, 'static/public')).map((name) => [name, read('static/public', name)]))
  for (const [name, bytes] of extras) writeFileSync(join(appDir, name), bytes)
  mkdirSync(join(out, 'j'), { recursive: true })
  writeFileSync(
    join(out, 'j/index.html'),
    page({
      robots: true,
      title: 'You’re invited to a 75-day challenge',
      description: 'Tap to see who invited you. Day 1 starts right in your browser: nothing to install.',
    }),
  )
  // What must be on the device to open with no connection, and the SHA-256
  // each file must have to be used.
  const offline = Object.fromEntries(
    [
      ['/app/', index],
      ...[...extras].filter(([name]) => /manifest|icon/.test(name)).map(([name, bytes]) => [`/app/${name}`, bytes]),
      ...[...files].map(([name, bytes]) => [`/app/a/${name}`, bytes]),
    ]
      .map(([path, bytes]) => [path, createHash('sha256').update(bytes).digest('hex')])
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  )
  const worker = String(read('static/sw.js'))
  writeFileSync(
    join(appDir, 'sw.js'),
    worker
      .replace('__VERSION__', hash(worker + JSON.stringify(offline)))
      .replace('__FILES__', JSON.stringify(offline, null, 1))
      .replace('__CORE__', JSON.stringify({ gz: `/app/a/${coreGz}`, plain: `/app/a/${coreWasm}` })),
  )
}

const kb = (bytes) => `${(gzipSync(bytes).length / 1024).toFixed(1)} KB`
console.log(`first screen: html ${kb(Buffer.from(index))}, js ${kb(files.get(entryJs))}, css ${kb(files.get(entryCss))}; core ${(files.get(coreGz).length / 1024).toFixed(0)} KB; outline ${kb(files.get(jerome.trace))}`)

if (flag('--serve')) {
  const { serve } = await import('./serve.mjs')
  await serve({ root: out, port: Number(option('--serve', 8000)) || 8000, api: process.env.DROME_API ?? 'http://127.0.0.1:8080' })
}
