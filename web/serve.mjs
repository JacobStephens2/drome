// A stand-in for the real web server: static files from deploy/web, and /v1
// and /healthz passed to a local drome-server. For development and tests.
import { createServer, request } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
}

export function serve({ root, port = 0, api = null }) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (api && (url.pathname.startsWith('/v1/') || url.pathname === '/healthz')) {
      const up = request(new URL(url.pathname + url.search, api), { method: req.method, headers: req.headers }, (r) => {
        res.writeHead(r.statusCode, r.headers)
        r.pipe(res)
      })
      up.on('error', () => res.writeHead(502).end())
      return req.pipe(up)
    }
    try {
      let file = join(root, normalize(decodeURIComponent(url.pathname)))
      if ((await stat(file)).isDirectory()) {
        if (!url.pathname.endsWith('/')) return res.writeHead(301, { location: `${url.pathname}/${url.search}` }).end()
        file = join(file, 'index.html')
      }
      const body = await readFile(file)
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' })
      res.end(body)
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
    }
  })
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const at = `http://localhost:${server.address().port}`
      console.log(`serving ${root} at ${at}/app/`)
      resolve({ url: at, close: () => new Promise((done) => server.close(done)) })
    })
  })
}
