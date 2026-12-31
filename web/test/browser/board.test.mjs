// The day board, water, the end-of-day moment and the season card, used the
// way people use them: by finger, by mouse and by keyboard alone.
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { chromium } from './playwright.mjs'
import { NOON, openApp, serveHarness } from './logs.page.mjs'

const HOUR = 3600
const DAY = 86_400
let site
let browser
before(async () => {
  site = await serveHarness()
  browser = await chromium.launch()
})
after(async () => {
  await browser.close()
  site.close()
})

/** Day 14 with 48 of 128 oz, logged three hours ago, so the hour is clear. */
async function board(options = {}, seed = 14) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, ...options })
  const page = await openApp(context, site.url, { seed })
  page.setDefaultTimeout(8000)
  await travel(page, 3 * HOUR)
  return page
}
async function travel(page, seconds) {
  await page.evaluate((seconds) => {
    window.clock += seconds
    window.test.model.refresh()
  }, seconds)
}
const done = async (page) => {
  assert.deepEqual(page.problems, [])
  await page.context().close()
}
const total = (page) => page.evaluate(() => Math.round(window.test.model.water.value.total_ml / 29.5735))
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' })
const openWater = async (page) => {
  await button(page, /^Water,/).click()
  await page.locator('.water-sheet .water-grab').waitFor()
  await page.waitForTimeout(400)
}
const until = (page, check, arg) => page.waitForFunction(check, arg, { timeout: 4000 })
const untilTotal = (page, ounces) =>
  until(page, (oz) => Math.round(window.test.model.water.value.total_ml / 29.5735) === oz, ounces)
async function finger(page) {
  const cdp = await page.context().newCDPSession(page)
  const send = (type, touchPoints) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
  return {
    down: (x, y) => send('touchStart', [{ x, y }]),
    move: (x, y) => send('touchMove', [{ x, y }]),
    up: () => send('touchEnd', []),
    cancel: () => send('touchCancel', []),
  }
}

