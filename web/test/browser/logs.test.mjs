// Workouts, reading, photos, the day editor, history and the share card, used
// the way a person uses them, against the real core and real storage.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { NOON, openApp, serveHarness, TODAY } from './logs.page.mjs'
import { chromium } from './playwright.mjs'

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

/** Runs `use` on a fresh browser profile and checks nothing threw. */
const on = (options, use) => async () => {
  const { app, ...context } = options
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, ...context })
  c.setDefaultTimeout(5000)
  try {
    const page = await openApp(c, site.url, app)
    await use(page, c)
    assert.deepEqual(page.problems, [])
  } finally {
    await c.close()
  }
}
const button = (page, name, exact = false) => page.getByRole('button', { name, exact })
const day = (page, date = TODAY) => page.evaluate((date) => test.model.dayState(date), date)
const sheet = (page, name) => page.evaluate((name) => test.sheet(name), name)

test('workouts: a slot logs, shows and takes back exactly its own workout', on({}, async (page) => {
  await sheet(page, 'workouts')
  await button(page, 'Log a 45 minute indoor or outdoor workout').click()
  await button(page, 'Undo indoor or outdoor. Done · 45 min').waitFor()
  assert.equal((await day(page)).second_workout_done, true)
  await button(page, 'Undo outdoor workout. Done · 45 min').click()
  await button(page, 'Log a 45 minute outdoor workout. Open · Tap to log').waitFor()
  await button(page, 'Log a 45 minute indoor or outdoor workout. 1 of 2 · 45 min').waitFor()
  assert.deepEqual((await day(page)).workouts.map((w) => w.outdoor), [false])
}))

test('workouts: two taps in a row log one workout, not a log and an undo', on({}, async (page) => {
  await sheet(page, 'workouts')
  await button(page, 'Log a 45 minute indoor or outdoor workout').evaluate((b) => (b.click(), b.click()))
  await button(page, 'Undo indoor or outdoor').waitFor()
  await page.waitForTimeout(100)
  assert.equal((await day(page)).workouts.length, 2)
}))

test('workouts: the form works with the keyboard alone', on({}, async (page) => {
  await sheet(page, 'workouts')
  await button(page, 'Increase duration').focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await page.keyboard.press('Tab') // The outdoor switch.
  await page.keyboard.press('Space')
  await page.keyboard.press('Tab')
  await page.keyboard.type('  Hills  ')
  await page.keyboard.press('Enter') // Closes the keyboard, logs nothing.
  assert.equal((await day(page)).workouts.length, 1)
  await button(page, 'Log 55 min outdoor').focus()
  await page.keyboard.press('Enter')
  await page.getByText('Hills').first().waitFor()
  const [, added] = (await day(page)).workouts
  assert.deepEqual([added.duration_min, added.outdoor, added.note], [55, true, 'Hills'])
  assert.equal(await page.getByPlaceholder('Note (optional)').inputValue(), '')
  await button(page, 'Undo 55 minute outdoor workout').click()
  await page.waitForFunction((d) => test.model.dayState(d).workouts.length === 1, TODAY)
  await page.keyboard.press('Escape')
  await page.locator('dialog').waitFor({ state: 'detached' })
}))

test('reading: pages add up, peel off one entry at a time, and the book changes', on({}, async (page) => {
  await sheet(page, 'reading')
  await button(page, 'Log 5').click()
  await page.getByText('5 to go').waitFor()
  await button(page, '+10 pages').click()
  await page.getByText('Reading done for today').waitFor()
  await page.getByText('159').waitFor() // 12 days of 12, and these 15.
  await button(page, 'Undo last entry').click()
  await page.getByText('5 to go').waitFor()
  await button(page, 'Undo last entry').click()
  await page.getByText('10 to go').waitFor()
  assert.equal(await button(page, 'Undo last entry').count(), 0)

  await button(page, 'Edit book title').click()
  await page.keyboard.type(' again')
  await page.keyboard.press('Escape')
  await page.getByText('Atomic Habits', { exact: true }).waitFor()
  assert.equal(await page.locator('dialog').count(), 1, 'Escape leaves the field, not the sheet')
  await button(page, 'Edit book title').click()
  await page.getByLabel('Book title').fill('  The Rule of Saint Benedict ')
  await page.keyboard.press('Enter')
  await page.getByText('The Rule of Saint Benedict', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => test.model.challenge.value.current_book), 'The Rule of Saint Benedict')
}))

