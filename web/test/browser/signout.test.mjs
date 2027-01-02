// Signing out sticks, whatever the network did, against a real drome-server.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { clearStorage, steps, world } from './people.mjs'

let w
before(async () => void (w = await world()))
after(() => w?.close())
const { today, started, backUp, email } = steps(() => w)

const cookies = async (context) => (await context.cookies()).filter((c) => c.name === 'drome_guest').length
for (const kind of ['guest', 'email'])
  test(`signing out (${kind}) ends a join that was still waiting for the network`, async () => {
    const ana = await w.friend(`ana-${kind}`)
    const group = await w.group(ana)
    const { context, page } = await started(2)
    await backUp(page)
    if (kind === 'email') {
      await email(page, 'out@example.com')
      await page.see('On another phone or laptop')
    }
    await page.close()
    let down = true
    let tries = 0
    await context.route('**/v1/groups/join', (route) => {
      tries++
      return down ? route.fulfill({ status: 503, json: { error: 'unavailable' } }) : route.continue()
    })
    const p = await w.open(context, `/j/#${group.invite_code}`)
    await w.join(p, 'Lee', 'Join the group')
    await today(p)
    await w.until('a first try', () => tries)
    assert.equal((await p.setting('pendingJoins')).length, 1)
    await p.go('Settings')
    await p.tap('Account & sync')
    if (kind === 'email') await p.tap('Sign out', true)
    else {
      await p.tap('Stop backing up…')
      await p.tap('Stop backing up', true)
    }
    await p.see('Why sign in')
    down = false
    assert.equal(await p.setting('pendingJoins'), null)
    const before = tries
    // Longer than the first wait before trying again, then a fresh opening.
    await p.waitForTimeout(4500)
    await p.evaluate(() => dispatchEvent(new Event('online')))
    await p.reload()
    await today(p)
    await p.waitForTimeout(700)
    assert.equal(await p.setting('session'), null, 'signed in again by itself')
    assert.equal(tries, before)
    assert.equal((await w.call('GET', `/groups/${group.id}`, ana)).members.length, 1)
    await context.close()
  })

test('signing out offline still sticks after the storage is cleared later', async () => {
  const { context, page } = await started(2)
  await backUp(page)
  assert.equal(await cookies(context), 1)
  await page.closeAll()
  await page.go('Settings')
  await page.tap('Account & sync')
  await context.setOffline(true)
  await page.tap('Stop backing up…')
  await page.tap('Stop backing up', true)
  await page.see('Why sign in')
  assert.equal(await page.setting('forgetCookie'), true)
  await context.setOffline(false)
  await page.evaluate(() => dispatchEvent(new Event('online')))
  await w.until('the cookie is gone', async () => (await cookies(context)) === 0)
  await w.until('the note is gone', async () => !(await page.setting('forgetCookie')))
  await page.close()
  await clearStorage(context, w)
  const back = await w.open(context)
  await back.getByRole('button', { name: 'Start Day 1' }).waitFor()
  await w.until('the answer', () => back.setting('seen'))
  assert.equal(await back.setting('session'), null)

  // Backing up again afterwards is a new wish, and its cookie stays.
  await back.tap('Start Day 1')
  await today(back)
  await back.go('Settings')
  await back.tap('Sign in to sync')
  await back.tap('Keep my days safe')
  await back.see(/Last synced/)
  await back.reload()
  await today(back)
  await back.waitForTimeout(400)
  assert.equal(await cookies(context), 1)
  await context.close()
})
