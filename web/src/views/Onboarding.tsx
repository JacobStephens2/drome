// The first thing a stranger sees, from ios/Drome/Views/OnboardingView.swift.
// One tap starts Day 1 with the iPhone's defaults; its setup form and the
// catch-up grid are one step away. It is on screen before the core has
// loaded, so only the last step of each path waits for it.
//
// The same screens set up the next 75 after a finished one, with the last
// one's settings filled in (`model.startingNext`).

import { effect, signal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { tab } from '../App'
import { dayItIs } from '../backup'
import { boot, phase } from '../boot'
import { addDays, formatDate, wallDate } from '../core/clock'
import type { BackfilledDay, DayDate } from '../core/types'
import * as model from '../model'
import {
  challengeFrom,
  clampDay,
  continueLabel,
  dayForStart,
  daysToCatchUp,
  draftFrom,
  freshDraft,
  inviteCode,
  JOB_EXTRA,
  LENGTH_DAYS,
  MAX_CONTAINER_OZ,
  parseOz,
  presetRow,
  presetsFrom,
  startForDay,
  type Draft,
} from '../setup'
import { Icon } from '../ui/Icon'
import { Jerome } from '../ui/Jerome'
import { Sheet } from '../ui/Sheet'
import { BringBack, HaveDays, onHomeScreen } from './Account'
import { BackfillView } from './Backfill'
import { Restore } from './ExportBackup'
import './Onboarding.css'

type Page = 'intro' | 'setup' | 'backfill'

// Kept outside the component: nothing that was typed goes away when the
// screen around it changes, or when loading fails and is tried again.
const page = signal<Page>('intro')
const draft = signal<Draft>(freshDraft())
/** What a tap set going, while it waits for the core or for the save. */
const working = signal<'start' | 'catchup' | null>(null)
const problem = signal<string | null>(null)
/** The last tap that could not go on because the core had not loaded. */
let unfinished: (() => void) | null = null
/** Today as the core counts it, once the grid is open. */
const gridToday = signal<DayDate | null>(null)

const edit = (part: Partial<Draft>) => (draft.value = { ...draft.value, ...part })

function clear(): void {
  page.value = 'intro'
  draft.value = freshDraft()
  working.value = null
  problem.value = null
  unfinished = null
  gridToday.value = null
}

/** Resolves true once logs can be saved, false when loading failed. Starts
 *  loading again if it had failed before. */
function coreReady(): Promise<boolean> {
  if (phase.value.at === 'unreachable') void boot()
  return new Promise((resolve) => {
    let stop: (() => void) | undefined
    let settled = false
    stop = effect(() => {
      const { at } = phase.value
      if (at === 'loading' || settled) return
      settled = true
      queueMicrotask(() => stop?.())
      resolve(at === 'ready')
    })
  })
}

/** Runs the last step of a path. The button shows it at once. */
async function go(step: 'start' | 'catchup', then: () => Promise<void>): Promise<void> {
  if (working.value) return
  problem.value = null
  const check = challengeFrom(draft.value, wallDate())
  if ('problem' in check) {
    problem.value = check.problem
    return
  }
  working.value = step
  try {
    if (await coreReady()) {
      unfinished = null
      await then()
    } else unfinished = () => void go(step, then)
  } catch (error) {
    model.report(error)
  } finally {
    working.value = null
  }
}

async function start(days: BackfilledDay[] = []): Promise<void> {
  const next = model.startingNext.value
  const today = gridToday.value ?? dayItIs(draft.value.dayCutoffMinutes)
  const made = challengeFrom(draft.value, today)
  if ('problem' in made) return void (problem.value = made.problem)
  const saved = await model.startChallenge(made.config, {
    presets: presetsFrom(draft.value.presets, () => crypto.randomUUID()),
    jobExtra: draft.value.jobExtra,
    days,
    onlyIfNone: !next,
  })
  if (!saved) return // The alert has said so. Everything typed is still here.
  tab.value = 'today'
  model.lastWaterEventUuid.value = null
  model.startingNext.value = false
  clear()
  scrollTo(0, 0)
}

const finishSetup = () =>
  daysToCatchUp(draft.value) > 0
    ? void go('catchup', async () => {
        gridToday.value = dayItIs(draft.value.dayCutoffMinutes)
        page.value = 'backfill'
      })
    : void go('start', () => {
        gridToday.value = null
        return start()
      })

/** Opens an invite: the address the app starts from when a friend's link is
 *  tapped (route.ts). Answers false when that cannot be a code. */
export function enterInvite(text: string): boolean {
  const code = inviteCode(text)
  if (!code) return false
  location.hash = /\/j(\/|$)/.test(location.pathname) ? code : `join=${code}`
  location.reload()
  return true
}

export function OnboardingView() {
  const next = model.startingNext.value
  useState(() => {
    if (!next) return
    clear()
    const challenge = model.challenge.value
    if (!challenge) return
    const job = model.extraDefs().some((extra) => extra.id === JOB_EXTRA.id && extra.enabled)
    draft.value = draftFrom(challenge, model.water.value!.goal_ml, model.presets.value, job)
    page.value = 'setup'
  })
  // A connection that comes back finishes loading by itself.
  useEffect(() => {
    const again = () => {
      if (phase.value.at === 'unreachable') unfinished ? unfinished() : void boot()
    }
    addEventListener('online', again)
    return () => removeEventListener('online', again)
  }, [])

  // A new page starts at its top, and says its name to a screen reader.
  const root = useRef<HTMLElement>(null)
  const first = useRef(true)
  const current = page.value
  useEffect(() => {
    scrollTo(0, 0)
    if (first.current && !next) first.current = false
    else root.current?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true })
  }, [current])

  return (
    <main class={`onboarding ${current}`} id="main" ref={root}>
      {current === 'intro' && <Intro />}
      {current === 'setup' && <Setup next={next} />}
      {current === 'backfill' && <CatchUpPage />}
      <div role="alert">
        {problem.value && (
          <button type="button" class="onboarding-problem" onClick={() => (problem.value = null)}>
            {problem.value}
            <span class="sr"> Tap to dismiss.</span>
          </button>
        )}
      </div>
    </main>
  )
}

