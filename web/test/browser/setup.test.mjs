// The first screen, Settings, backups and starting over, used the way a person
// uses them, in the real app with the real core.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { serve } from '../../serve.mjs'
import { chromium, devices } from './playwright.mjs'

const web = join(dirname(fileURLToPath(import.meta.url)), '../..')
const dir = mkdtempSync(join(tmpdir(), 'drome-setup-'))
let site
let browser

before(async () => {
  execFileSync('node', ['build.mjs', '--single', '--out', join(dir, 'app')], { cwd: web })
  site = await serve({ root: join(dir, 'app') })
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await site?.close()
  rmSync(dir, { recursive: true, force: true })
})

// Noon in New York on 4 July 2026, unless a test says otherwise.
const NOON = 1783180800
async function open({ at = NOON, hash = '', options = {} } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US', timezoneId: 'America/New_York', ...options })
  await context.addInitScript((at) => {
    window.__dromeClock = () => ({ epoch_secs: at, tz_offset_secs: -14400 })
  }, at)
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  page.problems = []
  page.on('pageerror', (error) => page.problems.push(String(error)))
  page.go = () => page.goto(`${site.url}/${hash}`)
  page.tap = (name, exact = false) => page.getByRole('button', { name, exact }).first().click()
  page.settings = () => page.getByRole('tab', { name: 'Settings' }).click()
  page.see = (text) => page.getByText(text).first().waitFor()
  return page
}
const done = async (page) => {
  assert.deepEqual(page.problems, [])
  await page.context().close()
}
/** The saved challenge, through the app's own backup. */
async function saved(page) {
  await page.settings()
  await page.tap(/Export & backup/)
  const coming = page.waitForEvent('download')
  await page.tap('Back up now')
  const download = await coming
  const path = join(dir, `${Math.random()}.json`)
  await download.saveAs(path)
  await page.tap('Done', true)
  return { path, name: download.suggestedFilename(), json: JSON.parse(readFileSync(path, 'utf8')) }
}

