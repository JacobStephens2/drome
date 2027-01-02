// trouble.mjs <engine> <reload|close|silent|quota|disk|service|tabs|realtabs> <seed> <rounds>: the storage misbehaves under a busy user.
import { mkdtempSync, rmSync, appendFileSync, readFileSync, writeFileSync, statfsSync, unlinkSync } from 'node:fs'; import { execFileSync } from 'node:child_process'; import { tmpdir } from 'node:os'; import { join } from 'node:path'
import { H, launch, serve, page, pilot, sleep, random, clock, inspect } from './lib.mjs'
const [engine, trouble, seedText, roundsText] = process.argv.slice(2), seed = +seedText, rounds = +roundsText, rnd = random(seed * 104729 + trouble.length)
let hear = () => {}
const site = await serve({ root: process.env.SITE ?? H + '/shipped', intercept(req, res) { if (!req.url.startsWith('/__')) return false; if (req.url === '/__user.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(page + pilot + clock(1782057600, -14400)), true; if (req.url === '/__two') return res.writeHead(200, { 'content-type': 'text/html' }).end('<title>two</title><iframe id=a src=/app/ style="width:390px;height:800px"></iframe><iframe id=b src=/app/ style="width:390px;height:800px"></iframe>'), true; let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { const [what, who] = req.url.split('?')[1].split('&'); hear(what, JSON.parse(b), who); res.writeHead(200).end('ok') }); return true }, api: (q, r) => r.writeHead(503).end() })
const count = { rounds: 0, acked: 0, refused: 0, inflight: { landed: 0, lost: 0 }, faults: 0 }, bad = [], started = Date.now()
const fail = (what, more) => { bad.push(what); console.log('FAIL', JSON.stringify({ engine, trouble, seed, round: count.rounds, what, ...more }).slice(0, 1800)) }
const same = (a, b) => a && b && Object.keys(b).every((k) => (k === 'oz' ? Math.abs(a.oz - b.oz) <= 1 : a[k] === b[k]))
const logs = (d) => inspect(d.image).events.filter((e) => e.kind !== 'revoked').length
// Faults that a page can only see through the browser's own objects. `F.next` picks what befalls the next readwrite transaction.
const faults = `window.F = { next: null, hit: 0, dbs: [] };
{ const open = IDBFactory.prototype.open; IDBFactory.prototype.open = function (...a) { const q = open.apply(this, a); q.addEventListener('success', () => F.dbs.push(q.result)); return q }
  const begin = IDBDatabase.prototype.transaction; IDBDatabase.prototype.transaction = function (s, m, o) { const tx = begin.call(this, s, m, o); if (m === 'readwrite' && F.next) { tx.fault = F.next.replace('stays ', ''); F.hit++; if (!(F.next.startsWith('stays ') && F.hit < 3)) F.next = null } return tx }
  const put = IDBObjectStore.prototype.put; IDBObjectStore.prototype.put = function (...a) { const f = this.transaction.fault; if (f === 'full now' && a[1] === 'image') throw new DOMException('full', 'QuotaExceededError'); const q = put.apply(this, a); if (f === 'full later' && a[1] === 'image') q.addEventListener('success', () => { try { this.transaction.abort() } catch {} }); return q }
  const done = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete'); Object.defineProperty(IDBTransaction.prototype, 'oncomplete', { configurable: true, get: done.get, set(f) { const tx = this; done.set.call(this, f && function (e) { if (tx.fault === 'silent') return; if (tx.fault === 'cut after landing') { tx.db.close(); tx.db.dispatchEvent(new Event('close')); return } return f.call(this, e) }) } })
  const ok = Object.getOwnPropertyDescriptor(IDBRequest.prototype, 'onsuccess'); Object.defineProperty(IDBRequest.prototype, 'onsuccess', { configurable: true, get: ok.get, set(f) { const q = this; ok.set.call(this, f && function (e) { if (q.transaction?.fault === 'silent lookup') { const store = q.source, hold = () => { try { store.get('none').addEventListener('success', hold) } catch {} }; hold(); return } return f.call(this, e) }) } }) }`
let dir = mkdtempSync(join(tmpdir(), 'trouble-')), mounted = false
if (trouble === 'disk') { execFileSync('mount', ['-t', 'tmpfs', '-o', 'size=400m', 'tmpfs', dir]); mounted = true }
let b
try {
  b = await launch(engine, { profileDir: join(dir, 'p'), width: 900, initScript: page + pilot + faults + clock(1782057600, -14400) })
  await b.goto(site.url + '/app/'); await b.eval(() => U.tap('Start Day 1').then(() => U.until(U.board)))
  if (trouble === 'tabs' || trouble === 'realtabs') {
    // Each tab pours a known number of times and keeps one task of its own. Nothing may be lost, doubled or overwritten.
    const D = ['Attest diet kept today', 'Un-mark diet for today'], J = ['Attest no junk or alcohol today', 'Un-mark no junk or alcohol for today']
    let run, look
    if (trouble === 'realtabs') { const other = await b.raw.context.newPage(); await other.goto(site.url + '/app/'); run = (n, s) => Promise.all([b.raw.page.evaluate(`life(${n}, 32, ${JSON.stringify(D)}, ${s})`), other.evaluate(`life(${n}, 7, ${JSON.stringify(J)}, ${s + 1})`)]); look = async () => [await b.raw.page.evaluate('U.board()'), await other.evaluate('U.board()')] }
    else { await b.goto(site.url + '/__two'); await b.waitFor(() => ['a', 'b'].every((i) => { const w = document.getElementById(i).contentWindow; return w.location.pathname === '/app/' && w.document.readyState === 'complete' }), { timeout: 20000 })
      await b.eval(async () => { for (const i of ['a', 'b']) { const w = document.getElementById(i).contentWindow; if (!w.life) await new Promise((r, no) => { const s = w.document.createElement('script'); s.src = '/__user.js'; s.onload = r; s.onerror = no; w.document.head.append(s) }); await w.U.until(w.U.board, 20000); w.document.dispatchEvent(new w.Event('visibilitychange')) } })
      run = (n, s) => b.eval((n, s, D, J) => Promise.all([document.getElementById('a').contentWindow.life(n, 32, D, s), document.getElementById('b').contentWindow.life(n, 7, J, s + 1)]), n, s, D, J)
      look = () => b.eval(() => ['a', 'b'].map((i) => document.getElementById(i).contentWindow.U.board())) }
    const evals = trouble === 'tabs' ? () => b.eval(() => document.getElementById('a').contentWindow.U.stored()) : () => b.eval(() => U.stored())
    const pours = (events, ml) => events.filter((e) => e.kind === 'water_add' && Math.abs(JSON.parse(e.payload).ml - ml) <= 1).length
    let was = inspect((await evals()).image).events
    for (; count.rounds < rounds && Date.now() - started < 500_000; count.rounds++) {
      const n = 12, r = await run(n, Math.floor(rnd() * 100)); await sleep(700)
      const now = inspect((await evals()).image), got = [946, 207].map((ml) => pours(now.events, ml) - pours(was, ml)); count.acked += got[0] + got[1]
      const kept = (kind) => { const gone = new Set(now.events.filter((e) => e.kind === 'revoked').map((e) => JSON.parse(e.payload).event_uuid)); return now.events.some((e) => e.kind === kind && !gone.has(e.uuid)) }
      if (now.ok !== 'ok') fail('damaged', { ok: now.ok }); if (got[0] !== n || got[1] !== n) fail('two tabs lost or doubled pours', { poured: n, stored: got, r })
      if (was.some((e, i) => now.events[i]?.uuid !== e.uuid)) fail('an earlier event is gone'); if (kept('diet_ok') !== r[0].on || kept('no_junk_ok') !== r[1].on) fail('a task is not as its tab left it', { r }); was = now.events
      const [x, y] = await look(); if (JSON.stringify(x) !== JSON.stringify(y)) fail('the tabs show different days', { x, y })
      if (bad.length > 4) break
    }
  } else {
    const F = { close: ['cut after landing', 'db.close'], silent: ['silent', 'silent lookup'], quota: ['full now', 'full later', 'stays full now', 'stays full later'] }[trouble]
    let board = await b.eval(() => U.board()), base = logs(await b.eval(() => U.stored()))
    for (; count.rounds < rounds && Date.now() - started < 500_000; count.rounds++) {
      let shown = board, intent = null, acklogs = 0, refusals = 0, stuck = null, n = 0; const steps = trouble === 'silent' ? 3 : 4 + Math.floor(rnd() * 8), at = 1 + Math.floor(rnd() * (steps - 1)), ms = rnd() < 0.6 ? rnd() * 15 : rnd() * 80, fault = F?.[Math.floor(rnd() * F.length)]
      let full = false; const ballast = join(dir, 'ballast'); const fill = () => { const { bavail, bsize } = statfsSync(dir); try { writeFileSync(ballast, Buffer.alloc(Math.max(0, bavail * bsize - Math.floor(rnd() * 200) * 1024))) } catch {} full = true }
      const over = new Promise((done) => { hear = async (what, body) => {
        if (what === 'up') shown = body; else if (what === 'intent') { intent = body; if (++n === at && trouble === 'reload') setTimeout(done, ms); if (n === at && trouble === 'service') { const p = b.pids().find((p) => { try { return /storage\.mojom|WebKitNetworkProcess/.test(readFileSync(`/proc/${p}/cmdline`, 'latin1')) } catch { return false } }); if (p) { count.faults++; setTimeout(() => { try { process.kill(p, 'SIGKILL') } catch {} }, ms) } else fail('no storage process found', { all: b.pids().map((p) => { try { return readFileSync(`/proc/${p}/cmdline`, 'latin1').split('\0').filter((a) => /^--(type|utility-sub)|Process/.test(a)).join(' ') } catch { return '' } }) }) } }
        else if (what === 'shown' || what === 'refused') { if (what === 'shown') { shown = body.state; if (body.kind === 'log') acklogs++; count.acked++ } else { refusals++; count.refused++; if (!same(body.state, body.from)) fail('refused, but the screen changed', body); if (!['quota', 'disk'].includes(trouble)) fail('refused a save it could have made', { text: body.text, what: body.what, fault }); if (full) { unlinkSync(ballast); full = false } }
          intent = null; if (n >= steps && trouble !== 'reload') done(); if (n >= at && trouble === 'disk' && !full && refusals === 0) { count.faults++; fill() }
        } else if (what === 'stuck') { stuck = body; done() } }
        setTimeout(done, 170_000) })
      await b.eval((s, fault, at) => { window.pilotStop = false; void pilot(s).catch((e) => fetch('/__seen?stuck&', { method: 'POST', body: JSON.stringify({ pilot: String(e) }) })); if (fault) { let seen = 0; const f = window.fetch; window.fetch = (u, o) => { if (String(u).includes('?intent') && ++seen === at) { if (fault === 'db.close') { F.hit++; const d = F.dbs.at(-1); setTimeout(() => d.close(), Math.random() * 10) } else F.next = fault } return f(u, o) }; window.unfetch = () => (window.fetch = f) } }, Math.floor(rnd() * 1e9), fault ?? null, at)
      await over; if (stuck) { fail('the interface got stuck', { fault, stuck }); break }
      if (trouble !== 'reload') { const stopped = new Promise((r) => (hear = (w, body) => { if (w === 'stopped') r(); if (w === 'shown') { shown = body.state; if (body.kind === 'log') acklogs++; count.acked++ } })); await b.eval(() => { window.pilotStop = true; window.unfetch?.(); }); await Promise.race([stopped, sleep(20000)]); if (full) unlinkSync(ballast); count.faults += fault ? await b.eval(() => { const h = F.hit; F.hit = 0; return h }) : 0; intent = null }
      if (trouble !== 'reload') hear = () => {}
      const live = trouble === 'reload' ? null : await b.eval(() => U.until(() => { if (/^Day \d+ done/.test(U.dialog() ?? '')) U.top().click(); return !U.dialog() && U.board() }))
      if (live && !same(live, shown)) fail('the screen is not what was last shown', { live, shown })
      await b.goto(site.url + '/app/'); await sleep(trouble === 'reload' ? 60 : 0); hear = () => {}; board = await b.eval(() => U.until(U.board, 25000)); const disk = await b.eval(() => U.stored()), after = logs(disk), extra = after - base - acklogs, sound = inspect(disk.image).ok
      if (sound !== 'ok') fail('stored image is damaged', { sound })
      if (!same(board, shown) && !(intent && (intent.to ? same(board, intent.to) : true))) fail('after reopening the day is not what was shown', { board, shown, intent, fault })
      if (extra !== 0 && !(extra === 1 && intent?.kind === 'log')) fail('stored logs do not match the acknowledged ones', { extra, acklogs, intent, fault, refusals })
      if (intent) { if (extra === 1) count.inflight.landed++; else count.inflight.lost++ }
      const events = inspect(disk.image).events, gone = new Set(events.filter((e) => e.kind === 'revoked').map((e) => JSON.parse(e.payload).event_uuid)), refs = events.filter((e) => e.kind === 'photo_done' && !gone.has(e.uuid)).map((e) => JSON.parse(e.payload).photo_ref).filter(Boolean).sort()
      if (JSON.stringify(refs) !== JSON.stringify(disk.photos.map((p) => p[0]).sort())) fail('pictures and logs do not match', { refs, have: disk.photos })
      base = after; if (bad.length > 4) break
    }
  }
} catch (e) { fail('harness or page error', { error: e.message.slice(0, 900), logs: b?.logs.slice(-6) }) }
await b?.kill(); if (mounted) execFileSync('umount', ['-l', dir]); rmSync(dir, { recursive: true, force: true })
const line = JSON.stringify({ part: 'trouble', engine, trouble, seed, ...count, failures: bad.length, secs: Math.round((Date.now() - started) / 1000) })
console.log('RESULT ' + line); appendFileSync(H + '/results.jsonl', line + '\n'); process.exit(bad.length ? 1 : 0)
