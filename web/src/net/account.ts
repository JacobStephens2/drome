// The account half of ios/Drome/AppModel.swift: opening, signing in and out,
// and what has to happen when the network or the person comes back. Nothing
// here is needed to use Drome.

import { effect, signal } from '@preact/signals'
import { exportFile } from '../backup'
import { storeReady } from '../boot'
import type { Store } from '../core/store'
import * as model from '../model'
import { inviteLink } from '../route'
import { shareLink } from '../views/ShareCard'
import { api, ApiError, explain, type AuthReply, type Entitlement } from './api'
import { startCounts } from './counts'
import { forgetGroups, myGroups, refreshGroupsAndNudges, settleJoins, showKeptGroups, stopJoins } from './groups'
import { alertNotice, notice } from './notice'
import {
  authed,
  clearSession,
  ensureAccount,
  forgetGuest,
  install,
  noteEmail,
  openSession,
  recoverGuest,
  saveSettings,
  session,
  sessionReady,
  SignedOut,
  Superseded,
} from './session'
import { bringBack, openSync, stopSync, syncStatus, syncNow, syncPending, syncSoon } from './sync'

declare const __PREVIEW__: boolean

/** A sync put the account's challenge in the place of this browser's. */
export const conflictNotice = signal(false)
export const entitlement = signal<Entitlement | null>(null)
/** The address a code was just sent to; the form asks for the code. */
export const awaitingCodeFor = signal<string | null>(null)
/** An address that already opens another account, with its unspent code. */
export const emailTaken = signal<{ email: string; code: string } | null>(null)

let store: Store
let welcoming = false
/** The person was told what switching accounts does and chose it. */
let switching = false

export function startAccount(): void {
  void storeReady.then(open)
}

async function open(opened: Store): Promise<void> {
  store = opened
  openSync(store, {
    settled: ({ applied, conflict, more }) => {
      if (!applied) return
      if (conflict && switching)
        notice.value = {
          title: 'These are the days from your account',
          text: 'The ones that were here before are in the backup file.',
        }
      else if (conflict) conflictNotice.value = true
      model.refresh()
      if (welcoming && model.challenge.value) {
        welcoming = false
        conflictNotice.value = false
        notice.value = { title: 'Welcome back. Your days are safe.' }
      }
      if (!more) {
        welcoming = false
        switching = false
        void absorbGuest()
      }
      refreshGroupsAndNudges()
    },
    lapsed: () => (entitlement.value = { entitled: false, beta_all_entitled: false }),
  })
  startCounts(store)
  // Someone's shared card brings friends to their own group.
  const ownLink = shareLink.value
  effect(() => {
    const mine = myGroups.value[0]
    shareLink.value = mine ? inviteLink(mine.invite_code) : ownLink
  })
  model.onLocalChange(localChange)
  addEventListener('online', back)
  document.addEventListener('visibilitychange', () => {
    // A log made just before the phone goes away still reaches the group.
    if (document.visibilityState === 'hidden' && syncPending()) void syncNow()
  })
  await openSession(store, {
    began,
    ended: () => clearAccount(),
    forcedOut: () => {
      clearAccount()
      alertNotice.value = {
        title: 'Signed out',
        message:
          'You’ve been signed out. Sign in again to resume syncing — your challenge and history in this browser are untouched.',
      }
    },
  })
  void forgetGuest().catch(() => undefined)
  if (session.value) began()
  else if (!model.challenge.value && !__PREVIEW__) await recover()
  settleAnyJoins()
}

/** `settleJoins` tries again by itself, so when in doubt it is asked. */
function settleAnyJoins(): void {
  void store
    .setting('pendingJoins')
    .catch(() => true)
    .then((joins) => joins && settleJoins())
}

/** Empty storage and a cookie from before: the days come back by themselves. */
async function recover(): Promise<void> {
  welcoming = true
  const found = await recoverGuest().catch(() => false)
  if (!found) welcoming = false
}

function began(): void {
  clearAccount()
  void showKeptGroups()
  void syncNow()
  void fetchEntitlement()
  refreshGroupsAndNudges(true)
}

/** Forgets what the screen knew of the account. */
function clearAccount(): void {
  stopSync()
  entitlement.value = null
  awaitingCodeFor.value = null
  emailTaken.value = null
  if (!session.value) {
    forgetGroups()
    stopJoins()
  }
}

function localChange(): void {
  // Everything here was wiped while signed out: the next account to come may
  // own what follows. Signed in, the browser still belongs to its account.
  if (!model.challenge.value && !session.value)
    void saveSettings({ dataOwner: undefined, guestKey: undefined, syncAgreed: undefined, pendingJoins: undefined }).catch(
      (error) => console.error(error),
    )
  syncSoon()
}

/** The app came back into view. */
export function onForeground(): void {
  if (!session.value) return
  syncSoon()
  void fetchEntitlement()
  refreshGroupsAndNudges()
}

function back(): void {
  void forgetGuest().catch(() => undefined)
  void syncNow()
  refreshGroupsAndNudges(true)
  settleAnyJoins()
}

async function fetchEntitlement(): Promise<void> {
  try {
    entitlement.value = await authed(api.entitlement)
  } catch {
    // The Plan row keeps what it last knew.
  }
}

// MARK: keeping days safe

/** One tap: a guest account, and everything here backed up to it. Throws what
 *  went wrong. */
export async function keepSafe(): Promise<void> {
  await ensureAccount()
  await syncNow()
}