describe('the day board', { concurrency: 4 }, () => {

test('dragging Jerome pours on release, corrects downward, and never scrolls the sheet', async () => {
  const page = await board({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 620 } })
  await openWater(page)
  const touch = await finger(page)
  const box = await page.locator('.water-grab').boundingBox()
  const x = box.x + box.width / 2
  const y = box.y + box.height * 0.6
  const drag = async (dy) => {
    await touch.down(x, y)
    for (let i = 1; i <= 10; i++) await touch.move(x, y + (dy * i) / 10)
  }
  const quarter = box.height / 4

  await drag(-quarter)
  await page.locator('.water-pill', { hasText: '+32 oz' }).waitFor()
  assert.equal(await total(page), 48, 'nothing is logged while the finger is down')
  assert.match(await page.locator('.water-counter').innerText(), /80 oz to go/)
  assert.equal(await page.locator('.water-sheet').evaluate((el) => el.scrollTop), 0)
  await touch.up()
  await untilTotal(page, 80)
  assert.equal(await page.getByText('Drag Jerome up to add water').count(), 0, 'the hint retires')

  await drag(quarter)
  await page.locator('.water-pill', { hasText: '−32 oz' }).waitFor()
  await touch.up()
  await untilTotal(page, 48)
  await page.getByText('correction').waitFor()

  // A phone call: the system takes the touch away.
  await drag(-quarter)
  await touch.cancel()
  await page.waitForTimeout(100)
  assert.equal(await total(page), 48)
  assert.equal(await page.locator('.water-pill').count(), 0)

  await button(page, 'Undo last').click()
  await untilTotal(page, 80)
  await done(page)
})

test('with a keyboard alone: pour with Jerome, change your mind, log another amount', async () => {
  const page = await board()
  const tabTo = async (selector) => {
    for (let i = 0; i < 40; i++) {
      if (await page.evaluate((s) => document.activeElement?.matches(s), selector)) return
      await page.keyboard.press('Tab')
    }
    assert.fail(`Tab never reached ${selector}`)
  }
  await tabTo('[aria-label^="Water,"]')
  await page.keyboard.press('Enter')
  await page.locator('.water-sheet').waitFor()
  await tabTo('[role=slider]')
  await page.keyboard.press('PageUp')
  await page.keyboard.press('ArrowUp')
  assert.equal(await page.getByRole('slider').getAttribute('aria-valuetext'), '+9 oz, press Enter to log')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.water-pill').count(), 0)
  assert.equal(await page.locator('.water-sheet').count(), 1, 'Escape only put the line back')
  await page.keyboard.press('PageUp')
  await page.keyboard.press('Enter')
  await untilTotal(page, 56)

  await tabTo('.water-actions button')
  await page.keyboard.press('Enter')
  await page.getByLabel('Amount in ounces').waitFor()
  await page.keyboard.type('201')
  assert.ok(await page.locator('.water-custom button[type=submit]').isDisabled())
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Enter')
  await untilTotal(page, 58)

  await tabTo('.pour button')
  await page.keyboard.press('Enter')
  await untilTotal(page, 56)
  assert.ok(await page.evaluate(() => document.activeElement.matches('.pour button')), 'focus stays in the list')
  await page.keyboard.press('Escape')
  // Back where the keyboard was.
  await until(page, () => document.activeElement.matches('[aria-label^="Water,"]'))
  await done(page)
})

test('the anti-chug guard cannot be outrun by quick taps, and only a clear yes logs', async () => {
  const page = await board()
  await openWater(page)
  // Two bottles in the same instant: the second passes 34 oz within the hour.
  await button(page, /^Log Bottle/).evaluate((el) => (el.click(), el.click()))
  await page.getByText('You’ve logged 24 oz in the last hour; 24 oz more').waitFor()
  assert.equal(await total(page), 72)
  await button(page, 'Wait').click()
  await page.waitForTimeout(100)
  assert.equal(await total(page), 72)

  // Warned pours made with Jerome count as his only once confirmed.
  await page.getByRole('slider').focus()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await button(page, 'Log anyway').click()
  await untilTotal(page, 128)
  await page.getByText('GALLON. DONE.').waitFor()
  assert.equal(await page.getByText('Drag Jerome up to add water').count(), 0)
  assert.equal(await page.locator('.moment').count(), 0, 'a full Jerome is not a full day')
  await done(page)
})

test('a pour can be swiped away', async () => {
  const page = await board({ hasTouch: true, isMobile: true })
  await openWater(page)
  const touch = await finger(page)
  const box = await page.locator('.pour').boundingBox()
  const y = box.y + 20
  const swipe = async (dx) => {
    await touch.down(300, y)
    for (let i = 1; i <= 8; i++) await touch.move(300 + (dx * i) / 8, y)
    await touch.up()
    await page.waitForTimeout(150)
  }
  await swipe(-40)
  assert.equal(await total(page), 48, 'a short swipe springs back')
  await swipe(-160)
  await untilTotal(page, 0)
  await page.getByText('No pours yet today.').waitFor()
  await done(page)
})

/** Everything but the photo. */
async function almost(page) {
  await page.evaluate(async () => {
    const { model } = window.test
    await model.logWaterAdjustment(-1420)
    for (let i = 0; i < 4; i++) {
      await model.logWater(950)
      window.clock += 3700
    }
    await model.logWorkout({ durationMin: 45, outdoor: false })
    await model.logReading(10)
    await model.logNoJunkOk()
  })
}

test('the end of a day: nothing before the last task, then once, and ONWARD closes it', async () => {
  const page = await board()
  await almost(page)
  assert.equal(await page.locator('.moment, .moment-week').count(), 0)
  await button(page, 'Mark photo done').click()
  await page.locator('.moment').waitFor()
  assert.equal(await page.locator('.moment-day').innerText(), 'DAY 14')
  // About 2.5 s from appearing to the settled card, as on the iPhone.
  const began = Date.now()
  await page.locator('.moment-in.settled').waitFor()
  const took = Date.now() - began
  assert.ok(took > 2000 && took < 6000, `settled after ${took} ms`)
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'ONWARD')
  await page.keyboard.press('Enter')
  await until(page, () => !document.querySelector('.moment'))
  assert.equal(await page.evaluate(() => window.test.model.pendingCompletion.value), null)
  await page.getByText('All seven done.').waitFor()

  // The weekly extra's own, smaller one.
  await button(page, /^Mark Apply to a job done/).click()
  await page.getByText('Apply to a job — done.').waitFor()
  await button(page, 'OK').click()
  await until(page, () => !document.querySelector('.moment-week'))

  await button(page, 'More actions').click()
  await page.getByRole('menuitem', { name: 'Close out my day' }).click()
  await button(page, 'Close the day').click()
  await page.getByText('Day 14 is closed').waitFor()
  await done(page)
})

