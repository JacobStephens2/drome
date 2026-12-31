// The browser's core against the one the phones run: the same long script of
// calls goes to core_bg.wasm (committed, or in $CORE) and to drome-core built
// for this machine from the source in this checkout, and every answer must be
// the same, byte for byte. The only thing let go is the value of each UUID.
//
//   (cd bridge && cargo build --example replay) && node test/core/replay.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const web = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const dir = resolve(process.env.CORE ?? join(web, 'src/core/generated'))
const native = process.env.REPLAY ?? join(web, '../core/target/debug/examples/replay')

async function inBrowserForm() {
  const { initSync, Core } = await import(pathToFileURL(join(dir, 'core.js')))
  initSync({ module: readFileSync(join(dir, 'core_bg.wasm')) })
  let core = new Core(null)
  return {
    call: async (method, args) => core.call(method, args),
    async image() {
      const bytes = core.image()
      core.free()
      core = new Core(bytes)
      return bytes.length
    },
    close() {},
  }
}

function inNativeForm() {
  const child = spawn(native, { stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const ask = async (line) => {
    child.stdin.write(line + '\n')
    return (await lines.next()).value
  }
  return {
    call: (method, args) => ask(`${method}\t${args}`),
    image: async () => Number(await ask('!image')),
    close: () => child.stdin.end(),
  }
}

/** Runs the script, returning every call with its answer. */
async function run(core) {
  const log = []
  const names = new Map()
  const plain = (text) =>
    text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
      if (!names.has(id)) names.set(id, `uuid-${names.size}`)
      return names.get(id)
    })
  const call = async (method, args = {}) => {
    const text = JSON.stringify(args)
    const answer = await core.call(method, text)
    log.push(`${method} ${plain(text)} -> ${plain(answer)}`)
    return JSON.parse(answer).ok
  }
  // A fixed dice, so both sides are asked the same things.
  let seed = 20260621
  const dice = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    return (seed >>> 8) % n
  }
  const first = Date.UTC(2026, 5, 21) / 1000
  const at = (day, minute) => {
    // Six weeks at home, then a flight, then daylight saving.
    const tz_offset_secs = day < 42 ? -14400 : day < 60 ? 7200 : -18000
    return { epoch_secs: first + day * 86400 + minute * 60 - tz_offset_secs, tz_offset_secs }
  }
  const date = (day) => new Date((first + day * 86400) * 1000).toISOString().slice(0, 10)
  const challenge = (ruleset, start) => ({
    ruleset, start_date: start, length_days: 75, day_cutoff_minutes: 240, waking_start_minutes: 420,
    waking_end_minutes: 1320, initial_water_goal_ml: 3785, diet_description: 'Whole foods, “no” sugar 🐪',
    current_book: null, created_at: at(0, 400),
  })
  const look = async (day, minute) => {
    const now = at(day, minute)
    await call('day_board_snapshot', { now, include_history: true })
    await call('today', { now })
    await call('summary', { now })
    await call('water_state', { now })
    await call('day_state', { now, date: date(day - 1) })
    await call('water_log', { now, date: date(day) })
    await call('share_card', { now, date: date(day) })
    await call('check_chug', { now, add_ml: 700 + dice(900) })
  }

  const fresh = await core.image()
  await call('today', { now: at(0, 0) })
  await call('create_challenge', { challenge: challenge('flexible', '2026-06-21') })
  await call('create_challenge', { challenge: challenge('purist', '2026-06-21') })
  await call('update_presets', { now: at(0, 401), presets: [{ id: 'b', name: 'Bottle', ml: 710, sort_order: 0 }, { id: 'g', name: 'Glass', ml: 355, sort_order: 1 }] })
  await call('set_extra_enabled', { now: at(0, 401), id: 'job_application', enabled: true })
  await call('set_extra_enabled', { now: at(0, 401), id: 'nope', enabled: true })

  let remote = 0
  for (let day = 0; day < 75; day++) {
    const uuids = []
    for (let minute = 430; minute < 1560; minute += 40 + dice(170)) {
      const now = at(day, minute)
      const on = { now, effective_date: dice(9) === 0 && day > 0 ? date(day - 1) : null }
      const kind = dice(10)
      const done =
        kind < 5 ? await call('log_water', { ...on, ml: 200 + dice(1200) })
        : kind === 5 ? await call('log_workout', { ...on, duration_min: 20 + dice(60), outdoor: dice(2) === 0, note: dice(2) ? 'It’s raining, "again"' : null })
        : kind === 6 ? await call('log_reading', { ...on, book_title: 'Dune', pages: 3 + dice(20) })
        : kind === 7 ? await call('log_diet_ok', on)
        : kind === 8 ? await call('log_no_junk_ok', on)
        : await call('log_photo_done', { ...on, photo_ref: dice(2) ? `p${day}.jpg` : null })
      if (done?.event_uuid) uuids.push(done.event_uuid)
      if (dice(6) === 0) await look(day, minute + 1)
    }
    const evening = at(day, 1290)
    if (dice(4) === 0 && uuids.length) await call('revoke_event', { now: evening, event_uuid: uuids[dice(uuids.length)] })
    if (dice(5) === 0) await call('revoke_task', { now: evening, date: date(day), task: ['Diet', 'NoJunk', 'Photo', 'Reading'][dice(4)] })
    if (dice(5) === 0) await call('log_water_adjustment', { now: evening, ml: -dice(600) })
    if (dice(5) === 0) await call('log_extra_done', { now: evening, extra_id: 'job_application' })
    if (dice(5) === 0) await call('close_day', { now: evening, date: date(day) })
    if (day === 9) await call('set_water_goal', { now: evening, ml: 3000 })
    if (day === 12) await call('set_day_cutoff', { now: evening, minutes: 120 })
    if (day === 13) await call('set_waking_window', { now: evening, start_minutes: 500, end_minutes: 1400 })
    if (day === 14) await call('set_diet_description', { now: evening, desc: '' })
    if (day === 15) await call('set_current_book', { now: evening, title: 'Middlemarch' })
    if (day % 6 === 0) {
      const now = at(day, 1300)
      const ready = await call('prepare_sync', { context: 'account-1', limit: 40 })
      const seq = ready.last_server_seq + ready.events.length + 1
      const extra = ready.events[0] && {
        ...ready.events[0], uuid: `00000000-0000-4000-8000-${String(++remote).padStart(12, '0')}`,
        kind: 'water', payload_json: '{"ml":111}', logged_at_epoch: now.epoch_secs,
      }
      await call('apply_sync_response', {
        local_context: ready.local_context,
        response: { acked_uuids: ready.events.map((e) => e.uuid), config_json: ready.config_json, winner_challenge_id: null, events: extra ? [extra] : [], new_last_server_seq: seq },
      })
    }
    if (dice(5) === 0) log.push(`image ${(await core.image()) % 4096}`)
    await look(day, 1310)
  }
  const end = at(76, 600)
  await call('calendar', { now: end, from_date: '2026-06-01', to_date: '2026-09-30' })
  await call('export_csv', { now: end })
  const backup = await call('export_json', { now: end })
  await call('import_json', { snapshot: backup })
  await call('log_water', { now: end, ml: -5 })
  await call('log_water', { now: end, ml: 200, effective_date: '2026-13-40' })
  await call('day_state', { now: end, date: 'soon' })
  await call('unheard_of')
  await call('reset_all_data')
  // Starting over really erases: the store is as small as a new one again.
  assert.equal(await core.image(), fresh)
  await call('import_json', { snapshot: '{' })
  await call('import_json', { snapshot: backup })
  await call('extra_defs')
  await call('container_presets')
  await call('export_csv', { now: end })
  await call('set_start_date', { now: end, start_date: '2026-06-28' })
  await call('reset_all_data')
  await call('create_challenge', { challenge: challenge('purist', '2026-06-21') })
  await call('backfill_days', {
    now: at(4, 700),
    days: [0, 1, 2].map((d) => ({ date: date(d), water: true, outdoor_workout: d !== 1, second_workout: true, reading: true, diet: true, no_junk: true, photo: d === 2, extra_ids: [] })),
  })
  await look(4, 701)
  await call('export_json', { now: at(4, 702) })
  core.close()
  return log
}

const [browser, phone] = await Promise.all([run(await inBrowserForm()), run(inNativeForm())])
for (let i = 0; i < Math.max(browser.length, phone.length); i++) assert.equal(browser[i], phone[i], `call ${i + 1}`)
const refused = browser.filter((line) => line.includes('-> {"err"')).length
console.log(`${browser.length} calls, ${refused} of them refused, all answered the same`)
