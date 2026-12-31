// Runs the third opinion over one history's calls. Two parts:
//  ledger: the log must hold exactly what was accepted, in order, unchanged (append-only, nothing lost, nothing extra);
//  model:  every read is recomputed from the exported raw log by model.mjs.
import { Model, toDays, toDate } from './model.mjs'
const eq = (a, b) => a === b || (typeof a === 'object' && a && b && typeof b === 'object' && Array.isArray(a) === Array.isArray(b) &&
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => eq(a[k], b[k])))
const diff = (a, b, path = '') => { // first few differing fields, a = core, b = model
  if (eq(a, b)) return []
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return [`${path}: core ${JSON.stringify(a)} model ${JSON.stringify(b)}`]
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => diff(a[k], b[k], `${path}.${k}`)).slice(0, 4)
}
const LOG = { log_water: 'water_add', log_water_adjustment: 'water_adjust', log_workout: 'workout', log_reading: 'reading', log_diet_ok: 'diet_ok', log_no_junk_ok: 'no_junk_ok', log_photo_done: 'photo_done', log_extra_done: 'extra_done' }
const payload = (m, a) => ({
  log_water: () => ({ ml: a.ml }), log_water_adjustment: () => ({ ml: a.ml }), log_workout: () => ({ duration_min: a.duration_min, outdoor: a.outdoor, note: a.note ?? null, started_at: a.started_at ?? null }),
  log_reading: () => ({ book_title: a.book_title, pages: a.pages }), log_diet_ok: () => ({}), log_no_junk_ok: () => ({}), log_photo_done: () => ({ photo_ref: a.photo_ref ?? null }), log_extra_done: () => ({ extra_id: a.extra_id }),
}[m]())
const bigSafe = (s) => !/\d{16,}|\d[eE.]\d|-0\b/.test(s) // numbers JS cannot carry exactly: skip those histories in the ledger

