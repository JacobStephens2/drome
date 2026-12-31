// "Keep my days safe": the browser's answer to an iPhone's own backup. One tap
// makes a guest account and copies the days to it; an email, if someone wants
// one, opens the same account from any device. Offered after the first finished
// day and once more on day 3, and put away for good with one tap.

import { computed, signal } from '@preact/signals'
import { useEffect, useState } from 'preact/hooks'
import { openStore, storageWorks, summary } from '../model'
import {
  awaitingCodeFor,
  cancelEmail,
  emailTaken,
  keepSafe,
  requestCode,
  submitCode,
  switchToTaken,
} from '../net/account'
import { explain } from '../net/api'
import { alertNotice, notice } from '../net/notice'
import { session, sessionReady } from '../net/session'
import { lastSyncedAt, syncStatus } from '../net/sync'
import { Icon } from '../ui/Icon'
import { Dialog, Sheet } from '../ui/Sheet'
import './KeepSafe.css'

const open = signal(false)
export const showKeepSafe = (): void => void (open.value = true)

export function KeepSafeHost() {
  return open.value ? <KeepSafeSheet onClose={() => (open.value = false)} /> : null
}

// MARK: the offer on the day board

/** How often it has been put away: once, or for good. */
type PutAway = 'once' | 'never'
const putAway = signal<PutAway | null | undefined>(undefined)

/** Pure, so a test can walk through the days. */
export function offerIsDue(day: number, completeDays: number, put: PutAway | null): boolean {
  if (put === 'never') return false
  return day >= 3 || (completeDays > 0 && put === null)
}

/** True while the offer is on the board, so nothing else asks for a favour. */
export const offering = computed(() => {
  const s = summary.value
  if (!s || session.value || !storageWorks.value || putAway.value === undefined) return false
  return offerIsDue(s.today_raw_day_index, s.days_complete_count, putAway.value)
})

export function KeepSafeOffer() {
  useEffect(() => {
    void sessionReady
      .then(() => openStore().setting<PutAway>('keepSafe'))
      .then((saved) => (putAway.value = saved ?? null))
      .catch(() => undefined)
  }, [])
  if (!offering.value) return null
  const dismiss = () => {
    putAway.value = summary.value!.today_raw_day_index >= 3 ? 'never' : 'once'
    void openStore().setSetting('keepSafe', putAway.value).catch(() => undefined)
  }
  return (
    <aside class="keepsafe-offer tile" aria-label="Keep my days safe">
      <Icon name="shield" size={26} class="keepsafe-shield" />
      <div class="grow">
        <strong>Keep my days safe</strong>
        <p class="foot">Your days live only in this browser. One tap backs them up. No email needed.</p>
        <div class="row">
          <button type="button" class="btn primary small" onClick={showKeepSafe}>
            Back them up
          </button>
          <button type="button" class="btn quiet small" onClick={dismiss}>
            Not now
          </button>
        </div>
      </div>
    </aside>
  )
}

// MARK: the sheet

export function KeepSafeSheet({ onClose }: { onClose: () => void }) {
  const who = session.value
  return (
    <Sheet title="Keep my days safe" onClose={onClose} class="keepsafe">
      <div class="stack">
        <div class={`keepsafe-hero ${who ? 'done' : ''}`} aria-hidden="true">
          <Icon name="shield" size={54} />
        </div>
        {who ? <Safe email={who.email} /> : <Before />}
      </div>
    </Sheet>
  )
}

function Before() {
  return (
    <>
      <p>
        Right now your days live only in this browser. If its data gets cleared, they go with it. Some browsers do that
        on their own when a site isn’t opened for a week.
      </p>
      <p>
        One tap keeps a copy on Drome’s server, under a random key only this browser has. No email, no name. Progress
        photos never leave this browser.
      </p>
      <KeepSafeButton />
    </>
  )
}

export function KeepSafeButton() {
  const [busy, setBusy] = useState(false)
  const go = async () => {
    setBusy(true)
    try {
      await keepSafe()
    } catch (error) {
      alertNotice.value = { title: 'Couldn’t back up yet', message: explain(error) }
    }
    setBusy(false)
  }
  return (
    <button type="button" class="btn primary" disabled={busy} onClick={() => void go()}>
      {busy ? 'Backing up…' : 'Keep my days safe'}
    </button>
  )
}

