// guest.mjs <engine> <seed> <rounds>: signed in as a guest, with a real server, while the storage connection is cut, reads fail and the browser is killed.
// The account must never change, no second guest account may appear, and no log may go missing here or on the server.
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs'; import { spawn } from 'node:child_process'; import { tmpdir } from 'node:os'; import { join } from 'node:path'; import { createServer } from 'node:net'; import { DatabaseSync } from 'node:sqlite'
import { H, launch, serve, page, sleep, random, clock, inspect } from './lib.mjs'
const [engine, seedText, roundsText] = process.argv.slice(2), seed = +seedText, rounds = +roundsText, rnd = random(seed * 6151 + engine.length), started = Date.now(), bad = [], count = { rounds: 0, cuts: 0, failedReads: 0, kills: 0, reloads: 0, pours: 0, offline: 0 }
const dir = mkdtempSync(join(tmpdir(), 'guest-')), port = await new Promise((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)) }) })
const { RESEND_API_KEY: _a, STRIPE_SECRET_KEY: _b, ...env } = process.env, server = spawn(H + '/../../core/target/release/drome-server', { env: { ...env, DROME_DB: dir + '/server.db', DROME_BIND: `127.0.0.1:${port}`, DROME_DEV_AUTH: '1', DROME_INSECURE_COOKIES: '1', DROME_SIGNUP_NOTIFY_TO: '' }, stdio: 'ignore' })
for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)); i++) await sleep(100)
const site = await serve({ root: (process.env.SITE ?? H + '/shipped'), api: `http://127.0.0.1:${port}` }), fail = (what, more) => { bad.push(what); console.log('FAIL', JSON.stringify({ engine, seed, round: count.rounds, what, ...more }).slice(0, 1500)) }
const db = () => { const d = new DatabaseSync(dir + '/server.db', { readOnly: true }); try { return { accounts: d.prepare('SELECT id FROM account ORDER BY id').all().map((r) => r.id), pours: d.prepare("SELECT count(*) n FROM event WHERE kind = 'water_add'").get().n } } finally { d.close() } }
const faults = `window.F = { dbs: [], failReads: 0, failed: 0 }; try { F.failReads = +(localStorage.getItem('failReads') ?? 0); localStorage.removeItem('failReads') } catch {}
{ const open = IDBFactory.prototype.open; IDBFactory.prototype.open = function (...a) { const q = open.apply(this, a); q.addEventListener('success', () => F.dbs.push(q.result)); return q }
  const begin = IDBDatabase.prototype.transaction; IDBDatabase.prototype.transaction = function (s, m, o) { if ((m ?? 'readonly') === 'readonly' && F.failReads > 0 && !F.mine) { F.failReads--; F.failed++; throw new DOMException('Internal error reading from storage', 'UnknownError') } return begin.call(this, s, m, o) } }
window.lose = () => { const gone = (name, text) => () => { throw new DOMException(text, name) }; window.stale = true; IDBFactory.prototype.open = gone('UnknownError', 'Connection to Indexed Database server lost. Refresh the page to try again'); IDBDatabase.prototype.transaction = gone('InvalidStateError', 'The database connection is closing.') }
window.setting = async (key) => { F.mine = true; try { const d = await new Promise((r, n) => { const q = indexedDB.open('drome'); q.onsuccess = () => r(q.result); q.onerror = () => n(q.error) }); F.dbs.splice(F.dbs.indexOf(d), 1); return await new Promise((r) => { const q = d.transaction('kv').objectStore('kv').get(key); q.onsuccess = () => { d.close(); r(q.result ?? null) } }) } finally { F.mine = false } }`
const start = async (path = '/app/') => { const b = await launch(engine, { profileDir: dir + '/p', initScript: page + ';' + faults + ';' + clock(1782057600 + count.rounds * 60, -14400) }); await b.goto(site.url + path); return b }
let b
try {
  b = await start(); await b.eval(async () => { await U.tap('Start Day 1'); await U.until(U.board); await U.tap('Settings'); await U.tap(/^Sign in to sync/); await U.tap('Keep my days safe'); await U.until(() => [...document.querySelectorAll('dialog[open] h3')].some((h) => h.textContent === 'Backed up'), 20000); for (let i = 0; i < 50 && U.dialog(); i++) { U.find('Done').click(); await new Promise((r) => setTimeout(r, 40)) } await U.tap('Today'); await U.until(U.board) })
  const me = (await b.eval(() => setting('session'))).accountId, key = await b.eval(() => setting('guestKey')); let pours = 0
  for (; count.rounds < rounds && Date.now() - started < 500_000; count.rounds++) {
    const what = rnd(); let restarted = false
    if (what < 0.35) { count.cuts++; await b.eval(() => { for (const d of F.dbs) d.close() }) }
    else if (what < 0.6) { count.failedReads++; await b.eval((n) => { F.failReads = n }, 1 + Math.floor(rnd() * 6)) }
    else if (what < 0.75) { count.reloads++; await b.eval((n) => localStorage.setItem('failReads', String(n)), Math.floor(rnd() * 7)); await b.goto(site.url + '/app/'); restarted = true }
    else if (what < 0.9) { count.kills++; if (rnd() < 0.5) void b.eval(() => { U.find(/^Water(,| done,)/).click() }).catch(() => {}); await b.kill(); b = await start(); restarted = true }
    else if (what < 0.95) { count.offline++; await b.offline(true); await sleep(200) }
    else { // The app must come back by itself, with a fresh page.
      count.lost = (count.lost ?? 0) + 1; await b.goto(site.url + '/app/'); await b.eval(() => U.until(U.board)) // By hand first: it does not reload twice in ten seconds.
      await b.eval(() => { lose(); setTimeout(() => document.dispatchEvent(new Event('visibilitychange'))) }); let up; for (const end = Date.now() + 20_000; !up && Date.now() < end; await sleep(50)) up = await b.eval(() => !window.stale && document.readyState === 'complete' && !!U.board()).catch(() => false); if (!up) { fail('storage was gone, and the app did not come back by itself'); break }; restarted = true }
    if (restarted) count.triedAgain = (count.triedAgain ?? 0) + await b.eval(async () => { let n = 0; await U.until(() => { const t = /finish loading/.test(document.body.innerText) && U.find('Try again'); if (t) { n++; t.click() } return U.board() }, 40000); return n })
    // Everything that looks at the session: coming back to the app, going online, opening the account sheet, a log and its sync.
    await b.eval(async (k) => { if (k & 1) document.dispatchEvent(new Event('visibilitychange')); if (k & 2) dispatchEvent(new Event('online')); if (k & 4) { await U.tap('Settings'); await U.tap(/^(Account & sync|Sign in to sync)/); await new Promise((r) => setTimeout(r, 150)); if (U.find('Keep my days safe')) throw new Error('the app offers a new account to someone who has one'); U.find('Done').click(); await U.tap('Today'); await U.until(U.board) } }, Math.floor(rnd() * 8))
    for (let i = 1 + Math.floor(rnd() * 3); i--; ) { await b.eval(async () => { for (let i = 0; i < 100 && U.dialog(); i++) { (U.find('Log anyway') ?? U.find('Done') ?? U.find('OK') ?? U.top()).click(); await new Promise((r) => setTimeout(r, 25)) } await U.tap(/^Water(,| done,)/); const b = await U.until(() => U.all(/^Log .+ ounces$/)[0]); const was = U.all(/^Remove /).length; b.click(); await U.until(() => { if (/didn.t save/.test(U.dialog() ?? '')) throw 0; U.find('Log anyway')?.click(); return U.all(/^Remove /).length > was }, 40000); U.find('Done').click(); await U.until(() => !U.dialog()) }); pours++; count.pours++ }
    if (what >= 0.9 && what < 0.95) await b.offline(false)
    const session = await b.eval(() => setting('session')), nowKey = await b.eval(() => setting('guestKey')), here = inspect((await b.eval(() => { F.failReads = 0; return U.stored() })).image).events.filter((e) => e.kind === 'water_add').length
    if (session?.accountId !== me) fail('the account changed', { was: me, session }); if (nowKey !== key) fail('the guest key changed'); if (here !== pours) fail('pours here', { here, pours })
    const text = await b.eval(() => document.body.innerText); if (/signed out/i.test(text)) fail('it says signed out', { text: text.slice(0, 300) })
    let there; for (let i = 0; i < 60; i++) { there = db(); if (there.pours === pours) break; if (i % 20 === 19) await b.eval(() => dispatchEvent(new Event('online'))); await sleep(100) }
    if (there.pours !== pours) fail('pours on the server', { there, pours }); if (there.accounts.length !== 1) fail('a second account appeared', there)
    if (bad.length > 3) break
  }
} catch (e) { fail('harness or page error', { error: e.message.slice(0, 900), logs: b?.logs.slice(-6) }) }
await b?.kill(); server.kill(); rmSync(dir, { recursive: true, force: true })
const line = JSON.stringify({ part: 'guest', engine, seed, ...count, failures: bad.length, secs: Math.round((Date.now() - started) / 1000) }); console.log('RESULT ' + line); appendFileSync(H + '/results.jsonl', line + '\n'); process.exit(bad.length ? 1 : 0)
