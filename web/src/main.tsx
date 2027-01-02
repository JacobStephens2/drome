import './ui/tokens.css'
import './ui/base.css'
import { render } from 'preact'
import { signal } from '@preact/signals'
import { Alerts, App } from './App'
import { boot, phase, rememberStarted, startedBefore, storeReady } from './boot'
import * as model from './model'
import { startAccount } from './net/account'
import { busy, registerOffline } from './offline'
import { pretendServer } from './preview'
import { clearInvite, takeInvite } from './route'
import { Jerome } from './ui/Jerome'
import { JoinView } from './views/Join'
import { OnboardingView } from './views/Onboarding'

declare const __PREVIEW__: boolean
if (__PREVIEW__) pretendServer()

const invite = signal(takeInvite())

function finishInvite() {
  invite.value = null
  clearInvite()
}

/** Picks the screen: what is wrong, then the invite, then the app. */
function Root() {
  const now = phase.value
  if (now.at === 'damaged') return <StoreFailure detail={now.detail} />
  if (invite.value) return <><JoinView code={invite.value} onDone={finishInvite} /><Alerts /></>
  if (now.at === 'ready') {
    const started = model.challenge.value !== null
    rememberStarted(started && model.storageWorks.value)
    return started && !model.startingNext.value ? <App /> : <><OnboardingView /><Alerts /></>
  }
  // Not loaded yet. Someone new can already fill in the first screen.
  if (!startedBefore) return <OnboardingView />
  return now.at === 'unreachable' ? <Unreachable /> : <Splash />
}

function Splash() {
  return (
    <div class="splash" aria-label="Opening Drome">
      <Jerome fill={0} decorative />
    </div>
  )
}

function Unreachable() {
  return (
    <main class="screen stack">
      <h1 class="title">Drome didn’t finish loading</h1>
      <p>Your logged days are still in this browser. Check your connection and try again.</p>
      <button type="button" class="btn primary" onClick={() => void boot()}>
        Try again
      </button>
    </main>
  )
}

/** The iPhone's StoreOpenFailureView: never start over on top of real days. */
function StoreFailure({ detail }: { detail: string }) {
  return (
    <main class="screen stack">
      <h1 class="title">Drome couldn’t open its data store</h1>
      <p>
        Your logged days are still in this browser — nothing was lost or overwritten. Rather than
        risk starting over on a blank slate, Drome won’t run until the store opens again.
      </p>
      <p class="sub">Try closing this tab and opening Drome again. If this keeps happening, free up storage space.</p>
      <p class="foot">{detail}</p>
    </main>
  )
}

render(<Root />, document.getElementById('app')!)
void boot()
startAccount()
registerOffline()
void storeReady.then(() => (model.openStore().mayRestart = () => !busy()))
