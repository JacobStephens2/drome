// Runs in the page: a hurried user on the Today screen. Says what it is about to do, then what it saw.
// Every message is answered before the next step, so the harness always knows the last thing shown.
window.pilot = async (seed, name = '') => {
  let s = seed >>> 0; const rnd = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const tell = (what, body) => fetch(`/__seen?${what}&${name}`, { method: 'POST', body: JSON.stringify(body) })
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const clear = async () => { for (let i = 0; i < 100 && U.dialog(); i++) { const b = ['Done', 'OK', 'Cancel', 'ONWARD', 'Log anyway'].map((n) => U.find(n)).find(Boolean); (b ?? U.top()).click(); await wait(20) } }
  await U.until(U.board, 20000); await tell('up', U.board())
  while (!window.pilotStop) {
    await clear()
    const from = await U.until(U.board)
    const choices = [['water', 5], ['outdoor', 1], ['second', 1], ['diet', 1], ['junk', 1], ['pages', 1], ['photo', 1], ['picture', 1.5]]
    let r = rnd() * choices.reduce((a, c) => a + c[1], 0); let what = choices.find((c) => (r -= c[1]) < 0)[0]
    let to = { ...from }, go, kind = 'log', test = null
    if (what === 'water') {
      await U.tap(/^Water(,| done,)/); const b = await U.until(() => { if (/^Day \d+ done/.test(U.dialog() ?? '')) U.top().click(); else if (!U.dialog()) U.find(/^Water(,| done,)/, document)?.click(); return U.all(/^Log .+ ounces$/)[0] }); const undo = U.find('Undo last')
      if (undo && rnd() < 0.3) { what = 'undo water'; kind = 'undo'; to = null; go = () => undo.click(); test = () => !U.find('Undo last') }
      else { to.oz += +/(\d+) ounces$/.exec(U.text(b))[1]; go = () => b.click() }
    } else if (what === 'pages') { const on = from.pages >= 10; kind = on ? 'undo' : 'log'; to.pages += on ? -10 : 10; go = () => U.find(on ? 'Undo last reading entry' : 'Mark 10 pages read', document).click()
    } else if (what === 'picture') { if (from.photo) continue; to.photo = true; await U.tap('Photo, open camera and attachment'); await U.until(() => U.top().querySelector('input[type=file]')); const pic = (rnd() * 1e6) | 0; go = () => U.attach(pic)
    } else {
      const [on, off] = { outdoor: ['Log a 45 minute outdoor workout', 'Undo outdoor workout'], second: ['Log a 45 minute second workout', 'Undo indoor/outdoor workout'], diet: ['Attest diet kept today', 'Un-mark diet for today'], junk: ['Attest no junk or alcohol today', 'Un-mark no junk or alcohol for today'], photo: ['Mark photo done', 'Un-mark photo for today'] }[what]
      const b = U.find(from[what] ? off : on, document); if (!b || b.disabled) continue
      if (!from[what] && /45 min$/.test(b.textContent) && !/tap to/.test(b.textContent)) continue // Already holds a workout: a third would make an undo invisible.
      kind = from[what] ? 'undo' : 'log'; to[what] = !from[what]; go = () => b.click()
      // Two workouts share two places (an indoor one alone fills neither), so any change counts for them.
      if (what === 'outdoor' || what === 'second') { to = null; test = () => JSON.stringify(U.board()) !== JSON.stringify(from) }
    }
    test ??= () => { const at = U.board(); return at && Object.keys(to).every((k) => (k === 'oz' ? Math.abs(at.oz - to.oz) <= 1 : at[k] === to[k])) }
    let covered = false, answered = false; await tell('intent', { from, to, what, kind }); go()
    const got = await U.until(() => { const d = U.dialog(); if (/^Over .* in an hour$/.test(d ?? '')) U.find('Log anyway').click(); if (/^Un-mark and delete/.test(d ?? '')) { answered = true; U.find('Delete the picture').click() } if (what === 'photo' && kind === 'undo' && !answered && /^Day \d+ done/.test(d ?? '')) { U.top().click(); covered = true } else if (covered && !d && !test()) { covered = false; go() } // The day's moment came up over the question: put it away and ask again, as a person would.
      if (/didn.t save|^Check before you log it again/.test(d ?? '')) return 'refused'; return test() && 'ok' }, 40000).catch((e) => ({ stuck: e.message }))
    if (got.stuck) return tell('stuck', { from, to, what, kind, error: got.stuck, state: U.board() })
    await tell(got === 'ok' ? 'shown' : 'refused', { state: U.board(), text: got === 'ok' ? '' : U.top().textContent, from, what, kind })
  }
  await clear(); await tell('stopped', U.board())
}
// The other life: start, log a little, start over, again and again. Kills land in first saves and in full resets.
window.pilotStart = async (seed) => {
  const tell = (what, body) => fetch(`/__seen?${what}&`, { method: 'POST', body: JSON.stringify(body) })
  const at = () => U.board() ?? (U.find('Start Day 1') ? 'intro' : null)
  await tell('up', await U.until(at, 20000))
  const step = async (what, from, to, go) => { await tell('intent', { from, to, what, kind: 'step' }); await go(); const same = () => { const s = at(); return to === 'intro' ? s === 'intro' : s && s !== 'intro' && s.diet === to.diet && s.pages === to.pages }; const got = await U.until(() => same() && 'ok', 40000).catch((e) => ({ stuck: e.message })); await tell(got.stuck ? 'stuck' : 'shown', { state: at(), kind: 'step', what, error: got.stuck }); if (got.stuck) throw new Error(got.stuck) }
  const empty = { diet: false, pages: 0 }
  for (;;) {
    let s = await U.until(at)
    if (s === 'intro') { await step('start', s, empty, () => U.tap('Start Day 1')); s = await U.until(U.board) }
    if (!s.diet) await step('diet', s, { ...s, diet: true }, () => U.tap('Attest diet kept today'))
    s = U.board(); if (s.pages < 10) await step('pages', s, { ...s, pages: 10 }, () => U.tap('Mark 10 pages read'))
    s = U.board()
    await U.tap('Settings'); await U.tap('Reset Drome'); await U.tap('Delete everything'); await U.until(() => U.dialog() === 'Last check')
    await step('reset', s, 'intro', () => U.tap('Delete everything'))
  }
}
// One of two tabs: pours its own size a known number of times and keeps one task of its own.
window.life = async (n, own, [on, off], seed) => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms)); await U.until(U.board, 20000); let flips = 0
  const poured = () => U.all(new RegExp(`^Remove ${own} ounces`), document).length
  const answer = () => { if (/didn.t save|^Check before you log it again/.test(U.dialog() ?? '')) throw new Error('refused: ' + U.top().textContent); (U.find('Log anyway') ?? U.find('ONWARD'))?.click(); if (/^Day \d+ done/.test(U.dialog() ?? '')) U.top().click() }
  const until = async (test) => { const end = Date.now() + 30000; while (!test()) { if (Date.now() > end) throw new Error('never: ' + test + ' dialog ' + U.dialog()); answer(); await wait(4) } }
  for (let left = n; left > 0; left--) {
    if ((left * 7 + seed) % 3 === 0) { await until(() => { if (U.dialog() === 'Water') U.find('Done').click(); return !U.dialog() }); const was = !!U.find(off); (was ? U.find(off) : U.find(on)).click(); await until(() => !!U.find(off, document) !== was); flips++ }
    await until(() => { if (!U.dialog()) U.find(/^Water(,| done,)/).click(); return U.dialog() === 'Water' && U.find('Done') })
    await wait(40); const had = poured()
    if (own === 32) U.find(/^Log .+, 32 ounces$/).click()
    else { U.find('Custom').click(); await until(() => U.top().querySelector('input')); U.setField(U.top().querySelector('input'), String(own)); await until(() => U.find(`Log ${own} oz`) && !U.find(`Log ${own} oz`).disabled); U.find(`Log ${own} oz`).click() }
    await until(() => U.dialog() === 'Water' && poured() > had)
  }
  await until(() => { if (U.dialog() === 'Water') U.find('Done').click(); return !U.dialog() })
  return { flips, on: !!U.find(off) }
}
