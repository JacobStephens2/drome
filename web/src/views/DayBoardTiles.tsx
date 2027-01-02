// The day board's tiles, from ios/Drome/Views/DayBoardTiles.swift. Each shows
// its task's real shape and says exactly what is left; a finished one reads as
// decisively done. Every check is a true toggle: tap to mark, tap again to
// undo. What only a backfill marked done stays done and does not respond.

import type { ComponentChildren } from 'preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import type { DayState, WeekExtraState, WorkoutEntry } from '../core/types'
import { Icon, type IconName } from '../ui/Icon'
import { play } from '../ui/spring'
import { oz, ozToGo } from './ounces'
import { outdoorSlotEntry, secondSlotEntry, SLOT_MINUTES } from './slots'
import { useOneAtATime } from './useOneAtATime'

/** A day's reading in the flexible ruleset. */
export const READING_GOAL = 10

export const pagesLeft = (read: number): string => {
  const left = Math.max(0, READING_GOAL - read)
  return left === 1 ? '1 page' : `${left} pages`
}

type Job = () => Promise<unknown>

/** The round check, which pops as it lands (`.spring(0.3, 0.55)`). */
export function Check({ done, size = 20 }: { done: boolean; size?: number }) {
  const mark = useRef<SVGSVGElement>(null)
  const before = useRef(done)
  useLayoutEffect(() => {
    if (before.current === done) return
    before.current = done
    play(mark.current, { response: 0.3, damping: 0.55 }, (p) => ({
      transform: `scale(${0.5 + p / 2})`,
      opacity: Math.min(1, 0.3 + p),
    }))
  }, [done])
  return (
    <svg ref={mark} class={`board-check ${done ? 'on' : ''}`} width={size} height={size} viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r={done ? 9.5 : 8.7} />
      {done && <path d="M5.8 10.4l2.8 2.8 5.6-6.2" />}
    </svg>
  )
}

function Tile(props: { done: boolean; class?: string; children: ComponentChildren }) {
  return <section class={`board-tile ${props.done ? 'done' : ''} ${props.class ?? ''}`}>{props.children}</section>
}

function Head(props: { icon: IconName; title: string; tint: string; done: boolean; chevron?: boolean }) {
  return (
    <span class={`board-head ${props.tint}`}>
      <Icon name={props.icon} size={18} />
      <span class="board-name">{props.title}</span>
      {props.done ? (
        <span class="board-done">
          <Check done size={16} /> DONE
        </span>
      ) : (
        props.chevron && <Icon name="chevron" size={16} class="board-chevron" />
      )}
    </span>
  )
}

export function WaterTile({ day, onOpen }: { day: DayState; onOpen: () => void }) {
  const total = oz(day.water_ml)
  const goal = oz(day.water_goal_ml)
  const left = ozToGo(day.water_ml, day.water_goal_ml)
  const fraction = day.water_goal_ml > 0 ? Math.min(1, Math.max(0, day.water_ml / day.water_goal_ml)) : 0
  return (
    <Tile done={day.water_done}>
      <button
        type="button"
        class="board-open"
        aria-label={
          day.water_done
            ? `Water done, ${total} of ${goal} ounces`
            : `Water, ${total} of ${goal} ounces, ${left} ounces left`
        }
        onClick={onOpen}
      >
        <Head icon="drop" title="Water" tint="oasis" done={day.water_done} chevron />
        <span class="board-amount num">
          <b>{total}</b> / {goal} oz
        </span>
        <span class="board-bar">
          <span style={{ transform: `translateX(${(fraction - 1) * 100}%)` }} />
        </span>
        <span class={`board-note num ${day.water_done ? 'good' : ''}`}>
          {day.water_done ? 'Goal met' : `${left} oz left`}
        </span>
      </button>
    </Tile>
  )
}

export function WorkoutsTile(props: {
  day: DayState
  onOpen: () => void
  onLogSlot: (outdoor: boolean) => Promise<unknown>
  onUndoEntry: (entry: WorkoutEntry) => Promise<unknown>
}) {
  const { day } = props
  const both = day.outdoor_workout_done && day.second_workout_done
  return (
    <Tile done={both}>
      <button type="button" class="board-open" aria-label="Workouts, open durations and notes" onClick={props.onOpen}>
        <Head icon="run" title="Workouts" tint="clay" done={both} chevron />
      </button>
      <Slot label="Outdoor" outdoor done={day.outdoor_workout_done} entry={outdoorSlotEntry(day)} {...props} />
      <Slot label="Indoor/Outdoor" outdoor={false} done={day.second_workout_done} entry={secondSlotEntry(day)} {...props} />
    </Tile>
  )
}

function Slot(props: {
  label: string
  outdoor: boolean
  done: boolean
  entry: WorkoutEntry | undefined
  onLogSlot: (outdoor: boolean) => Promise<unknown>
  onUndoEntry: (entry: WorkoutEntry) => Promise<unknown>
}) {
  const { label, outdoor, done, entry } = props
  const oneAtATime = useOneAtATime()
  // The label says what a tap does, not only how things are.
  const action = !done
    ? `Log a ${SLOT_MINUTES} minute ${outdoor ? 'outdoor' : 'second'} workout`
    : entry
      ? `Undo ${label.toLowerCase()} workout`
      : `${label} workout done`
  const tap = () => {
    // Undo takes back exactly the workout this row shows.
    if (!done) void oneAtATime(() => props.onLogSlot(outdoor))
    else if (entry) void oneAtATime(() => props.onUndoEntry(entry))
  }
  return (
    <button type="button" class="board-row" disabled={done && !entry} aria-label={action} onClick={tap}>
      <Check done={done} />
      <span class="board-row-label">{label}</span>
      {entry ? (
        <>
          <span class="board-row-note">{entry.note}</span>
          <span class="board-row-value num">{entry.duration_min} min</span>
        </>
      ) : (
        <span class={`board-row-hint num ${done ? 'good' : ''}`}>
          {done ? 'Done' : `tap to log ${SLOT_MINUTES} min`}
        </span>
      )}
    </button>
  )
}

