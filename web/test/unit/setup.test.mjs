// The setup and settings forms: what was typed and what it means.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { load } from './load.mjs'

const s = await load('setup.ts')
const TODAY = '2026-07-04'

test('the untouched form is the iPhone’s defaults', () => {
  const { config } = s.challengeFrom(s.freshDraft(), TODAY)
  assert.deepEqual(config, {
    ruleset: 'flexible', start_date: TODAY, length_days: 75, day_cutoff_minutes: 240, waking_start_minutes: 420,
    waking_end_minutes: 1320, initial_water_goal_ml: 3785, diet_description: null, current_book: null,
  })
  let n = 0
  assert.deepEqual(s.presetsFrom(s.freshDraft().presets, () => `id${n++}`), [
    { id: 'id0', name: '32 oz bottle', ml: 946, sort_order: 0 },
  ])
  assert.equal(s.continueLabel(s.freshDraft()), 'Start Day 1')
})

test('“I’m on Day N” is clamped and counts back', () => {
  const on = (underwayDay) => ({ ...s.freshDraft(), startMode: 'underway', underwayDay })
  assert.equal(s.challengeFrom(on('14'), TODAY).config.start_date, '2026-06-21')
  assert.equal(s.continueLabel(on('14')), 'Continue — catch up 13 days')
  assert.equal(s.continueLabel(on('2')), 'Continue — catch up 1 day')
  for (const none of ['', '0', '1']) assert.equal(s.continueLabel(on(none)), 'Start Day 1')
  assert.equal(s.clampDay('99'), 75)
  assert.equal(s.dayForStart(TODAY, '2026-06-21'), 14)
  assert.equal(s.dayForStart(TODAY, '2027-01-01'), 1)
})

test('bad amounts are named, not saved', () => {
  for (const goalOz of ['', '0', 'lots', '1.2.3', '-5']) assert.match(s.readGoal(goalOz).problem, /more than zero/)
  assert.match(s.readGoal('9000').problem, /at most/)
  assert.ok(s.readGoal(String(s.MAX_GOAL_OZ)).ml <= 50_000)
  assert.deepEqual(s.readGoal('16,9'), { ml: 500 })
  const rows = [s.presetRow('Mug', '12'), s.presetRow('', '24'), s.presetRow('Half', ''), s.presetRow('Jug', '64')]
  assert.deepEqual(s.presetsFrom(rows, () => 'x').map((p) => [p.name, p.sort_order]), [['Mug', 0], ['Jug', 1]])
  assert.match(s.challengeFrom({ ...s.freshDraft(), presets: [s.presetRow('Tank', '500')] }, TODAY).problem, /at most 338/)
})

test('an invite code comes alone, spaced or in a link', () => {
  for (const text of ['abcd2345', ' ABCD-2345 ', 'https://drome.day/j/#ABCD2345', 'https://drome.day/app/#join=ABCD2345'])
    assert.equal(s.inviteCode(text), 'ABCD2345')
  for (const text of ['', 'abc', 'https://drome.day/', 'hello, there!']) assert.equal(s.inviteCode(text), null)
})

test('weeks are blocks of seven that never pass the end', () => {
  const weeks = s.weeksOf('2026-06-21', '2026-07-03')
  assert.deepEqual(weeks.map((w) => w.length), [7, 6])
  assert.deepEqual(weeks[1][5], { date: '2026-07-03', dayIndex: 13 })
  assert.equal(s.weeksOf('2026-01-01', '2026-12-31').flat().length, 75)
  assert.deepEqual(s.weeksOf('2026-07-04', '2026-07-03'), [])
})