/** A JPEG as a phone writes it: stored sideways, turned by EXIF, with a place.
 *  Left half red, right half blue before turning. */
async function phoneJpeg(page, width = 2400, height = 1200) {
  const bytes = await page.evaluate(async ([width, height]) => {
    const canvas = Object.assign(document.createElement('canvas'), { width, height })
    const c = canvas.getContext('2d')
    c.fillStyle = 'red'
    c.fillRect(0, 0, width / 2, height)
    c.fillStyle = 'blue'
    c.fillRect(width / 2, 0, width / 2, height)
    const blob = await new Promise((done) => canvas.toBlob(done, 'image/jpeg', 0.9))
    return [...new Uint8Array(await blob.arrayBuffer())]
  }, [width, height])
  // TIFF: orientation 6 (turn right), and a GPS block holding "40.7128N".
  const tiff = Buffer.alloc(8 + 2 + 24 + 4 + 2 + 12 + 4 + 8)
  tiff.write('II*\0', 0, 'latin1')
  tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(2, 8)
  const entry = (at, tag, type, count, value) => {
    tiff.writeUInt16LE(tag, at)
    tiff.writeUInt16LE(type, at + 2)
    tiff.writeUInt32LE(count, at + 4)
    tiff.writeUInt32LE(value, at + 8)
  }
  entry(10, 0x0112, 3, 1, 6)
  entry(22, 0x8825, 4, 1, 38)
  tiff.writeUInt16LE(1, 38)
  entry(40, 0x001d, 2, 8, 56)
  tiff.write('40.7128N', 56, 'latin1')
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
  const head = Buffer.from([0xff, 0xe1, 0, 0])
  head.writeUInt16BE(body.length + 2, 2)
  const jpeg = Buffer.from(bytes)
  return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)])
}
const stored = (page) =>
  page.evaluate(async () => {
    const store = test.model.openStore()
    return Promise.all(
      (await store.photoRefs()).map(async (ref) => {
        const { bytes, type } = await store.photo(ref)
        const bitmap = await createImageBitmap(new Blob([bytes], { type }))
        const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 2 })
        const c = canvas.getContext('2d')
        c.drawImage(bitmap, 0, 0, 1, 2)
        const [top, bottom] = [c.getImageData(0, 0, 1, 1).data, c.getImageData(0, 1, 1, 1).data]
        const text = new TextDecoder('latin1').decode(bytes)
        return {
          ref, type, buffer: bytes instanceof ArrayBuffer, width: bitmap.width, height: bitmap.height,
          leaks: /Exif|40\.7128/.test(text), topRed: top[0] > 200 && top[2] < 60, bottomBlue: bottom[2] > 200 && bottom[0] < 60,
        }
      }),
    )
  })
/** Waits until the only stored picture is a different one. */
async function replaced(page, old) {
  for (let i = 0; i < 100; i++) {
    const refs = await page.evaluate(() => test.model.openStore().photoRefs())
    if (refs.length === 1 && refs[0] !== old) return
    await page.waitForTimeout(20)
  }
  assert.fail('the picture was not replaced')
}
const attach = (page, label, name, mimeType, buffer) =>
  page.getByLabel(label).setInputFiles({ name, mimeType, buffer })

test('photo: attached upright, small, with its place removed; replaced and deleted with its log', on({}, async (page) => {
  await page.evaluate(() => {
    window.urls = 0
    const [make, drop] = [URL.createObjectURL, URL.revokeObjectURL]
    URL.createObjectURL = (b) => (window.urls++, make.call(URL, b))
    URL.revokeObjectURL = (u) => (window.urls--, drop.call(URL, u))
  })
  await sheet(page, 'photo')
  await attach(page, 'Attach today’s photo', 'IMG_0001.jpg', 'image/jpeg', await phoneJpeg(page))
  await button(page, 'Today’s progress photo. Show it full size').waitFor()
  const [first, ...others] = await stored(page)
  assert.equal(others.length, 0)
  assert.match(first.ref, /^2026-07-04-[0-9a-f]{16}\.jpg$/)
  assert.deepEqual({ ...first, ref: '' }, {
    ref: '', type: 'image/jpeg', buffer: true, width: 800, height: 1600, leaks: false, topRed: true, bottomBlue: true,
  })
  assert.equal((await day(page)).photo_done, true)

  await attach(page, 'Replace today’s photo', 'b.jpg', 'image/jpeg', await phoneJpeg(page, 600, 400))
  await replaced(page, first.ref)
  assert.deepEqual((await stored(page)).map((p) => [p.width, p.height]), [[400, 600]])

  const download = page.waitForEvent('download')
  await button(page, 'Save to this device').click()
  assert.equal((await download).suggestedFilename(), 'drome-2026-07-04.jpg')

  await button(page, 'Un-mark today’s photo').click()
  await button(page, 'Keep it').click()
  assert.equal((await stored(page)).length, 1)
  await button(page, 'Un-mark today’s photo').click()
  await button(page, 'Delete the picture').click()
  await page.getByText('Not done yet').waitFor()
  assert.deepEqual(await stored(page), [])
  await page.evaluate(() => test.close())
  await page.waitForTimeout(50)
  assert.equal(await page.evaluate(() => window.urls), 1, 'only the download’s address is still waiting to be freed')
}))

