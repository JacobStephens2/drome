// Water, from ios/Drome/Views/WaterView.swift: what is left, Jerome filling
// up, an honest pace line, one-tap containers, any other amount, and undo.
//
// Every pour goes through the model's check-then-confirm flow. A warned one
// needs an explicit "Log anyway" and is never celebrated, and this screen never
// cheers late-night catch-up.

import { signal } from '@preact/signals'
import { useEffect, useRef, useState } from 'preact/hooks'
import { ML_PER_GALLON, flOz, mlFromFlOz, type WaterState } from '../core/types'
import * as model from '../model'
import { haptic } from '../ui/haptic'
import { Icon } from '../ui/Icon'
import { Jerome } from '../ui/Jerome'
import { Sheet } from '../ui/Sheet'
import { commits, oz, ozToGo, paceText, previewMl, signedOz } from './ounces'
import { PourLog } from './PourLog'
import { useOneAtATime } from './useOneAtATime'
import './Water.css'

/** The largest custom amount in one entry. */
const MAX_CUSTOM_OZ = 200

/** Whether water was ever logged with Jerome: retires the hint. Null until
 *  the store answers, so the hint never flashes. */
const hasPoured = signal<boolean | null>(null)

/** The last water log before a pour with Jerome that was warned about. If the
 *  person chooses "Log anyway", that counts as having poured with him. */
let warnedAfter: { uuid: string | null } | null = null

function retireHint(): void {
  hasPoured.value = true
  void model.openStore().setSetting('hasDragPoured', true).catch(() => {})
}

/** A pour from a button. */
function log(ml: number): void {
  warnedAfter = null
  void model.logWater(ml)
}

export function WaterSheet({ onClose }: { onClose: () => void }) {
  const [custom, setCustom] = useState(false)
  const oneAtATime = useOneAtATime()
  const water = model.water.value
  const today = model.today.value

  useEffect(() => {
    void model.openStore().setting<boolean>('hasDragPoured').then((value) => (hasPoured.value = !!value), () => undefined)
  }, [])

  if (!water || !today) return null
  const met = water.goal_ml > 0 && water.remaining_ml <= 0
  const tone = met ? 'met' : water.discourage_catch_up ? 'late' : ''
  return (
    <>
      <Sheet
        title="Water"
        onClose={onClose}
        class="water-sheet"
        left={<span class="water-day num">DAY {today.day_index}</span>}
      >
        <Counter water={water} met={met} />
        <PourableJerome water={water} met={met} />
        <p class={`water-pace num ${tone}`}>{paceText(water)}</p>

        {model.presets.value.length > 0 && (
          <div class="water-presets">
            {model.presets.value.map((preset) => (
              <button
                key={preset.id}
                type="button"
                aria-label={`Log ${preset.name}, ${oz(preset.ml)} ounces`}
                onClick={() => log(preset.ml)}
              >
                <b class="num">+{oz(preset.ml)} oz</b>
                <span>{preset.name}</span>
              </button>
            ))}
          </div>
        )}

        <h3 class="section-label water-label">Today’s pours</h3>
        <Pours date={today.date} />

        <div class="water-actions">
          <button type="button" class="btn outline" onClick={() => setCustom(true)}>
            <Icon name="plus" size={18} /> Custom
          </button>
          {model.lastWaterEventUuid.value && (
            <button type="button" class="btn outline" onClick={() => void oneAtATime(model.undoLastWater)}>
              <Icon name="undo" size={18} /> Undo last
            </button>
          )}
        </div>
      </Sheet>
      {custom && (
        <CustomAmount
          onClose={() => setCustom(false)}
          onLog={(ounces) => {
            // The sheet goes first, so a warning can come up over this one.
            setCustom(false)
            log(mlFromFlOz(ounces))
          }}
        />
      )}
    </>
  )
}

