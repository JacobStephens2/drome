'use strict';
// node selftest.cjs [engine...]   Proves drive.cjs in each engine; exit code 0 only if all required checks pass.
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http'), assert = require('assert');
const { launch } = require('./drive.cjs');
const INIT = 'window.__init = { atReadyState: document.readyState, scripts: document.scripts.length };';
const PAGE = `<!doctype html><title>selftest</title><link rel=icon href="data:,">
<script>window.pageSawInit = !!window.__init && window.__init.scripts === 0; window.netEvents = []; window.onLineAtLoad = navigator.onLine;
for (const t of ['online', 'offline']) addEventListener(t, () => netEvents.push(t));
console.log('page-log'); let lexical = 7;</script>
<h1>Hello</h1><input id=i value=""><button id=b onclick="window.trusted = event.isTrusted">go</button>`;
const SW = `self.addEventListener('install', e => e.waitUntil(caches.open('v1').then(c => c.addAll(['/'])).then(() => skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(clients.claim()));
self.addEventListener('fetch', e => { const u = new URL(e.request.url);
  if (u.pathname === '/from-sw') return e.respondWith(new Response('sw'));
  if (u.pathname === '/via-sw') return e.respondWith(fetch('/net?' + Math.random()));
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request).catch(() => caches.match('/'))); });`;

// ---- functions that run in the page
const feats = {
  'WebAssembly': async () => {
    const b = Uint8Array.from([0,97,115,109,1,0,0,0,1,7,1,96,2,127,127,1,127,3,2,1,0,7,7,1,3,97,100,100,0,0,10,9,1,7,0,32,0,32,1,106,11]);
    return (await WebAssembly.instantiate(b)).instance.exports.add(20, 22) === 42;
  },
  'IndexedDB strict durability': () => new Promise((res, rej) => {
    const q = indexedDB.open('probe', 1); q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onerror = () => rej(q.error);
    q.onsuccess = () => { const t = q.result.transaction('s', 'readwrite', { durability: 'strict' }); t.objectStore('s').put(1, 1);
      t.oncomplete = () => { q.result.close(); res(t.durability === 'strict'); }; t.onabort = () => rej(t.error); };
  }),
  'Service worker on http://localhost': async () => {
    await navigator.serviceWorker.register('/sw.js'); await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(r => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
    return await (await fetch('/from-sw')).text() === 'sw';
  },
  'CompressionStream + DecompressionStream': async () => {
    for (const f of ['gzip', 'deflate', 'deflate-raw']) {
      const text = 'drome '.repeat(1000), z = await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream(f))).blob();
      if (z.size >= text.length || await new Response(z.stream().pipeThrough(new DecompressionStream(f))).text() !== text) return false;
    }
    return true;
  },
  'Web Locks': () => navigator.locks.request('l', async () => await navigator.locks.request('l', { ifAvailable: true }, l => l === null)),
  'BroadcastChannel (page <-> worker)': () => new Promise(res => {
    const c = new BroadcastChannel('c');
    c.onmessage = e => e.data === 'up' ? c.postMessage(20) : res(e.data === 21);
    new Worker(URL.createObjectURL(new Blob(["const c = new BroadcastChannel('c'); c.onmessage = e => c.postMessage(e.data + 1); c.postMessage('up')"])));
  }),
  // informational: reported, not required
  '(info) secure context, crypto.subtle': async () => isSecureContext && (await crypto.subtle.digest('SHA-256', new Uint8Array(1))).byteLength === 32,
  '(info) OPFS createWritable': async () => {
    const h = await (await navigator.storage.getDirectory()).getFileHandle('f', { create: true }), w = await h.createWritable();
    await w.write('x'); await w.close(); return await (await h.getFile()).text() === 'x';
  },
  '(info) navigator.storage.persist()': () => Promise.race([navigator.storage.persist(), new Promise(r => setTimeout(r, 1000, 'prompt pending'))]),
};
const idbPut = key => new Promise((res, rej) => {
  const q = indexedDB.open('keep', 1); q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onerror = () => rej(q.error);
  q.onsuccess = () => { const t = q.result.transaction('s', 'readwrite', { durability: 'strict' }); t.objectStore('s').put('x'.repeat(50000), key); t.oncomplete = () => res(true); t.onabort = () => rej(t.error); };
});
const idbKeys = () => new Promise((res, rej) => {
  const q = indexedDB.open('keep', 1); q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onerror = () => rej(q.error);
  q.onsuccess = () => { const r = q.result.transaction('s').objectStore('s').getAllKeys(); r.onsuccess = () => { q.result.close(); res(r.result.join()); }; r.onerror = () => rej(r.error); };
});
const status = u => fetch(u).then(r => r.status, () => 'failed');

