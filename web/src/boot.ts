// Opens the store in the background, so the first screen never waits for it.

import { signal } from '@preact/signals'
import { loadCore } from './core/bridge'
import { DamagedStoreError, Store } from './core/store'
import { attachStore } from './model'

declare const __CORE_GZ__: string
declare const __CORE_WASM__: string
declare const __PREVIEW__: boolean

export type Phase =
  | { at: 'loading' }
  | { at: 'ready' }
  /** The core did not download. Trying again can help. */
  | { at: 'unreachable'; detail: string }
  /** The saved data would not open. Never start over on top of it. */
  | { at: 'damaged'; detail: string }

export const phase = signal<Phase>({ at: 'loading' })

const STARTED = 'drome.started'

/** Whether this browser held a challenge last time, known before anything
 *  loads. Only a hint for which first screen to draw. */
export const startedBefore = (() => {
  try {
    return localStorage.getItem(STARTED) === '1'
  } catch {
    return false
  }
})()

export function rememberStarted(started: boolean): void {
  try {
    if (started) localStorage.setItem(STARTED, '1')
    else localStorage.removeItem(STARTED)
  } catch {}
}

let resolveReady: (store: Store) => void
/** Resolves once logs can be saved. A tap that comes earlier awaits this. */
export const storeReady = new Promise<Store>((resolve) => (resolveReady = resolve))

export async function boot(): Promise<void> {
  phase.value = { at: 'loading' }
  try {
    await loadCore(
      new URL(__CORE_GZ__, import.meta.url).href,
      new URL(__CORE_WASM__, import.meta.url).href,
    )
  } catch (error) {
    console.error('the core did not load', error)
    phase.value = { at: 'unreachable', detail: String(error) }
    return
  }
  try {
    const store = await Store.open(startedBefore)
    if (__PREVIEW__) {
      const demo = /^#demo(?:=(\d+))?$/.exec(location.hash)
      if (demo) await (await import('./demo')).seedDemo(store, Number(demo[1] ?? 14))
      // `#new` and an invite start from nothing, whatever the last try left.
      if (/^#(new$|join=)/.test(location.hash)) await store.write((call) => call.reset_all_data())
      history.replaceState(null, '', location.pathname)
    }
    attachStore(store)
    phase.value = { at: 'ready' }
    resolveReady(store)
  } catch (error) {
    console.error('the store did not open', error)
    phase.value = { at: error instanceof DamagedStoreError ? 'damaged' : 'unreachable', detail: String(error) }
  }
}
