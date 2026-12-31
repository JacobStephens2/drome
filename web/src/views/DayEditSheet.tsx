// The editor for any day up to today, from ios/Drome/Views/DayEditSheet.swift:
// the tasks as one-tap rows that write to that day, its removable pours, and
// its share card one tap away. A row can be un-marked only when a real log
// stands behind it; a day filled in by catch-up reads done, not tappable.

import { useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import { formatDate } from '../core/clock'
import { flOz, type DayDate, type DayState, type RevocableTask, type ShareCardData, type WaterLogEntry } from '../core/types'
import * as model from '../model'
import { Icon } from '../ui/Icon'
import { Sheet } from '../ui/Sheet'
import { ConfirmUnmark, DayPictures, useDayPhotos } from './Photo'
import { PourLog } from './PourLog'
import { ShareCardSheet } from './ShareCard'
import { outdoorSlotEntry, secondSlotEntry, SLOT_MINUTES } from './slots'
import { useOneAtATime } from './useOneAtATime'
import './DayEditSheet.css'

function read(date: DayDate): { day: DayState; pours: WaterLogEntry[] } | null {
  try {
    return { day: model.dayState(date), pours: model.waterLog(date) }
  } catch (error) {
    console.error(error)
    return null
  }
}

export function DayEditSheet({ date, onClose }: { onClose: () => void; date: DayDate }) {
  void model.revision.value // Redraw after every change.
  const [card, setCard] = useState<ShareCardData | null>(null)
  const loaded = read(date)

  const share = () => {
    try {
      setCard(model.shareCard(date))
    } catch (error) {
      model.report(error)
    }
  }

  return (
    <>
      <Sheet
        title="Editing"
        onClose={onClose}
        left={
          <button type="button" class="day-edit-share" aria-label="Share this day’s card" onClick={share}>
            <Icon name="share" size={18} /> Share
          </button>
        }
      >
        {loaded ? (
          <Tasks date={date} {...loaded} />
        ) : (
          <p class="sub day-edit-lost">Couldn’t load that day.</p>
        )}
      </Sheet>
      {card && <ShareCardSheet data={card} onClose={() => setCard(null)} />}
    </>
  )
}

function Tasks({ date, day, pours }: { date: DayDate; day: DayState; pours: WaterLogEntry[] }) {
  const oneAtATime = useOneAtATime()
  const [asking, setAsking] = useState(false)
  const photos = useDayPhotos(date, day.revocable.photo)

  const log = (job: () => Promise<unknown>) => () => void oneAtATime(job)
  const unmark = (task: RevocableTask, live: boolean) => (live ? log(() => model.revokeTask(task, date)) : undefined)
  const unlog = (entry: { event_uuid: string } | undefined) =>
    entry && log(() => model.revoke(entry.event_uuid))
  const workout = (outdoor: boolean) =>
    log(() => model.logWorkout({ durationMin: SLOT_MINUTES, outdoor }, date))

  const missing = Math.max(0, day.water_goal_ml - day.water_ml)
  const oz = (ml: number) => Math.round(flOz(ml))

  return (
    <>
      <h3 class="day-edit-day num">
        Day {day.day_index} — {formatDate(day.date)}
      </h3>
      <p class="foot">Log or un-mark anything for this day — it counts toward this day, not today.</p>

      <div class="day-edit-rows">
        <Task
          title="Water"
          done={day.water_done}
          detail={`${oz(day.water_ml)} of ${oz(day.water_goal_ml)} oz`}
          button={`Met goal (+${Math.ceil(flOz(missing))} oz)`}
          onLog={log(() => model.logWater(missing, date))}
        />
        {pours.length > 0 && (
          <section class="day-edit-pours" aria-label="This day’s pours">
            <h4 class="section-label">This day’s pours</h4>
            <PourLog entries={pours} empty="" onRemove={(entry) => oneAtATime(() => model.revoke(entry.event_uuid))} />
          </section>
        )}
        <Task
          title="Outdoor workout"
          done={day.outdoor_workout_done}
          button={`Log ${SLOT_MINUTES} min`}
          onLog={workout(true)}
          onUnmark={unlog(outdoorSlotEntry(day))}
        />
        <Task
          title="Indoor or Outdoor"
          done={day.second_workout_done}
          button={`Log ${SLOT_MINUTES} min`}
          onLog={workout(false)}
          onUnmark={unlog(secondSlotEntry(day))}
        />
        <Task
          title="Reading"
          done={day.reading_done}
          detail={`${day.reading_pages} of 10 pages`}
          button="+10 pages"
          onLog={log(() => model.logReading(10, date))}
          onUnmark={unmark('Reading', day.revocable.reading)}
          // Takes back one entry, and the day may honestly stay done.
          unmarkLabel="Undo last entry"
        />
        <Task
          title="Diet"
          done={day.diet_done}
          button="Kept it"
          onLog={log(() => model.logDietOk(date))}
          onUnmark={unmark('Diet', day.revocable.diet)}
        />
        <Task
          title="No junk or alcohol"
          done={day.no_junk_done}
          button="Clean day"
          onLog={log(() => model.logNoJunkOk(date))}
          onUnmark={unmark('NoJunk', day.revocable.no_junk)}
        />
        <Task
          title="Progress photo"
          done={day.photo_done}
          button="Taken"
          onLog={log(() => model.logPhotoDone(date))}
          onUnmark={photos.here.length ? () => setAsking(true) : unmark('Photo', day.revocable.photo)}
        />
        <DayPictures date={date} photos={photos} label={`Progress photo, day ${day.day_index}`} />
      </div>
      {asking && <ConfirmUnmark date={date} onDone={() => setAsking(false)} />}
    </>
  )
}

function Task(props: {
  title: string
  done: boolean
  detail?: ComponentChildren
  button: string
  onLog: () => void
  /** Left out when no log stands behind the check: there is nothing to undo. */
  onUnmark?: () => void
  unmarkLabel?: string
}) {
  const { title, done, detail, button, unmarkLabel = 'Un-mark' } = props
  return (
    <div class={`day-edit-task ${done ? 'done' : ''}`} role="group" aria-label={`${title}, ${done ? 'done' : 'not done'}`}>
      <Icon name={done ? 'checkCircle' : 'circle'} size={24} />
      <span class="grow">
        <span class="day-edit-title">{title}</span>
        {detail && <span class="foot num">{detail}</span>}
      </span>
      {!done ? (
        <button
          type="button"
          class="day-edit-btn num"
          aria-label={`${button}, ${title.toLowerCase()}, for this day`}
          onClick={props.onLog}
        >
          {button}
        </button>
      ) : props.onUnmark ? (
        <button
          type="button"
          class="day-edit-btn off"
          aria-label={`${unmarkLabel}, ${title.toLowerCase()}, for this day`}
          onClick={props.onUnmark}
        >
          {unmarkLabel}
        </button>
      ) : (
        <span class="day-edit-done">Done</span>
      )}
    </div>
  )
}
