// The storage connection is gone (a phone woke up); then one tap on the photo row of the board.
import { H, launch, serve, page, clock, sleep } from './lib.mjs'
const site = await serve({ root: process.env.SITE, api: (q, r) => r.writeHead(503).end() })
for (const e of ['chromium', 'firefox', 'webkit']) for (const cut of [false, true]) {
  const b = await launch(e, { initScript: page + clock(1782057600, -14400) + `;window.dbs = []; { const o = IDBFactory.prototype.open; IDBFactory.prototype.open = function (...a) { const q = o.apply(this, a); q.addEventListener('success', () => dbs.push(q.result)); return q } }` })
  await b.goto(site.url + '/app/'); await b.eval(async () => { await U.tap('Start Day 1'); await U.until(U.board); await U.tap('Photo, open camera and attachment'); await U.until(() => U.top().querySelector('input[type=file]')); await U.attach(3); await U.until(() => U.board().photo); await U.tap('Done'); await U.until(() => !U.dialog()) })
  const had = (await b.eval(() => U.stored())).photos.length; if (cut) await b.eval(() => { for (const d of dbs) d.close() })
  await b.eval(() => U.tap('Un-mark photo for today')); await sleep(1500)
  console.log(e, cut ? 'connection cut' : 'normal', { picturesBefore: had, asked: await b.eval(() => U.dialog()), picturesAfter: (await b.eval(() => U.stored())).photos.length, photoStillMarked: await b.eval(() => U.board().photo) }); await b.kill() }
process.exit()
