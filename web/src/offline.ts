// Registers the service worker that keeps the whole app on the device.

declare const __OFFLINE__: boolean

export function registerOffline(): void {
  if (!__OFFLINE__ || !('serviceWorker' in navigator)) return
  addEventListener('load', () => {
    navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }).catch((error) => {
      console.warn('offline copy unavailable', error)
    })
  })
}