/** After starting over: fetches the copy the account still has. */
export async function bringDaysBack(): Promise<void> {
  if (await bringBack()) notice.value = { title: 'Your days are back', brief: true }
  else if (syncStatus.value.at === 'error')
    alertNotice.value = {
      title: 'Couldn’t fetch your days',
      message: 'They’re still in your account. Check your connection and try again.',
    }
}

// MARK: email

const failed = (title: string, error: unknown): void => {
  if (error instanceof Superseded || error instanceof SignedOut) return
  alertNotice.value = { title, message: explain(error) }
}

export async function requestCode(raw: string): Promise<void> {
  const email = raw.trim().toLowerCase()
  try {
    await api.requestCode(email)
    awaitingCodeFor.value = email
  } catch (error) {
    failed('Couldn’t send a code', error)
  }
}

export function cancelEmail(): void {
  awaitingCodeFor.value = null
  emailTaken.value = null
}

/** Redeems the code. A guest keeps the account and gains a way in; anyone else
 *  signs in. True when it worked. */
export async function submitCode(raw: string): Promise<boolean> {
  const email = awaitingCodeFor.value
  const code = raw.trim()
  if (!email) return false
  try {
    await sessionReady
    // Backed up here before and stopped: carry on with that account.
    if (!session.value && model.challenge.value && (await store.setting('guestKey'))) {
      await ensureAccount()
      awaitingCodeFor.value = email
    }
    if (session.value) return await attach(email, code)
    return await signIn(email, code)
  } catch (error) {
    failed(session.value ? 'Couldn’t add your email' : 'Couldn’t sign in', error)
    return false
  }
}

async function attach(email: string, code: string): Promise<boolean> {
  try {
    await authed((token) => api.attachEmail(email, code, token))
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'identity_already_linked')) throw error
    emailTaken.value = { email, code }
    return false
  }
  await noteEmail(email)
  awaitingCodeFor.value = null
  return true
}

async function signIn(email: string, code: string): Promise<boolean> {
  const reply = await api.verifyCode(email, code)
  // This browser keeps its days across a sign-out. Taking them into another
  // account would put one person's challenge in someone else's.
  const owner = await store.setting<number>('dataOwner')
  if (model.challenge.value && owner !== undefined && owner !== reply.account_id) {
    alertNotice.value = {
      title: 'Can’t sign in here',
      message:
        'This browser already has challenge data linked to a different account. Sign in with that account, or use Start over in Settings to begin fresh on this one.',
    }
    return false
  }
  // Nothing here: signing in is asking for what the account has, also after
  // starting over.
  await become(reply, email, model.challenge.value ? {} : { syncAgreed: undefined })
  return true
}

const become = (reply: AuthReply, email: string, also: Record<string, unknown> = {}) =>
  // The cookie goes too, or the next cleared storage would bring back the guest.
  install(reply, { email, guest: false }, { guestKey: undefined, forgetCookie: true, ...also }).then(
    () => void forgetGuest().catch(() => undefined),
  )

/** Opens the account that already has the address, with the days here saved to
 *  a file first. The guest's groups come along (`absorbGuest`). */
export async function switchToTaken(): Promise<boolean> {
  const taken = emailTaken.value
  if (!taken) return false
  try {
    if (model.challenge.value && !(await exportFile('backup'))) return false
    const reply = await api.verifyCode(taken.email, taken.code)
    switching = true
    const key = await store.setting<string>('guestKey')
    await become(reply, taken.email, key ? { absorb: { account: reply.account_id, key } satisfies Absorb } : {})
    void absorbGuest()
    return true
  } catch (error) {
    switching = false
    failed('Couldn’t sign in', error)
    return false
  }
}

interface Absorb {
  account: number
  key: string
}

/** Has the server move the guest's places in groups here and end the guest
 *  account. Noted in the same save as the sign-in and done again until the
 *  server has answered, so a lost connection never leaves the person twice in
 *  a group. */
async function absorbGuest(): Promise<void> {
  const guest = await store.setting<Absorb>('absorb').catch(() => undefined)
  if (!guest || guest.account !== session.value?.accountId) return
  try {
    await authed((token) => api.absorbGuest(guest.key, token))
  } catch (error) {
    // `not_found`: an earlier try got through and its answer was lost. The
    // other two mean there is nothing to move. Anything else is tried again.
    const over = ['not_found', 'same_account', 'not_a_guest']
    if (!(error instanceof ApiError && over.includes(error.code))) return
  }
  await store.setSetting('absorb', undefined)
  refreshGroupsAndNudges(true)
}

// MARK: leaving

/** Stops syncing. Every day stays in this browser. */
export async function signOut(): Promise<void> {
  try {
    await clearSession({ keepSafe: 'never', forgetCookie: true })
    void forgetGuest().catch(() => undefined)
    clearAccount()
  } catch (error) {
    failed('Couldn’t sign out', error)
  }
}

export async function deleteAccount(): Promise<void> {
  try {
    await authed(api.deleteAccount)
  } catch (error) {
    if (error instanceof SignedOut)
      alertNotice.value = {
        title: 'Signed out',
        message:
          'Your session expired, so the account wasn’t deleted. You’ve been signed out — sign in again to delete it.',
      }
    else failed('Couldn’t delete account', error)
    return
  }
  // The days here belong to nobody now; the next account may have them.
  await clearSession({ dataOwner: undefined, guestKey: undefined, syncAgreed: undefined, keepSafe: 'never', forgetCookie: true })
  void forgetGuest().catch(() => undefined)
  clearAccount()
}

