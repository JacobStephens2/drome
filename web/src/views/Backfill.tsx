// The catch-up grid, from ios/Drome/Views/BackfillView.swift: one week per
// page, seven day rows, a dot for each of the six daily tasks (one dot sets
// both workouts), and one cell per week for the weekly extra. Tap a row's
// leading check to fill a whole day. Pure input: it saves nothing itself.

import type { ComponentChildren } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { addDays, formatDate } from '../core/clock'
import type { BackfilledDay, DayDate, DayState } from '../core/types'
import * as model from '../model'
import {
  daysToSave,
  fillDay,
  isFull,
  JOB_EXTRA,
  loggedMarks,
  NOTHING,
  openCatchUp,
  TASKS,
  weeksOf,
  type CatchUp,
  type Marks,
  type PastDay,
  type Task,
} from '../setup'
import { Icon } from '../ui/Icon'
import { Sheet } from '../ui/Sheet'
import './Backfill.css'

const LABELS: Record<Task, string> = {
  water: 'Water goal',
  workouts: 'Both workouts',
  reading: 'Ten pages read',
  diet: 'Diet',
  noJunk: 'No junk or alcohol',
  photo: 'Progress photo',
}

// The iPhone's symbols for the column heads: drop, runner, book, fork and
// knife, a "no" sign, camera.
const SYMBOLS: Record<Task, string> = {
  water: 'M12 3c3.5 4.3 6 7.5 6 11a6 6 0 01-12 0c0-3.5 2.5-6.7 6-11',
  workouts: 'M15 5.2a1.6 1.6 0 100-3.200 1.600 1.600 0 000 3.200M6 10.500l3.500-3 4 .8-2.700 5 3.700 2.700-1 5.500M13.500 8.300l2 3 3.500.7M10.300 14.500L8.500 18 4 18.500',
  reading: 'M12 6c-2-1.500-4.500-2-8-2v14c3.500 0 6 .5 8 2 2-1.500 4.500-2 8-2V4c-3.500 0-6 .5-8 2zM12 6v14',
  diet: 'M7 3v18M4 3v5a3 3 0 006 0V3M17 21V3c-2.500 1.500-3.500 4.500-3.500 9.500H17',
  noJunk: 'M12 3a9 9 0 100 18 9 9 0 000-18M5.700 5.700l12.600 12.600',
  photo: 'M4 8h3.500L9 5.500h6L16.500 8H20v11H4zM12 10a3.200 3.200 0 100 6.400 3.200 3.200 0 000-6.400',
}

export interface BackfillProps {
  startDate: DayDate
  /** The last day to catch up, usually yesterday. */
  endDate: DayDate
  length?: number
  /** Gives each week one cell for it. */
  weeklyExtra?: { id: string; name: string } | null
  /** Days as the core has them, when the challenge is already running. */
  known?: Record<DayDate, DayState>
  /** Gets only the days that say something new. */
  onDone: (days: BackfilledDay[]) => void
  busy?: boolean
  /** The big button when nothing is marked. */
  emptyLabel?: string
  /** What the big button says while `busy`. */
  busyLabel?: string
  /** Under the big button. */
  children?: ComponentChildren
}

