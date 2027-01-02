// leave.mjs <engine> <times> [close|commit|abort]: a page is left while it is saving. Does the next page's storage answer?
// No Drome here, so what it finds is the engine's own. `close` closes the database on pagehide, `commit` ends every save by hand, `abort` stops open ones on pagehide.
import http from 'node:http'; import { launch, sleep } from './lib.mjs'
const [engine, times, how] = process.argv.slice(2)
const base = `<!doctype html><script>const live = new Set(), ready = new Promise((yes) => { const q = indexedDB.open('bare'); q.onupgradeneeded = () => q.result.createObjectStore('kv'); q.onsuccess = () => yes(q.result) })
const put = (db) => new Promise((yes) => { const tx = db.transaction('kv', 'readwrite'); live.add(tx); tx.objectStore('kv').put(new Uint8Array(200000), 'image');${how === 'commit' ? ' tx.commit();' : ''} tx.oncomplete = tx.onabort = () => { live.delete(tx); yes() } })
window.shown = []; addEventListener('pageshow', (e) => shown.push(e.persisted))
${how === 'close' ? "addEventListener('pagehide', () => ready.then((db) => db.close()))" : ''}${how === 'abort' ? "let gone; addEventListener('pagehide', () => { gone = 1; for (const tx of live) try { tx.abort() } catch {} })" : ''}`
const first = base + `;ready.then(async (db) => { for (; typeof gone === 'undefined' || !gone;) { put(db); await put(db) } })</script>first`, next = base + `;const t0 = performance.now(); ready.then(put).then(() => (window.took = Math.round(performance.now() - t0)))</script>next`
const srv = http.createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(q.url.startsWith('/first') ? first : next)).listen(0); await new Promise((r) => srv.once('listening', r)); const url = `http://localhost:${srv.address().port}`
const b = await launch(engine, {}); let stuck = 0; const took = []
for (let i = 0; i < +times; i++) { await b.goto(url + '/first?' + i); await sleep(80 + Math.random() * 60); await b.goto(url + '/next?' + i); let t; for (let k = 0; k < 25 && !(t = await b.eval(() => window.took)); k++) await sleep(100); if (t) took.push(t); else { stuck++; const end = Date.now(); let freed = null; for (let k = 0; k < 80 && !(freed = await b.eval(() => window.took)); k++) await sleep(100); took.push(freed ? 'late ' + freed : 'never in 10 s'); if (stuck > 2) break } }
console.log('RESULT', JSON.stringify({ engine: b.version, how: how ?? 'plain', tried: took.length, stuck, took })); await b.kill(); process.exit(0)
