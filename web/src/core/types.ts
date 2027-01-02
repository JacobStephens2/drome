// The core's records as they cross the bridge (core/src/api.rs, sync.rs,
// water.rs). Field names are the core's own.

import type { LocalInstant } from './clock'
export type { LocalInstant }

/** "YYYY-MM-DD" */
export type DayDate = string

export interface Challenge {
  id: string
  created_at: LocalInstant
  ruleset: 'flexible' | 'purist'
  start_date: DayDate
  length_days: number
  day_cutoff_minutes: number
  waking_start_minutes: number
  waking_end_minutes: number
  initial_water_goal_ml: number
  diet_description: string | null
  current_book: string | null
  active: boolean
}

export type NewChallenge = Omit<Challenge, 'id' | 'active'>

export interface ContainerPreset {
  id: string
  name: string
  ml: number
  sort_order: number
}

export interface ExtraDef {
  id: string
  name: string
  cadence: 'daily' | 'weekly'
  enabled: boolean
}

export interface BackfilledDay {
  date: DayDate
  water: boolean
  outdoor_workout: boolean
  second_workout: boolean
  reading: boolean
  diet: boolean
  no_junk: boolean
  photo: boolean
  extra_ids: string[]
}

export type RevocableTask = 'Diet' | 'NoJunk' | 'Photo' | 'Reading' | { Extra: { id: string } }

export interface WorkoutEntry {
  event_uuid: string
  duration_min: number
  outdoor: boolean
  note: string | null
  started_at: LocalInstant | null
}

export interface DayState {
  date: DayDate
  /** Raw 1-based day number; may fall outside [1, length_days]. */
  day_index: number
  in_range: boolean
  is_backfilled: boolean
  is_closed: boolean
  water_ml: number
  water_goal_ml: number
  water_done: boolean
  workouts: WorkoutEntry[]
  outdoor_workout_done: boolean
  second_workout_done: boolean
  reading_pages: number
  reading_done: boolean
  diet_done: boolean
  no_junk_done: boolean
  photo_done: boolean
  extras_done: string[]
  revocable: {
    diet: boolean
    no_junk: boolean
    photo: boolean
    reading: boolean
    extra_ids: string[]
  }
  core_complete: boolean
}

export interface WaterState {
  total_ml: number
  goal_ml: number
  remaining_ml: number
  pace_target_ml: number
  on_pace: boolean
  final_ounce: boolean
  discourage_catch_up: boolean
}

export interface ChugCheck {
  warn: boolean
  trailing_60min_ml: number
  add_ml: number
  threshold_ml: number
}

export interface WeekExtraState {
  extra_id: string
  name: string
  cadence: 'daily' | 'weekly'
  week_index: number
  done: boolean
  done_on_date: DayDate | null
}

export interface TodayState {
  date: DayDate
  /** Clamped to [1, length_days]; `out_of_range` carries the truth. */
  day_index: number
  out_of_range: boolean
  day: DayState
  water: WaterState
  week_extras: WeekExtraState[]
}

export interface ChallengeSummary {
  days_complete_count: number
  current_run: number
  today_day_index: number
  today_out_of_range: boolean
  /** Unclamped: below 1 before the start, above length_days after the end. */
  today_raw_day_index: number
  today_date: DayDate
  total_workouts: number
  total_outdoor_workouts: number
  total_pages: number
  total_water_ml: number
  start_date: DayDate
  length_days: number
}

export interface DayBrief {
  date: DayDate
  day_index: number
  in_range: boolean
  core_complete: boolean
  is_backfilled: boolean
  is_closed: boolean
}

export interface DayBoardSnapshot {
  challenge: Challenge
  today: TodayState
  summary: ChallengeSummary
  presets: ContainerPreset[]
  previous_day: DayState | null
  extra_undo_dates: Record<string, DayDate>
  history: DayBrief[] | null
}

export interface ShareCardData {
  date: DayDate
  day_index: number
  out_of_range: boolean
  ruleset_label: string
  core_complete: boolean
  is_backfilled: boolean
  current_run: number
  water_ml: number
  water_goal_ml: number
  water_done: boolean
  outdoor_workout_done: boolean
  second_workout_done: boolean
  reading_pages: number
  reading_done: boolean
  diet_done: boolean
  no_junk_done: boolean
  photo_done: boolean
  workouts: { duration_min: number; outdoor: boolean }[]
}

export interface WaterLogEntry {
  event_uuid: string
  /** Positive for pours, negative for corrections. */
  ml: number
  logged_at: LocalInstant
  retro: boolean
}

export interface LogResult {
  event_uuid: string
  day_state: DayState
  day_became_complete: boolean
  week_extra_became_complete: boolean
  chug_warning: ChugCheck | null
  revoked_photo_refs: string[]
}

export interface WireEvent {
  uuid: string
  challenge_id: string
  logged_at_epoch: number
  tz_offset_secs: number
  effective_date: DayDate | null
  kind: string
  payload_json: string
  schema_version: number
}

export interface SyncContext {
  context: string
  reset_epoch: number
}

export interface PreparedSync {
  local_context: SyncContext
  device_id: string
  events: WireEvent[]
  last_server_seq: number
  config_json: string
}

export interface SyncResponseChanges {
  acked_uuids: string[]
  config_json: string
  winner_challenge_id: string | null
  events: WireEvent[]
  new_last_server_seq: number
}

export interface PullResult {
  outcome: 'Applied' | 'StaleReset'
  inserted: number
}

/** Millilitres are canonical; people see US fluid ounces, as on the iPhone. */
export const ML_PER_FL_OZ = 29.5735
export const ML_PER_GALLON = 3785
export const MAX_WATER_PER_LOG_ML = 10_000
/** The largest single ounce entry the interface converts (about 50 L). */
export const MAX_FL_OZ = 1700

export const flOz = (ml: number): number => ml / ML_PER_FL_OZ
export const mlFromFlOz = (oz: number): number =>
  Number.isFinite(oz) ? Math.round(Math.min(Math.max(oz, 0), MAX_FL_OZ) * ML_PER_FL_OZ) : 0