export function BackfillView(props: BackfillProps) {
  const extra = props.weeklyExtra ?? null
  const weeks = useMemo(
    () => weeksOf(props.startDate, props.endDate, props.length),
    [props.startDate, props.endDate, props.length],
  )
  const [state, setState] = useState<CatchUp>(() => openCatchUp(weeks, extra?.id ?? null, props.known))
  // Over a running challenge, open where something is missing.
  const [weekIndex, setWeekIndex] = useState(() =>
    props.known ? Math.max(0, weeks.findIndex((week) => week.some(({ date }) => !isFull(state.marks[date]!)))) : 0,
  )
  const pager = useRef<HTMLDivElement>(null)

  const go = (index: number) => {
    setWeekIndex(index)
    const box = pager.current!
    const calm = matchMedia('(prefers-reduced-motion: reduce)').matches
    box.scrollTo({ left: index * box.clientWidth, behavior: calm ? 'auto' : 'smooth' })
  }
  // A swipe moves the pages by itself; the week number follows.
  const settle = useRef(0)
  const onScroll = () => {
    clearTimeout(settle.current)
    settle.current = window.setTimeout(() => {
      const box = pager.current
      if (box?.clientWidth) setWeekIndex(Math.round(box.scrollLeft / box.clientWidth))
    }, 90)
  }
  // Holds the page while the width changes, which includes the sheet around it
  // appearing: until then the grid has no width to scroll.
  const shown = useRef(weekIndex)
  shown.current = weekIndex
  useEffect(() => {
    const box = pager.current
    if (!box) return
    const watch = new ResizeObserver(() => (box.scrollLeft = shown.current * box.clientWidth))
    watch.observe(box)
    return () => {
      watch.disconnect()
      clearTimeout(settle.current)
    }
  }, [])

  const logged = useMemo(() => {
    const marks: Record<DayDate, Marks> = {}
    for (const [date, day] of Object.entries(props.known ?? {})) marks[date] = loggedMarks(day)
    return marks
  }, [props.known])
  const lockedOn = (date: DayDate) => logged[date] ?? NOTHING

  const setDay = (date: DayDate, marks: Marks) =>
    setState((s) => ({ ...s, marks: { ...s.marks, [date]: marks } }))
  const toggleDay = (date: DayDate) =>
    setDay(date, isFull(state.marks[date]!) ? { ...lockedOn(date) } : fillDay())
  const toggle = (date: DayDate, task: Task) => {
    if (lockedOn(date)[task]) return
    setDay(date, { ...state.marks[date]!, [task]: !state.marks[date]![task] })
  }
  const toggleExtra = (index: number) =>
    setState((s) => {
      const extraWeeks = new Set(s.extraWeeks)
      if (!extraWeeks.delete(index)) extraWeeks.add(index)
      return { ...s, extraWeeks }
    })
  const extraIsLogged = (week: PastDay[]) =>
    !!extra && week.some(({ date }) => props.known?.[date]?.revocable.extra_ids.includes(extra.id))

  const allDays = weeks.flat()
  const complete = allDays.filter(({ date }) => isFull(state.marks[date]!)).length
  const fillAll = () =>
    setState((s) => ({
      ...s,
      marks: { ...s.marks, ...Object.fromEntries(allDays.map(({ date }) => [date, fillDay()])) },
    }))
  const days = daysToSave(state)
  const label =
    days.length === 0
      ? (props.emptyLabel ?? 'Skip catch-up')
      : days.length === 1
        ? 'Save 1 day'
        : `Save ${days.length} days`

  if (!weeks.length)
    return (
      <div class="backfill-empty">
        <h3>Nothing to catch up</h3>
        <p class="foot">There are no past days in range.</p>
        <button type="button" class="btn primary" onClick={() => props.onDone([])}>
          {props.emptyLabel ?? 'Skip catch-up'}
        </button>
        {props.children}
      </div>
    )

  return (
    <div class="backfill">
      <p class="sub">Tap what you did. The leading check fills a whole day.</p>
      <div class="backfill-weekbar">
        <button
          type="button"
          class="icon-btn"
          aria-label="Previous week"
          disabled={weekIndex === 0}
          onClick={() => go(weekIndex - 1)}
        >
          <Icon name="back" size={20} />
        </button>
        <strong class="num" aria-live="polite">
          Week {weekIndex + 1} of {weeks.length}
        </strong>
        <button
          type="button"
          class="icon-btn"
          aria-label="Next week"
          disabled={weekIndex >= weeks.length - 1}
          onClick={() => go(weekIndex + 1)}
        >
          <Icon name="chevron" size={20} />
        </button>
      </div>

      <div class="backfill-row backfill-heads" aria-hidden="true">
        <span />
        {TASKS.map((task) => (
          <span key={task} title={LABELS[task]}>
            <svg viewBox="0 0 24 24" width="17" height="17">
              <path d={SYMBOLS[task]} />
            </svg>
          </span>
        ))}
      </div>

      <div class="backfill-pager" ref={pager} onScroll={onScroll}>
        {weeks.map((week, index) => (
          <section
            key={week[0]!.date}
            class="backfill-week"
            aria-label={`Week ${index + 1}`}
            inert={index !== weekIndex}
          >
            {week.map(({ date, dayIndex }) => {
              const marks = state.marks[date]!
              const locked = lockedOn(date)
              const when = formatDate(date, { weekday: 'short', month: 'short', day: 'numeric' })
              const full = isFull(marks)
              return (
                <div class="backfill-row" key={date} role="group" aria-label={`Day ${dayIndex}, ${when}`}>
                  <button
                    type="button"
                    class={`backfill-day ${full ? 'on' : ''}`}
                    aria-pressed={full}
                    aria-label={`Day ${dayIndex}, ${when}, whole day`}
                    aria-disabled={isFull(locked)}
                    onClick={() => toggleDay(date)}
                  >
                    <Icon name={full ? 'checkCircle' : 'circle'} size={26} />
                    <span>
                      <b class="num">Day {dayIndex}</b>
                      <small>{when}</small>
                    </span>
                  </button>
                  {TASKS.map((task) => (
                    <button
                      key={task}
                      type="button"
                      class={`backfill-dot ${marks[task] ? 'on' : ''} ${locked[task] ? 'logged' : ''}`}
                      aria-pressed={marks[task]}
                      aria-disabled={locked[task]}
                      aria-label={`${LABELS[task]}, day ${dayIndex}${locked[task] ? ', already logged' : ''}`}
                      onClick={() => toggle(date, task)}
                    >
                      <i />
                      {task === 'workouts' && <i />}
                    </button>
                  ))}
                </div>
              )
            })}
            {extra && (
              <button
                type="button"
                class={`backfill-extra ${state.extraWeeks.has(index) ? 'on' : ''}`}
                aria-pressed={state.extraWeeks.has(index)}
                aria-disabled={extraIsLogged(week)}
                aria-label={`${extra.name}, week ${index + 1}`}
                onClick={() => !extraIsLogged(week) && toggleExtra(index)}
              >
                <Icon name="briefcase" size={19} />
                <span>
                  <b>{extra.name}</b>
                  <small>Once this week</small>
                </span>
                <span class={`backfill-dot ${state.extraWeeks.has(index) ? 'on' : ''}`}>
                  <i />
                </span>
              </button>
            )}
          </section>
        ))}
      </div>

      <div class="backfill-foot">
        <p class="foot num" role="status">
          {complete} of {allDays.length} days complete
        </p>
        <button type="button" class="btn backfill-all" onClick={fillAll}>
          Mark all complete through yesterday
        </button>
        <button
          type="button"
          class="btn primary num"
          aria-busy={props.busy}
          disabled={props.busy}
          onClick={() => props.onDone(days)}
        >
          {props.busy ? (props.busyLabel ?? 'Saving…') : label}
        </button>
        {props.children}
      </div>
    </div>
  )
}

