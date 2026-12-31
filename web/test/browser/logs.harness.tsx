// The real app over a seeded store, with handles for opening one sheet at a
// time. For logs.test.mjs: the workout, reading, photo, day, history and share
// screens.
import '../../src/ui/tokens.css'
import '../../src/ui/base.css'
import { render } from 'preact'
import { App, sheet, tab, type Tab, type TodaySheet } from '../../src/App'
import { loadCore } from '../../src/core/bridge'
import { now } from '../../src/core/clock'
import { Store } from '../../src/core/store'
import { seedDemo } from '../../src/demo'
import * as model from '../../src/model'

const test = {
  model,
  /** `seed`: a demo day number, or null to leave the store as it is. */
  async open(seed: number | null) {
    await loadCore('/core.bin', '/core.wasm')
    const store = await Store.open()
    if (seed !== null) await seedDemo(store, seed, true)
    model.attachStore(store)
    render(<App />, document.getElementById('app')!)
  },
  now,
  sheet: (name: Exclude<TodaySheet['name'], 'share'>) => void (sheet.value = { name }),
  share: (date: string) => void (sheet.value = { name: 'share', data: model.shareCard(date) }),
  close: () => void (sheet.value = null),
  tab: (name: Tab) => void (tab.value = name),
}
declare global {
  interface Window {
    test: typeof test
  }
}
window.test = test