export function judge(calls) {
  const out = [], say = (what, i, d) => out.push({ what, call: i, m: calls[i][0], a: calls[i][1].slice(0, 700), d })
  let judged = 0, model = null
  // per challenge id: [{uuid?, kind, payload, epoch, tz, eff}]
  let log = new Map(), all = new Set(), active = null, challenges = new Map(), pre = null
  const add = (id, e) => { if (e.uuid) { if (all.has(e.uuid)) return; all.add(e.uuid) } if (!log.has(id)) log.set(id, []); log.get(id).push(e) }
  let ledgerOk = true
  for (let i = 0; i < calls.length; i++) {
    const [m, aText, oText] = calls[i]
    if (m === '#reopen') continue
    let a, o
    try { o = JSON.parse(oText) } catch { return { judged, disagree: out } }
    try { a = JSON.parse(aText) } catch { continue }
    if (!bigSafe(aText)) ledgerOk = false
    if (a.now && (Array.isArray(a.now) || !(Math.abs(a.now.epoch_secs) < 2e11 && a.now.epoch_secs > 0))) { if ('ok' in o) return { judged, disagree: out }; continue } // years a JS date string cannot match; the byte comparison still covers them
    const ok = 'ok' in o, v = o.ok
    if (!ok) {
      if (m === 'log_water_adjustment' && /exceeds the day's current total/.test(o.err.message) && model) {
        judged++; const d = model.attribute(a.now.epoch_secs, a.now.tz_offset_secs, a.effective_date); if (-a.ml <= model.water(d)) say('correction refused though the day holds enough water', i, `${model.water(d)}`)
      }
      continue
    }
    const at = a.now && { logged_at_epoch: a.now.epoch_secs, tz_offset_secs: a.now.tz_offset_secs }
    const fresh = () => (model = active && log.has(active) && ledgerOk ? new Model(challenges.get(active), log.get(active)) : null)
    switch (m) {
      case 'create_challenge': active = v.id; challenges.set(v.id, { ...v }); log.set(v.id, log.get(v.id) ?? []); fresh(); break
      case 'reset_all_data': log = new Map(); all = new Set(); challenges = new Map(); active = null; model = null; break
      case 'import_json': { const s = JSON.parse(a.snapshot); active = s.challenge.id; challenges.set(active, { ...s.challenge }); log.set(active, log.get(active) ?? []); for (const e of s.events) add(active, { uuid: e.uuid, kind: e.kind, payload: e.payload, logged_at_epoch: e.logged_at_epoch, tz_offset_secs: e.tz_offset_secs, effective_date: e.effective_date ?? null, schema_version: e.schema_version ?? 1 }); if (!bigSafe(a.snapshot)) ledgerOk = false; fresh(); break }
      case 'apply_sync_response': {
        if (v.outcome !== 'Applied') break
        let n = 0
        for (const e of a.response.events) { if (all.has(e.uuid)) continue; n++; if (!bigSafe(e.payload_json)) ledgerOk = false
          add(e.challenge_id, { uuid: e.uuid, kind: e.kind, payload: e.kind === 'photo_done' ? { photo_ref: null } : JSON.parse(e.payload_json), logged_at_epoch: e.logged_at_epoch, tz_offset_secs: e.tz_offset_secs, effective_date: e.effective_date, schema_version: e.schema_version }) }
        judged++; if (n !== v.inserted) say('inserted count', i, `${v.inserted} vs ${n}`)
        active = null; model = null // config may have moved: learn the challenge from the next export
        break
      }
      case 'set_water_goal': add(active, { ...at, kind: 'goal_changed', payload: { water_goal_ml: a.ml }, effective_date: null, schema_version: 2 }); fresh(); break
      case 'set_day_cutoff': add(active, { ...at, kind: 'cutoff_changed', payload: { day_cutoff_minutes: a.minutes }, effective_date: null, schema_version: 2 }); fresh(); break
      case 'close_day': add(active, { ...at, kind: 'day_closed', payload: { date: a.date }, effective_date: null, schema_version: 2 }); fresh(); if (model) { judged++; const w = model.state(toDays(a.date)); if (!eq(v, w)) say('close_day state', i, diff(v, w)) } break
      case 'backfill_days': for (const d of a.days) add(active, { ...at, kind: 'day_backfilled', payload: d, effective_date: d.date, schema_version: 2 }); fresh(); break
      case 'revoke_event': add(active, { ...at, kind: 'revoked', payload: { event_uuid: a.event_uuid }, effective_date: null, schema_version: 2 }); fresh(); break
      case 'revoke_task': {
        if (!model) { active = null; break }
        const d = toDays(a.date), kind = a.task.Extra ? 'extra_done' : { Diet: 'diet_ok', NoJunk: 'no_junk_ok', Photo: 'photo_done', Reading: 'reading' }[a.task]
        let hit = (model.days.get(d)?.ev ?? []).filter((e) => e.kind === kind && (!a.task.Extra || e.payload.extra_id === a.task.Extra.id)).reverse()
        if (kind === 'reading') hit = hit.slice(0, 1)
        for (const [k, e] of hit.entries()) add(active, { ...at, uuid: k === hit.length - 1 ? v.event_uuid : undefined, kind: 'revoked', payload: { event_uuid: e.uuid }, effective_date: null, schema_version: 2 })
        const refs = kind === 'photo_done' ? hit.map((e) => e.payload.photo_ref).filter((x) => x != null) : []
        judged++; if (!hit.length) say('revoke_task succeeded with nothing to revoke', i); if (!eq([...v.revoked_photo_refs].sort(), refs.sort())) say('revoked photo refs', i, diff(v.revoked_photo_refs, refs))
        fresh(); if (!model) break; const w = model.state(d); if (!eq(v.day_state, w)) say('revoke_task state', i, diff(v.day_state, w)); if (v.day_became_complete || v.week_extra_became_complete) say('moment on undo', i)
        break
      }
      case 'set_start_date': case 'set_waking_window': { const c = challenges.get(active); if (!c) break; if (a.start_date) c.start_date = a.start_date; else { c.waking_start_minutes = a.start_minutes; c.waking_end_minutes = a.end_minutes } fresh(); break }
      case 'export_json': {
        const doc = JSON.parse(v); if (!bigSafe(v.replace(/"uuid": "[^"]*"|"id": "[^"]*"|"event_uuid": "[^"]*"/g, ''))) { model = null; break }
        const id = doc.challenge.id
        if (doc.challenge.start_date > '9900') return { judged, disagree: out }
        if (active && active !== id) say('active challenge changed by itself', i, `${active} ${id}`)
        active = id; challenges.set(id, { ...doc.challenge })
        // ledger
        if (ledgerOk) {
          const want = [...(log.get(id) ?? [])].map((e, k) => ({ e, k })).sort((x, y) => x.e.logged_at_epoch - y.e.logged_at_epoch || x.k - y.k).map((x) => x.e)
          judged++
          const revoked = new Set(want.filter((e) => e.kind === 'revoked').map((e) => e.payload.event_uuid))
          if (want.length !== doc.events.length) say('ledger length', i, `log ${doc.events.length}, accepted ${want.length}`)
          else for (const [k, e] of want.entries()) { const g = doc.events[k]
            if ((e.uuid && e.uuid !== g.uuid) || e.kind !== g.kind || !eq(e.payload, g.payload) || e.logged_at_epoch !== g.logged_at_epoch || e.tz_offset_secs !== g.tz_offset_secs || (e.effective_date ?? null) !== g.effective_date || e.schema_version !== g.schema_version || g.revoked !== revoked.has(g.uuid)) { say('ledger entry', i, { k, want: e, got: g }); break } e.uuid ??= g.uuid }
        }
        if (!ledgerOk) log.set(id, doc.events.map(({ revoked, id: _i, ...e }) => e))
        const raw = [...doc.events].sort((x, y) => x.id - y.id)
        model = new Model(doc.challenge, raw)
        judged++; const s = model.summary(a.now); if (!eq(doc.summary, s)) say('summary', i, diff(doc.summary, s))
        const n = Math.min(Math.max(s.today_raw_day_index, 0), doc.challenge.length_days); if (doc.days.length !== n) say('export day count', i, `${doc.days.length} vs ${n}`)
        for (let k = 0; k < doc.days.length; k++) { judged++; const w = model.state(model.start + k); if (!eq(doc.days[k], w)) { say('day state', i, diff(doc.days[k], w)); break } }
        // keep judging later writes from the log itself, in insertion order
        if (ledgerOk && (log.get(id) ?? []).length === raw.length) log.set(id, raw.map((g) => ({ uuid: g.uuid, kind: g.kind, payload: g.payload, logged_at_epoch: g.logged_at_epoch, tz_offset_secs: g.tz_offset_secs, effective_date: g.effective_date, schema_version: g.schema_version })))
        break
      }
      default:
        if (LOG[m]) {
          if (!active) break
          const before = model; pre = null
          const d = before?.attribute(at.logged_at_epoch, at.tz_offset_secs, a.effective_date)
          add(active, { ...at, uuid: v.event_uuid, kind: LOG[m], payload: payload(m, a), effective_date: a.effective_date ?? null, schema_version: 2 })
          fresh(); if (!before || !model) break
          judged++; const w = model.state(d); if (!eq(v.day_state, w)) say('log result state', i, diff(v.day_state, w))
          const flip = !before.state(d).core_complete && w.core_complete; if (flip !== v.day_became_complete) say('day_became_complete', i, `core ${v.day_became_complete}`)
          const wk = m === 'log_extra_done' && !before.weekExtra(d, a.extra_id).done && model.weekExtra(d, a.extra_id).done; if (wk !== v.week_extra_became_complete) say('week_extra_became_complete', i, `core ${v.week_extra_became_complete}`)
          const chug = m === 'log_water' && a.effective_date == null ? before.chug(a.now, a.ml) : null; if (!eq(v.chug_warning, chug?.warn ? chug : null)) say('chug warning', i, diff(v.chug_warning, chug))
        } else if (model) {
          let w
          const t = a.now && model.today(a.now)
          const week = (list) => list.map((x) => { if (x.cadence === 'daily') return [x.done, model.state(t).extras_done.includes(x.extra_id)]; const k = model.weekExtra(t, x.extra_id); return [[x.done, x.week_index], [k.done, Math.max(1, k.week_index)]] })
          const today = (x) => { const day = model.state(t); if (x.date !== toDate(t) || !eq(x.day, day)) say('today', i, diff(x.day, day)); const ws = model.waterState(a.now); if (!eq(x.water, ws)) say('water state', i, diff(x.water, ws)); if (x.out_of_range !== !day.in_range || x.day_index !== Math.min(Math.max(day.day_index, 1), model.c.length_days)) say('today index', i); for (const [g, k] of week(x.week_extras)) if (!eq(g, k)) say('week extra', i, { g, k })
            for (const e of x.week_extras) if (e.done && !model.state(toDays(e.done_on_date)).extras_done.includes(e.extra_id)) say('done_on_date', i, e) }
          judged++
          if (m === 'summary') { w = model.summary(a.now); if (!eq(v, w)) say('summary', i, diff(v, w)) }
          else if (m === 'day_state') { w = model.state(toDays(a.date)); if (!eq(v, w)) say('day state', i, diff(v, w)) }
          else if (m === 'calendar') { const f = toDays(a.from_date); if (v.length !== toDays(a.to_date) - f + 1) say('calendar length', i); for (const [k, x] of v.entries()) if (!eq(x, (w = model.brief(f + k)))) { say('calendar', i, diff(x, w)); break } }
          else if (m === 'water_log') { w = model.waterLog(toDays(a.date)); if (!eq(v, w)) say('water log', i, diff(v, w)) }
          else if (m === 'water_state') { w = model.waterState(a.now); if (!eq(v, w)) say('water state', i, diff(v, w)) }
          else if (m === 'check_chug') { w = model.chug(a.now, a.add_ml); if (!eq(v, w)) say('check_chug', i, diff(v, w)) }
          else if (m === 'today') today(v)
          else if (m === 'share_card') { const s = model.state(toDays(a.date)); for (const k of ['core_complete', 'is_backfilled', 'water_ml', 'water_goal_ml', 'water_done', 'outdoor_workout_done', 'second_workout_done', 'reading_pages', 'reading_done', 'diet_done', 'no_junk_done', 'photo_done']) if (v[k] !== s[k]) say('share card', i, `${k} ${v[k]}`); if (v.current_run !== model.summary(a.now).current_run || !eq(v.workouts, s.workouts.map(({ duration_min, outdoor }) => ({ duration_min, outdoor })))) say('share card', i); if (/photo_ref|note/.test(oText)) say('share card leaks', i) }
          else if (m === 'day_board_snapshot') { today(v.today); w = model.summary(a.now); if (!eq(v.summary, w)) say('summary', i, diff(v.summary, w)); if (!eq(v.previous_day, (w = model.state(t - 1)))) say('previous day', i, diff(v.previous_day, w)); if (v.history) for (const [k, x] of v.history.entries()) if (!eq(x, (w = model.brief(model.start + k)))) { say('history', i, diff(x, w)); break }
            if (v.challenge.day_cutoff_minutes !== (model.cutoffs.at(-1)?.payload.day_cutoff_minutes ?? model.c.day_cutoff_minutes)) say('current cutoff', i) }
          else if (m === 'export_csv') { const rows = v.trim().split('\n').slice(1); for (const [k, r] of rows.entries()) { const s = model.state(model.start + k), B = (x) => (x ? 'TRUE' : 'FALSE'), c = r.split(','); const z = [s.date, `${k + 1}`, B(s.outdoor_workout_done), B(s.second_workout_done), B(s.diet_done), B(s.no_junk_done), B(s.reading_done), B(s.photo_done), `${Math.round(s.water_ml / 29.5735)}`, s.extras_done.includes('job_application') ? 'TRUE' : '', B(s.core_complete)]; if (!eq(c, z)) { say('csv', i, diff(c, z)); break } } }
          else judged--
        }
    }
    if (out.length > 5) break
  }
  return { judged, disagree: out }
}
