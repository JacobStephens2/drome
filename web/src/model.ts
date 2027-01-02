// App state and intents: the web twin of ios/Drome/AppModel.swift. Views read
// the signals and call the intents; they never touch the core or the clock.
// Every intent resolves only after the log is safely stored, and a failed one
// shows "That didn't save". It never looks like a successful tap.

import { batch, computed, signal } from '@preact/signals'
import { CoreError } from './core/bridge'
import { addDays, now } from './core/clock'
import { askToKeepData, SaveError, type Store, type WriteOptions } from './core/store'
import { alertNotice } from './net/notice'
import {
  MAX_WATER_PER_LOG_ML,
  type BackfilledDay,
  type ChugCheck,
  type ContainerPreset,
  type DayBoardSnapshot,
  type DayBrief,
  type DayDate,
  type DayState,
  type ExtraDef,
  type LogResult,
  type NewChallenge,
  type RevocableTask,
  type ShareCardData,
  type WaterLogEntry,
} from './core/types'
import type { Calls } from './core/bridge'

export interface CompletionMoment {
  dayIndex: number
  currentRun: number
}

export interface WeeklyMoment {
  weekIndex: number
  extraName: string
}

let store: Store

/** The open store, for modules that save in one transaction with a log
 *  (photos, sync, session). Views use the intents below. */
export const openStore = (): Store => store

// MARK: state

const board = signal<DayBoardSnapshot | null>(null)
export const dayBoard = computed(() => board.value)
export const challenge = computed(() => board.value?.challenge ?? null)
export const today = computed(() => board.value?.today ?? null)
export const summary = computed(() => board.value?.summary ?? null)
export const water = computed(() => board.value?.today.water ?? null)
export const presets = computed(() => board.value?.presets ?? [])
export const yesterday = computed(() => board.value?.previous_day ?? null)
/** Undo date per weekly extra, only when there is a log to undo. */
export const extraUndoDates = computed(() => board.value?.extra_undo_dates ?? {})
/** 1-based 7-day block of today. */
export const weekIndex = computed(() =>
  today.value ? Math.floor((today.value.day.day_index - 1) / 7) + 1 : 1,
)
/** Before Day 1 (a group or a season that starts later). */
export const startsInDays = computed(() => {
  const raw = summary.value?.today_raw_day_index ?? 1
  return raw < 1 ? 1 - raw : 0
})
/** After the last day. */
export const isOver = computed(() => {
  const s = summary.value
  return s ? s.today_raw_day_index > s.length_days : false
})

/** Goes up on every change, for views that read more than the board. */
export const revision = signal(0)

export const pendingCompletion = signal<CompletionMoment | null>(null)
/** Always junior: shown only while no completion moment is pending. */
export const pendingWeekly = signal<WeeklyMoment | null>(null)
/** Set when a pour would break the anti-chug guard; needs an explicit yes. */
export const pendingChug = signal<ChugCheck | null>(null)
export const lastError = signal<string | null>(null)
export const lastWaterEventUuid = signal<string | null>(null)
/** True while someone who finished is setting up another challenge. */
export const startingNext = signal(false)
/** False until the first log is stored in a browser that can store. */
export const storageWorks = signal(true)

let pendingWaterMl = 0
let lastPour: Promise<void> = Promise.resolve()
const changeListeners = new Set<() => void>()

/** Sync hooks in here: called after every local change. */
export function onLocalChange(listener: () => void): void {
  changeListeners.add(listener)
}

export function attachStore(opened: Store): void {
  store = opened
  storageWorks.value = opened.durable
  opened.onOutsideChange(refresh)
  if (opened.lostTap)
    alertNotice.value = {
      title: 'Your last tap wasn’t saved',
      message: 'This browser restarted its storage just then. Everything before that is safe. Please log it again.',
    }
  refresh()
}

export function refresh(): void {
  try {
    const next = store.read.day_board_snapshot({ now: now(), include_history: true })
    batch(() => {
      board.value = next
      if (!next) lastWaterEventUuid.value = null
      revision.value++
    })
  } catch (error) {
    report(error)
  }
}

export function report(error: unknown): void {
  console.error(error)
  if (error instanceof SaveError && error.unsure) {
    alertNotice.value = { title: 'Check before you log it again', message: error.message }
    return
  }
  lastError.value =
    error instanceof SaveError || error instanceof CoreError ? error.message : String(error)
}

// MARK: plumbing

/** Saves, refreshes, tells sync. Null when it failed (already reported). */
export async function save<R>(
  change: (call: Calls) => R,
  options?: WriteOptions,
): Promise<{ value: R } | null> {
  try {
    const value = await store.write(change, { ...options, tap: true })
    refresh()
    void askToKeepData()
    changeListeners.forEach((listener) => listener())
    return { value }
  } catch (error) {
    report(error)
    return null
  }
}

