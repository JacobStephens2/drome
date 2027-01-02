// "Keep Drome on your Home Screen": a quiet card, never a popup. Chrome and
// Edge can install at a tap; Safari on an iPhone needs two taps of the
// person's own, shown as a small picture. Gone once installed or dismissed.

import { signal } from '@preact/signals'
import { useEffect, useState } from 'preact/hooks'
import * as model from '../model'
import { session } from '../net/session'
import { Icon } from '../ui/Icon'
import './Install.css'

interface InstallPrompt extends Event {
  prompt(): Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const DISMISSED = 'drome.install.dismissed'
const OFFERED = 'drome.install.offered'

const prompt = signal<InstallPrompt | null>(null)
const gone = signal(
  (() => {
    try {
      return localStorage.getItem(DISMISSED) === '1'
    } catch {
      return false
    }
  })(),
)

// The browser offers this once, early, so it is caught as soon as the app runs.
addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  prompt.value = event as InstallPrompt
})
addEventListener('appinstalled', () => {
  prompt.value = null
  gone.value = true
})

const installed = () =>
  matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true

/** An iPhone or iPad. An iPad says it is a Mac, but a Mac has no touch screen. */
const isApple = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)

function dismiss() {
  gone.value = true
  try {
    localStorage.setItem(DISMISSED, '1')
  } catch {}
}

export function InstallHint() {
  if (gone.value || installed()) return null
  const ready = prompt.value
  const apple = isApple()
  if (!ready && !apple) return null

  const install = async () => {
    const { outcome } = await ready!.prompt()
    prompt.value = null // It works once.
    if (outcome === 'accepted') gone.value = true
  }

  return (
    <aside class="banner install" aria-label="Put Drome on your Home Screen">
      <button type="button" class="icon-btn install-close" aria-label="Don’t show this again" onClick={dismiss}>
        <Icon name="close" size={18} />
      </button>
      <h3>{apple ? 'Put Drome on your Home Screen' : 'Install Drome'}</h3>
      <p>
        {apple
          ? 'Opens like an app, works offline, and Safari keeps the days in it safe.'
          : 'Opens like an app, works offline, and the browser keeps your days safe.'}
      </p>
      {apple ? (
        <>
          <Steps />
          {model.challenge.value && (
            <p class="foot">
              The Home Screen app keeps its own days. To bring these along,{' '}
              {session.value?.email
                ? 'sign in there with your email.'
                : session.value
                  ? 'add your email under Account here, then sign in with it there.'
                  : 'back up here first, then choose “Restore a backup” there.'}
            </p>
          )}
        </>
      ) : (
        <button type="button" class="btn primary" onClick={() => void install()}>
          Install
        </button>
      )}
    </aside>
  )
}

/** The same card on the day board, on the day the first full day is finished
 *  and not again. */
export function InstallAfterFirstDay() {
  const today = model.today.value?.date
  const finished = (model.summary.value?.days_complete_count ?? 0) > 0
  const [on] = useState(() => {
    try {
      return localStorage.getItem(OFFERED)
    } catch {
      return ''
    }
  })
  const show = finished && !!today && (on === null || on === today)
  useEffect(() => {
    if (!show || on !== null) return
    try {
      localStorage.setItem(OFFERED, today)
    } catch {}
  }, [show])
  return show ? <InstallHint /> : null
}

/** Safari's Share button, then the row to tap in its menu. */
function Steps() {
  return (
    <ol class="install-steps">
      <li>
        <svg viewBox="0 0 120 72" aria-hidden="true">
          <rect class="paper" x="8" y="-24" width="104" height="88" rx="14" />
          <path class="rule" d="M8 34h104" />
          <path class="faint" d="M24 45l-5 5 5 5M42 45l5 5-5 5M77 45h9v11h-9zM98 45h6v6h-6zM95 48v7h6" />
          <circle class="spot" cx="60" cy="49" r="12" />
          <path class="mark" d="M60 52v-10M56.500 45l3.500-3.500 3.500 3.500M56 48h-2v8h12v-8h-2" />
          <path class="faint" d="M24 8h72M24 18h50" />
        </svg>
        <span>
          <b>1.</b> Tap <strong>Share</strong>
        </span>
      </li>
      <li>
        <svg viewBox="0 0 120 72" aria-hidden="true">
          <rect class="paper" x="8" y="6" width="104" height="90" rx="14" />
          <path class="faint" d="M20 19h40M95 14h10v10H95z" />
          <rect class="spot" x="13" y="29" width="94" height="20" rx="7" />
          <path class="mark" d="M20 39h46M89 33h12v12H89zM95 36v6M92 39h6" />
          <path class="faint" d="M20 60h52M89 55h12v12H89z" />
        </svg>
        <span>
          <b>2.</b> Tap <strong>Add to Home Screen</strong>
        </span>
      </li>
    </ol>
  )
}
