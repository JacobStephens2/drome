// Links, QR codes, counts, the offer to back up, and one sync round trip.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { load } from './load.mjs'

// Node's own would keep the test process waiting for messages.
delete globalThis.BroadcastChannel

const { qr, qrPath } = await load('net/qr.ts')

test('QR codes match a reference encoder', () => {
  const draw = (text) => qr(text).map((row) => row.map((dark) => (dark ? '#' : '.')).join('')).join('\n')
  assert.equal(
    draw('Hi'),
    `
#######..##...#######
#.....#.#.#...#.....#
#.###.#...#.#.#.###.#
#.###.#..#.##.#.###.#
#.###.#.#..##.#.###.#
#.....#....#..#.....#
#######.#.#.#.#######
..........#..........
#.#.#.#.....#...#..#.
.#..#..##..#.#.#.####
.#.#######.#.###.####
.....#.#######.###.#.
####..#.##.#.###..#..
........###...#...##.
#######..#..#...#..##
#.....#..##...#...###
#.###.#.#.#.#.#.#.#.#
#.###.#..###.#.#.#.#.
#.###.#.#.##.###.##.#
#.....#..#####.###.#.
#######.#..#.###.####`.trim(),
  )
  // SHA-256 of the same drawing from the Python `qrcode` library, level M.
  for (const [text, size, hash] of [
    ['https://drome.day/j/#ABCD2345', 29, 'b2266a3defc1d3de6847fdc859b756a60225066c7e7365c1fc8845bb8d07c22d'],
    ['https://drome.day/j/#QWERTY23', 29, '2d6195960bfa900d0ee0543167cf4a85e80824934793ba645727b1783dcf0e4c'],
    ['x'.repeat(100), 41, '79076e2d3a0990aedc4dc4a532e4f530c86574936f0e6cf6514e896957b96bf9'],
    ['x'.repeat(205), 57, '9133bf2ade533c3e6e73e120d7b0d64a764215b40a95e1dfb93e9fd0e616729b'],
  ]) {
    assert.equal(qr(text).length, size)
    assert.equal(createHash('sha256').update(draw(text)).digest('hex'), hash, text)
  }
  assert.throws(() => qr('x'.repeat(400)))
  assert.equal(qrPath('Hi').size, 21 + 8, 'four clear modules on every side')
})

test('invites and the way back from paying are read from the address', async () => {
  const route = await load('route.ts')
  const kept = new Map()
  globalThis.sessionStorage = {
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => kept.set(key, value),
    removeItem: (key) => kept.delete(key),
  }
  globalThis.history = { replaceState: (_state, _title, to) => at(new URL(to, location.href).href) }
  const at = (href) => (globalThis.location = new URL(href))
  const read = (href) => {
    kept.clear()
    at(href)
    return route.takeInvite()
  }
  assert.equal(read('https://drome.day/j/#ABCD2345'), 'ABCD2345')
  assert.equal(read('https://drome.day/j/#abcd-2345'), 'ABCD2345')
  assert.equal(read('https://drome.day/j/ABCD2345'), 'ABCD2345')
  assert.equal(read('https://drome.day/app/#join=ABCD2345'), 'ABCD2345')
  assert.equal(read('https://drome.day/app/'), null)
  assert.equal(read('https://drome.day/j/#<script>'), null)

  read('https://drome.day/j/#ABCD2345')
  at('https://drome.day/app/')
  assert.equal(route.takeInvite(), 'ABCD2345', 'survives a reload')
  at('https://drome.day/j/#ABCD2345')
  route.clearInvite()
  assert.equal(location.href, 'https://drome.day/app/')
  assert.equal(route.takeInvite(), null)

  at('https://drome.day/app/#group=g1&pass=ok')
  assert.deepEqual(route.takePassReturn(), { group: 'g1', outcome: 'ok' })
  assert.equal(route.takePassReturn(), null, 'once')
  assert.equal(route.inviteLink('ABCD2345'), 'https://drome.day/j/#ABCD2345')
})

