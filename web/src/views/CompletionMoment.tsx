// The end of a finished day, from ios/Drome/Views/CompletionMomentView.swift:
// shown once, when a log makes a day fully complete. A weight-plate slam, not a
// party popper. No confetti, and nothing like it for a part of a day. The
// weekly extra gets a small quiet card instead.

import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { haptic } from '../ui/haptic'
import { useModal } from '../ui/Sheet'
import { play, still, type Spring } from '../ui/spring'
import './CompletionMoment.css'

/** Half the height the button takes up, as in CompletionMoment.css. */
const LIFT = 46

// MARK: timings

/** What each step shows, and how long the one before it holds, in ms. */
const STEPS = [
  { show: 'day', after: 150, buzz: 30 },
  { show: 'done', after: 550, buzz: [12, 60, 20] },
  { show: 'run', after: 600, buzz: 0 },
  { show: 'seal', after: 600, buzz: 14 },
  { show: 'card', after: 600, buzz: 0 },
] as const
const SETTLED = STEPS.length

const SLAM: Spring = { response: 0.28, damping: 0.62 }
const SEAL: Spring = { response: 0.35, damping: 0.55 }
const SETTLE: Spring = { response: 0.45, damping: 0.85 }
const FADE: Spring = { response: 0.4, damping: 0.99 }
const WEEKLY: Spring = { response: 0.35, damping: 0.8 }

const ENTRANCE = [
  { spring: SLAM, scale: 1.55 },
  { spring: SLAM, scale: 1.55 },
  { spring: FADE, scale: 1 },
  { spring: SEAL, scale: 1.45 },
]

/** From `scale` and nothing down to its own size, landing with the spring. */
const land = (scale: number) => (p: number) => ({
  transform: `scale(${scale + (1 - scale) * p})`,
  opacity: Math.min(1, Math.max(0, p)),
})

export function CompletionMoment(props: { dayIndex: number; currentRun: number; onDismiss: () => void }) {
  const [step, setStep] = useState(() => (still() ? SETTLED : 0))
  /** Night fades into the day board rather than switching off. */
  const leave = () => {
    const night = ref.current
    if (!night?.animate || still()) return props.onDismiss()
    night.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, fill: 'forwards' }).onfinish = props.onDismiss
  }
  const ref = useModal(leave)
  const parts = [useRef<HTMLElement>(null), useRef<HTMLElement>(null), useRef<HTMLElement>(null), useRef<HTMLElement>(null)]
  const body = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const drawn = useRef(step)
  /** A tap jumps to the card, all together and without the buzzes. */
  const skipped = useRef(false)

  useEffect(() => {
    if (step === SETTLED) {
      if (drawn.current === SETTLED && still()) haptic([12, 60, 20])
      button.current!.focus({ preventScroll: true })
      return
    }
    const timer = setTimeout(() => {
      if (STEPS[step]!.buzz) haptic(STEPS[step]!.buzz as number | number[])
      setStep(step + 1)
    }, STEPS[step]!.after)
    return () => clearTimeout(timer)
  }, [step])

  useLayoutEffect(() => {
    const from = drawn.current
    drawn.current = step
    if (from === step) return
    for (let i = from; i < Math.min(step, ENTRANCE.length); i++) {
      const { spring, scale } = ENTRANCE[i]!
      play(parts[i]!.current, skipped.current ? SETTLE : spring, land(scale))
    }
    if (step < SETTLED) return
    // The words sat in the middle of the night; the button moves them up.
    play(body.current, SETTLE, (p) => ({ transform: `translateY(${LIFT * (1 - p)}px)` }))
    play(card.current, SETTLE, (p) => ({ opacity: Math.min(1, p) }))
    play(button.current, SETTLE, (p) => ({ opacity: Math.min(1, p) }))
  }, [step])

  const tap = () => {
    if (step === SETTLED) return leave()
    skipped.current = true
    setStep(SETTLED)
  }
  const run = props.currentRun === 1 ? 'RUN: 1 DAY' : `RUN: ${props.currentRun} DAYS`
  const shown = (i: number) => (step > i ? '' : 'waiting')
  return (
    <dialog
      ref={ref}
      class="moment night"
      aria-label={`Day ${props.dayIndex} done`}
      tabIndex={-1}
      onClick={tap}
      onKeyDown={(event) => {
        if (step === SETTLED || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        tap()
      }}
    >
      <div class={`moment-in ${step === SETTLED ? 'settled' : ''}`}>
        <div ref={card} class={`moment-card ${step === SETTLED ? '' : 'waiting'}`} />
        <div ref={body} class="moment-body">
          <p ref={parts[0] as never} class={`moment-day num ${shown(0)}`}>
            DAY {props.dayIndex}
          </p>
          <p ref={parts[1] as never} class={`moment-done ${shown(1)}`}>
            DONE.
          </p>
          <p ref={parts[2] as never} class={`moment-run num ${shown(2)}`}>
            {run}
          </p>
          <div ref={parts[3] as never} class={`moment-seal ${shown(3)}`}>
            <Seal size={88} />
          </div>
          <button ref={button} type="button" class={`btn primary moment-onward ${step === SETTLED ? '' : 'waiting'}`}>
            ONWARD
          </button>
        </div>
      </div>
    </dialog>
  )
}

/** Small on purpose, and always after a day's own moment. */
export function WeeklyMoment(props: { weekIndex: number; extraName: string; onDismiss: () => void }) {
  const ref = useModal(props.onDismiss)
  const card = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    haptic(8)
    play(card.current, WEEKLY, land(0.94))
  }, [])
  return (
    <dialog
      ref={ref}
      class="moment-week"
      aria-label={`Week ${props.weekIndex}: ${props.extraName} done`}
      onClick={(event) => event.target === ref.current && props.onDismiss()}
    >
      <div ref={card} class="moment-week-card">
        <Seal size={40} />
        <div>
          <p class="moment-week-title num">WEEK {props.weekIndex}</p>
          <p class="moment-week-line">{props.extraName} — done.</p>
        </div>
        <button type="button" onClick={props.onDismiss}>
          OK
        </button>
      </div>
    </dialog>
  )
}

/** Two rings and a check, like a rubber stamp that landed slightly askew. */
function Seal({ size }: { size: number }) {
  return (
    <svg class="moment-mark" width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="47.75" stroke-width="4.5" />
      <circle cx="50" cy="50" r="40" stroke-width="2" opacity="0.45" />
      <path d="M26.6 52.6l17.2 15.6 29.6-36.4" stroke-width="7.5" />
    </svg>
  )
}