async function run(engine, url, hits) {
  const row = {}, profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `selftest-${engine}-`)), open = [];
  const go = async (dir = profileDir) => { const b = await launch(engine, { profileDir: dir, headless: true, width: 390, height: 844, initScript: INIT }); open.push(b); return b; };
  const check = async (name, f) => { try { const v = await f(); row[name] = v === undefined ? true : v; } catch (e) { row[name] = 'FAIL ' + e.message.split('\n')[0].slice(0, 160); } };
  const t0 = Date.now();
  try {
    let b = await go(); row.version = b.version;
    await b.goto(url);
    await check('initScript before page scripts, every navigation', async () => {
      for (let i = 0; i < 2; i++) { assert(await b.eval('pageSawInit')); await b.goto(url + '?n=' + i); }
      assert(await b.eval('pageSawInit'));
      assert(await b.eval(() => new Promise(r => { const f = document.createElement('iframe'); f.src = '/?frame'; f.onload = () => r(f.contentWindow.pageSawInit); document.body.append(f); })), 'iframe');
    });
    await check('viewport 390x844, focused, visible', async () => assert.deepEqual(await b.eval('[innerWidth, innerHeight, document.hasFocus(), document.visibilityState]'), [390, 844, true, 'visible']));
    await check('eval: args, promises, errors, page globals', async () => {
      assert.deepEqual(await b.eval(async (x, y) => [x.k, y, await Promise.resolve(lexical)], { k: 1 }, 'é'), [1, 'é', 7]);
      await assert.rejects(b.eval(() => { throw new TypeError('nope'); }), /TypeError: nope/);
    });
    await check('click + type (trusted)', async () => {
      await b.click('#b'); await b.type('#i', 'abc'); await b.type('#i', 'Dé');
      assert.deepEqual(await b.eval('[trusted, document.querySelector("#i").value]'), [true, 'abcDé']);
    });
    await check('screenshot 390x844', async () => {
      const f = path.join(profileDir, 'shot.png'); await b.screenshot(f); const p = fs.readFileSync(f);
      assert.deepEqual([p.toString('latin1', 1, 4), p.readUInt32BE(16), p.readUInt32BE(20)], ['PNG', 390, 844]); assert(p.length > 1500, 'blank?');
    });
    await check('console captured in b.logs', async () => { for (let i = 0; i < 40 && !b.logs.some(l => l.text.includes('page-log')); i++) await new Promise(r => setTimeout(r, 25)); assert(b.logs.some(l => l.text.includes('page-log'))); });
    for (const [n, f] of Object.entries(feats)) await check(n, async () => { const v = await b.eval(f); if (!n.startsWith('(info)')) assert.strictEqual(v, true); return v; });
    await check('offline(): network cut, SW serves, events', async () => {
      assert.equal(await b.eval(status, '/net?a'), 200); assert.equal(await b.eval(status, '/via-sw'), 200);
      await b.eval('void (netEvents.length = 0)'); await b.offline(true);
      const before = hits.n;
      assert.equal(await b.eval(status, '/net?b'), 'failed', 'page fetch'); assert.equal(await b.eval(status, '/via-sw'), 'failed', 'fetch inside the service worker');
      assert.deepEqual(await b.eval('netEvents'), ['offline']);
      await b.goto(url + 'deep/link'); assert.equal(await b.eval('[document.title, onLineAtLoad, navigator.onLine].join()'), 'selftest,false,false');
      assert.equal(hits.n, before, 'server was reached while offline');
      await b.offline(false); assert.equal(await b.eval(status, '/net?c'), 200); assert.deepEqual(await b.eval('netEvents'), ['online']);
      await b.goto(url); assert.equal(await b.eval('onLineAtLoad'), true);
    });
    await check('IndexedDB survives kill()', async () => {
      assert.equal(await b.eval(idbKeys), ''); await b.eval(idbPut, 'killed');
      const pids = b.pids(); assert(pids.includes(b.pid) && pids.length > 2); await b.kill();
      for (const p of pids) assert(!fs.existsSync(`/proc/${p}`) || / Z /.test(fs.readFileSync(`/proc/${p}/stat`, 'latin1')), `pid ${p} alive`);
      b = await go(); await b.goto(url); assert.equal(await b.eval(idbKeys), 'killed');
    });
    await check('IndexedDB survives close()', async () => {
      await b.eval(idbPut, 'zclosed'); await b.eval('void localStorage.setItem("k", "ls")'); await b.close();
      b = await go(); await b.goto(url); assert.equal(await b.eval(idbKeys), 'killed,zclosed');
    });
    await check('(info) localStorage survives close()', async () => await b.eval('localStorage.getItem("k")') === 'ls');
    await check('service worker survives relaunch', async () => { assert.equal(await b.eval(async () => (await navigator.serviceWorker.ready, await (await fetch('/from-sw')).text())), 'sw'); });
    await check('other profileDir is empty (control)', async () => {
      const dir = path.join(profileDir, '..', path.basename(profileDir) + '-ctl');
      try { const c = await go(dir); await c.goto(url); assert.equal(await c.eval(idbKeys), ''); await c.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  } catch (e) { row.run = 'FAIL ' + e.message.slice(0, 600); }
  for (const b of open) await b.kill();
  fs.rmSync(profileDir, { recursive: true, force: true });
  row.seconds = (Date.now() - t0) / 1000;
  return row;
}
(async () => {
  const engines = process.argv.length > 2 ? process.argv.slice(2) : ['chromium', 'firefox', 'webkit'], rows = {}, t0 = Date.now();
  for (const e of engines) {
    const hits = { n: 0 };
    const srv = http.createServer((q, r) => {
      hits.n++; const js = q.url === '/sw.js';
      r.writeHead(200, { 'content-type': js ? 'text/javascript' : 'text/html; charset=utf-8' }); r.end(js ? SW : q.url.startsWith('/net') ? 'net' : PAGE);
    });
    await new Promise(r => srv.listen(0, r));
    rows[e] = await run(e, `http://localhost:${srv.address().port}/`, hits);
    srv.closeAllConnections(); srv.close();
  }
  const names = [...new Set(engines.flatMap(e => Object.keys(rows[e])))], w = 26;
  console.log(' '.repeat(52) + engines.map(e => e.padEnd(w)).join(''));
  const show = v => v === true ? 'ok' : String(v === undefined ? '-' : v);
  for (const n of names) console.log(n.padEnd(52) + engines.map(e => (/^FAIL/.test(rows[e][n]) ? 'FAIL' : show(rows[e][n])).padEnd(w)).join(''));
  let bad = 0;
  for (const e of engines) for (const [n, v] of Object.entries(rows[e])) if (/^FAIL/.test(v)) { if (!n.startsWith('(info)')) bad++; console.log(`${e}: ${n}: ${v}`); }
  console.log(`${bad ? bad + ' FAILED' : 'ALL REQUIRED CHECKS PASSED'} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  process.exit(bad ? 1 : 0);
})();
