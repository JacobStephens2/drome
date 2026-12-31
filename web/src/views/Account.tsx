// Account and sync: ios/Drome/Views/AccountView.swift. Opt-in and never
// nagging: everything but backup and groups works without it. In a browser the
// account can also be a guest, with no email at all. Sign in with Apple is not
// here: the website has no Apple sign-in set up.

import { signal } from '@preact/signals'
import { useEffect, useState } from 'preact/hooks'
import { challenge } from '../model'
import { bringDaysBack, deleteAccount, entitlement, signOut } from '../net/account'
import { session } from '../net/session'
import { copyLeft, lastSyncedAt, syncStatus } from '../net/sync'
import { relativeTime } from '../setup'
import { Icon } from '../ui/Icon'
import { Dialog, Sheet } from '../ui/Sheet'
import { GroupsSection } from './Groups'
import { EmailForm, KeepSafeButton } from './KeepSafe'
import './Account.css'

const open = signal(false)
export const showAccount = (): void => void (open.value = true)

/** Account and Groups, side by side in Settings as on the iPhone. */
export function AccountSection() {
  return (
    <>
      <AccountRow />
      <GroupsSection />
    </>
  )
}

function AccountRow() {
  const who = session.value
  return (
    <section>
      <h2 class="section-label list-head">Account</h2>
      <div class="list-body">
        <button type="button" class="list-row" onClick={showAccount}>
          <span class="account-lead">
            <Icon name="person" />
          </span>
          <span class="account-text">
            {who ? 'Account & sync' : 'Sign in to sync'}
            <span class="foot">
              {who
                ? (who.email ?? 'Your days are backed up from this browser.')
                : 'Sync your challenge across devices and join friend groups. Free during beta.'}
            </span>
          </span>
          <Icon name="chevron" size={16} class="account-go" />
        </button>
      </div>
    </section>
  )
}

export function AccountSheetHost() {
  return open.value ? <AccountSheet onClose={() => (open.value = false)} /> : null
}

export function AccountSheet({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="Account" onClose={onClose} class="account">
      <div class="list">{session.value ? <SignedIn /> : <SignedOut />}</div>
    </Sheet>
  )
}

/** On the first empty screen, for someone whose days are elsewhere. An app on
 *  the iPhone's Home Screen starts with nothing of Safari's: no days and no
 *  guest key, so only an email or a backup file can bring them along. */
export function HaveDays({ class: name }: { class: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" class={name} onClick={() => setOpen(true)}>
        I already have days
      </button>
      {open && <HaveDaysSheet onClose={() => setOpen(false)} />}
    </>
  )
}

export const onHomeScreen = (): boolean =>
  matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true

/** On the same screen after starting over while signed in: the account still
 *  has its copy, and this is the way back to it. */
export function BringBack() {
  const [busy, setBusy] = useState(false)
  if (!copyLeft.value && !busy) return null
  return (
    <div class="account-back">
      <button
        type="button"
        class="btn outline"
        disabled={busy}
        onClick={() => {
          setBusy(true)
          void bringDaysBack().finally(() => setBusy(false))
        }}
      >
        {busy ? 'Fetching your days…' : 'Bring back the days in your account'}
      </button>
      <p class="foot">
        You’re still signed in, and your account has the days from before you started over. If you start Day 1 instead,
        the new challenge takes their place there.
      </p>
    </div>
  )
}

function HaveDaysSheet({ onClose }: { onClose: () => void }) {
  const who = session.value
  const status = syncStatus.value
  return (
    <Sheet title="I already have days" onClose={onClose} class="account">
      <div class="stack account-have">
        {who && copyLeft.value ? (
          <>
            <BringBack />
            <button type="button" class="btn quiet small" onClick={() => void signOut()}>
              Use a different email
            </button>
          </>
        ) : who ? (
          <div role="status">
            <strong>
              {status.at === 'error'
                ? status.message
                : lastSyncedAt.value
                  ? 'There are no days in this account yet'
                  : 'Fetching your days…'}
            </strong>
            {lastSyncedAt.value && status.at !== 'error' && (
              <p class="sub">
                You’re signed in{who.email && ` with ${who.email}`}. To see which email your days are under, open
                Drome where they are and look under Settings, Account.
              </p>
            )}
            {lastSyncedAt.value && (
              <button type="button" class="btn quiet small" onClick={() => void signOut()}>
                Use a different email
              </button>
            )}
          </div>
        ) : (
          <>
            <p>
              {onHomeScreen()
                ? 'The app on your Home Screen keeps its own days, apart from the ones in your browser. Sign in with the email you added there and they’ll be here too.'
                : 'Sign in with the email you added to Drome, and your days will be here too.'}
            </p>
            <EmailForm submit="Sign in" />
            <p class="foot">
              No email on it yet? Open Drome where your days are and add one under Settings, Account. Or save a backup
              there, then choose “Restore a backup” here.
            </p>
          </>
        )}
      </div>
    </Sheet>
  )
}

