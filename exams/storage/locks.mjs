// locks.mjs <engine> <times>: a page is left while it holds a Web Lock over a slow request. Does the next page get the lock?
import http from 'node:http'; import { launch, sleep } from './lib.mjs'
const [engine, times] = process.argv.slice(2)
const first = `<!doctype html><script>navigator.locks.request('x', async () => { window.held = true; await fetch('/slow').catch(() => {}); await new Promise((r) => setTimeout(r, 3000)) })</script>first`
const next = `<!doctype html><script>const t0 = performance.now(); navigator.locks.request('x', async () => { window.took = Math.round(performance.now() - t0) || 1 })</script>next`
const srv = http.createServer((q, r) => { if (q.url === '/slow') return void setTimeout(() => r.end('x'), 60000); r.writeHead(200, { 'content-type': 'text/html' }).end(q.url.startsWith('/first') ? first : next) }).listen(0); await new Promise((r) => srv.once('listening', r)); const url = `http://localhost:${srv.address().port}`
const b = await launch(engine, {}), took = []
for (let i = 0; i < +times; i++) { await b.goto(url + '/first?' + i); await sleep(150); const held = await b.eval(() => !!window.held); await b.goto(url + '/next?' + i); let t; for (let k = 0; k < 60 && !(t = await b.eval(() => window.took)); k++) await sleep(100); took.push((held ? '' : 'not held ') + (t ?? 'never in 6 s')) }
console.log('RESULT', JSON.stringify({ engine: b.version, took })); await b.kill(); process.exit(0)
