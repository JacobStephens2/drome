// Keeps the whole app on the device, so it opens with no connection at all.
// Built by web/build.mjs, which fills in the version and the file list.
//
// A version is used only once every one of its files is here and is exactly
// the file that was built (each is checked against its SHA-256). Until then the
// version before it keeps working, so a lost connection, a sign-in page at an
// airport or a deploy half way through can delay an update but not break one.
const VERSION = '416595248b'
const FILES = {
 "/app/": "789898cbb0fa6b8d641c9f4d89a9f2043eb580ffbceb0c73e087f7d38daf6e37",
 "/app/a/core-578effe9ad.bin": "578effe9ad762ad1ac24fc0fd52d09a4a9982520846592254211f80e09f6e1cf",
 "/app/a/core-5c2d503903.wasm": "5c2d50390323ad6ff9005018d90df431f8b2804170b7d9537a1fbd5c32498fe1",
 "/app/a/jerome-eye-e0cf3669cd.svg": "e0cf3669cdd5520e1525be887a01085d8307e78ccd3cf91da30b27dcafd372b0",
 "/app/a/jerome-fill-3df49271c2.png": "3df49271c279b25688d6d1de52439d0bf2a302071c9ef8c664143f6773d00d15",
 "/app/a/jerome-trace-37cf882c2e.svg": "37cf882c2ea38c6d1e838aae612d512325e25022f23f9e0d955e90de05dc48f1",
 "/app/a/lent-2027-63RJLQIZ.js": "bed33ec4435d2e2200c6af3fc72a4b34deedc5a6bb9517da34e204465136d415",
 "/app/a/main-WOFGFEQ6.js": "d2fb00f31a11367e7a643fa49eb9a377cb47dd6ead61a65a39d2222b3e090e71",
 "/app/a/main-eebe490b62.css": "eebe490b6241d93f9c226d55634d71f1bde648dae943405cf6096fd78642cfb8",
 "/app/icon-180.png": "956c61740e4148354ef2d22a38e9632e1432c9064401051ece1176a18cc2f8a4",
 "/app/icon-192.png": "15c83f38a22aa7d89beed8ecd03b8c38326412020514b639985193d886e0e47e",
 "/app/icon-512.png": "3e39a23fc9b4c7119a03ea4b843c94dbbdbe9bfeaa45c12058dbd3db7387bab9",
 "/app/manifest.webmanifest": "03da3347361ee5f56172e45e91b91bae4ee30432c82e9430f44b1757934ed121"
} // address -> SHA-256
const CORE = {"gz":"/app/a/core-578effe9ad.bin","plain":"/app/a/core-5c2d503903.wasm"} // the core, gzipped and plain
const CACHE = `drome-${VERSION}`
const WHOLE = '/app/whole' // saved last: this version is all here

// The plain core is only for browsers that cannot unpack the small one.
delete FILES[typeof DecompressionStream === 'undefined' ? CORE.gz : CORE.plain]

const PAGE = '/app/'

self.addEventListener('install', (event) => event.waitUntil(fill(true).then(() => self.skipWaiting())))

// Every opening asks for this. It costs one look when nothing is missing.
self.addEventListener('message', (event) => {
  if (event.data === 'still whole?') event.waitUntil(fill().catch(() => {}))
})

let filling
/** Brings whatever this version still lacks, and marks it whole. `installing`:
 *  nobody relies on it yet, so its cache may be thrown away. */
const fill = (installing = false) => (filling ??= fillNow(installing).finally(() => (filling = undefined)))

async function fillNow(installing) {
  let cache = await caches.open(CACHE)
  const kept = async () => new Set((await cache.keys()).map((request) => new URL(request.url).pathname))
  // WebKit has said yes to files saved side by side and then not had them. So:
  // one at a time, and only what can be read back counts.
  let turn = Promise.resolve()
  const save = (path, file) => (turn = turn.then(() => cache.put(path, file)))
  for (let round = 1; ; round++) {
    const have = await kept()
    let missing = Object.keys(FILES).filter((path) => !have.has(path))
    if (!missing.length) {
      if (!have.has(WHOLE)) await cache.put(WHOLE, new Response(VERSION))
      return
    }
    if (round > 3) throw new Error(`the browser did not keep ${missing}`)
    // A cache left by an interrupted try can refuse the same files for good.
    if (installing && round > 1) {
      await caches.delete(CACHE)
      cache = await caches.open(CACHE)
      missing = Object.keys(FILES)
    }
    // Files in a/ carry a hash in their name: the last version's copy will do.
    for (const path of missing.filter(named)) {
      const file = await proven(path, () => caches.match(path))
      if (file) await save(path, file)
      if (file) missing = missing.filter((other) => other !== path)
    }
    // Even when one is lost, the others are saved: the next try has less to do.
    const lost = (await Promise.allSettled(missing.map(async (path) => save(path, await download(path))))).find(
      ({ status }) => status === 'rejected',
    )
    if (lost) throw lost.reason
  }
}

const named = (path) => path.startsWith('/app/a/')

async function download(path) {
  // A download that stalls for good would hold up every later update.
  const get = (cache) => () => fetch(path, { cache, signal: AbortSignal.timeout?.(120_000) })
  // The browser's own copy will do for a hashed name, unless it is a broken one.
  const file = (named(path) && (await proven(path, get('default')))) || (await proven(path, get('reload')))
  if (!file) throw new Error(`${path} did not arrive whole`)
  return file
}

/** What `source` gives, if it is exactly the file that was built. */
async function proven(path, source) {
  try {
    const response = await source()
    if (!response?.ok) return
    const bytes = await response.arrayBuffer()
    if ((await sha256(bytes)) !== FILES[path]) return
    const type = response.headers.get('content-type')
    return new Response(bytes, { headers: type ? { 'content-type': type } : {} })
  } catch {}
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