test('each milestone counts once per challenge', async () => {
  const { reached } = await load('net/counts.ts')
  const board = (day, { id = 'c1', water = 0, created = 1000 } = {}) => ({
    challenge: { id, created_at: { epoch_secs: created } },
    summary: { today_raw_day_index: day, total_water_ml: water, total_workouts: 0, total_pages: 0, days_complete_count: 0 },
    today: { day: { diet_done: false, no_junk_done: false, photo_done: false, extras_done: [] } },
  })
  let counted
  const sent = (...args) => {
    const step = reached(board(...args), counted, 1010)
    counted = step.counted
    return step.send
  }
  assert.deepEqual(sent(1), ['start'])
  assert.deepEqual(sent(1), [])
  assert.deepEqual(sent(1, { water: 100 }), ['first_log'])
  assert.deepEqual(sent(6, { water: 100 }), [])
  assert.deepEqual(sent(8, { water: 100 }), ['day7'])
  assert.deepEqual(sent(80, { water: 100 }), ['day30', 'day75'])
  assert.deepEqual(sent(80), [])
  // Started on Day 40: they have started, not come 30 days.
  assert.deepEqual(sent(40, { id: 'c2' }), ['start'])
  assert.deepEqual(sent(41, { id: 'c2' }), [])
  // From a backup or another device: counted there.
  assert.deepEqual(sent(40, { id: 'c3', created: -90_000 }), [])
  assert.deepEqual(sent(76, { id: 'c3', created: -90_000 }), [])
})

const { exchange } = await load('net/sync.ts')

/** A store that keeps only what a sync touches. */
function fakeStore(active, agreed) {
  const kv = new Map(agreed ? [['syncAgreed', agreed]] : [])
  const it = {
    active,
    stale: false,
    events: [],
    kv,
    read: { active_challenge: () => (it.active ? { id: it.active } : null) },
    setting: async (key) => kv.get(key),
    write: async (change, { kv: also = {} } = {}) => {
      const result = change({
        active_challenge: it.read.active_challenge,
        prepare_sync: () => ({ device_id: 'd', last_server_seq: 0, events: it.events, config_json: '{}', local_context: 'x' }),
        apply_sync_response: ({ response }) => {
          if (it.stale) return { outcome: 'StaleReset' }
          if (it.arrives) it.active = it.arrives
          if (response.winner_challenge_id) it.active = response.winner_challenge_id
          return { outcome: 'Applied' }
        },
      })
      for (const [key, value] of Object.entries(also)) kv.set(key, value)
      return result
    },
  }
  return it
}
const answer = (more = {}) => ({
  acked_uuids: [], config: {}, events: [], new_last_server_seq: 1, active_challenge_conflict: null, ...more,
})

test('a sync remembers the challenge both sides agreed on', async () => {
  const store = fakeStore('a')
  const result = await exchange(store, 7, async (body) => {
    assert.equal(body.replace_challenge_id, undefined)
    return answer()
  })
  assert.deepEqual(result, { applied: true, conflict: false, more: false })
  assert.deepEqual(store.kv.get('syncAgreed'), { account: 7, challenge: 'a' })
})

test('starting afresh on purpose says which challenge it replaces, until settled', async () => {
  const store = fakeStore('b', { account: 7, challenge: 'a' })
  await assert.rejects(
    exchange(store, 7, async (body) => {
      assert.equal(body.replace_challenge_id, 'a')
      throw new Error('offline')
    }),
  )
  assert.equal(store.kv.get('syncAgreed').challenge, 'a', 'nothing settled without an answer')
  await exchange(store, 7, async (body) => (assert.equal(body.replace_challenge_id, 'a'), answer()))
  assert.equal(store.kv.get('syncAgreed').challenge, 'b')
  // Another account never hears of it.
  store.active = 'c'
  await exchange(store, 8, async (body) => (assert.equal(body.replace_challenge_id, undefined), answer()))
})