function Counter({ water, met }: { water: WaterState; met: boolean }) {
  return (
    <div class="water-counter" role="status">
      {met ? (
        <p class="water-done">{water.goal_ml === ML_PER_GALLON ? 'GALLON. DONE.' : 'GOAL. DONE.'}</p>
      ) : water.final_ounce ? (
        <p class="water-final">Almost. Drink the final ounce.</p>
      ) : (
        <p>
          <span class="counter">{ozToGo(water.total_ml, water.goal_ml)}</span>{' '}
          <span class="water-to-go">oz to go</span>
        </p>
      )}
      <p class="water-total num">
        {oz(water.total_ml)} of {oz(water.goal_ml)} oz
      </p>
    </div>
  )
}

function Pours({ date }: { date: string }) {
  model.revision.value
  return (
    <PourLog
      entries={model.waterLog(date)}
      empty="No pours yet today."
      onRemove={(entry) => void model.revoke(entry.event_uuid)}
    />
  )
}

// MARK: drag to pour

const DRAG_STARTS = 8
/** A tick each time the previewed amount crosses this many ounces. */
const TICK_OZ = 8

interface Preview {
  ml: number
  /** What was logged when the preview was made. Frozen while it is being
   *  saved, so Jerome never counts the same water twice. */
  total: number
  by: 'drag' | 'keys'
}

/** Jerome's water line follows a finger: up pours, down takes back water that
 *  was recorded by mistake. Nothing is logged, and no counter moves, until it
 *  lets go. With a keyboard he is a slider: arrows move the line, Enter logs. */
