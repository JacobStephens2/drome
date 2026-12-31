// Runs in the page. Finds things the way a person does: by their words and roles. Never by class names.
window.U = (() => {
  const seen = (e) => { if (!e.isConnected || e.closest('[inert],[hidden]')) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' }
  const text = (e) => (e.getAttribute('aria-label') ?? e.textContent).replace(/\s+/g, ' ').trim()
  const top = () => { const open = [...document.querySelectorAll('dialog[open]')]; return open[open.length - 1] ?? document }
  const fits = (want, s) => (want instanceof RegExp ? want.test(s) : s === want)
  const all = (want, root = top()) => [...root.querySelectorAll('button,[role=button],[role=tab],[role=menuitem],a[href]')].filter((e) => seen(e) && fits(want, text(e)))
  const find = (want, root) => all(want, root)[0] ?? null
  const label = (want) => find(want, document) && text(find(want, document))
  /** What the Today screen says about the day. */
  const board = () => {
    const d = document, h1 = [...d.querySelectorAll('h1')].find(seen)
    const water = label(/^Water(,| done,)/), reading = label(/^Reading(,| done,)/)
    if (!h1 || !water || !reading) return null
    const has = (s) => !!find(s, d)
    return { day: +/DAY (\d+)/i.exec(h1.textContent)?.[1], oz: +/(\d+) of/.exec(water)[1], goal: +/of (\d+)/.exec(water)[1], pages: +/(\d+)(?= of| pages)/.exec(reading)[1],
      outdoor: !has('Log a 45 minute outdoor workout'), second: !has('Log a 45 minute second workout'), diet: !has('Attest diet kept today'), junk: !has('Attest no junk or alcohol today'), photo: !has('Mark photo done'), rows: ['utdoor workout', 'econd workout|indoor/outdoor workout|Indoor/Outdoor workout'].map((w) => { const b = find(new RegExp('(' + w + ')( done)?$'), d); return b ? b.textContent.replace(/\s+/g, ' ').trim() : '?' }).join(' | ') }
  }
  const dialog = () => { const t = top(); return t === document ? null : (t.getAttribute('aria-label') ?? t.querySelector('h1,h2,h3')?.textContent ?? '?').trim() }
  /** Resolves the moment `test` holds: watches the page itself, so "shown" means shown. */
  const until = (test, ms = 15000) => new Promise((yes, no) => {
    let done = false, timer, poll
    const look = () => { if (done) return; let v; try { v = test() } catch { v = null } if (v) { done = true; clearTimeout(timer); clearInterval(poll); watch.disconnect(); yes(v) } }
    const watch = new MutationObserver(look)
    watch.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
    timer = setTimeout(() => { if (!done) { done = true; clearInterval(poll); watch.disconnect(); no(new Error('never shown: ' + String(test).slice(0, 200) + ' | dialog: ' + dialog() + ' | page: ' + (top().innerText ?? document.body.innerText).slice(0, 300))) } }, ms)
    poll = setInterval(look, 50); look()
  })
  const tap = async (want, ms = 8000) => { const e = await until(() => all(want).find((x) => !x.disabled), ms).catch((x) => { throw new Error('no button ' + want + ' | ' + x.message) }); e.click(); return e }
  /** Reads what is really stored, over a connection of its own, without the app. */
  const stored = () => new Promise((yes, no) => {
    const q = indexedDB.open('drome'); q.onerror = () => no(q.error)
    q.onupgradeneeded = () => { q.transaction.abort(); yes(null) }
    q.onsuccess = () => { const db = q.result; if (![...db.objectStoreNames].includes('kv')) { db.close(); return yes(null) }
      const tx = db.transaction(['kv', 'photos']), rec = tx.objectStore('kv').get('image'), keys = tx.objectStore('photos').getAllKeys(), pics = tx.objectStore('photos').getAll()
      tx.oncomplete = () => { db.close(); const b = rec.result?.bytes; let s = ''; if (b) for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768)); yes({ rev: rec.result?.rev ?? 0, image: b ? btoa(s) : null, photos: keys.result.map((k, i) => [k, pics.result[i].bytes.byteLength]) }) }
      tx.onabort = () => no(tx.error) }
  })
  const picture = async (seed) => { const c = document.createElement('canvas'); c.width = 900; c.height = 1200; const g = c.getContext('2d'); for (let i = 0; i < 200; i++) { g.fillStyle = `hsl(${(seed * 47 + i * 31) % 360} 80% 50%)`; g.fillRect((i * 97) % 900, (i * 61) % 1200, 120, 90) } return new File([await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9))], 'me.jpg', { type: 'image/jpeg' }) }
  const attach = async (seed) => { const input = [...top().querySelectorAll('input[type=file]')].find((i) => !i.hasAttribute('capture')) ?? top().querySelector('input[type=file]'); const dt = new DataTransfer(); dt.items.add(await picture(seed)); input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true })) }
  const setField = (el, value) => { const p = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement; Object.getOwnPropertyDescriptor(p.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })) }
  return { seen, text, top, all, find, label, board, dialog, until, tap, stored, picture, attach, setField }
})()
