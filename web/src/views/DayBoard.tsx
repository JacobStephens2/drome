// The day board, from ios/Drome/Views/DayBoardView.swift and the Today tab's
// toolbar in RootView.swift: which day it is, what is left, the tiles, and
// closing the day. Before Day 1 it is a countdown; after the last day it shows
// what was done and offers the next 75.

import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { shareToday, sheet, tab } from '../App'
import { addDays, formatDate } from '../core/clock'
import { ML_PER_GALLON, type Challenge, type ChallengeSummary, type DayState, type TodayState } from '../core/types'
import * as model from '../model'
import { SeasonCard } from '../seasons/SeasonCard'
import { Icon, type IconName } from '../ui/Icon'
import { Jerome } from '../ui/Jerome'
import { Dialog } from '../ui/Sheet'
import {
  Check,
  DietTile,
  NoJunkTile,
  pagesLeft,
  PhotoTile,
  READING_GOAL,
  ReadingTile,
  WaterTile,
  WeekExtraTile,
  WorkoutsTile,
} from './DayBoardTiles'
import { oz, ozToGo } from './ounces'
import { useUnmarkPhoto } from './Photo'
import { SLOT_MINUTES } from './slots'
import './DayBoard.css'

const open = (name: 'water' | 'workouts' | 'reading' | 'photo' | 'yesterday') => () => (sheet.value = { name })

export function DayBoard() {
  useEffect(model.refresh, [])
  const board = model.dayBoard.value
  if (!board)
    return (
      <div class="board-none">
        <h1 class="title">No active challenge</h1>
        <p class="sub">Start a challenge to see your day board.</p>
      </div>
    )
  const { challenge, today, summary } = board
  if (model.startsInDays.value > 0) return <Countdown challenge={challenge} days={model.startsInDays.value} />
  // Closing the last day finishes the challenge there and then.
  const lastDayClosed = summary.today_raw_day_index === summary.length_days && today.day.is_closed
  if (model.isOver.value || lastDayClosed) return <Finished summary={summary} />
  return <Board challenge={challenge} today={today} summary={summary} />
}

// MARK: the day

function Board({ challenge, today, summary }: { challenge: Challenge; today: TodayState; summary: ChallengeSummary }) {
  const [closing, setClosing] = useState(false)
  const [unmarkPhoto, photoQuestion] = useUnmarkPhoto()
  const { day } = today
  const undoDates = model.extraUndoDates.value
  const run = summary.current_run
  return (
    <div class="stack board">
      <header class="board-top">
        <div class="grow">
          <h1>
            <span class="counter">DAY {today.day_index}</span>{' '}
            <span class="board-of num">of {summary.length_days}</span>
          </h1>
          <p class="sub">{formatDate(today.date)}</p>
          <p class={`board-run num ${run > 0 ? 'going' : ''}`}>
            Current run: {run === 1 ? '1 day' : `${run} days`}
          </p>
        </div>
        <button type="button" class="icon-btn" aria-label="Share today’s card" onClick={shareToday}>
          <Icon name="share" />
        </button>
        <MoreMenu>
          <button type="button" role="menuitem" disabled={day.is_closed} onClick={() => setClosing(true)}>
            <Icon name="seal" size={20} /> Close out my day
          </button>
        </MoreMenu>
      </header>

      <SeasonCard date={today.date} />

      {!model.storageWorks.value && (
        <Banner title="This browser isn’t keeping your days">
          It may be in private mode. What you log is gone when this tab closes. Open Drome in a normal tab to keep it.
        </Banner>
      )}
      {day.is_closed && (
        <Banner title={`Day ${today.day_index} is closed`}>New logs count toward tomorrow.</Banner>
      )}
      <YesterdayBanner />
      <WhatsLeft day={day} />

      <div class="stack tight">
        <WaterTile day={day} onOpen={open('water')} />
        <WorkoutsTile
          day={day}
          onOpen={open('workouts')}
          onLogSlot={(outdoor) => model.logWorkout({ durationMin: SLOT_MINUTES, outdoor })}
          onUndoEntry={(entry) => model.revoke(entry.event_uuid)}
        />
        <ReadingTile
          day={day}
          book={challenge.current_book ?? ''}
          onOpen={open('reading')}
          onMark={() => model.logReading(READING_GOAL)}
          onUndo={() => model.revokeTask('Reading')}
        />
        <DietTile
          diet={challenge.diet_description ?? ''}
          done={day.diet_done}
          canRevoke={day.revocable.diet}
          onMark={() => model.logDietOk()}
          onUndo={() => model.revokeTask('Diet')}
        />
        <NoJunkTile
          done={day.no_junk_done}
          canRevoke={day.revocable.no_junk}
          onMark={() => model.logNoJunkOk()}
          onUndo={() => model.revokeTask('NoJunk')}
        />
        <PhotoTile
          done={day.photo_done}
          canRevoke={day.revocable.photo}
          onOpen={open('photo')}
          onMark={() => model.logPhotoDone()}
          onUndo={unmarkPhoto}
        />
      </div>

      {today.week_extras.map((extra) => (
        // It may have been done earlier this week: undo it where it was logged.
        <WeekExtraTile
          key={extra.extra_id}
          extra={extra}
          week={model.weekIndex.value}
          done={extra.done}
          canRevoke={extra.extra_id in undoDates}
          onMark={() => model.logExtraDone(extra.extra_id)}
          onUndo={() => model.revokeTask({ Extra: { id: extra.extra_id } }, undoDates[extra.extra_id])}
        />
      ))}

      {day.core_complete && !day.is_closed && (
        <button type="button" class="btn outline board-close" onClick={() => setClosing(true)}>
          <Icon name="seal" size={20} /> Close out my day
        </button>
      )}
      {photoQuestion}
      {closing && (
        <Dialog
          title={`Close out Day ${today.day_index}?`}
          message={
            today.day_index === summary.length_days
              ? `That’s the last of your ${summary.length_days} days. You can still fix any day in History.`
              : 'Anything you log after this counts toward tomorrow.'
          }
          actions={[
            {
              label: 'Close the day',
              kind: 'primary',
              run: () => {
                setClosing(false)
                void model.closeDay()
              },
            },
            { label: 'Cancel', run: () => setClosing(false) },
          ]}
        />
      )}
    </div>
  )
}

