import assert from 'node:assert/strict'
import { test } from 'node:test'
import { load } from './load.mjs'

const { outdoorSlotEntry, secondSlotEntry } = await load('views/slots.ts')
const { fitInside, looksLikeHeic, photoRefs } = await load('photos.ts')
const { CARD, describe, layOut, taskRows } = await load('views/shareCardDrawing.ts')

const workout = (event_uuid, outdoor) => ({ event_uuid, outdoor, duration_min: 45, note: null, started_at: null })

test('each slot shows its own workout, whatever the order they were logged in', () => {
  const [inA, inB, outA, outB] = [workout('in a', false), workout('in b', false), workout('out a', true), workout('out b', true)]
  const slots = (...workouts) => [outdoorSlotEntry({ workouts })?.event_uuid, secondSlotEntry({ workouts })?.event_uuid]
  assert.deepEqual(slots(), [undefined, undefined])
  assert.deepEqual(slots(inA), [undefined, 'in a'])
  assert.deepEqual(slots(outA), ['out a', undefined])
  assert.deepEqual(slots(inA, outA), ['out a', 'in a'])
  assert.deepEqual(slots(outA, outB, inA), ['out a', 'out b'])
  assert.deepEqual(slots(inA, inB), [undefined, 'in a'])
})

test('pictures shrink to 1600 px and are never enlarged', () => {
  assert.deepEqual(fitInside(4032, 3024), [1600, 1200])
  assert.deepEqual(fitInside(3024, 4032), [1200, 1600])
  assert.deepEqual(fitInside(640, 480), [640, 480])
  assert.deepEqual(fitInside(20000, 3), [1600, 1])
})

test('HEIC is recognised by type or by name', () => {
  assert.ok(looksLikeHeic({ type: 'image/heic', name: 'x' }))
  assert.ok(looksLikeHeic({ type: '', name: 'IMG_1.HEIC' }))
  assert.ok(!looksLikeHeic({ type: 'image/jpeg', name: 'heic.jpg' }))
})

test('a day’s pictures are the live ones logged for it, from any device', () => {
  const event = (photo_ref, revoked = false, kind = 'photo_done') => ({ kind, revoked, payload: { photo_ref } })
  const log = JSON.stringify({
    events: [
      event('2026-07-04.jpg'),
      event('2026-07-04-aa.jpg', true),
      event('2026-07-04-bb.jpg'),
      event('2026-07-04-bb.jpg'),
      event('2026-07-03-cc.jpg'),
      event(null),
      event(undefined, false, 'diet_ok'),
    ],
  })
  assert.deepEqual(photoRefs(log, '2026-07-04'), ['2026-07-04.jpg', '2026-07-04-bb.jpg'])
  assert.deepEqual(photoRefs(log, '2026-07-02'), [])
})

const card = (over = {}) => ({
  date: '2026-07-04', day_index: 14, out_of_range: false, ruleset_label: 'flexible', core_complete: false,
  is_backfilled: false, current_run: 3, water_ml: 1420, water_goal_ml: 3785, water_done: false,
  outdoor_workout_done: true, second_workout_done: false, reading_pages: 0, reading_done: false, diet_done: true,
  no_junk_done: false, photo_done: false, workouts: [{ duration_min: 45, outdoor: true }], ...over,
})
// Wider than any real system font, so what fits here fits everywhere.
const wide = (text, size, _weight, tracking) => text.length * size * 0.78 + tracking * (text.length - 1)
const words = (shapes) => shapes.filter((s) => s.kind === 'text').map((s) => s.text)

test('everything stays on the card and nothing overlaps, even on the fullest day', () => {
  const full = card({
    date: '2026-09-30', day_index: 75, out_of_range: true, is_backfilled: true, core_complete: true, current_run: 175,
    water_ml: 60_000, water_goal_ml: 50_000, reading_pages: 10_000, ruleset_label: 'flexible',
    workouts: Array.from({ length: 11 }, () => ({ duration_min: 1440, outdoor: true })),
  })
  for (const data of [card(), full, card({ workouts: [] })]) {
    const shapes = layOut(data, 75, wide)
    for (const s of shapes.filter((s) => s.kind === 'text')) {
      const width = wide(s.text, s.size, s.weight, s.tracking)
      assert.ok(s.x >= 27.9 && s.x + width <= CARD.width - 27.9, `${s.text}: ${s.x} + ${width}`)
      assert.ok(s.cy - s.size * 0.6 >= 27 && s.cy + s.size * 0.6 <= CARD.height - 27, `${s.text}: y ${s.cy}`)
    }
    const texts = shapes.filter((s) => s.kind === 'text')
    for (const a of texts)
      for (const b of texts) {
        if (a === b) continue
        const apart =
          Math.abs(a.cy - b.cy) >= (a.size + b.size) * 0.36 ||
          a.x + wide(a.text, a.size, a.weight, a.tracking) <= b.x ||
          b.x + wide(b.text, b.size, b.weight, b.tracking) <= a.x
        assert.ok(apart, `${a.text} touches ${b.text}`)
      }
  }
  assert.ok(words(layOut(full, 75, wide)).includes('+ 7 MORE'))
})

test('the card says honestly what the day was', () => {
  const said = (over) => words(layOut(card(over), 75, wide))
  assert.ok(!said().includes('COMPLETE'))
  assert.ok(said({ core_complete: true }).includes('COMPLETE'))
  assert.ok(said({ is_backfilled: true }).includes('BACKFILLED'))
  assert.ok(said({ out_of_range: true }).includes('OUTSIDE CHALLENGE'))
  assert.ok(said({ is_backfilled: true, workouts: [] }).includes('LOGGED VIA BACKFILL'))
  assert.ok(said({ workouts: [] }).includes('NONE LOGGED'))
  assert.ok(said({ current_run: 1 }).includes('1 DAY'))
  assert.ok(said().includes('FLEXIBLE MODE · 14 OF 75'))
  assert.ok(said().includes('drome.day'))
})

test('a day filled in by catch-up shows checks and no invented amounts', () => {
  const [water] = taskRows(card({ is_backfilled: true, water_ml: 0, water_done: true }))
  assert.deepEqual(water, { title: 'WATER', detail: '', done: true })
  assert.equal(taskRows(card())[0].detail, '48 / 128 OZ')
})

test('the card can be read aloud', () => {
  const said = describe(card(), 75)
  assert.match(said, /^Day 14 of 75, JULY 4, 2026\. water 48 \/ 128 oz, not done; workouts two 1 logged, not done;/)
  assert.match(said, /Current run: 3 days\. flexible mode\.$/)
})
