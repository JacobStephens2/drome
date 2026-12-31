// A stand-in for the real web server: static files from deploy/web, and /v1
// and /healthz passed to a local drome-server. For development and tests.
//
// It answers the way Apache does on drome.day with Debian's settings: text is
// compressed and .wasm and .bin are not, files carry an ETag and a date, and
// nothing says how long to keep them.
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { extname, join, normalize } from 'node:path'
import { gzipSync } from 'node:zlib'

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
}
const COMPRESSED = new Set(['.html', '.js', '.css', '.svg', '.json'])

/** `api` is where /v1 goes: an address, or a function (request, response).
 *  Tests deploy by changing `root` on what this returns, and break things with
 *  `intercept(request, response)`, which returns true when it has answered. */
export function serve({ root, port = 0, api = null, intercept = null }) {
  const site = { root, intercept, asked: [] }
  const server = createServer(async (req, res) => {
    site.asked.push(`${((performance.now()) / 1000).toFixed(1)} ${req.url} ${req.headers['cache-control'] ?? ''}`)
    if (site.intercept?.(req, res)) return
    const url = new URL(req.url, 'http://localhost')
    if (api && (url.pathname.startsWith('/v1/') || url.pathname === '/healthz')) {
      if (typeof api === 'function') return api(req, res)
      const up = request(new URL(url.pathname + url.search, api), { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode, r.headers)
        r.pipe(res)
      })
      up.on('error', () => res.writeHead(502).end())
      return req.pipe(up)
    }
    try {
      let file = join(site.root, normalize(decodeURIComponent(url.pathname)))
      let info = await stat(file)
      if (info.isDirectory()) {
        if (!url.pathname.endsWith('/')) return res.writeHead(301, { location: `${url.pathname}/${url.search}` }).end()
        file = join(file, 'index.html')
        info = await stat(file)
      }
      let body = await readFile(file)
      const type = extname(file)
      const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`
      const headers = { etag, 'last-modified': info.mtime.toUTCString() }
      if (req.headers['if-none-match'] === etag) return res.writeHead(304, headers).end()
      headers['content-type'] = TYPES[type] ?? 'application/octet-stream'
      if (COMPRESSED.has(type) && /gzip/.test(req.headers['accept-encoding'] ?? '')) {
        body = gzipSync(body, { level: 6 })
        headers['content-encoding'] = 'gzip'
        headers.vary = 'Accept-Encoding'
      }
      res.writeHead(200, { ...headers, 'content-length': body.length }).end(body)
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
    }
  })
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const at = `http://localhost:${server.address().port}`
      console.log(`serving ${root} at ${at}/app/`)
      site.url = at
      site.port = server.address().port
      site.close = () =>
        new Promise((done) => {
          server.close(done)
          server.closeAllConnections()
        })
      resolve(site)
    })
  })
}
