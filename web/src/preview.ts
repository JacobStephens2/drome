// Preview builds only: answers /v1 inside the page, so an invite, a group and a
// backup can be tried where there is no server. Nobody in it is real.

import type { GroupDetail, GroupMember, MemberTasks, SyncBody } from './net/api'

const CODE = 'CAMEL234'
const friends: [name: string, day: number, run: number, done: number][] = [
  ['Maya', 9, 8, 7],
  ['Chris', 9, 3, 4],
  ['Priya', 6, 5, 2],
]
const TASKS = ['water', 'outdoor_workout', 'second_workout', 'reading', 'diet', 'no_junk', 'photo'] as const

interface Group {
  id: string
  name: string
  code: string
  mine: boolean
  me: string
}

const KEY = 'drome.preview.groups'

function saved(): Group[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]') as Group[]
  } catch {
    return []
  }
}

let groups: Group[] = []

function keep(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(groups))
  } catch {}
}

function members(group: Group): GroupMember[] {
  const others = group.mine
    ? []
    : friends.map(([display_name, day_index, current_run, done], i) => ({
        member_handle: `friend-${i}`,
        display_name,
        is_self: false,
        is_active: true,
        day_index,
        current_run,
        tasks: Object.fromEntries(TASKS.map((task, at) => [task, at < done])) as unknown as MemberTasks,
        weekly_extra_done: false,
      }))
  return [{ member_handle: 'me', display_name: group.me, is_self: true, is_active: true, day_index: 1, current_run: 0 }, ...others]
}

const ref = (group: Group) => ({
  id: group.id,
  name: group.name,
  invite_code: group.code,
  season: null,
  start_date: null,
})

const signedIn = () => ({
  account_id: 1,
  access_token: 'preview',
  refresh_token: 'preview',
  expires_at_epoch: Math.floor(Date.now() / 1000) + 86_400,
})

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}

function answer(method: string, path: string, body: Record<string, unknown>): unknown {
  const at = /^groups\/([^/]+)(?:\/(.+))?$/.exec(path)
  const found = groups.find((group) => group.id === at?.[1])
  switch (`${method} ${path}`) {
    case 'GET web/config':
      return {
        group_pass: { enabled: true, price_cents: 1900, currency: 'usd', free_members: 5, max_members: 100 },
        seasons: [],
      }
    case 'POST invites':
      if (body.code !== CODE) throw new Refusal(404, 'not_found')
      return { group_name: 'The early birds', organizer_name: 'Maya', member_count: 3, season: null, start_date: null, full: false }
    case 'POST auth/guest':
    case 'POST auth/refresh':
      return signedIn()
    case 'GET entitlement':
      return { entitled: true, beta_all_entitled: true }
    case 'POST sync': {
      const sent = body as unknown as SyncBody
      return {
        acked_uuids: sent.events.map((event) => event.uuid),
        events: [],
        new_last_server_seq: sent.last_server_seq,
        config: sent.config,
        active_challenge_conflict: null,
      }
    }
    case 'GET groups':
      return {
        groups: groups.map((group) => ({ ...ref(group), my_display_name: group.me, member_count: members(group).length })),
        waiting: [],
      }
    case 'POST groups/join': {
      if (body.invite_code !== CODE) throw new Refusal(404, 'not_found')
      const group = groups.find((one) => one.code === CODE) ?? {
        id: 'preview-early-birds',
        name: 'The early birds',
        code: CODE,
        mine: false,
        me: String(body.display_name),
      }
      if (!groups.includes(group)) groups.push(group)
      keep()
      return { ...ref(group), status: 'member' }
    }
    case 'POST groups': {
      const group = {
        id: `preview-${groups.length + 1}`,
        name: String(body.name),
        code: 'DUNES234',
        mine: true,
        me: String(body.display_name),
      }
      groups.push(group)
      keep()
      return ref(group)
    }
    case 'POST auth/guest/recover':
    case 'POST auth/guest/forget':
    case 'POST count':
      return undefined
    case 'GET nudges':
      return { nudges: [] }
  }
  if (!found) throw new Refusal(404, 'not_found')
  if (method === 'GET') {
    return {
      ...ref(found),
      is_organizer: found.mine,
      pass: { active: false, needed: found.mine, waiting_count: 0 },
      members: members(found),
    } satisfies GroupDetail
  }
  if (at?.[2] === 'leave') {
    groups = groups.filter((group) => group !== found)
    keep()
    return undefined
  }
  if (at?.[2] === 'nudge') return undefined
  throw new Refusal(502, 'not_in_the_preview')
}

export function pretendServer(): void {
  if (location.hash) {
    try {
      localStorage.removeItem(KEY)
      sessionStorage.removeItem('drome.invite')
    } catch {}
  }
  groups = saved()
  const real = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const path = /^\/v1\/(.*)$/.exec(String(input))?.[1]
    if (!path) return real(input, init)
    await new Promise((done) => setTimeout(done, 250))
    const reply = (status: number, value?: unknown) =>
      new Response(value === undefined ? null : JSON.stringify(value), { status })
    try {
      const value = answer(init?.method ?? 'GET', path, JSON.parse(String(init?.body ?? '{}')))
      return reply(value === undefined ? 204 : 200, value)
    } catch (error) {
      if (error instanceof Refusal) {
        return reply(error.status, { error: error.code, message: 'this preview has no server for that' })
      }
      throw error
    }
  }
}