/** The plain truth when the app cannot save anything yet, or at all. */
function Trouble() {
  if (phase.value.at === 'unreachable')
    return (
      <div class="onboarding-trouble" role="alert">
        <p>
          <strong>Drome didn’t finish loading.</strong> Check your connection and try again. Nothing you entered is lost.
        </p>
        <button type="button" class="btn small outline" onClick={() => (unfinished ? unfinished() : void boot())}>
          Try again
        </button>
      </div>
    )
  if (phase.value.at === 'ready' && !model.storageWorks.value)
    return (
      <div class="onboarding-trouble" role="alert">
        <p>
          <strong>This window can’t keep your days.</strong> It may be a private window. Open Drome in a normal one, or
          what you log here is gone when you close it.
        </p>
      </div>
    )
  return null
}

/** The big button. While it waits it says for what. */
function Primary(props: { label: string; onClick: () => void }) {
  const busy = working.value !== null
  const waiting = phase.value.at === 'loading' ? 'Getting Drome ready…' : 'Starting…'
  return (
    <button
      type="button"
      class="btn primary num onboarding-start"
      aria-busy={busy}
      aria-disabled={busy}
      onClick={() => !busy && props.onClick()}
    >
      {busy && <i class="onboarding-spin" aria-hidden="true" />}
      <span aria-live="polite">{busy ? waiting : props.label}</span>
    </button>
  )
}

// MARK: page 1

function Intro() {
  const [inviting, setInviting] = useState(false)
  const setUp = (startMode: Draft['startMode']) => {
    edit({ startMode })
    problem.value = null
    page.value = 'setup'
  }
  return (
    <>
      <header class="onboarding-hero">
        <Jerome fill={0.42} decorative />
        <h1 tabIndex={-1}>DROME</h1>
        <p>
          75 days is a desert.
          <br />
          Jerome the camel walks it with you —
          <br />
          one honest day at a time.
        </p>
      </header>
      <p class="onboarding-what">
        <strong>Each day:</strong> a gallon of water, two workouts with one outdoors, ten pages, your own diet, no junk
        or alcohol, and a photo.
      </p>
      <p class="onboarding-care">This program is intense — its own creator says consult a physician first.</p>
      <div class="onboarding-go">
        <Trouble />
        <Primary
          label="Start Day 1"
          onClick={() => {
            edit({ startMode: 'today' })
            finishSetup()
          }}
        />
        <p class="foot">Day 1 is today. Free, no account. Change anything later.</p>
        <BringBack />
        {onHomeScreen() && <HaveDays class="btn outline" />}
      </div>
      <div class="onboarding-ways">
        <button type="button" class="btn outline" onClick={() => setUp('today')}>
          Set it up my way
        </button>
        <button type="button" class="btn outline" onClick={() => setUp('underway')}>
          I’ve already started
        </button>
      </div>
      <div class="onboarding-links">
        <button type="button" onClick={() => setInviting(true)}>
          I have an invite code
        </button>
        {!onHomeScreen() && <HaveDays class="" />}
        <Restore class="" whenReady={coreReady} onRestored={clear}>
          Restore a backup
        </Restore>
      </div>
      <p class="onboarding-legal">
        Not affiliated with any other program. <a href="/privacy/">Privacy</a>
      </p>
      {inviting && <InviteSheet onClose={() => setInviting(false)} />}
    </>
  )
}