/** The same grid over a running challenge, from Settings. */
export function BackfillSheet({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  // One look at the challenge as it was when the sheet opened: the grid must
  // not shift under the finger.
  const [open] = useState(() => {
    const summary = model.summary.value!
    const startDate = summary.start_date
    const endDate = addDays(summary.today_date, -1)
    const known: Record<DayDate, DayState> = {}
    for (const { date } of weeksOf(startDate, endDate, summary.length_days).flat())
      known[date] = model.dayState(date)
    const extra = model.extraDefs().find((e) => e.id === JOB_EXTRA.id && e.enabled) ?? null
    return { startDate, endDate, length: summary.length_days, known, extra }
  })
  const save = async (days: BackfilledDay[]) => {
    if (days.length) {
      setBusy(true)
      const saved = await model.backfill(days)
      setBusy(false)
      if (!saved) return
    }
    onClose()
  }
  return (
    <Sheet title="Catch up" closeLabel="Cancel" onClose={onClose}>
      <BackfillView
        startDate={open.startDate}
        endDate={open.endDate}
        length={open.length}
        weeklyExtra={open.extra}
        known={open.known}
        onDone={(days) => void save(days)}
        busy={busy}
        emptyLabel="Done"
      >
        <p class="foot backfill-note">Paler dots are already logged. Days you fill in here are marked as backfilled.</p>
      </BackfillView>
    </Sheet>
  )
}
