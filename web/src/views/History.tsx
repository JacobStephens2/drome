// Every day of the challenge, honestly: ios/Drome/Views/HistoryView.swift's
// list, under a grid that shows all of it at once. A day that isn't complete
// is a quiet dash, never a red mark. Any day up to today opens its editor.

import { useEffect, useRef, useState } from 'preact/hooks'
import { formatDate } from '../core/clock'
import type { DayBrief, DayDate } from '../core/types'
import * as model from '../model'
import { Icon } from '../ui/Icon'
import { DayEditSheet } from './DayEditSheet'
import './History.css'

export function HistoryView() {
  const [selected, setSelected] = useState<DayDate | null>(null)
  const days = model.dayBoard.value?.history ?? []
  const today = model.today.value?.date ?? ''
  const lived = days.filter((day) => day.date <= today)

  // Finishing a day from its editor: the moment takes over, as on Today.
  const completion = model.pendingCompletion.value
  useEffect(() => {
    if (completion) setSelected(null)
  }, [completion])

  const complete = lived.filter((day) => day.core_complete).length
  return (
    <div class="history">
      <h1 class="title">History</h1>
      {lived.length === 0 && (
        <div class="history-empty">
          <p>No days yet</p>
          <p class="foot">Your days will show up here as you live them.</p>
          {days[0] && <p class="foot">Day 1 is {formatDate(days[0].date)}.</p>}
        </div>
      )}
      {days.length > 0 && <Grid days={days} today={today} onOpen={setSelected} />}
      {lived.length > 0 && (
        <>
          <p class="foot num history-count">
            {complete} of {lived.length} days complete{model.isOver.value ? '' : ' so far'}. Tap a day to edit or share it.
          </p>
          <ul class="list-body history-list" aria-label="Days">
            {lived.map((day) => (
              <li key={day.date}>
                <Row day={day} today={today} onOpen={() => setSelected(day.date)} />
              </li>
            ))}
          </ul>
        </>
      )}
      {selected && <DayEditSheet date={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}

function Row({ day, today, onOpen }: { day: DayBrief; today: DayDate; onOpen: () => void }) {
  return (
    <button type="button" class="list-row history-row" onClick={onOpen}>
      <span class="grow">
        <span class="history-row-day num">
          Day {day.day_index}
          {day.date === today && <span class="history-today"> Today</span>}
        </span>
        <span class="foot">{formatDate(day.date, { weekday: 'short', month: 'short', day: 'numeric' })}</span>
      </span>
      {day.is_backfilled && <span class="history-tag">Backfilled</span>}
      {day.core_complete ? (
        <span class="history-complete">
          <Icon name="checkCircle" size={18} /> Complete
        </span>
      ) : (
        <span class="history-dash">
          <span aria-hidden="true">—</span>
          <span class="sr">Not complete</span>
        </span>
      )}
    </button>
  )
}

/** Seven to a row, so a row is a challenge week. One Tab stop: the arrow keys
 *  move between days, as in any calendar. */
function Grid({ days, today, onOpen }: { days: DayBrief[]; today: DayDate; onOpen: (date: DayDate) => void }) {
  const weeks: DayBrief[][] = []
  for (let i = 0; i < days.length; i += 7) weeks.push(days.slice(i, i + 7))
  const last = days.findLastIndex((day) => day.date <= today)
  const [picked, setPicked] = useState<number | null>(null)
  const focused = Math.min(picked ?? last, last)
  const table = useRef<HTMLTableElement>(null)

  const onKeyDown = (event: KeyboardEvent) => {
    const row = focused - (focused % 7)
    const to = {
      ArrowLeft: focused - 1,
      ArrowRight: focused + 1,
      ArrowUp: focused - 7,
      ArrowDown: focused + 7,
      Home: event.ctrlKey ? 0 : row,
      End: event.ctrlKey ? last : Math.min(row + 6, last),
    }[event.key]
    if (to === undefined) return
    event.preventDefault()
    if (to < 0 || to > last) return
    setPicked(to)
    table.current?.querySelector<HTMLElement>(`[data-day="${to}"]`)?.focus()
  }

  return (
    <>
      <table class="history-grid" role="grid" aria-label="All days" ref={table} onKeyDown={onKeyDown}>
        <thead>
          <tr>
            {weeks[0]!.map((day) => (
              <th key={day.date} scope="col" abbr={formatDate(day.date, { weekday: 'long' })}>
                {formatDate(day.date, { weekday: 'short' })}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weeks.map((week, w) => (
            <tr key={w}>
              {week.map((day, d) => {
                const index = w * 7 + d
                return (
                  <td key={day.date} role="gridcell">
                    {index <= last ? (
                      <button
                        type="button"
                        data-day={index}
                        tabIndex={index === focused ? 0 : -1}
                        class={`history-cell num ${cellClass(day, today)}`}
                        aria-label={spoken(day, today)}
                        onFocus={() => setPicked(index)}
                        onClick={() => onOpen(day.date)}
                      >
                        <Face day={day} />
                      </button>
                    ) : (
                      <span class="history-cell ahead num">
                        <span class="sr">{spoken(day, today)}</span>
                        <Face day={day} />
                      </span>
                    )}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <Legend started={last >= 0} />
    </>
  )
}

const cellClass = (day: DayBrief, today: DayDate) =>
  [day.core_complete && 'complete', day.is_backfilled && 'backfilled', day.date === today && 'today']
    .filter(Boolean)
    .join(' ')

function spoken(day: DayBrief, today: DayDate): string {
  const state = day.date > today ? 'ahead' : day.core_complete ? 'complete' : 'not complete'
  return [`Day ${day.day_index}`, day.date === today && 'today', formatDate(day.date), state, day.is_backfilled && 'backfilled']
    .filter(Boolean)
    .join(', ')
}

const Face = ({ day }: { day: DayBrief }) => (
  <span class="history-face" aria-hidden="true">
    {day.day_index}
    {day.core_complete && <Icon name="check" size={12} />}
  </span>
)

function Legend({ started }: { started: boolean }) {
  const items = started
    ? [['complete', 'Complete'], ['', 'Not complete'], ['backfilled', 'Backfilled'], ['today', 'Today'], ['ahead', 'Ahead']]
    : [['ahead', 'Ahead']]
  return (
    <ul class="history-legend" aria-label="Key">
      {items.map(([look, name]) => (
        <li key={name}>
          <span class={`history-cell ${look}`} aria-hidden="true">
            <span class="history-face">{look === 'complete' && <Icon name="check" size={10} />}</span>
          </span>
          {name}
        </li>
      ))}
    </ul>
  )
}
