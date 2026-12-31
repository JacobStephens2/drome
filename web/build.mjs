// Builds the browser app into deploy/web (committed: see docs/WEB.md, "Layout").
//
//   node build.mjs                      deploy/web/app, deploy/web/j
//   node build.mjs --out DIR --single   one folder with relative addresses and
//                                       no service worker, for a hosted preview
//   node build.mjs --serve [port]       build, then serve deploy/web and pass
//                                       /v1 to a local drome-server on :8080
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..')
const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const option = (name, fallback) => (flag(name) ? args[args.indexOf(name) + 1] : fallback)

const single = flag('--single')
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
const coreGz = asset('core.bin', gzipSync(wasm, { level: 9 }))
const coreWasm = asset('core.wasm', wasm)

// Jerome, as drawn (assets/melissa-jerome/README.md).
const drawing = (name) => {
  const dir = join(repo, 'ios/Drome/Assets.xcassets', `${name}.imageset`)
  const file = readdirSync(dir).find((f) => !f.endsWith('.json'))
  const bytes = readFileSync(join(dir, file))
  if (!file.endsWith('.svg')) return [file, bytes]
  const svg = String(bytes).replace(/<title>.*?<\/title>/s, '').replace(/\n\s*/g, '')
  return [file, Buffer.from(svg)]
}
const jerome = {
  mask: asset('jerome-fill.png', drawing('JeromeFillMask')[1]),
  trace: asset('jerome-trace.svg', drawing('JeromeTrace')[1]),
  eye: asset('jerome-eye.svg', drawing('JeromeEye')[1]),
}

const result = await build({
  entryPoints: [join(here, 'src/main.tsx')],
  outdir: '/out',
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
})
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
const csp = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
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
    single ? '' : `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    robots ? '<meta name="robots" content="noindex">' : '',
    `<link rel="modulepreload" href="${base}a/${entryJs}">`,
    `<link rel="preload" href="${base}a/${coreGz}" as="fetch" crossorigin>`,
    `<link rel="stylesheet" href="${base}a/${entryCss}">`,
    single ? '' : `<link rel="manifest" href="${base}manifest.webmanifest">`,
    single ? '' : `<link rel="icon" href="${base}icon-192.png"><link rel="apple-touch-icon" href="${base}icon-180.png">`,
    title ? `<meta property="og:title" content="${title}"><meta property="og:description" content="${description}"><meta property="og:image" content="https://drome.day/app/share.png"><meta property="og:type" content="website">` : '',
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
  const extras = existsSync(join(here, 'static/public')) ? readdirSync(join(here, 'static/public')) : []
  for (const name of extras) writeFileSync(join(appDir, name), read('static/public', name))
  mkdirSync(join(out, 'j'), { recursive: true })
  writeFileSync(
    join(out, 'j/index.html'),
    page({
      robots: true,
      title: 'You’re invited to a 75-day challenge',
      description: 'Tap to see who invited you. Day 1 starts right in your browser: nothing to install.',
    }),
  )
  // What must be on the device to open with no connection. The plain core is
  // only for browsers that will ask for it themselves.
  const offline = [
    '/app/',
    ...extras.filter((f) => /manifest|icon/.test(f)).map((f) => `/app/${f}`),
    ...[...files.keys()].filter((f) => f !== coreWasm).map((f) => `/app/a/${f}`),
  ].sort()
  const version = hash(Buffer.concat([Buffer.from(index), ...[...files.keys()].sort().map((k) => Buffer.from(k)), read('static/sw.js')]))
  writeFileSync(
    join(appDir, 'sw.js'),
    String(read('static/sw.js')).replace('__VERSION__', version).replace('__FILES__', JSON.stringify(offline)),
  )
}

const kb = (bytes) => `${(gzipSync(bytes).length / 1024).toFixed(1)} KB`
console.log(`first screen: html ${kb(Buffer.from(index))}, js ${kb(files.get(entryJs))}, css ${kb(files.get(entryCss))}; core ${(files.get(coreGz).length / 1024).toFixed(0)} KB; outline ${kb(files.get(jerome.trace))}`)

if (flag('--serve')) {
  const { serve } = await import('./serve.mjs')
  await serve({ root: out, port: Number(option('--serve', 8000)) || 8000, api: process.env.DROME_API ?? 'http://127.0.0.1:8080' })
}
