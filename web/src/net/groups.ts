// Friend groups: the group half of ios/Drome/AppModel.swift, and joining by
// invite. A join is saved with the challenge it starts and carried out when
// the network allows, so Day 1 never waits for it.

import { computed, signal } from '@preact/signals'
import { dayItIs } from '../backup'
import { storeReady } from '../boot'
import { now } from '../core/clock'
import type { DayDate } from '../core/types'
import * as model from '../model'
import { activeSeason } from '../seasons'
import { challengeFrom, freshDraft, presetsFrom } from '../setup'
import {
  api,
  ApiError,
  explain,
  isTransient,
  type GroupDetail,
  type GroupRef,
  type GroupSummary,
  type WaitingGroup,
  type WebConfig,
} from './api'
import { hasLogs } from './counts'
import { alertNotice, notice } from './notice'
import { authed, ensureAccount, oneTab, session, SignedOut, Superseded } from './session'
import { syncNow, syncSoon } from './sync'

export type { GroupDetail, GroupMember, GroupSummary, MemberTasks, WaitingGroup } from './api'

export interface ReceivedNudge {
  fromDisplayName: string
  groupName: string
}

export const myGroups = signal<GroupSummary[]>([])
/** Groups that are full. The person is in line and gets in by themselves. */
export const waitingGroups = signal<WaitingGroup[]>([])
export const inAnyGroup = computed(() => myGroups.value.length + waitingGroups.value.length > 0)
export const groupDetails = signal<Record<string, GroupDetail>>({})
export const receivedNudges = signal<ReceivedNudge[]>([])
/** The group whose page is open in the Groups screen. */
export const openGroup = signal<string | null>(null)
export const webConfig = signal<WebConfig | null>(null)

export async function loadWebConfig(): Promise<WebConfig | null> {
  if (!webConfig.value) webConfig.value = await api.webConfig().catch(() => null)
  return webConfig.value
}

// MARK: lists, kept so the tab is there before the network answers

interface Kept {
  account: number
  groups: GroupSummary[]
  waiting: WaitingGroup[]
}

function show({ groups, waiting }: Pick<Kept, 'groups' | 'waiting'>): void {
  myGroups.value = groups
  waitingGroups.value = waiting
}

export async function showKeptGroups(): Promise<void> {
  const kept = await model.openStore().setting<Kept>('groups').catch(() => undefined)
  if (kept && kept.account === session.value?.accountId && !inAnyGroup.value) show(kept)
}

export function forgetGroups(): void {
  show({ groups: [], waiting: [] })
  groupDetails.value = {}
  receivedNudges.value = []
  openGroup.value = null
  void model.openStore().setSetting('groups', undefined).catch(() => undefined)
}

/** Silent: an alert must never land on a screen someone is reading. */
export async function refreshGroups(): Promise<void> {
  if (!session.value) return
  let list
  try {
    list = await authed(api.groups)
  } catch (error) {
    return quiet(error)
  }
  const before = waitingGroups.value.map((group) => group.id)
  const next: Kept = { account: session.value!.accountId, groups: list.groups, waiting: list.waiting ?? [] }
  show(next)
  const admitted = next.groups.find((group) => before.includes(group.id))
  if (admitted) notice.value = { title: `You’re in ${admitted.name}`, text: 'A place opened up. Your friends can see your day now.' }
  await model.openStore().setSetting('groups', next).catch(() => undefined)
}

async function fetchNudges(): Promise<void> {
  if (!session.value) return
  try {
    const { nudges } = await authed(api.nudges)
    receivedNudges.value = [
      ...receivedNudges.value,
      ...nudges.map((n) => ({ fromDisplayName: n.from_display_name, groupName: n.group_name })),
    ]
  } catch (error) {
    quiet(error)
  }
}

export function dismissNudge(nudge: ReceivedNudge): void {
  receivedNudges.value = receivedNudges.value.filter((other) => other !== nudge)
}

let lastLook = 0

/** On opening, on coming back and after a sync; not after every single log. */
export function refreshGroupsAndNudges(force = false): void {
  if (!session.value || (!force && Date.now() - lastLook < 15_000)) return
  lastLook = Date.now()
  void refreshGroups().then(fetchNudges)
  if (openGroup.value) void loadGroup(openGroup.value)
}

/** False when it could not be loaded: the page offers to try again. */
export async function loadGroup(id: string): Promise<boolean> {
  try {
    const detail = await authed((token) => api.group(id, token))
    groupDetails.value = { ...groupDetails.value, [id]: detail }
    return true
  } catch (error) {
    quiet(error)
    return false
  }
}

