// Workouts, from ios/Drome/Views/WorkoutView.swift: the day's two slots as
// tap-to-toggle cards, a log form whose defaults are right, and what was
// logged today. Any duration counts and order does not matter; which slot a
// workout fills is the core's decision.

import { useState } from 'preact/hooks'
import type { DayState, WorkoutEntry } from '../core/types'
import * as model from '../model'
import { Icon } from '../ui/Icon'
import { Sheet } from '../ui/Sheet'
import { outdoorSlotEntry, secondSlotEntry, SLOT_MINUTES } from './slots'
import { useOneAtATime } from './useOneAtATime'
import './Workout.css'

const STEP = 5
const MIN = 5
const MAX = 240

const outdoorOpen = () => !model.today.value?.day.outdoor_workout_done

export function WorkoutSheet({ onClose }: { onClose: () => void }) {
  const [minutes, setMinutes] = useState(SLOT_MINUTES)
  // While the outdoor slot is open, the next workout is probably that one.
  const [outdoor, setOutdoor] = useState(outdoorOpen)
  const [note, setNote] = useState('')
  const oneAtATime = useOneAtATime()
  const today = model.today.value
  const day = today?.day

  const toggleSlot = (done: boolean, entry: WorkoutEntry | undefined, outside: boolean) =>
    oneAtATime(async () => {
      if (done) {
        if (entry) await model.revoke(entry.event_uuid)
      } else await model.logWorkout({ durationMin: SLOT_MINUTES, outdoor: outside })
      setOutdoor(outdoorOpen())
    })

  const submit = () =>
    oneAtATime(async () => {
      const saved = await model.logWorkout({ durationMin: minutes, outdoor, note: note.trim() })
      if (!saved) return // Keep what was typed: it is not stored yet.
      setNote('')
      setMinutes(SLOT_MINUTES)
      setOutdoor(outdoorOpen())
    })

  return (
    <Sheet title="Workouts" onClose={onClose}>
      <p class="foot workout-lead num">
        {today && <>Day {today.day_index} · </>}Two a day. One outdoors. Any duration.
      </p>
      {day && (
        <div class="workout-slots">
          <Slot title="Outdoor workout" day={day} outdoor onToggle={toggleSlot} />
          <Slot title="Indoor or Outdoor" day={day} outdoor={false} onToggle={toggleSlot} />
        </div>
      )}

      <h3 class="section-label workout-label">Log a workout</h3>
      <form
        class="stack tight"
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
        <div class="workout-card workout-duration" role="group" aria-label="Duration">
          <span class="workout-name">Duration</span>
          <button
            type="button"
            class="workout-step"
            aria-label="Decrease duration"
            disabled={minutes <= MIN}
            onClick={() => setMinutes(Math.max(MIN, minutes - STEP))}
          >
            <Icon name="minus" size={18} />
          </button>
          <output class="workout-minutes" aria-label={`Duration ${minutes} minutes`}>
            <b class="num">{minutes}</b> min
          </output>
          <button
            type="button"
            class="workout-step"
            aria-label="Increase duration"
            disabled={minutes >= MAX}
            onClick={() => setMinutes(Math.min(MAX, minutes + STEP))}
          >
            <Icon name="plus" size={18} />
          </button>
        </div>

        <label class={`workout-card workout-outdoor ${outdoor ? 'on' : ''}`}>
          <Icon name="sun" size={24} />
          <span class="grow">
            <span class="workout-name">Outdoor</span>
            <span class="workout-hint">{outdoor ? 'Fills the outdoor slot' : 'Counts toward the second slot'}</span>
          </span>
          <input
            type="checkbox"
            role="switch"
            class="switch"
            checked={outdoor}
            onChange={(event) => setOutdoor(event.currentTarget.checked)}
          />
        </label>

        <input
          class="workout-card workout-note"
          placeholder="Note (optional)"
          aria-label="Note (optional)"
          enterkeyhint="done"
          autocomplete="off"
          value={note}
          onInput={(event) => setNote(event.currentTarget.value)}
          onKeyDown={(event) => {
            // As on the iPhone, "done" closes the keyboard. It does not log.
            if (event.key !== 'Enter' || event.isComposing) return
            event.preventDefault()
            event.currentTarget.blur()
          }}
        />

        <button type="submit" class="btn primary workout-log num">
          <Icon name={outdoor ? 'sun' : 'check'} size={20} />
          {outdoor ? `Log ${minutes} min outdoor` : `Log ${minutes} min workout`}
        </button>
      </form>

      <h3 class="section-label workout-label">Logged today</h3>
      {day?.workouts.length ? (
        <ul class="stack tight">
          {day.workouts.map((entry) => (
            <Row key={entry.event_uuid} entry={entry} onUndo={() => toggleSlot(true, entry, entry.outdoor)} />
          ))}
        </ul>
      ) : (
        <p class="workout-card workout-none">Nothing logged yet.</p>
      )}
      <p class="workout-later">Watch import coming later</p>
    </Sheet>
  )
}

/** Open: a tap logs 45 minutes. Checked: a tap takes back exactly the workout
 *  shown. Checked by catch-up only: nothing to take back, so it does not respond. */
function Slot(props: {
  title: string
  day: DayState
  outdoor: boolean
  onToggle: (done: boolean, entry: WorkoutEntry | undefined, outdoor: boolean) => void
}) {
  const { title, day, outdoor } = props
  const done = outdoor ? day.outdoor_workout_done : day.second_workout_done
  const entry = outdoor ? outdoorSlotEntry(day) : secondSlotEntry(day)
  const status = done
    ? entry
      ? `Done · ${entry.duration_min} min`
      : 'Done'
    : // One workout logged, a second still open: say so, or a tap looks lost.
      entry
      ? `1 of 2 · ${entry.duration_min} min`
      : 'Open · Tap to log'
  const label = !done
    ? `Log a ${SLOT_MINUTES} minute ${outdoor ? 'outdoor' : 'indoor or outdoor'} workout`
    : entry
      ? `Undo ${title.toLowerCase()}`
      : `${title} done`
  return (
    <button
      type="button"
      class={`workout-slot ${done ? 'done' : ''}`}
      aria-label={`${label}. ${status}`}
      disabled={done && !entry}
      onClick={() => props.onToggle(done, entry, outdoor)}
    >
      <span class="workout-slot-top">
        <Icon name={outdoor ? 'sun' : 'run'} size={20} />
        <Icon name={done ? 'checkCircle' : 'circle'} />
      </span>
      <span class="workout-slot-title">{title}</span>
      <span class="workout-slot-status num">{status}</span>
    </button>
  )
}

function Row({ entry, onUndo }: { entry: WorkoutEntry; onUndo: () => void }) {
  const what = `${entry.duration_min} minute ${entry.outdoor ? 'outdoor' : 'indoor'} workout`
  return (
    <li class="workout-card workout-row">
      <span class="sr">{entry.note ? `${what}, ${entry.note}` : what}</span>
      <span class="workout-row-min" aria-hidden="true">
        <b class="num">{entry.duration_min}</b> min
      </span>
      <span class="grow" aria-hidden="true">
        {entry.outdoor && (
          <span class="workout-badge">
            <Icon name="sun" size={12} /> Outdoor
          </span>
        )}
        {entry.note && <span class="workout-row-note">{entry.note}</span>}
      </span>
      <button type="button" class="icon-btn" aria-label={`Undo ${what}`} title="Undo" onClick={onUndo}>
        <Icon name="undo" size={20} />
      </button>
    </li>
  )
}