function Safe({ email }: { email: string | null }) {
  const status = syncStatus.value
  return (
    <>
      <div role="status">
        <h3 class="keepsafe-done">{lastSyncedAt.value ? 'Your days are safe' : 'Backing up your days'}</h3>
        <p class="sub">
          {status.at === 'error'
            ? status.message
            : `Every day you log is copied over by itself. If your browser drops Drome’s data, open Drome again and your days come back.${email ? '' : ' An email also covers cleared cookies or a lost phone.'}`}
        </p>
      </div>
      {email ? (
        <p>
          On another phone or laptop, open Drome and sign in with <strong>{email}</strong>. You’ll find the same
          challenge there.
        </p>
      ) : (
        <section class="stack tight">
          <h3 class="section-label">Open it on any device</h3>
          <EmailForm submit="Add email" />
        </section>
      )}
    </>
  )
}

// MARK: email, in two steps

/** Asks for an address, then for the code sent to it. Adds the email to a
 *  guest's account, or signs in. */
export function EmailForm({ submit }: { submit: string }) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const awaiting = awaitingCodeFor.value
  // A form left half-way starts over next time.
  useEffect(() => () => cancelEmail(), [])

  const run = async (job: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    await job()
    setBusy(false)
  }
  const verify = (typed: string) => run(() => submitCode(typed))

  if (awaiting)
    return (
      <>
        <form
          class="tile stack tight"
          onSubmit={(event) => {
            event.preventDefault()
            void verify(code)
          }}
        >
          <label class="sub" for="email-code">
            Enter the 6-digit code sent to {awaiting}.
          </label>
          <div class="row">
            <input
              id="email-code"
              class="field grow num keepsafe-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="6-digit code"
              maxLength={7}
              value={code}
              autoFocus
              onInput={(event) => {
                const typed = event.currentTarget.value.replace(/\D/g, '').slice(0, 6)
                event.currentTarget.value = typed
                setCode(typed)
                if (typed.length === 6 && typed !== code) void verify(typed)
              }}
            />
            <button type="submit" class="btn primary small" disabled={busy || code.length < 6}>
              {busy ? 'Checking…' : submit}
            </button>
          </div>
          <button
            type="button"
            class="btn quiet small keepsafe-other"
            onClick={() => {
              setCode('')
              cancelEmail()
            }}
          >
            Use a different email
          </button>
        </form>
        <p class="list-foot">The code expires in 10 minutes. If it isn’t there, look in your spam folder.</p>
        {emailTaken.value && <Taken email={emailTaken.value.email} />}
      </>
    )
  return (
    <>
      <form
        class="tile row"
        onSubmit={(event) => {
          event.preventDefault()
          void run(() => requestCode(email))
        }}
      >
        <input
          class="field grow"
          type="email"
          aria-label="Your email"
          autoComplete="email"
          placeholder="Email address"
          required
          value={email}
          onInput={(event) => setEmail(event.currentTarget.value)}
        />
        <button type="submit" class="btn primary small" disabled={busy || !email.trim()}>
          {busy ? 'Sending…' : 'Email code'}
        </button>
      </form>
      <p class="list-foot">We’ll email you a six-digit code — no password.</p>
    </>
  )
}

/** The address opens another account already. Says exactly what switching does
 *  before anything happens. */
function Taken({ email }: { email: string }) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog
      title="That email already has an account"
      message={`${email} already opens a Drome account. You can use it here instead. If a challenge is running there, this browser switches to it, and the days logged here are put away: kept, but no longer shown. First we’ll save a backup file of them for you. The copy made from this browser is then taken off the server, and your groups come along.`}
      actions={[
        {
          label: busy ? 'Switching…' : 'Save a backup and switch',
          kind: 'primary',
          run: () => {
            if (busy) return
            setBusy(true)
            void switchToTaken().finally(() => setBusy(false))
          },
        },
        { label: 'Keep things as they are', run: cancelEmail },
      ]}
    />
  )
}

// MARK: notices

/** One quiet line over the app, like a friend's nudge. */
export function NoticeToast() {
  const now = notice.value
  useEffect(() => {
    if (!now?.brief) return
    const timer = setTimeout(() => (notice.value = null), 7000)
    return () => clearTimeout(timer)
  }, [now])
  if (!now) return null
  return (
    <div class="nudge notice" role="status">
      <div class="grow">
        <strong>{now.title}</strong>
        {now.text && <div class="foot">{now.text}</div>}
      </div>
      <button type="button" class="icon-btn" aria-label="Dismiss" onClick={() => (notice.value = null)}>
        <Icon name="close" size={16} />
      </button>
    </div>
  )
}

/** Problems with the account or a group, wherever the person is by then. */
export function AccountAlert() {
  const alert = alertNotice.value
  if (!alert) return null
  return (
    <Dialog
      title={alert.title}
      message={alert.message}
      actions={[{ label: 'OK', run: () => (alertNotice.value = null), kind: 'primary' }]}
    />
  )
}