export function ReadingTile(props: { day: DayState; book: string; onOpen: () => void; onMark: Job; onUndo: Job }) {
  const { day } = props
  const left = pagesLeft(day.reading_pages)
  return (
    <Tile done={day.reading_done}>
      <button
        type="button"
        class="board-open"
        aria-label={
          day.reading_done
            ? `Reading done, ${day.reading_pages} pages. Open for a custom page count.`
            : `Reading, ${day.reading_pages} of ${READING_GOAL} pages, ${left} left. Open for a custom page count.`
        }
        onClick={props.onOpen}
      >
        <Head icon="book" title="Reading" tint="camel" done={day.reading_done} chevron />
        <span class="board-amount num">
          <b>{day.reading_pages}</b> / {READING_GOAL} pages
        </span>
        <span class="board-note num board-one-line">
          {!day.reading_done && <>{left} left · </>}
          {props.book || 'No current book set'}
        </span>
      </button>
      <Toggle
        done={day.reading_done}
        canRevoke={day.revocable.reading}
        label={day.reading_done ? '10 pages read' : 'Read your 10 pages'}
        hint="tap to mark read"
        markLabel="Mark 10 pages read"
        undoLabel="Undo last reading entry"
        doneLabel="Reading done"
        onMark={props.onMark}
        onUndo={props.onUndo}
      />
    </Tile>
  )
}

function Toggle(props: {
  done: boolean
  /** The core's word on whether there is something to take back. */
  canRevoke: boolean
  label: string
  hint: string
  markLabel: string
  undoLabel: string
  doneLabel: string
  onMark: Job
  onUndo: Job
}) {
  const { done, canRevoke } = props
  const oneAtATime = useOneAtATime()
  return (
    <button
      type="button"
      class="board-row"
      disabled={done && !canRevoke}
      aria-label={done ? (canRevoke ? props.undoLabel : props.doneLabel) : props.markLabel}
      onClick={() => void oneAtATime(done ? props.onUndo : props.onMark)}
    >
      <Check done={done} />
      <span class="board-row-label wraps">{props.label}</span>
      {!done && <span class="board-row-hint">{props.hint}</span>}
      {done && !canRevoke && <span class="board-row-hint good">Done</span>}
    </button>
  )
}

interface AttestProps {
  done: boolean
  canRevoke: boolean
  onMark: Job
  onUndo: Job
}

export function DietTile({ diet, ...task }: AttestProps & { diet: string }) {
  return (
    <Tile done={task.done}>
      <Head icon="fork" title="Diet" tint="camel" done={task.done} />
      <Toggle
        {...task}
        label={diet || 'Your diet'}
        hint="tap to attest"
        markLabel="Attest diet kept today"
        undoLabel="Un-mark diet for today"
        doneLabel="Diet done"
      />
    </Tile>
  )
}

export function NoJunkTile(task: AttestProps) {
  return (
    <Tile done={task.done}>
      <Head icon="nosign" title="No junk or alcohol" tint="camel" done={task.done} />
      <Toggle
        {...task}
        label={task.done ? 'Clean all day' : 'No junk food, no alcohol'}
        hint="tap to attest"
        markLabel="Attest no junk or alcohol today"
        undoLabel="Un-mark no junk or alcohol for today"
        doneLabel="No junk or alcohol done"
      />
    </Tile>
  )
}

export function PhotoTile({ onOpen, ...task }: AttestProps & { onOpen: () => void }) {
  return (
    <Tile done={task.done}>
      <button type="button" class="board-open" aria-label="Photo, open camera and attachment" onClick={onOpen}>
        <Head icon="camera" title="Photo" tint="clay" done={task.done} chevron />
        <span class="board-note">Stays on this device</span>
      </button>
      <Toggle
        {...task}
        label={task.done ? 'Progress photo logged' : 'Take today’s progress photo'}
        hint="tap to mark done"
        markLabel="Mark photo done"
        undoLabel="Un-mark photo for today"
        doneLabel="Photo done"
      />
    </Tile>
  )
}

/** Visibly junior: outline only, and it never gates the day. */
export function WeekExtraTile(props: AttestProps & { extra: WeekExtraState; week: number }) {
  const { extra, week, done, canRevoke } = props
  const oneAtATime = useOneAtATime()
  return (
    <section class="board-extra">
      <div class="row">
        <span class="board-week num">WEEK {week}</span>
        <span class="board-extra-name grow">{extra.name}</span>
        <button
          type="button"
          class={`board-extra-check ${done ? 'on' : ''}`}
          disabled={done && !canRevoke}
          aria-label={
            done
              ? canRevoke
                ? `Un-mark ${extra.name} for week ${week}`
                : `${extra.name} done for week ${week}`
              : `Mark ${extra.name} done for week ${week}`
          }
          onClick={() => void oneAtATime(done ? props.onUndo : props.onMark)}
        >
          <Check done={done} size={18} /> Done
        </button>
      </div>
      <p>Weekly extra · doesn’t gate your day</p>
    </section>
  )
}
