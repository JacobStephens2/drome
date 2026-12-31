import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { load } from './load.mjs'

const GALLON = 3785
const water = (total_ml, more = {}) => ({
  total_ml, goal_ml: GALLON, remaining_ml: Math.max(0, GALLON - total_ml), pace_target_ml: 0,
  on_pace: true, final_ounce: false, discourage_catch_up: false, ...more,
})

test('ounces shown always add up to the goal shown', async () => {
  const { oz, ozToGo } = await load('views/ounces.ts')
  for (let total = 0; total <= GALLON; total += 7) assert.equal(oz(total) + ozToGo(total, GALLON), 128)
  assert.equal(ozToGo(5000, GALLON), 0)
})

test('a drag snaps to whole ounces and stays between empty and full', async () => {
  const { previewMl, commits, signedOz } = await load('views/ounces.ts')
  assert.equal(previewMl(8.3, water(1000)), 237)
  assert.equal(previewMl(-8.3, water(1000)), -237)
  assert.equal(previewMl(400, water(1000)), GALLON - 1000)
  assert.equal(previewMl(-400, water(1000)), -1000)
  assert.equal(previewMl(5, water(4000)), 0, 'past the goal there is nothing to pour with Jerome')
  assert.equal(previewMl(1000, { total_ml: 0, goal_ml: 20_000 }), 10_000, 'the core takes 10 L at a time')
  assert.equal(signedOz(237), '+8 oz')
  assert.equal(signedOz(-237), '−8 oz')
  assert.ok(commits(237, water(1000)) && commits(-237, water(1000)))
  assert.ok(!commits(previewMl(0.4, water(1000)), water(1000)))
})

test('less than an ounce logs only when it tops off the goal', async () => {
  const { previewMl, commits, signedOz } = await load('views/ounces.ts')
  const nearly = water(GALLON - 10)
  assert.equal(previewMl(1, nearly), 10)
  assert.ok(commits(10, nearly))
  assert.equal(signedOz(10), '+1 oz')
  assert.ok(!commits(-10, water(10)), 'a correction below an ounce settles back')
})

test('the pace line is honest and never cheers a late catch-up', async () => {
  const { paceText } = await load('views/ounces.ts')
  assert.match(paceText(water(GALLON)), /Goal met/)
  assert.equal(paceText(water(1000, { pace_target_ml: 1100 })), 'On pace. Target by now: 37 oz.')
  assert.equal(paceText(water(0, { on_pace: false, pace_target_ml: 300 })), 'Behind pace by 11 oz. Steady sips.')
  const late = paceText(water(1000, { on_pace: false, pace_target_ml: 3700, discourage_catch_up: true }))
  assert.match(late, /94 oz remain\. Don’t chug to catch up/)
})

test('springs land on their target, overshoot as SwiftUI’s do, and keep their speed', async () => {
  const { springAt, settleTime } = await load('ui/spring.ts')
  const slam = { response: 0.28, damping: 0.62 }
  assert.deepEqual(springAt(slam, 1, 0, 0), [1, 0])
  assert.ok(Math.abs(springAt(slam, 1, 0, settleTime(slam))[0]) < 0.002)
  // The first overshoot of a damped spring is exp(-ζπ/√(1-ζ²)).
  const lowest = Math.min(...Array.from({ length: 500 }, (_, i) => springAt(slam, 1, 0, i / 1000)[0]))
  assert.ok(Math.abs(-lowest - Math.exp((-0.62 * Math.PI) / Math.sqrt(1 - 0.62 ** 2))) < 0.002)
  // Stopping halfway and going on from there is the same motion.
  const [x, v] = springAt(slam, 1, 0, 0.05)
  assert.ok(Math.abs(springAt(slam, x, v, 0.05)[0] - springAt(slam, 1, 0, 0.1)[0]) < 1e-9)
})

test('a season card belongs to a calendar date, and a draft is not shown', async () => {
  const { seasonDay } = await load('seasons/index.ts')
  const season = JSON.parse(readFileSync(new URL('../../src/seasons/lent-2027.json', import.meta.url), 'utf8'))
  const card = await seasonDay('lent-2027', '2027-02-12')
  if (season.status === 'draft') assert.equal(card, null)
  else assert.equal(card.day, 3)
  assert.equal(await seasonDay('lent-2027', '2027-02-09'), null)
  assert.equal(await seasonDay('constructor', '2027-02-12'), null)
})