/** Saves one log and raises the moments it earned. */
export async function saveLog(
  change: (call: Calls) => LogResult,
  options?: WriteOptions,
): Promise<LogResult | null> {
  const saved = await save(change, options)
  if (!saved) return null
  const result = saved.value
  if (result.day_became_complete) {
    pendingCompletion.value = {
      dayIndex: result.day_state.day_index,
      currentRun: summary.value?.current_run ?? 1,
    }
  }
  return result
}

const on = (effective_date?: DayDate | null) => ({
  now: now(),
  effective_date: effective_date ?? null,
})

// MARK: water

/** Logs a pour, or raises `pendingChug` and logs nothing yet. */
export async function logWater(ml: number, date?: DayDate | null): Promise<void> {
  if (ml <= 0) return
  if (date) {
    // Bookkeeping for a past day: no guard, split into allowed sizes.
    const at = on(date)
    const sizes: number[] = []
    for (let left = ml; left > 0; left -= MAX_WATER_PER_LOG_ML)
      sizes.push(Math.min(left, MAX_WATER_PER_LOG_ML))
    await saveLog((call) => {
      const results = sizes.map((size) => call.log_water({ ...at, ml: size }))
      return {
        ...results[results.length - 1]!,
        day_became_complete: results.some((r) => r.day_became_complete),
      }
    })
    return
  }
  // One after another: two quick taps must not both pass the anti-chug guard
  // because the first was still being saved.
  lastPour = lastPour.then(() => guardedPour(ml))
  return lastPour
}

async function guardedPour(ml: number): Promise<void> {
  if (pendingChug.value) return // Already asking about the tap before this one.
  let check: ChugCheck
  try {
    check = store.read.check_chug({ now: now(), add_ml: ml })
  } catch (error) {
    return report(error)
  }
  if (check.warn) {
    pendingWaterMl = ml
    pendingChug.value = check
    return
  }
  await pour(ml)
}

async function pour(ml: number): Promise<void> {
  const at = on()
  const result = await saveLog((call) => call.log_water({ ...at, ml }))
  if (result) lastWaterEventUuid.value = result.event_uuid
}

export async function confirmPendingWater(): Promise<void> {
  const ml = pendingWaterMl
  cancelPendingWater()
  if (ml > 0) await pour(ml)
}

export function cancelPendingWater(): void {
  pendingWaterMl = 0
  pendingChug.value = null
}

/** A negative correction of today's total. */
export async function logWaterAdjustment(ml: number): Promise<void> {
  if (ml >= 0) return
  const at = on()
  const result = await saveLog((call) => call.log_water_adjustment({ ...at, ml }))
  if (result) lastWaterEventUuid.value = result.event_uuid
}

export async function undoLastWater(): Promise<void> {
  if (lastWaterEventUuid.value) await revoke(lastWaterEventUuid.value)
}

// MARK: the other tasks (`date` left out = today)

export function logWorkout(
  a: { durationMin: number; outdoor: boolean; note?: string | null },
  date?: DayDate | null,
): Promise<LogResult | null> {
  const args = {
    ...on(date),
    duration_min: a.durationMin,
    outdoor: a.outdoor,
    note: a.note || null,
  }
  return saveLog((call) => call.log_workout(args))
}

export function logReading(
  pages: number,
  date?: DayDate | null,
  bookTitle?: string,
): Promise<LogResult | null> {
  const args = {
    ...on(date),
    pages,
    book_title: bookTitle ?? challenge.value?.current_book ?? '',
  }
  return saveLog((call) => call.log_reading(args))
}

export function logDietOk(date?: DayDate | null): Promise<LogResult | null> {
  const args = on(date)
  return saveLog((call) => call.log_diet_ok(args))
}

export function logNoJunkOk(date?: DayDate | null): Promise<LogResult | null> {
  const args = on(date)
  return saveLog((call) => call.log_no_junk_ok(args))
}

/** "Mark photo taken" without attaching one. See photos.ts for pictures. */
export function logPhotoDone(date?: DayDate | null): Promise<LogResult | null> {
  const args = on(date)
  return saveLog((call) => call.log_photo_done(args))
}

export async function logExtraDone(id: string, date?: DayDate | null): Promise<void> {
  const args = { ...on(date), extra_id: id }
  const result = await saveLog((call) => call.log_extra_done(args))
  if (result?.week_extra_became_complete) {
    const name = extraDefs().find((extra) => extra.id === id)?.name ?? id
    pendingWeekly.value = { weekIndex: weekIndex.value, extraName: name }
  }
}

// MARK: day lifecycle and undo

export async function closeDay(): Promise<void> {
  const date = today.value?.date
  if (!date) return
  const at = now()
  await save((call) => call.close_day({ now: at, date }))
}