// MARK: actions

/** Does what the person asked. Null when it failed, which an alert explains. */
async function act<T>(job: () => Promise<T>): Promise<{ value: T } | null> {
  try {
    return { value: await job() }
  } catch (error) {
    if (!(error instanceof Superseded || error instanceof SignedOut))
      alertNotice.value = { title: 'Something went wrong', message: explain(error) }
    return null
  }
}

export interface NewGroup {
  name: string
  displayName: string
  startDate?: DayDate
  season?: string
}

/** Makes a guest account first if there is none: no sign-up in the way. */
export async function createGroup(group: NewGroup): Promise<GroupRef | null> {
  const made = await act(async () => {
    await ensureAccount()
    return authed((token) =>
      api.createGroup(
        { name: group.name, display_name: group.displayName, start_date: group.startDate, season: group.season },
        token,
      ),
    )
  })
  if (!made) return null
  await rememberName(group.displayName)
  followSeason(made.value.season)
  await refreshGroups()
  void syncNow()
  return made.value
}

export async function joinByCode(code: string, displayName: string): Promise<'member' | 'waiting' | null> {
  const joined = await act(async () => {
    await ensureAccount()
    return authed((token) => api.joinGroup(code, displayName, token))
  })
  if (!joined) return null
  await rememberName(displayName)
  followSeason(joined.value.season)
  await refreshGroups()
  void syncNow()
  return joined.value.status
}

export async function leaveGroup(id: string): Promise<boolean> {
  if (!(await act(() => authed((token) => api.leaveGroup(id, token))))) return false
  const { [id]: _gone, ...rest } = groupDetails.value
  groupDetails.value = rest
  show({
    groups: myGroups.value.filter((group) => group.id !== id),
    waiting: waitingGroups.value.filter((group) => group.id !== id),
  })
  await refreshGroups()
  return true
}

/** When each person was last nudged from here, by their handle in the group. */
const nudgedAt = signal<Record<string, number>>({})
const NUDGE_COOLDOWN_MS = 300_000

export const wasNudged = (handle: string): boolean =>
  Date.now() - (nudgedAt.value[handle] ?? -Infinity) < NUDGE_COOLDOWN_MS

export async function nudge(groupId: string, handle: string): Promise<void> {
  const sent = await act(async () => {
    try {
      await authed((token) => api.nudge(groupId, handle, token))
    } catch (error) {
      // Nudged from another tab or device a moment ago: the wave has arrived.
      if (!(error instanceof ApiError && error.status === 429)) throw error
    }
  })
  if (sent) nudgedAt.value = { ...nudgedAt.value, [handle]: Date.now() }
}

/** The name this person used last, for the next form. */
export const lastName = async (): Promise<string> =>
  (await (await storeReady).setting<string>('displayName').catch(() => undefined)) ?? ''

const rememberName = (name: string) =>
  model.openStore().setSetting('displayName', name).catch(() => undefined)

function followSeason(season: string | null): void {
  if (season) activeSeason.value = season
}

// MARK: invites

interface PendingJoin {
  code: string
  name: string
  /** The challenge this invite started, if it started one. */
  challenge: string | null
}

export interface InviteFacts {
  startDate: DayDate | null
  season: string | null
}

/** The tap on the invite page. Day 1 is on disk when this resolves, network or
 *  not; the group follows in the background. A challenge that is already
 *  running here is never touched. Null when saving failed (already reported). */
export async function acceptInvite(code: string, name: string, facts: InviteFacts): Promise<'started' | 'joined' | null> {
  const store = await storeReady
  const at = now()
  const draft = freshDraft()
  const today = dayItIs(draft.dayCutoffMinutes)
  const plan = challengeFrom(draft, today)
  if ('problem' in plan) throw new Error(plan.problem)
  const presets = presetsFrom(draft.presets, () => crypto.randomUUID())
  const start_date = facts.startDate && facts.startDate > today ? facts.startDate : today
  const others = ((await store.setting<PendingJoin[]>('pendingJoins')) ?? []).filter((join) => join.code !== code)
  const kv: Record<string, unknown> = { displayName: name, ...(facts.season ? { season: facts.season } : {}) }
  const saved = await model.save(
    (call) => {
      const running = call.active_challenge()
      const made = running ? null : call.create_challenge({ challenge: { ...plan.config, start_date, created_at: at } })
      if (made) call.update_presets({ now: at, presets })
      kv.pendingJoins = [...others, { code, name, challenge: made?.id ?? null } satisfies PendingJoin]
      return made !== null
    },
    { kv },
  )
  if (!saved) return null
  followSeason(facts.season)
  void settleJoins()
  return saved.value ? 'started' : 'joined'
}