function InviteSheet({ onClose }: { onClose: () => void }) {
  const [typed, setTyped] = useState('')
  const [wrong, setWrong] = useState(false)
  const submit = (event: Event) => {
    event.preventDefault()
    if (!enterInvite(typed)) setWrong(true)
  }
  return (
    <Sheet title="Join your friends" closeLabel="Cancel" onClose={onClose}>
      <form class="stack onboarding-invite" onSubmit={submit}>
        <label for="invite-code">Your friend’s code, or the whole link</label>
        <input
          id="invite-code"
          class="field"
          autofocus
          autocapitalize="characters"
          autocomplete="off"
          spellcheck={false}
          enterkeyhint="go"
          placeholder="ABCD2345"
          aria-invalid={wrong}
          aria-describedby="invite-note"
          value={typed}
          onInput={(event) => {
            setTyped(event.currentTarget.value)
            setWrong(false)
          }}
        />
        <p id="invite-note" class={`foot ${wrong ? 'wrong' : ''}`} role="status">
          {wrong
            ? 'That doesn’t look like an invite code. It has 6 to 12 letters and numbers.'
            : 'You’ll see who invited you before anything starts.'}
        </p>
        <button type="submit" class="btn primary" disabled={!typed.trim()}>
          Continue
        </button>
      </form>
    </Sheet>
  )
}

// MARK: page 2

function Part(props: { title: string; children: ComponentChildren }) {
  return (
    <section class="onboarding-part">
      <h2 class="section-label">{props.title}</h2>
      {props.children}
    </section>
  )
}

