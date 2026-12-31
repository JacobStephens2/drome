// Who this browser is signed in as (ios/Drome/AccountSession.swift). A guest
// is a random key and nothing else; an email is the same account with a way in
// from other devices. Tokens and key live in the store's settings, so all tabs
// share them, and one lock keeps two tabs from trading in the same token.

import { signal } from '@preact/signals'
import type { Store } from '../core/store'
import { api, ApiError, sessionRefused, type AuthReply } from './api'

export interface Session {
  accountId: number
  access: string
  refresh: string
  /** Shown to the person. Null for a guest without one. */
  email: string | null
  /** The guest key kept beside this session opens the same account. */
  guest: boolean
}

export const session = signal<Session | null>(null)

/** The answer belongs to a session that has ended since. Say nothing. */
export class Superseded extends Error {}
/** The server no longer knows this session and there is no way back in. */
export class SignedOut extends Error {}

interface Hooks {
  /** A session began, here or in another tab. */
  began: () => void
  /** It ended in another tab. */
  ended: () => void
  /** The server ended it. The days stay. */
  forcedOut: () => void
}

export type Settings = Pick<Store, 'setting' | 'setSetting' | 'write'>

let settings: Settings
/** Goes up whenever a different session begins or this one ends. */
let era = 0
let hooks: Hooks
let opened: () => void
/** Resolves once the saved session, if any, has been read. */
export const sessionReady = new Promise<void>((resolve) => (opened = resolve))
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('drome-session')

/** Runs one tab at a time, where the browser can arrange that. */
export function oneTab<T>(name: string, job: () => Promise<T>): Promise<T> {
  const locks = (navigator as Partial<Navigator>).locks
  return locks ? (locks.request(`drome-${name}`, job) as Promise<T>) : job()
}

/** Several settings in one transaction: all of them or none. */
export const saveSettings = (kv: Record<string, unknown>): Promise<void> =>
  settings.write(() => undefined, { kv })

