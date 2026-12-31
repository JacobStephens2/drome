// Keeps the whole app on the device, so it opens with no connection at all.
// Built by web/build.mjs, which fills in the version and the file list.
const VERSION = '__VERSION__'
const FILES = __FILES__
const CACHE = `drome-${VERSION}`

self.addEventListener('install', (event) => {
  // All or nothing: a half-saved version is never used. `reload` skips the
  // browser's own cache, so a stale file cannot slip into a new version.
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(FILES.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Keep the previous version: a tab still running it may need its files.
      const old = (await caches.keys()).filter((key) => key.startsWith('drome-') && key !== CACHE)
      await Promise.all(old.slice(0, -1).map((key) => caches.delete(key)))
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const { request } = event
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== location.origin) return
  // The server's answers are never stored.
  if (!url.pathname.startsWith('/app/')) return
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE)
      const saved = await cache.match(request.mode === 'navigate' ? '/app/' : request, { ignoreSearch: true })
      return saved ?? (await caches.match(request)) ?? fetch(request)
    })(),
  )
})