// Every test has a browser profile of its own, so they can share the time.
describe('setup', { concurrency: 4 }, () => {
test('a stranger’s tap counts even while the core is still loading', async () => {
  const page = await open()
  let release
  const held = new Promise((resolve) => (release = resolve))
  await page.route('**/a/core*', async (route) => {
    await held
    await route.continue()
  })
  await page.go()
  await page.tap('Start Day 1')
  await page.see('Getting Drome ready…')
  release()
  await page.getByRole('tab', { name: 'Today' }).waitFor()
  const { json, name } = await saved(page)
  assert.equal(name, 'drome-backup-2026-07-04.json')
  assert.equal(json.challenge.start_date, '2026-07-04')
  assert.equal(json.challenge.initial_water_goal_ml, 3785)
  assert.equal(json.challenge.ruleset, 'flexible')
  assert.deepEqual(json.container_presets.map((p) => p.name), ['32 oz bottle'])
  await done(page)
})

test('starting at 1 AM is Day 1 now, not tomorrow', async () => {
  const page = await open({ at: NOON - 11 * 3600 })
  await page.go()
  await page.tap('Start Day 1')
  const { json } = await saved(page)
  assert.equal(json.summary.today_raw_day_index, 1)
  assert.equal(json.challenge.start_date, '2026-07-03')
  await done(page)
})

test('a failed download is said plainly and keeps what was typed', async () => {
  const page = await open()
  let online = false
  await page.route('**/a/core*', (route) => (online ? route.continue() : route.abort()))
  await page.go()
  await page.tap('Set it up my way')
  await page.getByLabel('Your diet rule').fill('No sugar')
  await page.tap('Start Day 1')
  await page.see('Drome didn’t finish loading.')
  assert.equal(await page.getByLabel('Your diet rule').inputValue(), 'No sugar')
  online = true
  await page.tap('Try again')
  const { json } = await saved(page)
  assert.equal(json.challenge.diet_description, 'No sugar')
  await done(page)
})

test('joining on Day 14 with only a keyboard', async () => {
  const page = await open()
  await page.go()
  const focusOn = async (name) => {
    for (let i = 0; i < 90; i++) {
      await page.keyboard.press('Tab')
      const label = await page.evaluate(() => {
        const e = document.activeElement
        return e.getAttribute('aria-label') ?? e.labels?.[0]?.textContent ?? e.textContent
      })
      if (label.includes(name)) return
    }
    assert.fail(`Tab never reached ${name}`)
  }
  await focusOn('already started')
  await page.keyboard.press('Enter')
  await focusOn('I’m on Day')
  await page.keyboard.press('Control+A')
  await page.keyboard.type('14')
  await page.keyboard.press('Enter') // Only the button moves on.
  await focusOn('catch up 13 days')
  await page.keyboard.press('Enter')
  await page.getByRole('heading', { name: 'Catch up' }).waitFor()
  await focusOn('Day 1, Sun, Jun 21, whole day')
  await page.keyboard.press('Space')
  await focusOn('Diet, day 2')
  await page.keyboard.press('Space')
  await focusOn('Save 2 days')
  await page.keyboard.press('Enter')
  const { json } = await saved(page)
  assert.equal(json.challenge.start_date, '2026-06-21')
  assert.equal(json.summary.today_day_index, 14)
  assert.equal(json.days[0].core_complete, true)
  assert.equal(json.days[0].is_backfilled, true)
  assert.equal(json.days[1].diet_done, true)
  assert.equal(json.days[1].core_complete, false)
  await done(page)
})

test('settings are saved as they are made', async () => {
  const page = await open({ hash: '#demo' })
  await page.go()
  await page.settings()
  await page.getByLabel('Daily goal').fill('0')
  await page.tap('Set', true)
  await page.see('Water goal needs to be more than zero ounces.')
  await page.tap('OK')
  await page.getByLabel('Daily goal').fill('100')
  await page.tap('Set', true)
  await page.getByLabel('Ounces in Bottle').fill('40')
  await page.tap('Add container')
  await page.keyboard.type('Thermos')
  await page.keyboard.press('Enter')
  await page.tap('Edit containers')
  await page.tap('Move Thermos up')
  await page.tap('Remove Glass')
  await page.getByLabel('Day cutoff').selectOption('120')
  await page.getByLabel('Waking end').selectOption('1380')
  await page.getByLabel('Current book').fill('Middlemarch')
  await page.keyboard.press('Enter')
  await page.getByRole('switch', { name: /Apply to a job/ }).uncheck()
  await page.getByText('Save', { exact: true }).waitFor({ state: 'detached' })
  const { json } = await saved(page)
  assert.deepEqual(json.container_presets.map((p) => [p.name, p.ml]), [['Bottle', 1183], ['Thermos', 710]])
  assert.equal(json.days.at(-1).water_goal_ml, 2957)
  assert.equal(json.days[0].water_goal_ml, 3785)
  const { challenge: c } = json
  assert.deepEqual([c.waking_start_minutes, c.waking_end_minutes, c.current_book], [420, 1380, 'Middlemarch'])
  assert.deepEqual(json.events.filter((e) => e.kind === 'cutoff_changed').map((e) => e.payload), [{ day_cutoff_minutes: 120 }])
  assert.equal(await page.getByLabel('Day cutoff').inputValue(), '120')
  assert.equal(json.extra_defs[0].enabled, false)
  await page.see(/Last backed up/)
  await done(page)
})

test('a past day is caught up, and Day 1 is moved, from Settings', async () => {
  const page = await open()
  await page.go()
  await page.tap('already started')
  await page.getByLabel('I’m on Day').fill('14')
  await page.tap('catch up 13 days')
  await page.tap('Mark all complete')
  await page.tap('Next week')
  await page.tap('Ten pages read, day 13')
  await page.tap('Save 13 days')
  await page.settings()
  await page.tap(/Catch up past days/)
  await page.see('Week 2 of 2') // It opens where something is missing.
  await page.tap('Ten pages read, day 13')
  await page.tap('Save 1 day')
  await page.getByText('1 open').waitFor({ state: 'detached' })
  await page.tap('Change start day')
  await page.getByLabel('I’m on Day').fill('20')
  await page.see('Puts Day 1 on Jun 15, 2026.')
  await page.tap('Save', true)
  await page.see('Day 20 of 75')
  const { json } = await saved(page)
  const day = json.days.find((d) => d.date === '2026-07-03')
  assert.deepEqual([day.core_complete, day.is_backfilled, day.reading_pages], [true, true, 0])
  await done(page)
})

test('back up, start over in two acts, and restore', async () => {
  const page = await open({ hash: '#demo' })
  await page.go()
  const { path, json: whole } = await saved(page)

  await page.tap('Reset Drome')
  await page.see(/all 14 days of logged history/)
  await page.tap('Delete everything')
  await page.see('Last check')
  await page.keyboard.press('Escape')
  await page.tap('Cancel, keep everything')
  await page.see('Day 14 of 75')
  await page.tap('Reset Drome')
  await page.tap('Delete everything')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete everything' }).click()
  await page.getByRole('heading', { name: 'DROME' }).waitFor()

  const file = page.locator('input[type=file]')
  const wrong = [
    ['days.csv', 'Date,Day,Workout\n', /spreadsheet export/],
    ['notes.json', 'hello', /isn’t a Drome backup/],
    ['other.json', '{"a":1}', /isn’t a Drome backup/],
    ['newer.json', JSON.stringify({ ...whole, export_schema_version: 9 }), /unsupported export schema version 9.*Nothing was changed/],
  ]
  for (const [name, text, says] of wrong) {
    writeFileSync(join(dir, name), text)
    await file.setInputFiles(join(dir, name))
    await page.see(says)
    await page.tap('OK')
  }
  await file.setInputFiles(path)
  await page.see('Day 14 of 75')
  await page.tap('Restore', true)
  await page.getByRole('tab', { name: 'Today' }).waitFor()
  const again = await saved(page)
  assert.deepEqual(again.json.days, whole.days)
  assert.deepEqual(again.json.container_presets, whole.container_presets)
  await done(page)
})

test('a backup can take the place of a running challenge, after a second yes', async () => {
  const old = await open({ hash: '#demo=40' })
  await old.go()
  const { path, json: whole } = await saved(old)
  await done(old)

  const page = await open()
  await page.go()
  await page.tap('Start Day 1')
  await page.settings()
  await page.tap(/Export & backup/)
  await page.locator('input[type=file]').setInputFiles(path)
  await page.see('In this browser now')
  await page.see('Day 40 of 75')
  await page.tap('Replace with this backup')
  await page.see('Last check')
  await page.keyboard.press('Escape')
  await page.getByRole('alertdialog').waitFor({ state: 'detached' })
  await page.tap('Replace with this backup')
  await page.tap('Replace', true)
  await page.see('Your history is back in this browser.')
  await page.tap('OK')
  await page.tap('Done', true)
  assert.deepEqual((await saved(page)).json.days, whole.days)
  await done(page)
})

test('the next 75 keeps the settings, and can be called off', async () => {
  const page = await open({ hash: '#demo=80' })
  await page.go()
  const next = page.getByRole('button', { name: /another|again|next 75|new 75/i }).first()
  await next.waitFor({ timeout: 30_000 }) // 80 days of examples are logged first.
  // Below the fold, where the tab bar would take the tap.
  await next.evaluate((button) => button.scrollIntoView({ block: 'center' }))
  await next.click()
  await page.see('Set up your next 75')
  assert.match(await page.getByLabel('Your diet rule').inputValue(), /Whole foods/)
  assert.equal(await page.getByLabel('Container name').first().inputValue(), 'Bottle')
  await page.tap('Cancel', true)
  await next.click()
  await page.tap('Start Day 1')
  const { json } = await saved(page)
  assert.equal(json.summary.today_raw_day_index, 1)
  assert.deepEqual(json.container_presets.map((p) => p.name), ['Bottle', 'Glass'])
  assert.equal(json.challenge.current_book, 'Atomic Habits')
  await done(page)
})

test('an invite code opens the invite', async () => {
  const page = await open()
  await page.go()
  await page.tap('I have an invite code')
  await page.getByLabel(/friend’s code/).fill('no')
  await page.tap('Continue')
  await page.see(/doesn’t look like an invite code/)
  await page.getByLabel(/friend’s code/).fill('https://drome.day/j/#abcd2345')
  await Promise.all([page.waitForEvent('load'), page.tap('Continue')])
  assert.equal(new URL(page.url()).hash, '#join=ABCD2345')
  await done(page)
})

test('the install card: steps on an iPhone, gone once dismissed or installed', async () => {
  const { defaultBrowserType: _, ...iPhone } = devices['iPhone 13']
  const page = await open({ hash: '#demo', options: iPhone })
  await page.go()
  await page.settings()
  await page.see('Put Drome on your Home Screen')
  await page.tap('Don’t show this again')
  await page.reload()
  await page.settings()
  assert.equal(await page.locator('.install').count(), 0)
  await done(page)

  const laptop = await open({ hash: '#demo' })
  await laptop.go()
  await laptop.settings()
  assert.equal(await laptop.locator('.install').count(), 0)
  await laptop.evaluate(() => {
    const offer = new Event('beforeinstallprompt', { cancelable: true })
    offer.prompt = async () => ({ outcome: 'accepted' })
    dispatchEvent(offer)
  })
  await laptop.locator('.install').getByRole('button', { name: 'Install' }).click()
  await laptop.locator('.install').waitFor({ state: 'detached' })
  await done(laptop)
})
})