test('photo: no tap deletes a picture without asking, on the board or in the day editor', on({}, async (page) => {
  const open = () => page.locator('dialog').last()
  await sheet(page, 'photo')
  await attach(page, 'Attach today’s photo', 'a.jpg', 'image/jpeg', await phoneJpeg(page, 60, 40))
  await page.getByText('Photo done today').waitFor()
  await page.evaluate(() => test.close())
  await page.locator('dialog').waitFor({ state: 'detached' })
  await button(page, 'Un-mark photo for today').click()
  await open().getByRole('button', { name: 'Keep it' }).click()
  assert.equal((await stored(page)).length, 1)
  assert.equal((await day(page)).photo_done, true)

  await page.evaluate(() => test.tab('history'))
  await button(page, /^Day 14, today/).click()
  await button(page, 'Un-mark, progress photo, for this day').click()
  await open().getByRole('button', { name: 'Delete the picture' }).click()
  await button(page, 'Taken, progress photo, for this day').waitFor()
  assert.deepEqual(await stored(page), [])
}))

test('photo: when storage does not answer, un-marking asks rather than deletes', on({}, async (page) => {
  await sheet(page, 'photo')
  await attach(page, 'Attach today’s photo', 'a.jpg', 'image/jpeg', await phoneJpeg(page, 60, 40))
  await page.getByText('Photo done today').waitFor()
  await page.evaluate(() => {
    test.close()
    const store = test.model.openStore()
    store.photo = () => Promise.reject(new Error('no answer'))
    window.answer = () => delete store.photo
  })
  await page.locator('dialog').waitFor({ state: 'detached' })
  await button(page, 'Un-mark photo for today').click()
  await button(page, 'Keep it').click()
  await sheet(page, 'photo')
  await page.getByText('couldn’t open the picture just now').waitFor()
  assert.equal(await page.getByText('on another device').count(), 0)
  await page.evaluate(() => window.answer())
  assert.equal((await stored(page)).length, 1)
}))

test('photo: a new picture on a finished day is not a second finish', on({}, async (page) => {
  await page.evaluate(async () => {
    const m = test.model
    await m.logWater(2400, m.today.value.date)
    await m.logWorkout({ durationMin: 45, outdoor: false })
    await m.logReading(10)
    await m.logNoJunkOk()
  })
  await sheet(page, 'photo')
  await attach(page, 'Attach today’s photo', 'a.jpg', 'image/jpeg', await phoneJpeg(page, 60, 40))
  await page.waitForFunction(() => test.model.pendingCompletion.value)
  await page.evaluate(() => (test.model.pendingCompletion.value = null))
  await page.locator('dialog').first().waitFor({ state: 'detached' })
  await sheet(page, 'photo')
  const [old] = await stored(page)
  await attach(page, 'Replace today’s photo', 'b.jpg', 'image/jpeg', await phoneJpeg(page, 60, 40))
  await replaced(page, old.ref)
  assert.equal(await page.evaluate(() => test.model.pendingCompletion.value), null)
  assert.equal((await day(page)).core_complete, true)
}))

