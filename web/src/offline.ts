// Registers the service worker that keeps the whole app on the device, and
// moves a page that has been put away for a while to a newer version.

import { storeReady } from './boot'

declare const __OFFLINE__: boolean

const HOUR = 3_600_000

export function registerOffline(): void {
  if (!__OFFLINE__ || !('serviceWorker' in navigator)) return
  // The first visit needs its connection for Day 1. Saving the app comes after.
  let begun = false
  const begin = () => {
    if (begun) return
    begun = true
    navigator.serviceWorker
      .register('/app/sw.js', { scope: '/app/' })
      .then(keepUpToDate)
      .catch((error) => console.warn('offline copy unavailable', error))
  }
  void storeReady.then(() => setTimeout(begin, 1000))
  setTimeout(begin, 30_000)
}

/** Opening Drome always gets the newest version that has fully arrived. A tab
 *  or a Home Screen app can stay open for weeks, though: it asks for updates
 *  when it comes back, and after half an hour away coming back counts as
 *  opening it, unless something is half typed. */
function keepUpToDate(registration: ServiceWorkerRegistration): void {
  let newer = false
  let askedAt = 0
  // Browsers look by themselves when a page opens, but only once: one lost
  // answer would leave an old version for another day.
  const ask = () => {
    askedAt = Date.now()
    registration.update().catch(() => {})
  }
  ask()
  registration.active?.postMessage('still whole?')
  addEventListener('online', ask)
  let leftAt = Infinity
  let running = navigator.serviceWorker.controller
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    // The first one ever is this same version.
    if (running) newer = true
    running = navigator.serviceWorker.controller
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      leftAt = Date.now()
      return
    }
    const away = Date.now() - leftAt
    leftAt = Infinity
    if (newer && away > HOUR / 2 && !busy()) return location.reload()
    if (Date.now() - askedAt > HOUR) ask()
  })
}

/** Something is open or half typed, and a reload would lose it. */
export function busy(): boolean {
  if (!location.pathname.startsWith('/app/') || document.querySelector('dialog[open]')) return true
  const fields = document.querySelectorAll<HTMLInputElement>('input:not([type=checkbox], [type=radio], [type=range]), textarea')
  return Array.from(fields).some((field) => field.value !== field.defaultValue && field.value !== '')
}
