// Starting over can be taken back, a full account loses nothing, and moving to
// another account takes the groups along, against a real drome-server.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { PASS_ENV, steps, world } from './people.mjs'

let w
before(async () => void (w = await world(PASS_ENV)))
after(() => w?.close())
const { today, started, backUp, email } = steps(() => w)

async function startOver(page) {
  await page.go('Settings')
  await page.tap(/Start over|Reset/)
  await page.tap('Delete everything')
  await page.getByRole('alertdialog').getByRole('button', { name: /Delete/ }).click()
  await page.getByRole('button', { name: 'Start Day 1' }).waitFor()
}

test('after starting over, the days in the account can be fetched back', async () => {
  const { context, page } = await started(2)
  await backUp(page)
  await page.closeAll()
  await startOver(page)
  await page.see('your account has the days from before you started over')

  // Without a network it says so, and nothing is lost.
  await context.setOffline(true)
  await page.tap('Bring back the days in your account')
  await page.see('They’re still in your account')
  await page.tap('OK', true)
  await context.setOffline(false)
  await page.reload()
  await page.tap('Bring back the days in your account')
  await page.day(3)
  await page.see('Your days are back')
  await context.close()
})

test('after starting over, signing out and in again brings the account’s days', async () => {
  const { context, page } = await started(2)
  await backUp(page)
  await email(page, 'again@example.com')
  await page.see('On another phone or laptop')
  await page.closeAll()
  await startOver(page)
  await page.see('Bring back the days in your account')
  await page.tap('I already have days')
  assert.equal(await page.getByText('There are no days in this account yet').count(), 0)
  await page.tap('Use a different email')
  w.noWait()
  await email(page, 'again@example.com')
  await page.day(3)
  await context.close()
})

test('a full account: one calm line, everything stays here, and other devices’ days still arrive', async () => {
  const { context, page } = await started(0)
  await page.go('Settings')
  await page.tap('Sign in to sync')
  await email(page, 'full@example.com')
  await page.see(/Last synced/)
  await page.closeAll()
  await page.go('Today')
  await context.setOffline(true)
  const outdoor = (p) => p.getByRole('button', { name: /^Log a 45 minute outdoor workout/ }).first()
  await outdoor(page).click()

  w.noWait()
  const other = await w.person()
  const there = await w.open(other)
  await there.tap('I already have days')
  await email(there, 'full@example.com')
  await today(there)
  const junk = (p) => p.getByRole('button', { name: 'Attest no junk or alcohol today' }).first()
  await junk(there).click()
  const { accountId, access } = await page.setting('session')
  const held = async () =>
    (await w.call('POST', '/sync', access, { device_id: 'check', last_server_seq: 0, events: [], config: {} })).events.length
  await w.until('the log from there', async () => (await held()) >= 2)
  w.fill(accountId, 20_000)

  await context.setOffline(false)
  await page.evaluate(() => dispatchEvent(new Event('online')))
  await w.until('their log is here', () => page.getByText('Clean all day').count())
  await page.go('Settings')
  await page.tap('Account & sync')
  await page.see('Your account is full. New entries stay safe in this browser.')
  assert.equal(await page.locator('.account-sync.bad').count(), 0)
  assert.equal(await page.getByRole('alertdialog').count(), 0)
  await page.reload()
  await page.go('Today')
  assert.equal(await page.getByText('tap to log 45 min').count(), 1, 'the walk logged offline is kept')
  assert.deepEqual(page.problems, [])
  await context.close()
  await other.close()
})

test('an organizer of a full group moves to another account with place and role, even if an answer is lost', async () => {
  const one = await started(2)
  await backUp(one.page)
  await email(one.page, 'org@example.com')
  await one.page.see('On another phone or laptop')
  await one.context.close()
  w.noWait()

  const { context, page } = await started(1)
  await page.go('Settings')
  await page.tap(/^Groups/)
  await page.tap('Create a group', true)
  await page.getByLabel('Group name').fill('Own Crew')
  await page.getByLabel('Your display name').fill('Dana')
  await page.getByRole('dialog').getByRole('button', { name: 'Create group' }).click()
  await page.see('Group created')
  const [{ id, invite_code }] = (await page.setting('groups')).groups
  const friend = await w.friend('own-0')
  for (let i = 0; i < 5; i++)
    await w.call('POST', '/groups/join', await w.friend(`own-${i}`), { invite_code, display_name: `F${i}`, can_wait: true })

  let lost = 0
  await context.route('**/v1/account/absorb-guest', async (route) => {
    if (lost++) return route.continue()
    await route.fetch() // It arrives; the answer does not.
    await route.abort()
  })
  await page.closeAll()
  await page.go('Settings')
  await page.tap('Account & sync')
  await email(page, 'org@example.com')
  await page.see('That email already has an account')
  await page.tap('Save a backup and switch')
  await page.see('These are the days from your account')
  await page.evaluate(() => dispatchEvent(new Event('online')))
  await w.until('settled', async () => lost > 1 && !(await page.setting('absorb')))
  const { access } = await page.setting('session')
  const mine = await w.call('GET', `/groups/${id}`, access)
  assert.equal(mine.is_organizer, true)
  assert.deepEqual(mine.members.map((m) => m.display_name).sort(), ['Dana', 'F0', 'F1', 'F2', 'F3'])
  assert.equal(mine.pass.waiting_count, 1)
  assert.equal((await w.call('GET', `/groups/${id}`, friend)).is_organizer, false)
  await w.until('the list here', async () => (await page.setting('groups')).groups[0]?.id === id)
  await context.close()
})
