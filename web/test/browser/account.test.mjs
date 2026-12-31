// Keeping days safe against a real drome-server: the one-tap backup, coming
// back after the browser cleared everything, and starting over on purpose.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { steps, world } from './people.mjs'

let w
before(async () => void (w = await world()))
after(() => w?.close())
const { today, started, backUp, email } = steps(() => w)

/** What Safari does to a site nobody opened for a week. Cookies stay. */
async function clearStorage(context) {
  const page = await context.newPage()
  await page.goto(`${w.site.url}/healthz`)
  await page.evaluate(async () => {
    localStorage.clear()
    for (const { name } of await indexedDB.databases())
      await new Promise((ok) => (indexedDB.deleteDatabase(name).onsuccess = ok))
  })
  await page.close()
}

test('one tap backs up, and the days come back after the browser clears everything', async () => {
  const { context, page } = await started(2)
  await page.see('Keep my days safe')
  await backUp(page)
  await page.tap('Done', true)
  assert.equal(await page.getByRole('button', { name: 'Back them up' }).count(), 0, 'not offered again')
  const before = (await page.setting('syncAgreed')).challenge
  await page.close()

  await clearStorage(context)
  const back = await w.open(context)
  await back.see('Welcome back. Your days are safe.')
  await today(back)
  assert.equal((await back.setting('syncAgreed')).challenge, before)
  await back.day(3)
  assert.deepEqual(back.problems, [])
  await context.close()
})

test('a stranger with nothing to recover is asked for once, and sees nothing of it', async () => {
  const context = await w.person()
  const asked = []
  context.on('request', (r) => r.url().endsWith('/recover') && asked.push(r))
  const page = await w.open(context)
  await page.getByRole('button', { name: 'Start Day 1' }).waitFor()
  await w.until('the answer is kept', () => page.setting('seen'))
  await page.reload()
  await page.getByRole('button', { name: 'Start Day 1' }).waitFor()
  await page.waitForTimeout(300)
  assert.equal(asked.length, 1)
  await context.close()
})

test('the offer goes away for good when dismissed on day 3', async () => {
  const { context, page } = await started(2)
  await page.see('Keep my days safe')
  await page.tap('Not now')
  assert.equal(await page.getByText('Keep my days safe').count(), 0)
  await page.reload()
  await today(page)
  await page.waitForTimeout(300)
  assert.equal(await page.getByText('Keep my days safe').count(), 0)
  await context.close()
})

test('starting over on purpose: the days here stay gone, and the copy in the account stays', async () => {
  const { context, page } = await started(2)
  await backUp(page)
  await email(page, 'dee@example.com')
  await page.see('On another phone or laptop')
  const old = (await page.setting('syncAgreed')).challenge
  const { access } = await page.setting('session')
  await page.tap('Done', true)
  await page.go('Settings')
  await page.tap(/Start over|Reset/)
  await page.see('the copy in your account isn’t touched')
  await page.tap('Delete everything')
  await page.getByRole('alertdialog').getByRole('button', { name: /Delete/ }).click()
  await page.getByRole('button', { name: 'Start Day 1' }).waitFor()

  const calls = []
  context.on('request', (r) => /\/(recover|sync)$/.test(r.url()) && calls.push(r.url()))
  const empty = async (p) => {
    await p.getByRole('button', { name: 'Start Day 1' }).waitFor()
    await p.evaluate(() => (dispatchEvent(new Event('online')), document.dispatchEvent(new Event('visibilitychange'))))
    await p.waitForTimeout(1200)
    assert.equal(await p.getByRole('tab', { name: 'Today' }).count(), 0, 'the days came back uninvited')
  }
  await empty(page)
  await page.close()
  const later = await w.open(context)
  await empty(later)
  assert.deepEqual(calls, [])
  const kept = await w.call('POST', '/sync', access, { device_id: 'check', last_server_seq: 0, events: [], config: {} })
  assert.ok(JSON.stringify(kept.config).includes(old), 'the account still has the old challenge')
  assert.ok(kept.events.length > 0)

  // A new challenge takes the old one's place, and nothing jumps back.
  await later.tap('Start Day 1')
  await today(later)
  await w.until('settled', async () => (await later.setting('syncAgreed'))?.challenge !== old)
  await later.reload()
  await later.day(1)
  assert.equal(await later.getByRole('alertdialog').count(), 0)
  assert.deepEqual([page.problems, later.problems], [[], []])
  await context.close()
})

test('starting over after signing out does not bring a guest’s days back either', async () => {
  const { context, page } = await started(2)
  await backUp(page)
  await page.tap('Done', true)
  await page.go('Settings')
  await page.tap('Account & sync')
  await page.tap('Stop backing up…')
  await page.tap('Stop backing up', true)
  await page.see('Why sign in')
  await page.tap('Done', true)
  await page.tap(/Start over|Reset/)
  await page.tap('Delete everything')
  await page.getByRole('alertdialog').getByRole('button', { name: /Delete/ }).click()
  await page.getByRole('button', { name: 'Start Day 1' }).waitFor()
  await page.reload()
  await page.getByRole('button', { name: 'Start Day 1' }).waitFor()
  await page.waitForTimeout(800)
  assert.equal(await page.getByRole('tab', { name: 'Today' }).count(), 0)
  await context.close()
})