test('photo: a picture this browser can’t open says so and can still be marked taken', on({}, async (page) => {
  await sheet(page, 'photo')
  await attach(page, 'Attach today’s photo', 'IMG_2.HEIC', 'image/heic', Buffer.from('ftypheic'))
  await page.getByText('This browser can’t open HEIC photos.').waitFor()
  assert.equal((await day(page)).photo_done, false)
  await button(page, 'Mark as taken without a picture').click()
  await page.getByText('Photo done today').waitFor()
  await button(page, 'Un-mark today’s photo').click()
  await page.getByText('Not done yet').waitFor()
}))

test('photo: one logged on another device is named, not shown broken', on({}, async (page) => {
  await page.evaluate((date) =>
    test.model.save((call) => void call.log_photo_done({ now: test.now(), effective_date: date, photo_ref: `${date}.jpg` })), TODAY)
  await sheet(page, 'photo')
  await page.getByText('The picture is on another device.').waitFor()
  assert.equal(await page.locator('dialog img').count(), 0)
  // One added here is shown, and the other device's log is left alone.
  await attach(page, 'Attach today’s photo', 'a.jpg', 'image/jpeg', await phoneJpeg(page, 60, 40))
  await button(page, 'Today’s progress photo. Show it full size').waitFor()
  assert.equal(await page.getByText('another device').count(), 0)
}))

test('photo: phones get a camera and a library', on({ hasTouch: true, isMobile: true }, async (page) => {
  await sheet(page, 'photo')
  const inputs = await page.locator('input[type=file]').evaluateAll((all) => all.map((i) => [i.accept, i.getAttribute('capture')]))
  assert.deepEqual(inputs, [['image/*', 'user'], ['image/*', null]])
}))

test('history: a day opens with the keyboard, is edited, and can be finished', on({}, async (page) => {
  await page.evaluate(() => test.tab('history'))
  await page.getByText('12 of 14 days complete so far. Tap a day to edit or share it.').waitFor()
  await page.locator('.history-grid [tabindex="0"]').focus()
  await page.keyboard.press('ArrowRight') // Nothing past today.
  await page.keyboard.press('ArrowLeft')
  assert.match(await page.evaluate(() => document.activeElement.ariaLabel), /^Day 13, .*July 3.*, not complete$/)
  await page.keyboard.press('Enter')
  await page.getByRole('heading', { name: /^Day 13 — / }).waitFor()
  await button(page, '+10 pages, reading, for this day').click()
  // That finished the day: the moment takes the editor's place.
  await page.waitForFunction(() => test.model.pendingCompletion.value?.dayIndex === 13)
  await page.getByRole('heading', { name: /^Day 13 — / }).waitFor({ state: 'detached' })
  assert.equal((await day(page, '2026-07-03')).core_complete, true)
  assert.equal((await day(page)).reading_pages, 0)
}))

test('day editor: water is topped up and pours taken back, on that day only', on({}, async (page) => {
  await page.evaluate(() => test.tab('history'))
  await button(page, /^Day 3 /).click()
  await button(page, 'Un-mark, outdoor workout, for this day').click()
  await button(page, 'Log 45 min, outdoor workout, for this day').waitFor()
  await button(page, 'Un-mark, progress photo, for this day').click()
  await button(page, 'Taken, progress photo, for this day').waitFor()
  await button(page, /^Remove 128 ounces/).click()
  await button(page, 'Met goal (+128 oz), water, for this day').click()
  await page.waitForFunction(() => test.model.dayState('2026-06-23').water_done)
  await button(page, /^Remove 128 ounces/).waitFor()
  await button(page, 'Share this day’s card').click()
  await page.getByAltText(/^Day 3 of 75, JUNE 23, 2026\./).waitFor()
  await page.keyboard.press('Escape')
  await page.getByAltText(/^Day 3/).waitFor({ state: 'detached' })
  assert.equal(await page.locator('dialog').count(), 1, 'back on the editor')
}))

const begin = (page, start_date, days = []) =>
  page.evaluate(([start_date, days]) =>
    test.model.startChallenge({
      ruleset: 'flexible', start_date, length_days: 75, day_cutoff_minutes: 240, waking_start_minutes: 420,
      waking_end_minutes: 1320, initial_water_goal_ml: 3785, diet_description: null, current_book: null,
    }, { days }), [start_date, days])

