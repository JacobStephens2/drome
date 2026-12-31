// drome.day/j/#CODE against a real drome-server: a stranger's tap, the ways a
// network can get in the way, and the ways a group can say no.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { world } from './people.mjs'

let w
before(async () => void (w = await world({ DROME_SEASONS: 'lent-2027' })))
after(() => w?.close())

const today = (page) => page.getByRole('tab', { name: 'Today' }).waitFor()
const members = async (token, id) =>
  (await w.call('GET', `/groups/${id}`, token)).members.map((m) => `${m.display_name}${m.is_active ? '' : ' (not started)'}`)

test('a stranger is on Day 1 in seconds, in the group, with no account', async () => {
  const ana = await w.friend('ana-1')
  const group = await w.group(ana)
  const context = await w.person()
  const began = Date.now()
  const counts = []
  context.on('request', (r) => r.url().endsWith('/v1/count') && counts.push(r.postDataJSON()))
  const page = await w.open(context, `/j/#${group.invite_code}`)
  await page.see('Morning Crew')
  await w.join(page)
  await today(page)
  assert.ok(Date.now() - began < 10_000, 'took too long')
  assert.equal(new URL(page.url()).pathname, '/app/')
  assert.equal(new URL(page.url()).hash, '')
  await page.see('You’re in Morning Crew')
  await w.until('the group sees Ben started', async () => (await members(ana, group.id)).includes('Ben'))
  assert.equal(await page.setting('pendingJoins'), null)
  await w.until('counts', () => counts.length === 2)
  assert.deepEqual(counts.map((c) => Object.keys(c).length), [1, 2], 'a name, and seconds for day1; nothing else')
  assert.ok(counts[1].seconds > 0 && counts[1].seconds < 10)

  // The group sees a finished task, and a reload keeps everything.
  await page.getByRole('button', { name: /diet/i }).first().click()
  await w.until('the diet dot', async () =>
    (await w.call('GET', `/groups/${group.id}`, ana)).members.some((m) => m.tasks?.diet),
  )
  await page.reload()
  await today(page)
  await page.go('Groups')
  await page.see('Morning Crew')
  assert.deepEqual(page.problems, [])
  await context.close()
})

test('no network after the page opens: Day 1 starts anyway and the join follows', async () => {
  const ana = await w.friend('ana-2')
  const group = await w.group(ana)
  const context = await w.person()
  await context.route('**/v1/**', (route) => route.abort())
  const page = await w.open(context, `/j/#${group.invite_code}`)
  await page.see('We can’t reach the group right now')
  await w.join(page)
  await today(page)
  await page.see('Your days are saved here')
  assert.equal((await page.setting('pendingJoins')).length, 1)
  // Closed and opened later, now with a network.
  await context.unroute('**/v1/**')
  await page.close()
  const later = await w.open(context)
  await later.see('You’re in Morning Crew')
  assert.deepEqual(await members(ana, group.id), ['Ana (not started)', 'Ben'])
  assert.equal(await later.setting('pendingJoins'), null)
  await context.close()
})

test('a running challenge joins as it is', async () => {
  const group = await w.group(await w.friend('ana-3'))
  const context = await w.person()
  const page = await w.open(context)
  await page.tap('Start Day 1')
  await today(page)
  await page.getByRole('button', { name: /diet/i }).first().click()
  const before = (await page.setting('counted')).challenge
  await page.goto(`${w.site.url}/j/#${group.invite_code}`)
  await page.see('Your challenge stays exactly as it is')
  await w.join(page, 'Ben', 'Join the group')
  await page.see('You’re in Morning Crew')
  assert.equal((await page.setting('syncAgreed')).challenge, before)
  // The link again: nothing to do.
  await page.goto('about:blank')
  await page.goto(`${w.site.url}/j/#${group.invite_code}`)
  await page.see('You’re already in Morning Crew')
  await page.tap('Open Drome')
  await today(page)
  await context.close()
})

test('a code nobody knows still leaves a way to start', async () => {
  const context = await w.person()
  const page = await w.open(context, '/j/#NQPE2345')
  await page.see('This invite doesn’t work')
  await page.tap('Start on my own')
  await page.getByRole('button', { name: 'Start Day 1' }).waitFor()
  await context.close()
})

test('a group with a date to come: everyone waits for the same Day 1', async () => {
  const start = new Date(Date.now() + 5 * 86400_000).toISOString().slice(0, 10)
  const group = await w.group(await w.friend('ana-4'), { start_date: start })
  const context = await w.person()
  const page = await w.open(context, `/j/#${group.invite_code}`)
  await page.see('Everyone starts together on')
  await w.join(page, 'Ben', 'Count me in')
  await today(page)
  await page.see(/[4567] days to go/)

  // Someone quicker than the network is moved to that day too.
  const other = await w.person()
  await other.route('**/v1/**', (route) => route.abort())
  const fast = await w.open(other, `/j/#${group.invite_code}`)
  await fast.see('We can’t reach the group')
  await w.join(fast, 'Cy')
  await today(fast)
  await other.unroute('**/v1/**')
  await fast.evaluate(() => dispatchEvent(new Event('online')))
  await fast.see(/[4567] days to go/)
  await context.close()
  await other.close()
})

test('at two in the morning it is still yesterday, for Day 1 and for a group that starts "today"', async () => {
  // 2 AM in New York on some day soon, with that date as the group's first day.
  const two = new Date(Date.now() + 3 * 86400_000)
  const date = two.toISOString().slice(0, 10)
  const at = Date.parse(`${date}T07:00:00Z`) / 1000
  const night = async (code) => {
    const context = await w.person()
    await context.addInitScript((at) => void (window.__dromeClock = () => ({ epoch_secs: at, tz_offset_secs: -18000 })), at)
    return w.open(context, `/j/#${code}`)
  }
  const ana = await w.friend('ana-5')
  const plain = await night((await w.group(ana)).invite_code)
  await plain.see('Morning Crew')
  await w.join(plain)
  await today(plain)
  await plain.day(1)

  const dated = await night((await w.group(ana, { start_date: date })).invite_code)
  await dated.see('Everyone starts together on')
  await w.join(dated, 'Ben', 'Count me in')
  await dated.see(/1 day to go|Tomorrow/)
  await plain.context().close()
  await dated.context().close()
})

test('keyboard alone is enough', async () => {
  const group = await w.group(await w.friend('ana-6'))
  const context = await w.person({ viewport: { width: 1280, height: 800 } })
  const page = await w.open(context, `/j/#${group.invite_code}`)
  await page.see('Morning Crew')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await page.see('Type your first name')
  await page.keyboard.type('Kay')
  await page.keyboard.press('Enter')
  await page.day(1)
  await page.see('You’re in Morning Crew')
  await context.close()
})
