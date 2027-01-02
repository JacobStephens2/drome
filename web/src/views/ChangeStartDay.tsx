// "Edit your Day 1", from ios/Drome/Views/ChangeStartDaySheet.swift, for when
// the wrong day was picked. It renumbers days; logs keep their own dates.

import { useState } from 'preact/hooks'
import { formatDate } from '../core/clock'
import * as model from '../model'
import { clampDay, startForDay } from '../setup'
import { Sheet } from '../ui/Sheet'
import './ChangeStartDay.css'

export function ChangeStartDaySheet({ onClose }: { onClose: () => void }) {
  const summary = model.summary.value!
  const [typed, setTyped] = useState(String(summary.today_day_index))
  const [busy, setBusy] = useState(false)
  const day = clampDay(typed, summary.length_days)
  // The unclamped number, so Day 1 can be moved to today before it has begun.
  const changed = typed.trim() !== '' && day !== summary.today_raw_day_index
  const start = startForDay(summary.today_date, day)

  const save = async (event: Event) => {
    event.preventDefault()
    if (!changed || busy) return
    setBusy(true)
    const saved = await model.setStartDate(start)
    setBusy(false)
    if (saved) onClose()
  }

  return (
    <Sheet title="Change start day" closeLabel="Cancel" onClose={onClose}>
      <form class="stack startday" onSubmit={(event) => void save(event)}>
        <h3 class="section-label">What day are you on?</h3>
        <label class="startday-row">
          <span>I’m on Day</span>
          <input
            class="field num"
            inputMode="numeric"
            autocomplete="off"
            maxLength={3}
            value={typed}
            onInput={(event) => setTyped(event.currentTarget.value.replace(/\D/g, ''))}
            onFocus={(event) => event.currentTarget.select()}
          />
          <span class="startday-of num">of {summary.length_days}</span>
        </label>
        <p class="sub" role="status">
          {changed
            ? `Puts Day 1 on ${formatDate(start, { month: 'short', day: 'numeric', year: 'numeric' })}.`
            : `Day 1 is ${formatDate(summary.start_date, { month: 'short', day: 'numeric', year: 'numeric' })}.`}
        </p>
        <p class="foot">
          Renumbers your days from the new start. Earlier starts open empty days you can catch up on in Settings.
        </p>
        <button type="submit" class="btn primary" disabled={!changed || busy}>
          Save
        </button>
      </form>
    </Sheet>
  )
}