/** The toolbar's "…" menu. */
function MoreMenu({ children }: { children: ComponentChildren }) {
  const [shown, setShown] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!shown) return
    root.current!.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus()
    const outside = (event: Event) => {
      if (!root.current!.contains(event.target as Node)) setShown(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' && event.key !== 'Tab') return
      setShown(false)
      button.current!.focus()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [shown])
  return (
    <div ref={root} class="board-more">
      <button
        ref={button}
        type="button"
        class="icon-btn"
        aria-label="More actions"
        aria-haspopup="menu"
        aria-expanded={shown}
        onClick={() => setShown(!shown)}
      >
        <Icon name="more" />
      </button>
      {shown && (
        <div
          class="board-menu"
          role="menu"
          aria-label="More actions"
          onClick={() => {
            // Before the choice opens a dialog, which returns focus here.
            button.current!.focus()
            setShown(false)
          }}
        >
          {children}
        </div>
      )}
    </div>
  )
}

function Banner({ title, children, action }: { title: string; children: ComponentChildren; action?: ComponentChildren }) {
  return (
    <div class="banner board-banner">
      <div>
        <h2>{title}</h2>
        <p class="foot">{children}</p>
      </div>
      {action}
    </div>
  )
}

/** Yesterday stays open until it is closed. */
function YesterdayBanner() {
  const yesterday = model.yesterday.value
  if (!yesterday || yesterday.is_closed || yesterday.core_complete || !yesterday.in_range) return null
  return (
    <Banner
      title="Yesterday is still open"
      action={
        <button type="button" class="capsule" onClick={open('yesterday')}>
          Log for yesterday
        </button>
      }
    >
      Forgot to log something? It counts until you close the day.
    </Banner>
  )
}

function openItems(day: DayState): string[] {
  return [
    !day.water_done && `${ozToGo(day.water_ml, day.water_goal_ml)} oz`,
    !day.outdoor_workout_done && 'outdoor workout',
    !day.second_workout_done && 'indoor/outdoor workout',
    !day.reading_done && pagesLeft(day.reading_pages),
    !day.diet_done && 'diet',
    !day.no_junk_done && 'no junk',
    !day.photo_done && 'photo',
  ].filter((item): item is string => !!item)
}

function WhatsLeft({ day }: { day: DayState }) {
  const items = openItems(day)
  return items.length === 0 ? (
    <p class="board-left all">
      <Check done size={16} /> All seven done.
    </p>
  ) : (
    <p class="board-left num">
      <strong>LEFT</strong>
      <span>
        {items.map((item, i) => (
          <span key={item} class="board-item">
            {item}
            {i < items.length - 1 && ' · '}
          </span>
        ))}
      </span>
    </p>
  )
}

// MARK: before Day 1

