// Sync (docs/PHASE2.md "Sync protocol", ios/Drome/SyncEngine.swift): the
// core prepares what to send and applies what comes back, each in one save of
// its own. Nothing is held open while the request is on its way, and a reset
// in between makes the core refuse the answer. It never blocks the screen.

import { signal } from '@preact/signals'
import type { Store } from '../core/store'
import type { PreparedSync } from '../core/types'
import { api, ApiError, type SyncBody, type SyncReply } from './api'
import { authed, oneTab, session, SignedOut, Superseded } from './session'

export type SyncStatus = { at: 'idle' } | { at: 'syncing' } | { at: 'error'; message: string }

export const syncStatus = signal<SyncStatus>({ at: 'idle' })
/** Milliseconds since 1970, this visit only. */
export const lastSyncedAt = signal<number | null>(null)

/** At most this many events go up in one request. */
export const PUSH_LIMIT = 500
const DEBOUNCE_MS = 400

/** The challenge this browser and the account last agreed on. While the active
 *  one here is another, someone started afresh on purpose, and the request says
 *  which one it replaces. Changes only with an answer from the server. */
export interface Agreed {
  account: number
  challenge: string | null
}

export type SyncStore = Pick<Store, 'write' | 'setting' | 'read'>

export interface Settled {
  /** False when the answer came too late (a reset) and nothing was applied. */
  applied: boolean
  conflict: boolean
  /** There is more to send or to fetch. */
  more: boolean
}

/** One round trip. Null when there is nothing to do: everything here was wiped
 *  on purpose and no new challenge has been started, so nothing is fetched back. */
export async function exchange(
  store: SyncStore,
  account: number,
  send: (body: SyncBody) => Promise<SyncReply>,
): Promise<Settled | null> {
  const saved = await store.setting<Agreed>('syncAgreed')
  const agreed = saved?.account === account ? saved.challenge : null
  if (agreed && !store.read.active_challenge()) return null

  const begun = await store.write((call): { prepared: PreparedSync; active: string | null } | null => {
    const active = call.active_challenge()?.id ?? null
    if (agreed && !active) return null // Another tab did the wiping.
    return { prepared: call.prepare_sync({ context: String(account), limit: PUSH_LIMIT }), active }
  })
  if (!begun) return null
  const { prepared, active } = begun
  const reply = await send({
    device_id: prepared.device_id,
    last_server_seq: prepared.last_server_seq,
    events: prepared.events,
    config: JSON.parse(prepared.config_json),
    ...(agreed && active && active !== agreed ? { replace_challenge_id: agreed } : {}),
  })

  const conflict = reply.active_challenge_conflict !== null
  const kv: { syncAgreed?: Agreed } = {}
  const applied = await store.write(
    (call) => {
      delete kv.syncAgreed
      const before = call.active_challenge()?.id ?? null
      const { outcome } = call.apply_sync_response({
        local_context: prepared.local_context,
        response: {
          acked_uuids: reply.acked_uuids,
          config_json: JSON.stringify(reply.config),
          winner_challenge_id: reply.active_challenge_conflict?.winner_challenge_id ?? null,
          events: reply.events,
          new_last_server_seq: reply.new_last_server_seq,
        },
      })
      if (outcome !== 'Applied') return false
      const after = call.active_challenge()?.id ?? null
      // A challenge started while the request was away is news to the server.
      const newHere = before !== active && after === before
      kv.syncAgreed = { account, challenge: newHere ? active : after }
      return true
    },
    { kv: kv as Record<string, unknown> },
  )
  return {
    applied,
    conflict: applied && conflict,
    more: !applied || conflict || prepared.events.length >= PUSH_LIMIT || (reply.more ?? false),
  }
}

// MARK: when

interface Hooks {
  settled: (result: Settled) => void
  lapsed: () => void
}

let store: SyncStore
let hooks: Hooks
let timer: ReturnType<typeof setTimeout> | undefined
let running: Promise<void> | null = null
let again = false
let failures = 0

export function openSync(opened: SyncStore, on: Hooks): void {
  store = opened
  hooks = on
}

/** After a log: waits a moment, so a burst of taps goes up together. */
export function syncSoon(ms = DEBOUNCE_MS): void {
  if (!session.value) return
  clearTimeout(timer)
  timer = setTimeout(() => void syncNow(), ms)
}

/** True while a log is waiting out its moment. */
export const syncPending = (): boolean => timer !== undefined

/** Resolves when everything known so far has been tried. */
export function syncNow(): Promise<void> {
  clearTimeout(timer)
  timer = undefined
  if (!session.value) return Promise.resolve()
  if (running) {
    again = true
    return running
  }
  running = drain().finally(() => (running = null))
  return running
}

export function stopSync(): void {
  clearTimeout(timer)
  timer = undefined
  again = false
  failures = 0
  syncStatus.value = { at: 'idle' }
  lastSyncedAt.value = null
}

async function drain(): Promise<void> {
  do {
    again = false
    try {
      await oneTab('sync', rounds)
      failures = 0
    } catch (error) {
      if (error instanceof Superseded && session.value) {
        again = true // Someone else is signed in now: start over as them.
        continue
      }
      if (!failed(error)) return
      // Try again by itself: 15 s, 30 s … at most every five minutes.
      const wait = Math.min(300_000, 15_000 * 2 ** failures++)
      syncSoon(wait * (0.8 + Math.random() * 0.4))
      return
    }
  } while (again)
}

async function rounds(): Promise<void> {
  // A server that always says "more" must not keep this going for ever.
  for (let round = 0; round < 200; round++) {
    const account = session.value?.accountId
    if (account === undefined) return
    syncStatus.value = { at: 'syncing' }
    const result = await exchange(store, account, (body) => authed((token) => api.sync(body, token)))
    syncStatus.value = { at: 'idle' }
    if (!result) return
    if (result.applied) lastSyncedAt.value = Date.now()
    hooks.settled(result)
    if (!result.more) return
  }
}

/** Shows what went wrong. True when trying again later makes sense. */
function failed(error: unknown): boolean {
  if (error instanceof Superseded || error instanceof SignedOut) {
    syncStatus.value = { at: 'idle' }
    return false
  }
  const kind = error instanceof ApiError ? error.kind : null
  if (kind === 'not_entitled') hooks.lapsed()
  if (kind === null) console.error('sync failed', error)
  syncStatus.value = {
    at: 'error',
    message:
      kind === 'offline'
        ? 'Couldn’t reach the server. It’ll try again.'
        : kind === 'not_entitled'
          ? 'Sync is paused. Your data in this browser is untouched.'
          : 'Sync failed. It’ll try again.',
  }
  return true
}
