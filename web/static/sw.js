// Keeps the whole app on the device, so it opens with no connection at all.
// Built by web/build.mjs, which fills in the version and the file list.
//
// A version is used only once every one of its files is here and is exactly
// the file that was built (each is checked against its SHA-256). Until then the
// version before it keeps working, so a lost connection, a sign-in page at an
// airport or a deploy half way through can delay an update but not break one.
const VERSION = '__VERSION__'
const FILES = __FILES__ // address -> SHA-256
const CORE = __CORE__ // the core, gzipped and plain
const CACHE = `drome-${VERSION}`
const WHOLE = '/app/whole' // saved last: this version is all here

// The plain core is only for browsers that cannot unpack the small one.
delete FILES[typeof DecompressionStream === 'undefined' ? CORE.gz : CORE.plain]

const PAGE = '/app/'

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE)
      // What an interrupted try already saved stays saved.
      const have = new Set((await cache.keys()).map((request) => new URL(request.url).pathname))
      const saves = Object.keys(FILES).filter((path) => !have.has(path)).map((path) => save(cache, path))
      // Even when one is lost, let the others arrive: the next try has less to do.
      const lost = (await Promise.allSettled(saves)).find(({ status }) => status === 'rejected')
      if (lost) throw lost.reason
      await cache.put(WHOLE, new Response(VERSION))
      await self.skipWaiting()
    })(),
  )
})

// A download that stalls for good would hold up every later update.
const get = (path, options) => fetch(path, { ...options, signal: AbortSignal.timeout?.(120_000) })

async function save(cache, path) {
  // Files in a/ carry a hash in their name, so the last version's copy, or the
  // browser's own, will do. The rest are asked for afresh.
  const named = path.startsWith('/app/a/')
  const tries = named
    ? [() => caches.match(path), () => get(path), () => get(path, { cache: 'reload' })]
    : [() => get(path, { cache: 'reload' })]
  for (const attempt of tries) {
    const response = await attempt().catch(() => undefined)
    if (!response?.ok) continue
    // A download that was cut off can be kept, broken, in the browser's cache.
    const bytes = await response.arrayBuffer().catch(() => undefined)
    if (!bytes || (await sha256(bytes)) !== FILES[path]) continue
    const type = response.headers.get('content-type')
    return cache.put(path, new Response(bytes, { headers: type ? { 'content-type': type } : {} }))
  }
  throw new Error(`${path} did not arrive whole`)
}

async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Tabs that are still open may be running an earlier version and need
      // its files: keep the last two that were whole.
      const whole = []
      for (const key of await caches.keys()) {
        if (!key.startsWith('drome-') || key === CACHE) continue
        if (await (await caches.open(key)).match(WHOLE)) whole.push(key)
        else await caches.delete(key)
      }
      await Promise.all(whole.slice(0, -2).map((key) => caches.delete(key)))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  // Only the app's own files. The server's answers (/v1) are never stored.
  if (request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith(PAGE)) return
  const page = request.mode === 'navigate' && !/\.\w+$/.test(url.pathname)
  event.respondWith(
    (async () => {
      const path = page ? PAGE : url.pathname
      const saved = (await (await caches.open(CACHE)).match(path)) ?? (await caches.match(path))
      return saved ?? fetch(request)
    })(),
  )
})
