// Friend groups against a real drome-server: making one without an account,
// inviting, nudging, a full group and the pass that makes room.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { PASS_ENV, world } from './people.mjs'

let w
before(async () => void (w = await world({ ...PASS_ENV, DROME_SEASONS: 'lent-2027' })))
after(() => w?.close())

const today = (page) => page.getByRole('tab', { name: 'Today' }).waitFor()

/** Someone with a challenge and a group of their own, made from Settings. */
async function organizer(name = 'Night Owls') {
  const context = await w.person({ permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await w.open(context)
  await page.tap('Start Day 1')
  await today(page)
  await page.go('Settings')
  await page.tap(/^Groups/)
  await page.tap('Create a group', true)
  await page.getByLabel('Group name').fill(name)
  await page.getByLabel('Your display name').fill('Dana')
  await page.getByRole('dialog').getByRole('button', { name: 'Create group' }).click()
  await page.see('Group created')
  const code = (await page.locator('.groups-code').first().textContent()).trim()
  return { context, page, code }
}
const groupOf = async (page) => (await page.setting('groups')).groups[0]
const fill = async (code, n) => {
  for (let i = 0; i < n; i++)
    await w.call('POST', '/groups/join', await w.friend(`${code}-${i}`), { invite_code: code, display_name: `Friend ${i + 1}`, can_wait: true })
}

test('a group without an account: create, share, nudge, leave', async () => {
  const { context, page, code } = await organizer()
  const link = `${w.site.url}/j/#${code}`
  await page.getByRole('img', { name: 'QR code of the invite link to Night Owls' }).waitFor()
  await page.tap('Share the link')
  await page.getByRole('button', { name: 'Link copied' }).waitFor()
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    `Join my 75-day challenge on Drome: ${link}`,
  )
  await page.closeAll()

  // The shared card now brings friends to this group.
  const cardLink = async () => {
    await page.go('Today')
    await page.tap('Share today’s card')
    const text = await page.locator('.share-card-link .foot').textContent()
    await page.closeAll()
    return text
  }
  assert.equal(await cardLink(), link.replace(/^https?:\/\//, ''))

  await fill(code, 1)
  await page.go('Groups')
  await page.tap(/Night Owls/)
  await page.tap('Nudge Friend 1')
  await page.getByRole('button', { name: 'Nudged Friend 1' }).waitFor()
  const theirs = await w.call('GET', '/nudges', await w.friend(`${code}-0`))
  assert.deepEqual(theirs.nudges.map((n) => n.from_display_name), ['Dana'])

  // And the other way round.
  const { id } = await groupOf(page)
  const seen = await w.call('GET', `/groups/${id}`, await w.friend(`${code}-0`))
  const dana = seen.members.find((m) => m.display_name === 'Dana')
  await w.call('POST', `/groups/${id}/nudge`, await w.friend(`${code}-0`), { to_member_handle: dana.member_handle })
  await page.evaluate(() => dispatchEvent(new Event('online')))
  await page.locator('.nudge', { hasText: 'Friend 1' }).waitFor()
  await page.locator('.nudge').getByRole('button').click()

  await page.tap('Leave group')
  await page.getByRole('alertdialog').getByRole('button', { name: 'Leave group' }).click()
  await w.until('the tab is gone', async () => (await page.getByRole('tab', { name: 'Groups' }).count()) === 0)
  assert.equal(await cardLink(), 'drome.day/app/', 'the card forgets the group')
  assert.deepEqual(page.problems, [])
  await context.close()
})

test('signing out clears the invite link from the card', async () => {
  const { context, page } = await organizer('Short Stay')
  await page.closeAll()
  await page.tap('Account & sync')
  await page.tap('Stop backing up…')
  await page.tap('Stop backing up', true)
  await page.see('Why sign in')
  await page.tap('Done', true)
  await page.go('Today')
  await page.tap('Share today’s card')
  assert.equal(await page.locator('.share-card-link .foot').textContent(), 'drome.day/app/')
  await context.close()
})

test('a full group: the friend starts and waits, the pass makes room, and they are in', async () => {
  const { context, page, code } = await organizer('Big Crew')
  await page.closeAll()
  const { id } = await groupOf(page)
  await page.go('Groups')
  await page.tap(/Big Crew/)
  await page.see('1 of 5 free places used')
  await fill(code, 4)

  const friend = await w.person()
  const late = await w.open(friend, `/j/#${code}`)
  await late.see('This group is full right now')
  await w.join(late, 'Lee')
  await today(late)
  await late.see('Big Crew is full right now')
  await late.tap('Dismiss')
  await late.go('Groups')
  await late.tap(/Big Crew/)
  await late.see('You’re in line')
  await late.see('you won’t be asked to pay')
  await late.tap('Done', true)

  await page.evaluate(() => dispatchEvent(new Event('online')))
  await page.see('1 friend is waiting for a place')
  await page.tap('Make room for everyone')
  await page.see('$19')
  await page.see('One payment. No subscription')
  // Stripe's page, without Stripe: straight back, and the webhook a bit later.
  await page.route('**/pass/checkout', (route) =>
    route.fulfill({ json: { url: `${w.site.url}/app/?paid#group=${id}&pass=ok` } }),
  )
  await page.tap('Pay $19')
  await page.see('Confirming your payment…')
  await w.paid(id)
  await page.see('There’s room for everyone')
  await page.tap('Back to the group')
  await page.see('Group pass: room for 100 people')
  await page.see('Lee')

  await late.evaluate(() => dispatchEvent(new Event('online')))
  await late.see('You’re in Big Crew')
  assert.deepEqual([page.problems, late.problems], [[], []])
  await context.close()
  await friend.close()
})

test('a friend in a full group is never asked to pay; coming back unpaid opens the group', async () => {
  const ana = await w.friend('ana-pay')
  const group = await w.group(ana)
  await fill(group.invite_code, 3)
  const context = await w.person()
  const page = await w.open(context, `/j/#${group.invite_code}`)
  await w.join(page, 'Max')
  await page.see('You’re in Morning Crew')
  await page.goto('about:blank')
  await page.goto(`${w.site.url}/app/#group=${group.id}&pass=cancel`)
  await page.see('This group has reached its free size of 5')
  assert.equal(await page.getByRole('button', { name: /Make room|Bigger group/ }).count(), 0)
  assert.equal(new URL(page.url()).hash, '')
  await context.close()
})

test('a season: chosen when making the group, followed by whoever joins', async () => {
  const context = await w.person()
  const page = await w.open(context)
  await page.tap('Start Day 1')
  await today(page)
  await page.go('Settings')
  await page.tap(/^Groups/)
  await page.tap('Create a group', true)
  await page.getByLabel('Group name').fill('Lent Together')
  await page.getByLabel('Your display name').fill('Dana')
  await page.getByLabel(/Lent 2027/).check()
  assert.equal(await page.getByLabel(/Start together on/).count(), 0, 'the season has its own first day')
  await page.getByRole('dialog').getByRole('button', { name: 'Create group' }).click()
  await page.see('Group created')
  assert.equal(await page.setting('season'), 'lent-2027')
  const { invite_code } = await groupOf(page)
  const friend = await w.person()
  const other = await w.open(friend, `/j/#${invite_code}`)
  await other.see('February 10')
  await w.join(other, 'Kim', 'Count me in')
  await other.see(/days to go/)
  assert.equal(await other.setting('season'), 'lent-2027')
  await context.close()
  await friend.close()
})

test('two tabs share one account and never sync over each other', async () => {
  const { context, page } = await organizer('Two Tabs')
  await page.closeAll()
  const other = await w.open(context)
  await today(other)
  let busy = 0
  let most = 0
  const sync = async (route) => {
    most = Math.max(most, ++busy)
    const reply = await route.fetch()
    await new Promise((r) => setTimeout(r, 150))
    busy--
    await route.fulfill({ response: reply })
  }
  await context.route('**/v1/sync', sync)
  await page.go('Today')
  await Promise.all([
    page.getByRole('button', { name: /diet/i }).first().click(),
    other.getByRole('button', { name: /no junk/i }).first().click(),
  ])
  const { access } = await page.setting('session')
  const { id } = await groupOf(page)
  await w.until('both logs arrived', async () => {
    const { members } = await w.call('GET', `/groups/${id}`, access)
    return members[0].tasks?.diet && members[0].tasks?.no_junk
  })
  assert.equal(most, 1)
  await context.close()
})
