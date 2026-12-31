// Third opinion. Written from docs/ARCHITECTURE.md ONLY, before the Rust projection code was read.
// Every place where the document leaves room is marked AMBIG and answered by the plainest reading;
// after comparison, any changed answer is recorded in RULINGS (see bottom) with the reason.
const DAY = 86400
export const toDays = (s) => { // civil -> days since 1970 (own arithmetic, no Date)
  let [y, m, d] = [Number(s.slice(0, -6)), Number(s.slice(-5, -3)), Number(s.slice(-2))]
  y -= m <= 2 ? 1 : 0
  const era = Math.floor(y / 400), yoe = y - era * 400
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1
  return era * 146097 + yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy - 719468
}
export const toDate = (z) => {
  z += 719468
  const era = Math.floor(z / 146097), doe = z - era * 146097
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365)
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100)), mp = Math.floor((5 * doy + 2) / 153)
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1, m = mp + (mp < 10 ? 3 : -9)
  return `${String(yoe + era * 400 + (m <= 2 ? 1 : 0)).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

export class Model {
  /** challenge: with its INITIAL cutoff. events: the raw log in insertion order. */
  constructor(challenge, events) {
    this.c = challenge
    this.start = toDays(challenge.start_date)
    const all = events.map((e, i) => ({ ...e, i }))
    all.sort((a, b) => a.logged_at_epoch - b.logged_at_epoch || a.i - b.i) // chronological, ties by log order
    const dead = new Set(all.filter((e) => e.kind === 'revoked').map((e) => e.payload.event_uuid)) // AMBIG: revoking a revoke
    const live = all.filter((e) => e.kind !== 'revoked' && !dead.has(e.uuid))
    this.cutoffs = live.filter((e) => e.kind === 'cutoff_changed')
    this.closes = live.filter((e) => e.kind === 'day_closed')
    // schema v2 boundary: the first v2 event
    const v2 = all.filter((e) => (e.schema_version ?? 1) >= 2)
    this.days = new Map()
    this.goals = []
    this.live = live
    for (const e of live) {
      if (e.kind === 'cutoff_changed' || e.kind === 'day_closed') continue
      if (e.kind === 'day_backfilled') { this.day(toDays(e.payload.date)).fills.push(e.payload); continue }
      e.day = this.attribute(e.logged_at_epoch, e.tz_offset_secs, e.effective_date)
      if (e.kind === 'goal_changed') this.goals.push(e)
      else this.day(e.day).ev.push(e)
    }
    // AMBIG "days lived before a store's first v2 event"
    const plain = (epoch, tz) => Math.floor((epoch + tz - this.cutoffAt(epoch) * 60) / DAY) // R5: the real-world day, closes ignored
    this.v2day = Math.min(Infinity, ...v2.map((e) => plain(e.logged_at_epoch, e.tz_offset_secs)), ...(v2.length === all.length ? [plain(challenge.created_at.epoch_secs, challenge.created_at.tz_offset_secs)] : []))
  }
  day(d) { let x = this.days.get(d); if (!x) this.days.set(d, (x = { ev: [], fills: [] })); return x }
  cutoffAt(epoch) { let c = this.c.day_cutoff_minutes; for (const e of this.cutoffs) if (e.logged_at_epoch <= epoch) c = e.payload.day_cutoff_minutes; return c }
  attribute(epoch, tz, eff) {
    if (eff != null) return toDays(eff)
    const d = Math.floor((epoch + tz - this.cutoffAt(epoch) * 60) / DAY)
    return this.pushed(d, epoch) // R6
  }
  pushed(d, epoch) { while (this.closes.some((c) => toDays(c.payload.date) === d && c.logged_at_epoch < epoch)) d++; return d }
  goal(d) { if (this.c.ruleset === 'purist') return 3785 /* R3 */; let g = this.c.initial_water_goal_ml; for (const e of [...this.goals].sort((a, b) => a.day - b.day || a.logged_at_epoch - b.logged_at_epoch || a.i - b.i)) if (e.day <= d) g = e.payload.water_goal_ml; return g }
  pours(d) { return (this.days.get(d)?.ev ?? []).filter((e) => e.kind === 'water_add' || e.kind === 'water_adjust') }
  water(d) { return this.pours(d).reduce((t, e) => Math.max(0, t + e.payload.ml), 0) }
  state(d) {
    const { ev, fills: allFills } = this.days.get(d) ?? { ev: [], fills: [] }, fills = allFills.slice(-1) // R4: the last backfill of a date stands
    const of = (k) => ev.filter((e) => e.kind === k), flag = (k) => fills.some((f) => f[k])
    const idx = d - this.start + 1, goal = this.goal(d), ml = this.water(d)
    const workouts = of('workout'), purist = this.c.ruleset === 'purist'
    const good = purist ? workouts.filter((w) => w.payload.duration_min >= 45) : workouts, starts = good.map((w) => w.payload.started_at?.epoch_secs).filter((x) => x != null) // R3
    const out = good.some((w) => w.payload.outdoor), two = good.length >= 2 && (!purist || starts.length < 2 || Math.max(...starts) - Math.min(...starts) >= 10800)
    const pages = of('reading').reduce((t, e) => t + e.payload.pages, 0)
    const dietLive = of('diet_ok').length > 0, junkLive = of('no_junk_ok').length > 0, photoLive = of('photo_done').length > 0
    const extrasLive = [...new Set(of('extra_done').map((e) => e.payload.extra_id))].sort()
    const s = {
      date: toDate(d), day_index: idx, in_range: idx >= 1 && idx <= this.c.length_days,
      is_backfilled: fills.length > 0, is_closed: this.closes.some((c) => toDays(c.payload.date) === d),
      water_ml: ml, water_goal_ml: goal, water_done: ml + 15 >= goal || flag('water'),
      workouts: workouts.map((e) => ({ event_uuid: e.uuid, duration_min: e.payload.duration_min, outdoor: e.payload.outdoor, note: e.payload.note ?? null, started_at: e.payload.started_at ?? null })),
      outdoor_workout_done: out || flag('outdoor_workout'),
      second_workout_done: two || flag('second_workout'),
      reading_pages: pages, reading_done: pages >= 10 || flag('reading'),
      diet_done: dietLive || flag('diet'), no_junk_done: false, photo_done: photoLive || flag('photo'),
      extras_done: [...new Set([...extrasLive, ...fills.flatMap((f) => f.extra_ids)])].sort(),
      revocable: { diet: dietLive, no_junk: junkLive, photo: photoLive, reading: of('reading').length > 0, extra_ids: extrasLive },
    }
    s.no_junk_done = junkLive || fills.some((f) => f.no_junk ?? f.diet) || (!fills.length && d < this.v2day && dietLive) // R5: a backfill speaks for its own day
    s.core_complete = s.water_done && s.outdoor_workout_done && s.second_workout_done && s.reading_done && s.diet_done && s.no_junk_done && s.photo_done
    return s
  }
  today(now) { return this.attribute(now.epoch_secs, now.tz_offset_secs, null) }
  inRange(d) { const i = d - this.start + 1; return i >= 1 && i <= this.c.length_days }
  summary(now) {
    const t = this.today(now), raw = t - this.start + 1
    let complete = 0, run = 0
    const done = (d) => this.state(d).core_complete
    for (const d of this.days.keys()) if (this.inRange(d) && done(d)) complete++ // AMBIG: out-of-range days
    const top = Math.min(t, this.start + this.c.length_days - 1) // R9
    for (let d = done(top) ? top : top - 1; this.days.has(d) && this.inRange(d) && done(d); d--) run++ // AMBIG: out-of-range days
    const ev = this.live, w = ev.filter((e) => e.kind === 'workout')
    return {
      days_complete_count: complete, current_run: run, today_day_index: Math.min(Math.max(raw, 1), this.c.length_days),
      today_out_of_range: !this.inRange(t), today_raw_day_index: raw, today_date: toDate(t),
      total_workouts: w.length, total_outdoor_workouts: w.filter((e) => e.payload.outdoor).length, // AMBIG: do out-of-range days count
      total_pages: ev.filter((e) => e.kind === 'reading').reduce((a, e) => a + e.payload.pages, 0),
      total_water_ml: [...this.days.keys()].reduce((a, d) => a + this.water(d), 0),
      start_date: this.c.start_date, length_days: this.c.length_days,
    }
  }
  waterState(now) {
    const t = this.today(now), goal = this.goal(t), total = this.water(t), min = Math.trunc((now.epoch_secs + now.tz_offset_secs - t * DAY) / 60)
    const { waking_start_minutes: a, waking_end_minutes: b } = this.c
    const target = Math.floor((goal * Math.min(b - a, Math.max(0, min - a))) / (b - a)), left = goal - total, remaining = left <= 15 ? 0 : left // R1, R2
    return { total_ml: total, goal_ml: goal, remaining_ml: remaining, pace_target_ml: target, on_pace: total >= target - 250,
      final_ounce: remaining > 0 && remaining <= 150, discourage_catch_up: min >= b - 90 && remaining > 1000 } // AMBIG: after waking_end
  }
  brief(d) { const s = this.state(d); return { date: s.date, day_index: s.day_index, in_range: s.in_range, core_complete: s.core_complete, is_backfilled: s.is_backfilled, is_closed: s.is_closed } }
  waterLog(d) { return this.pours(d).map((e) => ({ event_uuid: e.uuid, ml: e.payload.ml, logged_at: { epoch_secs: e.logged_at_epoch, tz_offset_secs: e.tz_offset_secs }, retro: e.effective_date != null })) }
  chug(now, add) { // AMBIG: does water logged for another day count as drunk just now
    const t = now.epoch_secs, sum = this.live.filter((e) => (e.kind === 'water_add' || e.kind === 'water_adjust') && e.effective_date == null /* R7 */ && e.logged_at_epoch > t - 3600 && e.logged_at_epoch <= t)
      .reduce((a, e) => Math.max(0, a + e.payload.ml), 0)
    return { warn: sum + add > 1000, trailing_60min_ml: sum, add_ml: add, threshold_ml: 1000 }
  }
  weekExtra(t, id) { // week = 7-day block by day index
    const idx = t - this.start + 1, week = Math.floor((idx - 1) / 7) + 1, s = this.start + (week - 1) * 7
    let done = false; if (week >= 1 /* R8 */) for (let d = s; d < s + 7; d++) if (this.state(d).extras_done.includes(id)) done = true
    return { week_index: week, done }
  }
}
export const RULINGS = {
  R1: 'Water is met 15 ml short of the goal (code: FILL_TOLERANCE_ML). DOC SAYS "sum >= goal": the document is out of date.',
  R2: 'Pace uses whole minutes and rounds down. Document silent.',
  R3: 'Purist details (45 min, 3 h between known starts, fixed gallon). Document says only "where cheap".',
  R4: 'Several backfills of one date: the last logged stands. Document silent.',
  R5: 'No-junk inheritance: boundary is the plain wall day of the first v2 event, or creation when no v1 event exists; a backfill answers for its own day. Document gives only the idea.',
  R6: 'Closes chain: if D+1 is closed too, on to D+2. DOC SAYS "attribute to the next date (D+1)".',
  R7: 'Water logged with an explicit date does not count for the chug guard. Document silent (code comment explains).',
  R8: 'No weekly extra before week 1. Document silent.',
  R9: 'After the last day the run is the one ending on the last day. DOC SAYS "ending at today-if-complete else yesterday".',
}