export async function openSession(store: Settings, on: Hooks): Promise<void> {
  settings = store
  hooks = on
  for (;;) {
    try {
      session.value = (await store.setting<Session>('session')) ?? null
      break
    } catch {
      // Someone signed in must not look signed out because storage is slow.
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
  }
  if (channel)
    channel.onmessage = async () => {
      const saved = await settings.setting<Session>('session').catch(() => session.value)
      const same = saved?.accountId === session.value?.accountId
      if (!same) era++
      session.value = saved ?? null
      if (!same) (saved ? hooks.began : hooks.ended)()
    }
  opened()
}

/** A fresh sign-in, saved together with whatever belongs to it. */
export async function install(
  reply: AuthReply,
  who: Pick<Session, 'email' | 'guest'>,
  also: Record<string, unknown> = {},
): Promise<void> {
  const next: Session = {
    accountId: reply.account_id,
    access: reply.access_token,
    refresh: reply.refresh_token,
    ...who,
  }
  // `seen`: this browser has its answer about an earlier guest account, so it
  // never asks again. Clearing the site's data clears this too.
  // A guest's cookie is new and wanted: an older wish to clear it is over.
  const forgotten = who.guest ? { forgetCookie: undefined } : {}
  await saveSettings({ session: next, dataOwner: next.accountId, seen: true, ...forgotten, ...also })
  era++
  session.value = next
  channel?.postMessage('changed')
  hooks.began()
}

export async function noteEmail(email: string): Promise<void> {
  if (!session.value) return
  const next = { ...session.value, email }
  await settings.setSetting('session', next)
  session.value = next
  channel?.postMessage('changed')
}

/** Ends the session here. The days stay. Joins still waiting for the network
 *  go with it: carrying them out would sign the person in again. */
export async function clearSession(also: Record<string, unknown> = {}): Promise<void> {
  era++ // Whatever is on its way for this session is too late from here on.
  await saveSettings({ session: undefined, pendingJoins: undefined, ...also })
  session.value = null
  channel?.postMessage('changed')
}

/** 32 random bytes, base64url. The only thing that opens a guest account. */
export function newGuestKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

/** Asks whether this browser had a guest account before its storage was
 *  cleared: the cookie outlives the rest (docs/WEB.md "Durable storage").
 *  Asked once, only while the store knows nothing. True when it came back. */
export async function recoverGuest(): Promise<boolean> {
  await sessionReady
  return oneTab('session', recoverLocked)
}

/** Has the browser drop the cookie that brings a guest account back, once
 *  someone has left it. Noted under `forgetCookie` in the same save as the
 *  leaving, so one without a network is made up for before anything else. */
export async function forgetGuest(): Promise<void> {
  await sessionReady
  await oneTab('session', forgetLocked)
}

async function forgetLocked(): Promise<void> {
  if (!(await settings.setting('forgetCookie'))) return
  await api.forget()
  await settings.setSetting('forgetCookie', undefined)
}

async function recoverLocked(): Promise<boolean> {
  await forgetLocked()
  if (session.value || (await settings.setting('seen'))) return false
  const found = await api.recover()
  if (!found) {
    await settings.setSetting('seen', true)
    return false
  }
  await install(found, { email: found.email ?? null, guest: true }, { guestKey: found.guest_key })
  return true
}

/** Makes sure there is an account to sync to, making a guest one if needed:
 *  a random key, no email, no name. `wanted` is asked last thing before, for
 *  work that began while someone was signed in: signing out ends that work. */
export async function ensureAccount(wanted?: () => Promise<boolean>): Promise<void> {
  await sessionReady
  if (session.value) return
  await oneTab('session', async () => {
    if (session.value) return
    if (wanted && !(await wanted())) throw new SignedOut()
    if (!(await settings.setting('seen')) && (await recoverLocked())) return
    let key = await settings.setting<string>('guestKey')
    if (!key) {
      // Saved before it is used, so an answer that gets lost costs nothing.
      key = newGuestKey()
      await settings.setSetting('guestKey', key)
    }
    await install(await api.guest(key), { email: null, guest: true })
  })
}

/** Makes an authorised call, trading in an old token once if it must.
 *  Throws `Superseded` when the person signed out or switched meanwhile. */
export async function authed<T>(run: (token: string) => Promise<T>): Promise<T> {
  const mine = era
  const current = <R>(value: R): R => {
    if (era !== mine) throw new Superseded()
    return value
  }
  const begun = session.value
  if (!begun) throw new SignedOut()
  let refused: string
  try {
    return current(await run(begun.access))
  } catch (error) {
    current(null)
    if (!sessionRefused(error)) throw error
    refused = begun.access
  }
  const fresh = current(await renew(refused))
  try {
    return current(await run(fresh.access))
  } catch (error) {
    current(null)
    if (sessionRefused(error)) return await forceOut()
    throw error
  }
}

let renewing: Promise<Session> | null = null

function renew(refused: string): Promise<Session> {
  renewing ??= oneTab('session', () => renewLocked(refused)).finally(() => (renewing = null))
  return renewing
}

async function renewLocked(refused: string): Promise<Session> {
  const mine = era
  const saved = await settings.setting<Session>('session')
  if (!saved || saved.accountId !== session.value?.accountId) throw new Superseded()
  // Another tab has been here already.
  if (saved.access !== refused) return adopt(saved)
  let reply: AuthReply
  try {
    reply = await api.refresh(saved.refresh)
  } catch (error) {
    if (!(error instanceof ApiError && error.kind === 'unauthorized')) throw error
    const key = saved.guest ? await settings.setting<string>('guestKey') : undefined
    if (!key) return await forceOut()
    // Away longer than a session lasts. The key still opens the account.
    reply = await api.guest(key)
    if (reply.account_id !== saved.accountId) {
      // The account was deleted, and that call just made an empty new one.
      // Never carry the days into it unasked: take it away again.
      await api.deleteAccount(reply.access_token).catch(() => undefined)
      await settings.setSetting('guestKey', undefined)
      return await forceOut()
    }
  }
  // Signed out or switched accounts while that was on its way: leave it be.
  const still = await settings.setting<Session>('session')
  if (era !== mine || still?.access !== saved.access) throw new Superseded()
  const next = { ...saved, access: reply.access_token, refresh: reply.refresh_token }
  // The server has already changed the tokens: use them even if saving fails.
  // In the same queue as signing out, which therefore always has the last word.
  await saveSettings({ session: next }).catch((error) => console.warn('session not saved', error))
  channel?.postMessage('changed')
  return adopt(next)
}

function adopt(next: Session): Session {
  if (session.value?.accountId !== next.accountId) throw new Superseded()
  session.value = next
  return next
}

async function forceOut(): Promise<never> {
  await clearSession().catch((error) => console.error(error))
  session.value = null
  hooks.forcedOut()
  throw new SignedOut()
}
