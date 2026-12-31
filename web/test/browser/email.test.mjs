// An email on the account, against a real drome-server: the same days on
// another device, an address that is taken, signing out and deleting.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, test } from 'node:test'
import { steps, world } from './people.mjs'

let w
before(async () => void (w = await world()))
after(() => w?.close())
const { today, diet, started, backUp, email } = steps(() => w)

test('an email opens the same days on another device; signing out and deleting keep them', async () => {
  const { context, page } = await started(2)
  await backUp(page)
  await email(page, 'ben@example.com')
  await page.see('On another phone or laptop')

  w.noWait()
  const laptop = await w.person({ viewport: { width: 1280, height: 800 } })
  const other = await w.open(laptop)
  await other.tap('Start Day 1')
  await today(other)
  await other.go('Settings')
  await other.tap('Sign in to sync')
  await email(other, 'ben@example.com')
  await other.see('Your challenge changed')
  assert.equal((await other.setting('syncAgreed')).challenge, (await page.setting('syncAgreed')).challenge)
  await other.tap('OK', true)
  await other.see('Free during beta')
  await other.see(/Last synced/)

  // A log here arrives there when that one comes to the front.
  await other.tap('Done', true)
  await other.go('Today')
  await diet(other).click()
  await other.waitForTimeout(900)
  await page.tap('Done', true)
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))

  await other.go('Settings')
  await other.tap('Account & sync')
  await other.tap('Sign out', true)
  await other.see('Why sign in')
  await other.tap('Done', true)
  await other.go('Today')
  await other.day(3)

  await page.go('Settings')
  await page.tap('Account & sync')
  await page.tap('Delete account…', true)
  await page.getByRole('button', { name: 'Delete account', exact: true }).click()
  await page.see('Why sign in')
  assert.equal(await page.setting('session'), null)
  await page.tap('Done', true)
  await page.go('Today')
  await page.day(3)
  assert.deepEqual([page.problems, other.problems], [[], []])
  await context.close()
  await laptop.close()
})

test('an email that opens another account: a backup first, then its days, and the groups come along', async () => {
  const one = await started(2)
  await backUp(one.page)
  await email(one.page, 'cy@example.com')
  await one.page.see('On another phone or laptop')
  const theirs = (await one.page.setting('syncAgreed')).challenge

  const ana = await w.friend('ana-switch')
  const group = await w.group(ana)
  w.noWait()
  const context = await w.person()
  const page = await w.open(context, `/j/#${group.invite_code}`)
  await w.join(page, 'Cy')
  await page.see('You’re in Morning Crew')
  await page.go('Settings')
  await page.tap('Account & sync')
  await email(page, 'cy@example.com')
  await page.see('That email already has an account')
  const coming = page.waitForEvent('download')
  await page.tap('Save a backup and switch')
  const file = JSON.parse(readFileSync(await (await coming).path(), 'utf8'))
  assert.notEqual(file.challenge.id, theirs)
  await page.see('These are the days from your account')
  await w.until('their days are here', async () => (await page.setting('syncAgreed'))?.challenge === theirs)
  await w.until('one Cy in the group, three days in', async () => {
    const { members } = await w.call('GET', `/groups/${group.id}`, ana)
    return members.length === 2 && members[1].display_name === 'Cy' && members[1].day_index >= 3
  })
  await w.until('settled', async () => !(await page.setting('retire')))
  assert.equal(await page.setting('guestKey'), null)
  await context.close()
  await one.context.close()
})

test('the first empty screen has a way in for someone whose days are elsewhere', async () => {
  const { context, page } = await started(2)
  await backUp(page)
  await email(page, 'eve@example.com')
  await page.see('On another phone or laptop')
  w.noWait()
  // An app on the Home Screen shares nothing with Safari.
  const app = await w.person()
  await app.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }))
  const fresh = await w.open(app)
  await fresh.tap('I already have days')
  await fresh.see('The app on your Home Screen keeps its own days')
  await email(fresh, 'eve@example.com')
  await today(fresh)
  await fresh.day(3)
  assert.deepEqual(fresh.problems, [])
  await context.close()
  await app.close()
})