test('only days with something on them are caught up', () => {
  const weeks = s.weeksOf('2026-06-21', '2026-07-03')
  const grid = s.openCatchUp(weeks, 'job_application')
  assert.deepEqual(s.daysToSave(grid), [])
  grid.marks['2026-06-23'] = s.fillDay()
  grid.marks['2026-06-24'] = { ...s.NOTHING, diet: true }
  const days = s.daysToSave({ ...grid, extraWeeks: new Set([1]) })
  assert.deepEqual(days.map((d) => d.date), ['2026-06-23', '2026-06-24', '2026-06-28'])
  assert.deepEqual(days[0], {
    date: '2026-06-23', water: true, outdoor_workout: true, second_workout: true, reading: true, diet: true,
    no_junk: true, photo: true, extra_ids: [],
  })
  assert.equal(days[1].water, false)
  assert.deepEqual(days[2].extra_ids, ['job_application'])
})

const day = (date, part) => ({
  date, is_backfilled: false, water_done: false, outdoor_workout_done: false, second_workout_done: false,
  reading_done: false, diet_done: false, no_junk_done: false, photo_done: false, extras_done: [],
  revocable: { diet: false, no_junk: false, photo: false, reading: false, extra_ids: [] }, ...part,
})

test('catching up a running challenge never repeats a log or drops an earlier mark', () => {
  const weeks = s.weeksOf('2026-06-21', '2026-06-22')
  const known = {
    // Lived: water and diet logged, one workout.
    '2026-06-21': day('2026-06-21', {
      water_done: true, diet_done: true, outdoor_workout_done: true,
      revocable: { diet: true, no_junk: false, photo: false, reading: false, extra_ids: [] },
    }),
    // Caught up before: reading, and the weekly extra.
    '2026-06-22': day('2026-06-22', { is_backfilled: true, reading_done: true, extras_done: ['job_application'] }),
  }
  const grid = s.openCatchUp(weeks, 'job_application', known)
  assert.deepEqual(s.daysToSave(grid), [])
  assert.ok(grid.extraWeeks.has(0))
  assert.equal(s.loggedMarks(known['2026-06-21']).water, true)
  assert.equal(s.loggedMarks(known['2026-06-22']).reading, false)

  grid.marks['2026-06-21'] = s.fillDay()
  grid.marks['2026-06-22'] = { ...grid.marks['2026-06-22'], photo: true }
  const [first, second] = s.daysToSave(grid)
  assert.deepEqual(first, {
    date: '2026-06-21', water: false, outdoor_workout: false, second_workout: true, reading: true, diet: false,
    no_junk: true, photo: true, extra_ids: [],
  })
  assert.equal(second.reading, true)
  assert.equal(second.photo, true)
  assert.deepEqual(second.extra_ids, ['job_application'])

  const undone = s.daysToSave({ ...s.openCatchUp(weeks, 'job_application', known), extraWeeks: new Set() })
  assert.deepEqual(undone.map((d) => [d.date, d.reading, d.extra_ids]), [['2026-06-22', true, []]])
})

test('settings offer the usual times and the one in force', () => {
  assert.deepEqual(s.pickerOptions(0, 180, 60), [0, 60, 120, 180])
  assert.deepEqual(s.pickerOptions(0, 120, 90), [0, 60, 90, 120])
})

test('the backup line is honest about how long ago it was', () => {
  const now = 1_800_000_000
  const DAY = 86_400
  assert.equal(s.backupDetail(null, now), 'Your history lives only in this browser.')
  assert.equal(s.backupDetail(now - 60, now), 'Today.')
  assert.equal(s.backupDetail(now - DAY, now), 'Yesterday.')
  assert.equal(s.backupDetail(now - 3 * DAY, now), '3 days ago.')
  assert.equal(s.backupDetail(now - 9 * DAY, now), '9 days ago — back up now.')
  assert.equal(s.backupStale(now - 7 * DAY, now), false)
  assert.equal(s.backupWarning(now - 60, now, true), null)
  assert.match(s.backupWarning(null, now, false), /haven’t exported/)
  assert.match(s.backupWarning(now - 3 * DAY, now, false), /3 days ago — anything logged since/)
  assert.equal(s.daysPhrase(1), 'the 1 day of logged history')
  assert.equal(s.daysPhrase(90), 'all 90 days of logged history')
})