export async function revoke(eventUuid: string): Promise<void> {
  const at = now()
  const done = await save((call) => call.revoke_event({ now: at, event_uuid: eventUuid }))
  if (done && lastWaterEventUuid.value === eventUuid) lastWaterEventUuid.value = null
}

/** Un-completes a task on a day, and deletes the pictures that belonged to it. */
export async function revokeTask(task: RevocableTask, date?: DayDate | null): Promise<void> {
  const target = date ?? today.value?.date
  if (!target) return
  const at = now()
  let refs: string[] = []
  await saveLog(
    (call) => {
      const result = call.revoke_task({ now: at, date: target, task })
      refs = result.revoked_photo_refs
      return result
    },
    { photos: () => ({ remove: refs }) },
  )
}

export async function backfill(days: BackfilledDay[]): Promise<boolean> {
  const at = now()
  return (await save((call) => call.backfill_days({ now: at, days }))) !== null
}

// MARK: challenge and settings

/** Starts a challenge, with everything set up on the way in, in one save. */
export async function startChallenge(
  config: Omit<NewChallenge, 'created_at'>,
  extras: {
    presets?: ContainerPreset[]
    days?: BackfilledDay[]
    jobExtra?: boolean
    /** Leaves a challenge that another tab started in the meantime alone. */
    onlyIfNone?: boolean
  } = {},
): Promise<boolean> {
  const at = now()
  const done = await save((call) => {
    if (extras.onlyIfNone && call.active_challenge()) return
    call.create_challenge({ challenge: { ...config, created_at: at } })
    if (extras.presets?.length) call.update_presets({ now: at, presets: extras.presets })
    if (extras.jobExtra) call.set_extra_enabled({ now: at, id: 'job_application', enabled: true })
    if (extras.days?.length) call.backfill_days({ now: at, days: extras.days })
  })
  return done !== null
}

const setting = async (change: (call: Calls) => unknown): Promise<boolean> =>
  (await save(change)) !== null

export const setPresets = (list: ContainerPreset[]) => {
  const at = now()
  return setting((call) => call.update_presets({ now: at, presets: list }))
}
export const setExtraEnabled = (id: string, enabled: boolean) => {
  const at = now()
  return setting((call) => call.set_extra_enabled({ now: at, id, enabled }))
}
export const setCurrentBook = (title: string) => {
  const at = now()
  return setting((call) => call.set_current_book({ now: at, title }))
}
export const setWaterGoal = (ml: number) => {
  const at = now()
  return setting((call) => call.set_water_goal({ now: at, ml }))
}
export const setDayCutoff = (minutes: number) => {
  const at = now()
  return setting((call) => call.set_day_cutoff({ now: at, minutes }))
}
export const setDietDescription = (desc: string) => {
  const at = now()
  return setting((call) => call.set_diet_description({ now: at, desc }))
}
export const setWakingWindow = (start_minutes: number, end_minutes: number) => {
  const at = now()
  return setting((call) => call.set_waking_window({ now: at, start_minutes, end_minutes }))
}
export const setStartDate = (start_date: DayDate) => {
  const at = now()
  return setting((call) => call.set_start_date({ now: at, start_date }))
}

/** Restores a backup into an empty store. Throws the reason to the caller. */
export async function importBackup(snapshot: string): Promise<void> {
  await store.write((call) => call.import_json({ snapshot }))
  refresh()
  changeListeners.forEach((listener) => listener())
}

/** "Start over": wipes days, settings and pictures in one transaction. */
export async function resetEverything(kv: Record<string, unknown> = {}): Promise<boolean> {
  const done = await save((call) => call.reset_all_data(), {
    photos: { removeAll: true },
    kv: { lastBackupAt: undefined, hasDragPoured: undefined, season: undefined, ...kv },
  })
  if (!done) return false
  batch(() => {
    pendingCompletion.value = null
    pendingWeekly.value = null
    cancelPendingWater()
    lastWaterEventUuid.value = null
  })
  return true
}

// MARK: focused reads (call inside a component that reads `revision.value`)

export const dayState = (date: DayDate): DayState => store.read.day_state({ now: now(), date })
export const waterLog = (date: DayDate): WaterLogEntry[] => store.read.water_log({ now: now(), date })
export const extraDefs = (): ExtraDef[] => store.read.extra_defs()
export const shareCard = (date: DayDate): ShareCardData => store.read.share_card({ now: now(), date })
export const calendar = (from: DayDate, to: DayDate): DayBrief[] =>
  store.read.calendar({ now: now(), from_date: from, to_date: to })
export const exportJson = (): string => store.read.export_json({ now: now() })
export const exportCsv = (): string => store.read.export_csv({ now: now() })
export const yesterdayDate = (): DayDate | null =>
  today.value ? addDays(today.value.date, -1) : null
