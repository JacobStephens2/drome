// Which logged workout stands behind each of the day's two slots: the one
// mapping every slot surface shares (ios/DromeShared/Models.swift), so what a
// slot shows and what its undo removes can never differ.

import type { DayState, WorkoutEntry } from '../core/types'

type Day = Pick<DayState, 'workouts'>

/** What a tap on an open slot logs, and where the workout form starts. */
export const SLOT_MINUTES = 45

export const outdoorSlotEntry = (day: Day): WorkoutEntry | undefined =>
  day.workouts.find((workout) => workout.outdoor)

/** The oldest workout that is not already the outdoor slot's. */
export const secondSlotEntry = (day: Day): WorkoutEntry | undefined => {
  const outdoor = outdoorSlotEntry(day)
  return day.workouts.find((workout) => workout !== outdoor)
}