test('history: before Day 1 nothing can be opened, and nothing is called missed', on({ app: { seed: null } }, async (page) => {
  await page.evaluate(() => test.tab('history'))
  await begin(page, '2026-07-10')
  await page.getByText('No days yet').waitFor()
  await page.getByText('Day 1 is Friday, July 10.').waitFor()
  assert.equal(await page.locator('.history-cell.ahead').count(), 76) // 75 and the key.
  assert.equal(await page.locator('.history button').count(), 0)
  assert.equal(await page.getByText('Not complete').count(), 0)
}))

test('history: after the last day all 75 stay open; caught-up days are marked', on({ app: { seed: null } }, async (page) => {
  const all = { water: true, outdoor_workout: true, second_workout: true, reading: true, diet: true, no_junk: true, photo: true, extra_ids: [] }
  await page.evaluate(() => test.tab('history'))
  await begin(page, '2026-04-01', [{ date: '2026-04-01', ...all }, { date: '2026-04-02', ...all, reading: false }])
  await page.getByText('1 of 75 days complete. Tap a day to edit or share it.').waitFor()
  assert.equal(await page.locator('.history-grid button').count(), 75)
  assert.equal(await page.locator('.history-list li').count(), 75)
  await button(page, /^Day 1, .*, complete, backfilled$/).click()
  // No log stands behind it, so it is done and there is nothing to un-mark.
  assert.equal(await page.locator('dialog').getByText('Done', { exact: true }).count(), 8)
  assert.equal(await page.getByText('Un-mark', { exact: true }).count(), 0)
}))

test('share card: the same 1080 × 1920 picture in light and dark, sent with an invite', async () => {
  const cards = []
  for (const colorScheme of ['light', 'dark'])
    await on({ colorScheme }, async (page) => {
      await page.evaluate(() => {
        window.sent = []
        navigator.canShare = () => true
        navigator.share = async (what) => void window.sent.push(what)
      })
      await page.evaluate((date) => test.share(date), TODAY)
      await button(page, 'Share Day 14').click()
      await page.getByRole('switch', { name: 'Add an invite link' }).click()
      await button(page, 'Share Day 14').click()
      const [plain, invite] = await page.evaluate(async () =>
        Promise.all(
          window.sent.map(async ({ files: [file], text }) => {
            const picture = await createImageBitmap(file)
            const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer())
            return { text, type: file.type, size: [picture.width, picture.height], hash: String(new Uint8Array(hash)) }
          }),
        ))
      assert.deepEqual([plain.type, plain.size, plain.text], ['image/png', [1080, 1920], undefined])
      assert.match(invite.text, /Day 14 of 75 on Drome\..* https:\/\/drome\.day\/app\/$/)
      cards.push(plain.hash)
    })()
  assert.equal(cards[0], cards[1])
})

test('share card: without a share sheet it downloads and copies', on({ permissions: ['clipboard-read', 'clipboard-write'] }, async (page) => {
  await page.evaluate(() => (navigator.canShare = undefined))
  await page.evaluate((date) => test.share(date), TODAY)
  const download = page.waitForEvent('download')
  await button(page, 'Download Day 14').click()
  assert.equal((await download).suggestedFilename(), 'drome-day.png')
  await button(page, 'Copy image').click()
  await page.getByText('Image copied.').waitFor()
  assert.deepEqual(await page.evaluate(async () => (await navigator.clipboard.read())[0].types), ['image/png'])
}))

test('share card: closing the share sheet is not an error, a refusal offers the download', on({}, async (page) => {
  await page.evaluate(() => {
    navigator.canShare = () => true
    navigator.share = () => Promise.reject(new DOMException('', window.reason))
    window.reason = 'AbortError'
  })
  await page.evaluate((date) => test.share(date), TODAY)
  await button(page, 'Share Day 14').click()
  await page.waitForTimeout(50)
  await button(page, 'Share Day 14').waitFor()
  await page.evaluate(() => (window.reason = 'NotAllowedError'))
  await button(page, 'Share Day 14').click()
  await button(page, 'Download Day 14').waitFor()
}))

test('a day rolls over under an open photo sheet without mixing the days', on({}, async (page) => {
  await sheet(page, 'photo')
  await page.evaluate((at) => (window.clock = at), NOON + 86_400)
  await attach(page, 'Attach today’s photo', 'a.jpg', 'image/jpeg', await phoneJpeg(page, 60, 40))
  await button(page, 'Today’s progress photo. Show it full size').waitFor()
  assert.match((await stored(page))[0].ref, /^2026-07-05-/)
  assert.equal((await day(page)).photo_done, false)
}))
