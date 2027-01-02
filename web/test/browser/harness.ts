// The storage layer alone, on a page of its own, so tests can hammer it.
import { loadCore } from '../../src/core/bridge'
import { Store } from '../../src/core/store'

declare global {
  interface Window {
    open_: (expectDays?: boolean) => Promise<Store>
    store: Store
    at: (day: number, secs: number) => { epoch_secs: number; tz_offset_secs: number }
  }
}
// 2026-06-21 noon in New York, plus days and seconds.
window.at = (day, secs) => ({ epoch_secs: 1782057600 + day * 86400 + secs, tz_offset_secs: -14400 })
window.open_ = async (expectDays = false) => {
  await loadCore('/core.bin', '/core.wasm')
  window.store = await Store.open(expectDays)
  return window.store
}