function Setup({ next }: { next: boolean }) {
  const d = draft.value
  const day = clampDay(d.underwayDay)
  // Before the core has loaded this is the calendar's date. The grid and the
  // challenge itself ask the core.
  const loaded = phase.value.at === 'ready'
  const today = useMemo(() => (loaded ? dayItIs(d.dayCutoffMinutes) : wallDate()), [loaded, d.dayCutoffMinutes])
  const catchUp = daysToCatchUp(d)
  const setRow = (key: number, part: { name?: string; oz?: string }) =>
    edit({ presets: d.presets.map((row) => (row.key === key ? { ...row, ...part } : row)) })
  const [added, setAdded] = useState<number | null>(null)

  return (
    // Enter in a field must not start the challenge: only the button does.
    <form class="onboarding-form" noValidate onSubmit={(event) => event.preventDefault()}>
      <h1 class="title" tabIndex={-1}>
        {next ? 'Set up your next 75' : 'Set up your 75'}
      </h1>

      <Part title="Start">
        <div class="onboarding-modes" role="radiogroup" aria-label="Start">
          {(['today', 'underway'] as const).map((mode) => (
            <label key={mode}>
              <input
                type="radio"
                name="start"
                checked={d.startMode === mode}
                onChange={() => edit({ startMode: mode })}
              />
              <span>{mode === 'today' ? 'Starting today' : 'Already underway'}</span>
            </label>
          ))}
        </div>
        {d.startMode === 'today' ? (
          <p class="foot">
            “Starting today” begins at Day 1. Already a few days in? Choose “Already underway” to set which day you’re
            on.
          </p>
        ) : (
          <>
            <div class="onboarding-day">
              <label for="setup-day">I’m on Day</label>
              <input
                id="setup-day"
                class="field num"
                inputMode="numeric"
                autocomplete="off"
                maxLength={2}
                value={d.underwayDay}
                onInput={(event) => edit({ underwayDay: event.currentTarget.value.replace(/\D/g, '') })}
                onBlur={() => edit({ underwayDay: String(clampDay(draft.value.underwayDay)) })}
              />
              <span>of {LENGTH_DAYS}</span>
            </div>
            <label class="onboarding-date">
              <span>My Day 1 was</span>
              <input
                type="date"
                class="field"
                min={startForDay(today, LENGTH_DAYS)}
                max={today}
                value={startForDay(today, day)}
                onChange={(event) => {
                  const picked = event.currentTarget.value
                  if (picked) edit({ underwayDay: String(dayForStart(today, picked)) })
                }}
              />
            </label>
            {catchUp > 0 && (
              <p class="foot">
                {catchUp === 1 ? 'You’ll catch up Day 1 next.' : `You’ll catch up Days 1–${catchUp} next — it takes about a minute.`}
              </p>
            )}
          </>
        )}
      </Part>

      <Part title="Your diet rule">
        <input
          class="field"
          aria-label="Your diet rule"
          placeholder="e.g. no junk, no alcohol"
          maxLength={500}
          enterkeyhint="next"
          value={d.diet}
          onInput={(event) => edit({ diet: event.currentTarget.value })}
        />
        <p class="foot">Written in your words. You check it off, you own it.</p>
      </Part>

      <Part title="Water goal">
        <div class="onboarding-goal">
          <input
            class="field num"
            aria-label="Water goal in ounces per day"
            inputMode="decimal"
            autocomplete="off"
            maxLength={6}
            value={d.goalOz}
            onInput={(event) => edit({ goalOz: event.currentTarget.value })}
          />
          <span>oz per day</span>
        </div>
        <p class="foot">128 oz = 1 gallon, the classic goal.</p>
      </Part>

      <Part title="Your containers">
        {d.presets.map((row) => {
          const oz = parseOz(row.oz)
          const half = row.name.trim() !== '' || row.oz.trim() !== ''
          const ok = !half || (row.name.trim() !== '' && oz !== null && oz > 0 && oz <= MAX_CONTAINER_OZ)
          return (
            <div class="onboarding-preset" key={row.key}>
              <input
                class="field"
                aria-label="Container name"
                placeholder="Container name"
                maxLength={60}
                autofocus={row.key === added}
                value={row.name}
                onInput={(event) => setRow(row.key, { name: event.currentTarget.value })}
              />
              <input
                class="field num"
                aria-label={`Ounces in ${row.name || 'this container'}`}
                placeholder="24"
                inputMode="decimal"
                autocomplete="off"
                maxLength={5}
                aria-invalid={!ok && row.oz.trim() !== ''}
                value={row.oz}
                onInput={(event) => setRow(row.key, { oz: event.currentTarget.value })}
              />
              <span>oz</span>
              <button
                type="button"
                class="icon-btn"
                aria-label={`Remove ${row.name || 'container'}`}
                onClick={() => edit({ presets: d.presets.filter((r) => r.key !== row.key) })}
              >
                <Icon name="minusCircle" />
              </button>
            </div>
          )
        })}
        <button
          type="button"
          class="onboarding-add"
          onClick={() => {
            const row = presetRow()
            setAdded(row.key)
            edit({ presets: [...d.presets, row] })
          }}
        >
          <Icon name="plusCircle" /> Add container
        </button>
        <p class="foot">One tap in the app logs a full container.</p>
      </Part>

      <Part title="Weekly extra">
        <label class="onboarding-extra">
          <span>
            <b>{JOB_EXTRA.name}</b>
            <small>An optional weekly goal: apply to one job a week</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            class="switch"
            checked={d.jobExtra}
            onChange={(event) => edit({ jobExtra: event.currentTarget.checked })}
          />
        </label>
      </Part>

      <div class="onboarding-bar">
        <Trouble />
        <Primary label={continueLabel(d)} onClick={finishSetup} />
        <button
          type="button"
          class="btn quiet"
          disabled={working.value !== null}
          onClick={() => {
            problem.value = null
            if (next) {
              clear()
              model.startingNext.value = false
            } else page.value = 'intro'
          }}
        >
          {next ? 'Cancel' : 'Back'}
        </button>
      </div>
    </form>
  )
}

// MARK: page 3

function CatchUpPage() {
  const today = gridToday.value!
  const startDate = startForDay(today, clampDay(draft.value.underwayDay))
  return (
    <>
      <h1 class="title" tabIndex={-1}>
        Catch up
      </h1>
      <p class="foot onboarding-from">
        Day 1 was {formatDate(startDate, { weekday: 'long', month: 'long', day: 'numeric' })}.
      </p>
      <BackfillView
        startDate={startDate}
        endDate={addDays(today, -1)}
        weeklyExtra={draft.value.jobExtra ? JOB_EXTRA : null}
        busy={working.value !== null}
        onDone={(days) => void go('start', () => start(days))}
      >
        <button
          type="button"
          class="btn quiet"
          disabled={working.value !== null}
          onClick={() => (page.value = 'setup')}
        >
          Back
        </button>
      </BackfillView>
    </>
  )
}