/** Signed out: nothing is left to carry out. */
export function stopJoins(): void {
  clearTimeout(retry)
  tries = 0
}

let retry: ReturnType<typeof setTimeout> | undefined
let tries = 0

/** Carries out saved joins. Tried again on a timer, on coming back online and
 *  on every opening, until the server has answered. */
export async function settleJoins(): Promise<void> {
  clearTimeout(retry)
  const store = await storeReady
  let left = false
  const waiting = async (code: string) =>
    ((await store.setting<PendingJoin[]>('pendingJoins')) ?? []).some((join) => join.code === code)
  await oneTab('join', async () => {
    for (const join of (await store.setting<PendingJoin[]>('pendingJoins')) ?? []) {
      try {
        if (!(await waiting(join.code))) continue // Signed out meanwhile.
        await ensureAccount(() => waiting(join.code))
        const reply = await authed((token) => api.joinGroup(join.code, join.name, token))
        await joined(join, reply.start_date, reply.season)
        notice.value =
          reply.status === 'member'
            ? { title: `You’re in ${reply.name}`, text: 'Your friends can see your day now.', brief: true }
            : {
                title: `${reply.name} is full right now`,
                text: 'You’ve started on your own, and your place in line is saved. You’ll join your friends the moment there’s room.',
              }
      } catch (error) {
        if (isTransient(error) || error instanceof Superseded || error instanceof SignedOut) {
          if (!(await waiting(join.code))) continue
          left = true
          if (tries === 0)
            notice.value = {
              title: 'Your days are saved here',
              text: 'We couldn’t reach the group yet. You’ll be added as soon as there’s a connection.',
              brief: true,
            }
          continue
        }
        await dropJoin(join)
        notice.value =
          error instanceof ApiError && error.status === 404
            ? { title: 'That group isn’t there any more', text: 'Your challenge carries on just the same.' }
            : { title: 'Couldn’t join the group', text: `${explain(error)} Your challenge carries on just the same.` }
      }
    }
  }).catch((error) => {
    left = true
    console.error('join not settled', error)
  })
  await refreshGroups()
  if (!left) syncSoon()
  if (left) retry = setTimeout(() => void settleJoins(), Math.min(300_000, 4000 * 2 ** tries++))
  else tries = 0
}

async function dropJoin(join: PendingJoin): Promise<void> {
  const store = model.openStore()
  const rest = ((await store.setting<PendingJoin[]>('pendingJoins')) ?? []).filter((other) => other.code !== join.code)
  await store.setSetting('pendingJoins', rest.length ? rest : undefined)
}

/** The invite page may have been quicker than the network: a challenge it just
 *  started moves to the group's own first day, if nothing is logged yet. */
async function joined(join: PendingJoin, startDate: DayDate | null, season: string | null): Promise<void> {
  followSeason(season)
  await dropJoin(join)
  const board = model.dayBoard.value
  if (
    board &&
    startDate &&
    board.challenge.id === join.challenge &&
    board.challenge.start_date < startDate &&
    !hasLogs(board)
  )
    await model.setStartDate(startDate)
}

function quiet(error: unknown): void {
  if (!(error instanceof ApiError || error instanceof Superseded || error instanceof SignedOut)) console.error(error)
}

// MARK: the group pass

/** Opens Stripe's page. Only the organizer can. */
export async function buyPass(groupId: string): Promise<void> {
  const opened = await act(async () => {
    try {
      return await authed((token) => api.passCheckout(groupId, token))
    } catch (error) {
      if (error instanceof ApiError && error.code.startsWith('pass_')) return null
      throw error
    }
  })
  if (opened?.value) location.assign(opened.value.url)
  else if (opened) await loadGroup(groupId) // Paid already, or not needed.
}

/** Waits for the payment to arrive. Stripe usually tells the server within
 *  seconds, but nobody has to wait: it counts whenever it comes. */
export async function passArrives(groupId: string, stopped: () => boolean): Promise<boolean> {
  for (let look = 0; look < 40 && !stopped(); look++) {
    await loadGroup(groupId)
    if (groupDetails.value[groupId]?.pass.active) return true
    await new Promise((r) => setTimeout(r, look < 15 ? 2000 : 5000))
  }
  return false
}