function Countdown({ challenge, days }: { challenge: Challenge; days: number }) {
  const goal = model.water.value?.goal_ml ?? challenge.initial_water_goal_ml
  const ready: [IconName, string, string, string][] = [
    ['drop', 'oasis', `${oz(goal)} oz of water a day`, 'Find a bottle and learn how much it holds.'],
    ['run', 'clay', 'Two workouts a day, one outdoors', 'Any kind, any length. A walk counts.'],
    ['book', 'camel', `${READING_GOAL} pages a day`, challenge.current_book ? `You’re starting with ${challenge.current_book}.` : 'Pick a book you’ll look forward to.'],
    ['fork', 'camel', 'Your diet', challenge.diet_description || 'You choose it. Decide what it is before Day 1.'],
    ['nosign', 'camel', 'No junk or alcohol', 'Easiest when there’s none in the house.'],
    ['camera', 'clay', 'A progress photo a day', 'It stays on this device.'],
  ]
  return (
    <div class="stack board">
      <header class="board-count">
        <Jerome fill={0} decorative />
        <h1 class="counter">{days === 1 ? '1 day to go' : `${days} days to go`}</h1>
        <p class="sub">Starts {formatDate(challenge.start_date)}</p>
        <p class="foot">Nothing to log yet. Jerome is resting up.</p>
      </header>
      <section class="board-ready">
        <h2 class="section-label">What to get ready</h2>
        <ul>
          {ready.map(([icon, tint, title, text]) => (
            <li key={title}>
              <span class={`board-ready-icon ${tint}`}>
                <Icon name={icon} />
              </span>
              <span>
                <strong>{title}</strong>
                {text}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <button type="button" class="btn quiet" onClick={() => (tab.value = 'settings')}>
        Change anything in Settings
      </button>
    </div>
  )
}

// MARK: after the last day

function Total({ n, one, children }: { n: number; one: string; children: ComponentChildren }) {
  return (
    <li>
      <b>{n.toLocaleString()}</b> <span>{n === 1 ? one : `${one}s`}</span> <span>{children}</span>
    </li>
  )
}

function Finished({ summary }: { summary: ChallengeSummary }) {
  const length = summary.length_days
  const complete = summary.days_complete_count
  const last = addDays(summary.start_date, length - 1)
  const days = (model.dayBoard.value?.history ?? []).filter((day) => day.in_range)
  const backfilled = days.some((day) => day.core_complete && day.is_backfilled)
  const short: Intl.DateTimeFormatOptions = { month: 'long', day: 'numeric' }
  const share = () => {
    try {
      sheet.value = { name: 'share', data: model.shareCard(last) }
    } catch (error) {
      model.report(error)
    }
  }
  return (
    <div class="stack board">
      <header class="board-count">
        <Jerome fill={complete / length} celebrating={complete === length} decorative />
        <h1 class="counter">
          {complete === length ? `All ${length} days.` : `${length} days, done.`}
        </h1>
        <p class="board-complete num">
          {complete} of {length} days complete
        </p>
        <p class="sub">
          {formatDate(summary.start_date, short)} – {formatDate(last, short)}
        </p>
      </header>
      <YesterdayBanner />

      <section class="board-tile board-grid-tile">
        <h2 class="section-label">Every day</h2>
        <div class="board-grid" role="img" aria-label={`${complete} of ${length} days complete`}>
          {days.map((day) => (
            <i
              key={day.date}
              class={day.core_complete ? (day.is_backfilled ? 'backfilled' : 'complete') : ''}
            />
          ))}
        </div>
        <p class="board-key foot">
          <i class="complete" /> Complete
          {backfilled && (
            <>
              <i class="backfilled" /> Backfilled
            </>
          )}
          {complete < length && (
            <>
              <i /> Lived, not complete
            </>
          )}
        </p>
        <button type="button" class="board-row" onClick={() => (tab.value = 'history')}>
          <span class="board-row-label">Look back at each day</span>
          <Icon name="chevron" size={16} class="board-chevron" />
        </button>
      </section>

      <ul class="board-totals num">
        <Total n={summary.total_workouts} one="workout">
          {summary.total_outdoor_workouts.toLocaleString()} outdoors
        </Total>
        <Total n={Math.round(summary.total_water_ml / ML_PER_GALLON)} one="gallon">
          of water
        </Total>
        <Total n={summary.total_pages} one="page">
          read
        </Total>
      </ul>

      <button type="button" class="btn primary" onClick={share}>
        <Icon name="share" size={20} /> Share
      </button>
      <button type="button" class="btn outline" onClick={() => (model.startingNext.value = true)}>
        Start another 75
      </button>
    </div>
  )
}
