// Preview builds only: a store in the middle of a challenge, made through the
// real core, like the iPhone's -drome-demo-seed (ios/Drome/DebugLaunch.swift).
// `#demo` = Day 14 half done, `#demo=N` = Day N. Replaces what is there.

import { addDays, now, wallDate } from './core/clock'
import type { Store } from './core/store'

/** `gap`: yesterday lacks its reading, as in the iPhone's fixture. */
export async function seedDemo(store: Store, day: number, gap = false): Promise<void> {
  const at = now()
  const noon = (back: number) => ({ ...at, epoch_secs: at.epoch_secs - back * 86_400 })
  // The day turns at 4 AM, as below.
  const today = wallDate({ ...at, epoch_secs: at.epoch_secs - 240 * 60 })
  await store.write((call) => {
    call.reset_all_data()
    call.create_challenge({
      challenge: {
        ruleset: 'flexible',
        start_date: addDays(today, 1 - day),
        length_days: 75,
        day_cutoff_minutes: 240,
        waking_start_minutes: 420,
        waking_end_minutes: 1320,
        initial_water_goal_ml: 3785,
        diet_description: 'Whole foods, home-cooked, no seconds after dinner',
        current_book: 'Atomic Habits',
        created_at: noon(day - 1),
      },
    })
    call.update_presets({
      now: noon(day - 1),
      presets: [
        { id: 'bottle', name: 'Bottle', ml: 710, sort_order: 0 },
        { id: 'glass', name: 'Glass', ml: 355, sort_order: 1 },
      ],
    })
    call.set_extra_enabled({ now: noon(day - 1), id: 'job_application', enabled: true })
    for (let back = day - 1; back > 0; back--) {
      const on = { now: noon(back), effective_date: addDays(today, -back) }
      call.log_water({ ...on, ml: 3785 })
      call.log_workout({ ...on, duration_min: 45, outdoor: true, note: 'Walk by the river' })
      call.log_workout({ ...on, duration_min: 30, outdoor: false })
      if (!(gap && back === 1)) call.log_reading({ ...on, book_title: 'Atomic Habits', pages: 12 })
      call.log_diet_ok(on)
      call.log_no_junk_ok(on)
      call.log_photo_done(on)
    }
    const on = { now: at }
    call.log_water({ ...on, ml: 1420 })
    call.log_workout({ ...on, duration_min: 45, outdoor: true, note: 'Walk by the river' })
    call.log_diet_ok(on)
  })
}
