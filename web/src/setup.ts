// The rules of the setup and settings forms: what was typed, what it means and
// what the buttons say. No interface, no core, no clock, so tests run it bare.

import { addDays, daysBetween } from './core/clock'
import {
  ML_PER_GALLON,
  flOz,
  mlFromFlOz,
  type BackfilledDay,
  type Challenge,
  type ContainerPreset,
  type DayBrief,
  type DayDate,
  type DayState,
  type NewChallenge,
} from './core/types'

export const LENGTH_DAYS = 75
export const JOB_EXTRA = { id: 'job_application', name: 'Apply to a job' }
/** The core takes a goal up to 50 L and one pour up to 10 L. */
export const MAX_GOAL_OZ = 1690
export const MAX_CONTAINER_OZ = 338

// MARK: the setup form

export interface PresetRow {
  key: number
  name: string
  oz: string
}

export interface Draft {
  startMode: 'today' | 'underway'
  /** As typed, so a half-typed number is not corrected under the finger. */
  underwayDay: string
  diet: string
  goalOz: string
  presets: PresetRow[]
  jobExtra: boolean
  book: string
  dayCutoffMinutes: number
  wakingStartMinutes: number
  wakingEndMinutes: number
}

let rowKey = 0
export const presetRow = (name = '', oz = ''): PresetRow => ({ key: ++rowKey, name, oz })

/** The iPhone's defaults (NewChallenge in ios/DromeShared/Models.swift). */
export const freshDraft = (): Draft => ({
  startMode: 'today',
  underwayDay: '2',
  diet: '',
  goalOz: '128',
  presets: [presetRow('32 oz bottle', '32')],
  jobExtra: false,
  book: '',
  dayCutoffMinutes: 240,
  wakingStartMinutes: 420,
  wakingEndMinutes: 1320,
})

/** A new 75 that keeps how the last one was set up. */
export const draftFrom = (
  challenge: Challenge,
  goalMl: number,
  presets: ContainerPreset[],
  jobExtra: boolean,
): Draft => ({
  ...freshDraft(),
  diet: challenge.diet_description ?? '',
  goalOz: ozText(goalMl),
  presets: presets.map((preset) => presetRow(preset.name, ozText(preset.ml))),
  jobExtra,
  book: challenge.current_book ?? '',
  dayCutoffMinutes: challenge.day_cutoff_minutes,
  wakingStartMinutes: challenge.waking_start_minutes,
  wakingEndMinutes: challenge.waking_end_minutes,
})

/** "24" or "16.9". People type and read US fluid ounces. */
export function ozText(ml: number): string {
  return String(Math.round(flOz(ml) * 10) / 10)
}

/** A typed amount, or null when it is not one. Takes a decimal comma. */
export function parseOz(text: string): number | null {
  const tidy = text.trim().replace(',', '.')
  return /^\d*\.?\d+$|^\d+\.$/.test(tidy) ? Number(tidy) : null
}

const goalMl = (oz: number) => (oz === 128 ? ML_PER_GALLON : mlFromFlOz(oz))

/** A typed daily goal in ml, or what is wrong with it. */
export function readGoal(text: string): { ml: number } | { problem: string } {
  const oz = parseOz(text)
  if (oz === null || oz <= 0) return { problem: 'Water goal needs to be more than zero ounces.' }
  if (oz > MAX_GOAL_OZ) return { problem: `Water goal can be at most ${MAX_GOAL_OZ} ounces.` }
  return { ml: Math.max(1, goalMl(oz)) }
}

/** The entered "I'm on Day N", kept inside 1...length. */
export function clampDay(text: string, length = LENGTH_DAYS): number {
  const n = Number.parseInt(text, 10)
  return Math.min(Math.max(Number.isFinite(n) ? n : 1, 1), length)
}

export const startForDay = (today: DayDate, day: number): DayDate => addDays(today, 1 - day)
export const dayForStart = (today: DayDate, start: DayDate, length = LENGTH_DAYS): number =>
  Math.min(Math.max(daysBetween(start, today) + 1, 1), length)

/** How many past days there are to catch up. */
export const daysToCatchUp = (draft: Draft): number =>
  draft.startMode === 'underway' ? clampDay(draft.underwayDay) - 1 : 0

export function continueLabel(draft: Draft): string {
  const count = daysToCatchUp(draft)
  if (count === 0) return 'Start Day 1'
  return count === 1 ? 'Continue — catch up 1 day' : `Continue — catch up ${count} days`
}

/** Rows with a name and an amount. Unfinished rows are left out, as on the iPhone. */
export function presetsFrom(rows: PresetRow[], newId: () => string): ContainerPreset[] {
  return rows.flatMap((row) => {
    const name = row.name.trim()
    const oz = parseOz(row.oz)
    return name && oz && oz <= MAX_CONTAINER_OZ ? [{ name, ml: Math.max(1, mlFromFlOz(oz)) }] : []
  }).map((preset, index) => ({ id: newId(), sort_order: index, ...preset }))
}