test('a conflict adopts the account’s challenge and goes round again', async () => {
  const store = fakeStore('mine')
  const result = await exchange(store, 7, async () =>
    answer({ active_challenge_conflict: { winner_challenge_id: 'theirs' } }),
  )
  assert.deepEqual(result, { applied: true, conflict: true, more: true })
  assert.equal(store.kv.get('syncAgreed').challenge, 'theirs')
})

test('an answer that comes after a reset is not applied', async () => {
  const store = fakeStore('a')
  const result = await exchange(store, 7, async () => ((store.stale = true), answer()))
  assert.deepEqual(result, { applied: false, conflict: false, more: true })
  assert.equal(store.kv.has('syncAgreed') && store.kv.get('syncAgreed') !== undefined, false)
})

test('wiped on purpose: nothing is asked for, so nothing comes back', async () => {
  const store = fakeStore(null, { account: 7, challenge: 'a' })
  const result = await exchange(store, 7, () => assert.fail('should not call the server'))
  assert.equal(result, null)
})

test('a challenge started while the request was away is news to the server', async () => {
  const store = fakeStore('a', { account: 7, challenge: 'a' })
  await exchange(store, 7, async () => ((store.active = 'b'), answer()))
  assert.equal(store.kv.get('syncAgreed').challenge, 'a')
})

test('a full batch asks for another round', async () => {
  const store = fakeStore('a')
  store.events = Array.from({ length: 500 }, () => ({}))
  assert.equal((await exchange(store, 7, async () => answer())).more, true)
  store.events = []
  assert.equal((await exchange(store, 7, async () => answer({ more: true }))).more, true)
})

test('starting over is taken back only when the person asks', async () => {
  const store = fakeStore(null, { account: 7, challenge: 'a' })
  const result = await exchange(
    store,
    7,
    async (body) => {
      assert.equal(body.replace_challenge_id, undefined)
      store.arrives = 'a' // Comes with the config, inside the save.
      return answer()
    },
    { invited: true },
  )
  assert.equal(result.applied, true)
  assert.equal(store.kv.get('syncAgreed').challenge, 'a')
})

test('a full account gets nothing more, and still hands over what is new', async () => {
  const store = fakeStore('a')
  store.events = Array.from({ length: 500 }, () => ({}))
  const result = await exchange(store, 7, async (body) => (assert.deepEqual(body.events, []), answer()), { full: true })
  assert.deepEqual(result, { applied: true, conflict: false, more: false }, 'no endless asking')
  assert.equal((await exchange(store, 7, async () => answer({ more: true }), { full: true })).more, true)
})

test('what goes over the wire: codes stay out of addresses, and waiting is understood', async () => {
  const { api } = await load('net/api.ts')
  const calls = []
  const real = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push([init.method, url, init.headers['content-type'], init.body && JSON.parse(init.body)])
    return new Response('{}')
  }
  try {
    await api.invite('ABCD2345')
    await api.recover()
    await api.forget()
    await api.joinGroup('ABCD2345', 'Ben', 't')
    await api.createGroup({ name: 'Crew', display_name: 'Ben' }, 't')
    await api.absorbGuest('k', 't')
  } finally {
    globalThis.fetch = real
  }
  const json = 'application/json'
  assert.deepEqual(calls, [
    ['POST', '/v1/invites', json, { code: 'ABCD2345' }],
    ['POST', '/v1/auth/guest/recover', json, {}],
    ['POST', '/v1/auth/guest/forget', json, {}],
    ['POST', '/v1/groups/join', json, { invite_code: 'ABCD2345', display_name: 'Ben', can_wait: true }],
    ['POST', '/v1/groups', json, { name: 'Crew', display_name: 'Ben', can_wait: true }],
    ['POST', '/v1/account/absorb-guest', json, { guest_key: 'k' }],
  ])
})