test('a tap skips to the card, and reduced motion starts there', async () => {
  const page = await board()
  await almost(page)
  await button(page, 'Mark photo done').click()
  await page.locator('.moment').click({ position: { x: 30, y: 30 } })
  await page.locator('.moment-in.settled').waitFor({ timeout: 500 })
  await page.keyboard.press('Escape')
  await until(page, () => !document.querySelector('.moment'))
  await done(page)

  const calm = await board({ reducedMotion: 'reduce' })
  await almost(calm)
  await button(calm, 'Mark photo done').click()
  await calm.locator('.moment-in.settled').waitFor({ timeout: 500 })
  assert.equal(await calm.evaluate(() => document.querySelector('.moment').getAnimations({ subtree: true }).filter((a) => a.effect.getTiming().duration > 1).length), 0)
  await done(calm)
})

test('every task marks and unmarks from the board, however fast the taps', async () => {
  const page = await board()
  for (const [mark, undo] of [
    ['Log a 45 minute second workout', 'Undo indoor/outdoor workout'],
    ['Mark 10 pages read', 'Undo last reading entry'],
    ['Attest no junk or alcohol today', 'Un-mark no junk or alcohol for today'],
    ['Mark photo done', 'Un-mark photo for today'],
  ]) {
    await button(page, mark).evaluate((el) => (el.click(), el.click()))
    await button(page, undo).click()
    await button(page, mark).waitFor()
  }
  await done(page)
})

test('before Day 1 there is a countdown and nothing to log', async () => {
  const page = await board({}, 1)
  await travel(page, -3 * DAY)
  await page.getByRole('heading', { name: '3 days to go' }).waitFor()
  await page.getByText('Starts Saturday, July 4').waitFor()
  assert.equal(await page.locator('.board-tile, .board-row').count(), 0)
  await travel(page, 2 * DAY)
  await page.getByRole('heading', { name: '1 day to go' }).waitFor()
  await travel(page, DAY)
  await page.getByRole('heading', { name: 'DAY 1 of 75' }).waitFor()
  await done(page)
})

test('after the last day the challenge is shown honestly, and another can start', async () => {
  const page = await board({}, 75)
  await travel(page, DAY)
  const complete = await page.evaluate(() => window.test.model.summary.value.days_complete_count)
  assert.ok(complete > 70 && complete < 75, 'the seeded last day is only half done')
  await page.getByText(`${complete} of 75 days complete`).waitFor()
  assert.equal(await page.locator('.board-grid .complete').count(), complete)
  assert.equal(await page.locator('.board-grid i').count(), 75)
  await page.getByText('Yesterday is still open').waitFor()
  await button(page, 'Share').click()
  await until(page, () => document.querySelector('dialog'))
  await page.evaluate(() => window.test.close())
  await travel(page, 30 * DAY)
  await button(page, 'Start another 75').click()
  assert.equal(await page.evaluate(() => window.test.model.startingNext.value), true)
  await done(page)
})

test('closing Day 75 goes straight to the finished challenge', async () => {
  const page = await board({}, 75)
  await button(page, 'More actions').click()
  await page.getByRole('menuitem').click()
  await page.getByText('That’s the last of your 75 days.').waitFor()
  await button(page, 'Close the day').click()
  await page.getByText('75 days, done.').waitFor()
  await done(page)
})

test('the season card follows the calendar date, not the day number', async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
  const ash = NOON + 221 * DAY // February 10, 2027
  const first = await openApp(context, site.url, { seed: 5, at: ash })
  assert.equal(await first.locator('.season').count(), 0, 'not in a season')
  await first.evaluate(() => window.test.model.openStore().setSetting('season', 'lent-2027'))
  await first.close()
  const page = await openApp(context, site.url, { seed: null, at: ash })
  await page.getByText('Ash Wednesday').waitFor()
  await page.getByText('Joel 2:12').waitFor()
  await page.getByRole('heading', { name: 'DAY 5 of 75' }).waitFor()
  await page.locator('.season summary').click()
  assert.equal(await page.getByText('Joel 2:12').isVisible(), false)
  await travel(page, DAY)
  await page.getByText('Thursday after Ash Wednesday').waitFor()
  assert.equal(await page.locator('.season').evaluate((el) => el.open), false, 'stays folded')
  await travel(page, -2 * DAY)
  await until(page, () => !document.querySelector('.season'))
  await page.evaluate(() => window.test.model.resetEverything())
  await until(page, async () => (await window.test.model.openStore().setting('season')) === undefined)
  await done(page)
})

})