function PourableJerome({ water, met }: { water: WaterState; met: boolean }) {
  const [preview, setPreviewState] = useState<Preview | null>(null)
  /** The same, readable by a release that comes before the next redraw. */
  const latest = useRef<Preview | null>(null)
  const setPreview = (next: Preview | null) => setPreviewState((latest.current = next))
  const drag = useRef<{ id: number; x: number; y: number; height: number; moving: boolean } | null>(null)
  const tick = useRef(0)
  const saving = useRef(false)

  const last = model.lastWaterEventUuid.value
  useEffect(() => {
    if (warnedAfter && last && last !== warnedAfter.uuid) {
      warnedAfter = null
      retireHint()
    }
  }, [last])

  const settle = () => {
    drag.current = null
    tick.current = 0
    if (!saving.current) setPreview(null)
  }
  const show = (ounces: number, by: Preview['by']) => {
    const ml = previewMl(ounces, water)
    setPreview({ ml, total: water.total_ml, by })
    const step = Math.trunc(Math.sign(ml) * (oz(Math.abs(ml)) / TICK_OZ))
    if (step !== tick.current && ml !== 0) haptic(8)
    tick.current = step
  }
  const release = async () => {
    drag.current = null
    const preview = latest.current
    if (!preview || saving.current) return
    if (!commits(preview.ml, water)) return settle()
    saving.current = true
    const before = model.lastWaterEventUuid.value
    warnedAfter = null
    if (preview.ml < 0) await model.logWaterAdjustment(preview.ml)
    else {
      await model.logWater(preview.ml)
      if (model.pendingChug.value) warnedAfter = { uuid: before }
      else if (model.lastWaterEventUuid.value !== before) retireHint()
    }
    saving.current = false
    settle()
  }

  const down = (event: PointerEvent) => {
    if (event.button !== 0 || drag.current || saving.current || water.goal_ml <= 0) return
    const box = event.currentTarget as HTMLElement
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, height: box.clientHeight, moving: false }
    box.setPointerCapture(event.pointerId)
  }
  const move = (event: PointerEvent) => {
    const d = drag.current
    if (!d || d.id !== event.pointerId || !d.height) return
    if (!d.moving && Math.hypot(event.clientX - d.x, event.clientY - d.y) < DRAG_STARTS) return
    d.moving = true
    show(((d.y - event.clientY) / d.height) * flOz(water.goal_ml), 'drag')
  }
  const up = (event: PointerEvent) => {
    if (drag.current?.id !== event.pointerId) return
    if (drag.current.moving) void release()
    else drag.current = null
  }
  const lost = (event: PointerEvent) => {
    // A call, a system gesture, another window: nothing was poured.
    if (drag.current?.id === event.pointerId) settle()
  }

  const key = (event: KeyboardEvent) => {
    if (saving.current || event.ctrlKey || event.metaKey || event.altKey) return
    const goal = oz(water.goal_ml)
    const ml = latest.current?.ml ?? 0
    const at = Math.sign(ml) * oz(Math.abs(ml))
    const to: Record<string, number> = {
      ArrowUp: at + 1, ArrowRight: at + 1, ArrowDown: at - 1, ArrowLeft: at - 1,
      PageUp: at + TICK_OZ, PageDown: at - TICK_OZ, Home: -goal, End: goal,
    }
    if (event.key in to) show(to[event.key]!, 'keys')
    else if (event.key === 'Enter' || event.key === ' ') void release()
    // Puts the line back. Without one, Escape closes the sheet as usual.
    else if (event.key === 'Escape' && latest.current) settle()
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  const shown = preview ?? { ml: 0, total: water.total_ml, by: 'drag' }
  const pending = preview !== null && commits(shown.ml, water)
  const fill = water.goal_ml > 0 ? (shown.total + shown.ml) / water.goal_ml : 0
  const percent = Math.round(Math.min(1, Math.max(0, fill)) * 100)
  return (
    <>
      <div class="water-jerome">
        <div
          class="water-grab"
          role="slider"
          tabIndex={0}
          aria-label="Jerome the camel"
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={oz(water.goal_ml)}
          aria-valuenow={Math.min(oz(water.goal_ml), oz(shown.total + shown.ml))}
          aria-valuetext={pending ? `${signedOz(shown.ml)}, press Enter to log` : `${percent} percent full of water`}
          aria-describedby="water-how"
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={lost}
          onLostPointerCapture={lost}
          onKeyDown={key}
          onBlur={() => preview?.by === 'keys' && settle()}
          // A screen reader's double tap, which sends no key.
          onClick={() => preview?.by === 'keys' && void release()}
        >
          <Jerome fill={fill} celebrating={met} decorative />
        </div>
        {pending && (
          <div class="water-pill num">
            {signedOz(shown.ml)}
            {shown.by === 'keys' && <small>Enter to log</small>}
          </div>
        )}
      </div>
      <p id="water-how" class="sr">
        Drag up to pour water, or drag down to remove water recorded by mistake. With a keyboard, use
        the arrow keys, then Enter. The buttons below log preset amounts.
      </p>
      {hasPoured.value === false && <p class="water-hint">Drag Jerome up to add water</p>}
    </>
  )
}

// MARK: any other amount

function CustomAmount({ onClose, onLog }: { onClose: () => void; onLog: (ounces: number) => void }) {
  const [text, setText] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const amount = /^\d+$/.test(text) && +text > 0 && +text <= MAX_CUSTOM_OZ ? +text : null
  useEffect(() => field.current?.focus(), [])
  return (
    <Sheet title="Custom amount" closeLabel="Cancel" onClose={onClose} class="water-custom">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (amount) onLog(amount)
        }}
      >
        <label class="water-amount">
          <input
            ref={field}
            inputMode="numeric"
            autocomplete="off"
            maxLength={3}
            placeholder="0"
            aria-label="Amount in ounces"
            value={text}
            onInput={(event) => {
              const digits = event.currentTarget.value.replace(/\D/g, '')
              event.currentTarget.value = digits
              setText(digits)
            }}
          />
          <span>oz</span>
        </label>
        {+text > MAX_CUSTOM_OZ && <p class="water-hint">Up to {MAX_CUSTOM_OZ} oz at a time.</p>}
        <button type="submit" class="btn water num" disabled={!amount}>
          {amount ? `Log ${amount} oz` : 'Log'}
        </button>
      </form>
    </Sheet>
  )
}
