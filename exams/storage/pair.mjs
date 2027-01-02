// pair.mjs <webkit|firefox> <frames|tabs> <loads>: two pages of Drome opened at the same moment, again and again.
// A stall is a storage transaction that has not ended three seconds after both pages were opened.
import { mkdtempSync } from 'node:fs'; import { launch, serve, page, sleep, clock, H } from './lib.mjs'; import { tmpdir } from 'node:os'; import { join } from 'node:path'
const [engine, how, loadsText] = process.argv.slice(2), loads = +loadsText
const trace = `{ window.LOG = []; window.LOOK = () => ({ ok: !!window.U?.board?.() && T.started > 3 && T.started === T.ended, log: LOG }); window.T = { started: 0, ended: 0 }; const say = (m) => LOG.push(Math.round(performance.timeOrigin + performance.now()) % 1e6 + ' ' + m); let n = 0; const t = IDBDatabase.prototype.transaction
 IDBDatabase.prototype.transaction = function (s, m, o) { const id = ++n; const tx = t.call(this, s, m, o); T.started++; say('tx' + id + ' ' + [s].flat() + ' ' + (m ?? 'readonly') + ' ' + (o?.durability ?? '')); for (const e of ['complete', 'abort']) tx.addEventListener(e, () => { T.ended++; say('tx' + id + ' ' + e) }); return tx } }`
const site = await serve({ root: process.env.SITE ?? H + '/shipped', intercept(q, r) { if (q.url === '/__two') return r.writeHead(200, { 'content-type': 'text/html' }).end('<title>two</title><iframe id=a src=/app/ style="width:390px;height:800px"></iframe><iframe id=b src=/app/ style="width:390px;height:800px"></iframe>'), true; return false }, api: (q, r) => r.writeHead(503).end() })
const b = await launch(engine, { profileDir: mkdtempSync(join(tmpdir(), 'pair-')), width: 900, initScript: page + clock(1782057600, -14400) + trace })
await b.goto(site.url + '/app/'); await b.eval(() => U.tap('Start Day 1').then(() => U.until(U.board))); await sleep(500)
const { call, session } = b.raw, at = (h) => call('POST', session + '/window', { handle: h }); let tabs, hung = 0, n = 0, example
if (how === 'tabs') tabs = [await call('GET', session + '/window'), (await call('POST', session + '/window/new', { type: 'window' })).handle]
const look = () => LOOK()
for (; n < loads; n++) {
  let seen; if (how === 'frames') await b.goto(site.url + '/__two')
  else { const when = Date.now() + 400; for (const h of tabs) { await at(h); await call('POST', session + '/execute/sync', { script: `setTimeout(() => location.href = '${site.url}/app/?${n}', ${when} - Date.now())`, args: [] }) } await sleep(500) }
  for (let k = 0; k < 15; k++) { await sleep(200)
    if (how === 'frames') seen = await b.eval(() => ['a', 'b'].map((i) => document.getElementById(i).contentWindow.LOOK())).catch((e) => [{ log: [String(e)] }]); else { seen = []; for (const h of tabs) { await at(h); seen.push(await b.eval(look).catch((e) => ({ log: [String(e)] }))) } }
    if (seen.every((s) => s.ok)) break }
  if (!seen.every((s) => s.ok)) { hung++; example ??= seen }
}
console.log('RESULT', JSON.stringify({ engine, how, loads: n, hung })); if (example) for (const s of example) console.log(s.ok, '\n  ' + s.log.join('\n  ')); await b.kill(); process.exit(0)