function SignedOut() {
  return (
    <>
      <section>
        <h3 class="section-label list-head">Why sign in</h3>
        <div class="tile sub">Sync your challenge across devices and join friend groups. Free during beta.</div>
        <p class="list-foot">
          You can keep using Drome without an account — signing in only adds sync and groups.
        </p>
      </section>
      {challenge.value && (
        <section>
          <KeepSafeButton />
          <p class="list-foot">One tap, no email, no name. Only this browser can open the backup until you add an email.</p>
        </section>
      )}
      <section>
        <h3 class="section-label list-head">{challenge.value ? 'Or sign in with email' : 'Sign in with email'}</h3>
        <EmailForm submit="Verify" />
      </section>
    </>
  )
}

function SignedIn() {
  const [asking, setAsking] = useState<'out' | 'delete' | null>(null)
  const who = session.value!
  const plan = entitlement.value
  const guestOnly = who.guest && !who.email
  return (
    <>
      <section>
        <h3 class="section-label list-head">{guestOnly ? 'Backed up' : 'Signed in'}</h3>
        <div class="list-body">
          <div class="list-row">
            Account <span class="value account-who">{who.email ?? 'This browser only'}</span>
          </div>
          <div class="list-row">
            Sync <SyncLine />
          </div>
          {plan && (
            <div class="list-row">
              Plan{' '}
              <span class="value">
                {plan.beta_all_entitled ? 'Free during beta' : plan.entitled ? 'Active' : 'Sync paused'}
              </span>
            </div>
          )}
        </div>
      </section>
      {guestOnly && (
        <section>
          <h3 class="section-label list-head">Open it on any device</h3>
          <EmailForm submit="Add email" />
        </section>
      )}
      <section>
        <div class="list-body">
          <button type="button" class="list-row" onClick={() => (guestOnly ? setAsking('out') : void signOut())}>
            {guestOnly ? 'Stop backing up…' : 'Sign out'}
          </button>
          <button type="button" class="list-row account-delete" onClick={() => setAsking('delete')}>
            Delete account…
          </button>
        </div>
        <p class="list-foot">
          {guestOnly ? 'Stopping' : 'Signing out'} keeps everything in this browser — it only stops syncing. Deleting
          removes your account and its synced data from the server; this browser’s data stays.
        </p>
      </section>
      {asking === 'out' && (
        <Dialog
          title="Stop backing up?"
          message="Your days stay in this browser. New ones won’t be backed up, and your groups won’t see them, until you turn it on again."
          actions={[
            { label: 'Stop backing up', run: () => (setAsking(null), void signOut()), kind: 'danger' },
            { label: 'Cancel', run: () => setAsking(null) },
          ]}
        />
      )}
      {asking === 'delete' && (
        <Dialog
          title="Delete your account?"
          message="This removes your account and its synced data from the server. Your challenge and history in this browser are not deleted."
          actions={[
            { label: 'Delete account', run: () => (setAsking(null), void deleteAccount()), kind: 'danger' },
            { label: 'Cancel', run: () => setAsking(null) },
          ]}
        />
      )}
    </>
  )
}

function SyncLine() {
  const [, redraw] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => redraw((n) => n + 1), 30_000)
    return () => clearInterval(timer)
  }, [])
  const status = syncStatus.value
  const last = lastSyncedAt.value
  return (
    <span class={`value account-sync ${status.at === 'error' && !status.calm ? 'bad' : ''}`} role="status">
      {status.at === 'syncing'
        ? 'Syncing…'
        : status.at === 'error'
          ? status.message
          : last
            ? `Last synced ${relativeTime(last / 1000, Date.now() / 1000)}`
            : 'Not synced yet'}
    </span>
  )
}