/** Says what is wrong before anything is saved, or gives the challenge. */
export function challengeFrom(
  draft: Draft,
  today: DayDate,
): { config: Omit<NewChallenge, 'created_at'> } | { problem: string } {
  const goal = readGoal(draft.goalOz)
  if ('problem' in goal) return goal
  if (draft.presets.some((row) => row.name.trim() && (parseOz(row.oz) ?? 0) > MAX_CONTAINER_OZ))
    return { problem: `A container can hold at most ${MAX_CONTAINER_OZ} ounces.` }
  if (draft.diet.trim().length > 500)
    return { problem: 'Your diet rule can be at most 500 characters.' }
  return {
    config: {
      ruleset: 'flexible',
      start_date: startForDay(today, daysToCatchUp(draft) + 1),
      length_days: LENGTH_DAYS,
      day_cutoff_minutes: draft.dayCutoffMinutes,
      waking_start_minutes: draft.wakingStartMinutes,
      waking_end_minutes: draft.wakingEndMinutes,
      initial_water_goal_ml: goal.ml,
      diet_description: draft.diet.trim() || null,
      current_book: draft.book.trim() || null,
    },
  }
}

/** An invite code, from the code itself or a pasted link. */
export function inviteCode(text: string): string | null {
  const last = text.trim().split(/[#/=]/).pop() ?? ''
  const code = last.toUpperCase().replace(/[\s-]/g, '')
  return /^[A-Z0-9]{6,12}$/.test(code) ? code : null
}

// MARK: catching up past days

export type Task = 'water' | 'workouts' | 'reading' | 'diet' | 'noJunk' | 'photo'
export const TASKS: Task[] = ['water', 'workouts', 'reading', 'diet', 'noJunk', 'photo']
export type Marks = Record<Task, boolean>

export interface PastDay {
  date: DayDate
  dayIndex: number
}

const all = (on: boolean): Marks =>
  ({ water: on, workouts: on, reading: on, diet: on, noJunk: on, photo: on })
export const NOTHING = all(false)

/** Past days in blocks of seven, Day 1 first. */
export function weeksOf(startDate: DayDate, endDate: DayDate, length = LENGTH_DAYS): PastDay[][] {
  const weeks: PastDay[][] = []
  const count = Math.min(daysBetween(startDate, endDate) + 1, length)
  for (let index = 1; index <= count; index++) {
    if ((index - 1) % 7 === 0) weeks.push([])
    weeks[weeks.length - 1]!.push({ date: addDays(startDate, index - 1), dayIndex: index })
  }
  return weeks
}

/** What the core already has for a day, in the grid's columns. */
export const marksOf = (day: DayState): Marks => ({
  water: day.water_done,
  workouts: day.outdoor_workout_done && day.second_workout_done,
  reading: day.reading_done,
  diet: day.diet_done,
  noJunk: day.no_junk_done,
  photo: day.photo_done,
})

/** Marks that came from real logs. The grid shows them but cannot take them
 *  away: that is done where they were logged. */
export function loggedMarks(day: DayState): Marks {
  if (!day.is_backfilled) return marksOf(day)
  return {
    ...NOTHING,
    diet: day.revocable.diet,
    noJunk: day.revocable.no_junk,
    photo: day.revocable.photo,
  }
}

export const fillDay = (): Marks => all(true)
export const isFull = (marks: Marks): boolean => TASKS.every((task) => marks[task])
const same = (a: Marks, b: Marks) => TASKS.every((task) => a[task] === b[task])

export interface CatchUp {
  weeks: PastDay[][]
  marks: Record<DayDate, Marks>
  /** Weeks (0-based) whose weekly extra is done. */
  extraWeeks: ReadonlySet<number>
  extraId: string | null
  /** The core's days, when the challenge is already running. */
  known: Record<DayDate, DayState>
}

/** The first look at the grid. */
export function openCatchUp(
  weeks: PastDay[][],
  extraId: string | null,
  known: Record<DayDate, DayState> = {},
): CatchUp {
  const marks: Record<DayDate, Marks> = {}
  const extraWeeks = new Set<number>()
  weeks.forEach((week, index) => {
    for (const { date } of week) {
      const day = known[date]
      marks[date] = day ? marksOf(day) : NOTHING
      if (extraId && day?.extras_done.includes(extraId)) extraWeeks.add(index)
    }
  })
  return { weeks, marks, extraWeeks, extraId, known }
}

/** The days to save: only the ones that say something new. Untouched days stay
 *  plain, honest misses. A backfill replaces the day's earlier one in the core,
 *  so a changed day carries its earlier marks along, but never repeats what
 *  real logs already say. */
export function daysToSave(state: CatchUp): BackfilledDay[] {
  const { weeks, marks, extraWeeks, extraId, known } = state
  const before = openCatchUp(weeks, extraId, known)
  const result: BackfilledDay[] = []
  weeks.forEach((week, index) => {
    const wanted = extraWeeks.has(index)
    const had = before.extraWeeks.has(index)
    const changed = (date: DayDate) => !same(marks[date]!, before.marks[date]!)
    // A weekly extra belongs to the week. It goes on a day that is marked as
    // caught up anyway, if there is one, else on the week's first day.
    const extraDay =
      extraId && wanted && !had
        ? (week.find(({ date }) => changed(date) || known[date]?.is_backfilled) ?? week[0])?.date
        : null
    for (const { date } of week) {
      const day = known[date]
      const mark = marks[date]!
      const earlierExtras = day?.is_backfilled
        ? day.extras_done.filter((id) => !day.revocable.extra_ids.includes(id))
        : []
      const extra_ids = earlierExtras.filter((id) => id !== extraId || wanted)
      if (date === extraDay && extraId) extra_ids.push(extraId)
      if (!changed(date) && extra_ids.length === earlierExtras.length) continue

      const logged = day ? loggedMarks(day) : NOTHING
      const flag = (task: Task) => mark[task] && !logged[task]
      const slot = (done: boolean | undefined) => {
        if (mark.workouts) return !(day && done && !day.is_backfilled)
        // Half of the pair caught up earlier stays, unless the pair was undone.
        return Boolean(day?.is_backfilled && done && !before.marks[date]!.workouts)
      }
      result.push({
        date,
        water: flag('water'),
        outdoor_workout: slot(day?.outdoor_workout_done),
        second_workout: slot(day?.second_workout_done),
        reading: flag('reading'),
        diet: flag('diet'),
        // Days from before this task existed count it from the diet check. A
        // backfill switches that off, so it is said outright.
        no_junk: mark.noJunk && !day?.revocable.no_junk,
        photo: flag('photo'),
        extra_ids,
      })
    }
  })
  return result
}

/** Days in the range that are not finished, for the row in Settings. */
export const openPastDays = (history: DayBrief[] | null, today: DayDate): number =>
  (history ?? []).filter((day) => day.in_range && day.date < today && !day.core_complete).length

// MARK: settings

/** The usual choices, plus whatever the challenge is set to now. */
export function pickerOptions(from: number, through: number, current: number): number[] {
  const values = new Set<number>([current])
  for (let minutes = from; minutes <= through; minutes += 60) values.add(minutes)
  return [...values].sort((a, b) => a - b)
}

/** "4:00 AM", in the reader's own style. */
export function timeLabel(minutes: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(new Date(minutes * 60_000))
}

// MARK: backups

const DAY = 86_400

export const backupStale = (last: number | null, nowSecs: number): boolean =>
  !last || nowSecs - last > 7 * DAY

export function backupDetail(last: number | null, nowSecs: number): string {
  if (!last) return 'Your history lives only in this browser.'
  const days = Math.floor((nowSecs - last) / DAY)
  if (backupStale(last, nowSecs)) return `${days} days ago — back up now.`
  return days <= 0 ? 'Today.' : days === 1 ? 'Yesterday.' : `${days} days ago.`
}

/** "3 days ago", "yesterday", "5 minutes ago". */
export function relativeTime(then: number, nowSecs: number): string {
  const seconds = Math.max(0, nowSecs - then)
  const format = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return format.format(-Math.floor(seconds / 60), 'minute')
  if (seconds < DAY) return format.format(-Math.floor(seconds / 3600), 'hour')
  return format.format(-Math.floor(seconds / DAY), 'day')
}

/** The warning in "Last check", never false. Null after a backup made here. */
export function backupWarning(last: number | null, nowSecs: number, justSaved: boolean): string | null {
  if (justSaved) return null
  if (!last) return 'You haven’t exported a backup.'
  return `Your last backup was ${relativeTime(last, nowSecs)} — anything logged since then isn’t saved.`
}

export const daysPhrase = (n: number | null): string =>
  n === null ? 'your logged history' : n === 1 ? 'the 1 day of logged history' : `all ${n} days of logged history`

/** Pictures the backup's days point at (they are not in the file itself). */
export function photoRefsIn(snapshot: string): string[] {
  const { events } = JSON.parse(snapshot) as {
    events: { kind: string; payload?: { photo_ref?: string | null } }[]
  }
  return events.flatMap((e) => (e.kind === 'photo_done' && e.payload?.photo_ref ? [e.payload.photo_ref] : []))
}
