// One day's pours and corrections, from ios/Drome/Views/PourLogList.swift: a
// quiet ledger, newest first, three rows tall. Swipe a row away or press its
// cross; removing a correction gives back the water it took off.

import { useLayoutEffect, useRef } from 'preact/hooks'
import { formatTime } from '../core/clock'
import type { WaterLogEntry } from '../core/types'
import { Icon } from '../ui/Icon'
import { oz } from './ounces'
import './PourLog.css'

export function PourLog(props: {
  /** Oldest first, as `model.waterLog` gives them. */
  entries: WaterLogEntry[]
  onRemove: (entry: WaterLogEntry) => void
  /** Shown when there is nothing: "No pours yet today." */
  empty: string
}) {
  const list = useRef<HTMLUListElement>(null)
  /** Which row a keyboard was on when it removed one. */
  const refocus = useRef<number | null>(null)
  const { entries } = props

  useLayoutEffect(() => {
    if (refocus.current === null) return
    const buttons = list.current!.querySelectorAll('button')
    const next = buttons[Math.min(refocus.current, buttons.length - 1)] ?? list.current!
    refocus.current = null
    next.focus()
  }, [entries.length])

  return (
    <ul ref={list} class="pours" tabIndex={-1}>
      {entries.length === 0 && <li class="pours-none">{props.empty}</li>}
      {[...entries].reverse().map((entry, i) => (
        <Row
          key={entry.event_uuid}
          entry={entry}
          onRemove={(byButton) => {
            if (byButton) refocus.current = i
            props.onRemove(entry)
          }}
        />
      ))}
    </ul>
  )
}

const SWIPE_START = 10
const SWIPE_REMOVE = 88

function Row({ entry, onRemove }: { entry: WaterLogEntry; onRemove: (byButton: boolean) => void }) {
  const row = useRef<HTMLDivElement>(null)
  const swipe = useRef<{ id: number; x: number; dx: number } | null>(null)
  const correction = entry.ml < 0
  const time = formatTime(entry.logged_at)

  const slide = (dx: number, settle = false) => {
    row.current!.style.transition = settle ? 'transform 0.2s var(--snappy)' : 'none'
    row.current!.style.transform = dx ? `translateX(${dx}px)` : ''
  }
  const move = (event: PointerEvent) => {
    const s = swipe.current
    if (!s || s.id !== event.pointerId) return
    s.dx = Math.min(0, event.clientX - s.x)
    if (s.dx > -SWIPE_START) return
    row.current!.setPointerCapture(s.id)
    slide(s.dx)
  }
  const end = (event: PointerEvent) => {
    const s = swipe.current
    if (!s || s.id !== event.pointerId) return
    swipe.current = null
    const remove = event.type === 'pointerup' && s.dx <= -SWIPE_REMOVE
    slide(remove ? -row.current!.offsetWidth : 0, true)
    if (remove) onRemove(false)
  }

  return (
    <li class="pour">
      <span class="pour-under" aria-hidden="true">
        Remove
      </span>
      <div
        ref={row}
        class="pour-row"
        onPointerDown={(event) => {
          if (event.pointerType !== 'mouse')
            swipe.current = { id: event.pointerId, x: event.clientX, dx: 0 }
        }}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={end}
      >
        <span class="pour-time num">{time}</span>
        {correction && <span class="pour-tag">correction</span>}
        {entry.retro && <span class="pour-tag">backdated</span>}
        <span class={`pour-oz num ${correction ? 'minus' : ''}`}>
          {correction ? `−${oz(-entry.ml)}` : `+${oz(entry.ml)}`} oz
        </span>
        <button
          type="button"
          class="icon-btn"
          aria-label={`Remove ${correction ? 'correction of' : ''} ${oz(Math.abs(entry.ml))} ounces at ${time}`.replace(/ {2,}/, ' ')}
          onClick={() => onRemove(true)}
        >
          <Icon name="close" size={16} />
        </button>
      </div>
    </li>
  )
}
