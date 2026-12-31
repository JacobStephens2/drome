// kill.mjs <chromium|firefox|webkit> <seed> <kills> [log|start]: SIGKILLs the whole browser under a busy user, again and again.
import { mkdtempSync, rmSync, appendFileSync, readFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'
import { H, launch, serve, page, pilot, sleep, random, clock, inspect } from './lib.mjs'
// STORAGE=1 (WebKit): only the browser's storage process is killed; the page goes on for a moment, and what it then claims must be true.
const [engine, seedText, killsText, mode = 'log'] = process.argv.slice(2), onlyStorage = !!process.env.STORAGE, seed = +seedText, kills = +killsText, rnd = random(seed * 7919 + engine.length)
let hear = () => {}
const site = await serve({ root: process.env.SITE ?? H + '/shipped', intercept(req, res) { if (!req.url.startsWith('/__seen')) return false; let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => { hear(req.url.split('?')[1].split('&')[0], JSON.parse(b)); res.writeHead(200).end('ok') }); return true }, api: (q, r) => r.writeHead(503).end() })
const count = { kills: 0, inflight: { landed: 0, lost: 0 }, idle: 0, boot: 0, acked: 0, refused: 0 }, bad = []; let T = 1782057600, tz = -14400, dir, last, stored
const fail = (what, more) => { bad.push(what); console.log('FAIL', JSON.stringify({ engine, seed, mode, cycle: count.kills, what, ...more }).slice(0, 1800)) }
const same = (a, b) => (a === 'intro' || b === 'intro' ? a === b : a && Object.keys(b).every((k) => (k === 'oz' ? Math.abs(a.oz - b.oz) <= 1 : a[k] === b[k])))
const logged = (events) => events.filter((e) => e.kind !== 'revoked')
const started = Date.now()
while (count.kills < kills && Date.now() - started < 540_000) {
  if (!dir || (mode === 'log' && count.kills % 40 === 39)) { if (dir) rmSync(dir, { recursive: true, force: true }); dir = mkdtempSync(join(tmpdir(), 'kill-')); last = null; stored = null }
  let b, victims = [], dead = false, shown = null, intent = null, acks = 0, acklogs = 0, up = null, stuck = null, plan = null
  const strike = () => { if (dead) return; if (onlyStorage) { for (const p of victims) if (/WebKitNetworkProcess/.test(readFileSync(`/proc/${p}/cmdline`, 'latin1'))) process.kill(p, 'SIGKILL'); return } dead = true; for (const p of victims) try { process.kill(p, 'SIGKILL') } catch {} }
  try { b = await launch(engine, { profileDir: dir, initScript: page + pilot + clock(T, tz) }) } catch (e) { fail('browser did not start', { error: e.message.slice(0, 300) }); break }
  try {
    await b.goto(site.url + '/app/')
    // 1. What does it show, and what is stored, after the kill before this one?
    const now = await b.eval(() => U.until(() => U.board() ?? (U.find('Start Day 1') && !localStorage.getItem('drome.started') ? 'intro' : U.find('Start Day 1') ? 'intro-flash' : /couldn’t open its data store|didn’t finish loading/.test(document.body.innerText) ? 'broken: ' + document.body.innerText : null), 25000).then(async (v) => { if (typeof v === 'string' && v.startsWith('intro')) { await new Promise((r) => setTimeout(r, 1200)); return U.board() ?? (U.find('Start Day 1') ? 'intro' : 'nothing') } return v }))
    const disk = await b.eval(() => U.stored()), sound = inspect(disk?.image)
    if (sound.ok !== 'ok') fail('stored image is damaged', { sound: sound.ok })
    if (last) {
      const okShown = same(now, last.shown), okIntent = last.intent && (last.intent.to ? same(now, last.intent.to) : JSON.stringify(now) !== JSON.stringify(last.intent.from))
      if (!okShown && !okIntent) fail('a log the interface showed is missing, or something else changed', { shown: last.shown, intent: last.intent, now, plan: last.plan })
      if (mode === 'log') {
        const extra = logged(sound.events).length - last.logs - last.acklogs
        if (extra !== 0 && !(extra === 1 && last.intent?.kind === 'log')) fail('stored logs do not match the acknowledged ones', { extra, had: last.logs, acknowledged: last.acklogs, intent: last.intent, plan: last.plan })
        if (last.uuids.some((u, i) => sound.events[i]?.uuid !== u)) fail('an earlier stored event is gone or moved')
        if (last.intent) count.inflight[(last.intent.kind === 'log' ? extra === 1 : okIntent) ? 'landed' : 'lost']++; else count.idle++
      } else if (last.intent) count.inflight[okIntent ? 'landed' : 'lost']++; else count.idle++
      const gone = new Set(sound.events.filter((e) => e.kind === 'revoked').map((e) => JSON.parse(e.payload).event_uuid)), refs = sound.events.filter((e) => e.kind === 'photo_done' && !gone.has(e.uuid)).map((e) => JSON.parse(e.payload).photo_ref).filter(Boolean).sort(), have = (disk?.photos ?? []).map((p) => p[0]).sort()
      if (JSON.stringify(refs) !== JSON.stringify(have) || disk?.photos.some((p) => p[1] < 1000)) fail('pictures and logs do not match', { refs, have, sizes: disk?.photos })
    }
    // 2. Some time passes, then the user goes on.
    if (mode === 'log' && rnd() < 0.35) { T += Math.floor(3600 * (1 + rnd() * 20)); await b.eval((t) => { window.__T[0] = t; document.dispatchEvent(new Event('visibilitychange')) }, T) }
    if (mode === 'log' && now === 'intro') { await b.eval(() => U.tap('Start Day 1').then(() => U.until(U.board))) }
    const base = mode === 'log' ? inspect((await b.eval(() => U.stored())).image) : sound
    victims = b.pids()
    plan = { how: ['write', 'write', 'write', 'shown', 'shown', 'any'][Math.floor(rnd() * 6)], after: 1 + Math.floor(rnd() * 12), ms: 0 }
    plan.ms = plan.how === 'write' ? (rnd() < 0.5 ? rnd() * 12 : rnd() * 90) : plan.how === 'any' ? rnd() * 1500 : 0
    let n = 0
    const over = new Promise((done) => {
      hear = (what, body) => {
        if (dead) return
        if (what === 'up') { up = body; shown = body } else if (what === 'intent') intent = body
        else if (what === 'shown') { shown = body.state; intent = null; acks++; if (body.kind === 'log') acklogs++ } else if (what === 'refused') { count.refused++; intent = null; if (!same(body.state, body.from)) fail('refused, but the screen changed', body); if (!onlyStorage) fail('refused a save', body) } else if (what === 'stuck') { stuck = body; done() }
        if (plan.how === 'write' && what === 'intent' && ++n === plan.after) { const t = process.hrtime.bigint() + BigInt(Math.round(plan.ms * 1e6)); const spin = () => (process.hrtime.bigint() >= t ? (strike(), done()) : setImmediate(spin)); spin() }
        if (plan.how === 'shown' && what === 'shown' && ++n === plan.after) { strike(); done() }
        if (plan.how === 'any' && what === 'up') setTimeout(() => { strike(); done() }, plan.ms)
      }
      setTimeout(done, 60_000)
    })
    void b.eval((s, m) => { void (m === 'start' ? pilotStart(s) : pilot(s)).catch((e) => fetch('/__seen?stuck', { method: 'POST', body: JSON.stringify({ error: String(e), state: U.board() }) })) }, Math.floor(rnd() * 1e9), mode).catch(() => {})
    await over
    if (stuck) fail('the interface got stuck', stuck); else if (!dead && !onlyStorage) fail('no kill within a minute', { plan, shown, intent })
    if (onlyStorage) { await sleep(400); dead = true }
    count.acked += acks
    last = { shown: shown ?? now, intent, logs: logged(base.events).length, acklogs, uuids: base.events.map((e) => e.uuid), plan }
    // 3. Now and then the next start is killed too, while the app is loading.
    if (!onlyStorage) strike(); await b.kill(); count.kills++
    if (rnd() < 0.12) { const c = await launch(engine, { profileDir: dir, initScript: page + pilot + clock(T, tz) }); const pids = c.pids(); const going = c.goto(site.url + '/app/').catch(() => {}); await sleep(rnd() * 700); for (const p of pids) try { process.kill(p, 'SIGKILL') } catch {}; await c.kill(); await going; count.boot++ }
  } catch (e) { fail('harness or page error', { error: e.message.slice(0, 700), logs: b.logs.slice(-6) }); last = null; await b.kill(); rmSync(dir, { recursive: true, force: true }); dir = null; count.kills++ }
  if (bad.length > 5) break
}
if (dir) rmSync(dir, { recursive: true, force: true })
const line = JSON.stringify({ part: onlyStorage ? 'kill storage process' : 'kill', engine, seed, mode, ...count, failures: bad.length, secs: Math.round((Date.now() - started) / 1000) })
console.log('RESULT ' + line); appendFileSync(H + '/results.jsonl', line + '\n'); process.exit(bad.length ? 1 : 0)
