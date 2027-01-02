// Settings, from ios/Drome/Views/SettingsView.swift, section for section.
// Every change is saved by the core as it is made; what is typed keeps a "Set"
// or "Save" beside it until then. Reminders and widgets are not here: a
// browser has neither.

import { signal } from '@preact/signals'
import type { ComponentChildren } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { lastBackupAt, loadLastBackup } from '../backup'
import { formatDate, now } from '../core/clock'
import { mlFromFlOz, type ContainerPreset, type ExtraDef } from '../core/types'
import * as model from '../model'
import {
  backupStale,
  MAX_CONTAINER_OZ,
  openPastDays,
  ozText,
  parseOz,
  pickerOptions,
  readGoal,
  timeLabel,
} from '../setup'
import { Icon } from '../ui/Icon'
import { AccountSection } from './Account'
import { BackfillSheet } from './Backfill'
import { ChangeStartDaySheet } from './ChangeStartDay'
import { ExportBackupSheet, formatMoment } from './ExportBackup'
import { InstallHint } from './Install'
import { ResetSheet } from './ResetSheet'
import './Settings.css'

type Open = 'startDay' | 'backfill' | 'backup' | 'reset'

export function SettingsView() {
  const [open, setOpen] = useState<Open | null>(null)
  const close = () => setOpen(null)
  useEffect(() => void loadLastBackup(), [])

  const challenge = model.challenge.value
  const summary = model.summary.value
  const board = model.dayBoard.value
  if (!challenge || !summary || !board) return null

  const openDays = openPastDays(board.history, board.today.date)
  const hasPast = summary.today_raw_day_index > 1
  const last = lastBackupAt.value

  return (
    <div class="settings">
      <h1 class="title">Settings</h1>
      <div class="list">
        <Section title="Challenge">
          <div class="list-row">
            <span>Start date</span>
            <span class="value">{formatDate(challenge.start_date, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
          </div>
          <div class="list-row">
            <span>Progress</span>
            <strong class="settings-progress num">
              {model.startsInDays.value > 0
                ? `Starts in ${model.startsInDays.value} ${model.startsInDays.value === 1 ? 'day' : 'days'}`
                : `Day ${summary.today_day_index} of ${summary.length_days}`}
            </strong>
          </div>
          <button type="button" class="list-row settings-act" onClick={() => setOpen('startDay')}>
            <Icon name="calendar" /> Change start day
          </button>
          {hasPast && (
            <button type="button" class="list-row settings-act" onClick={() => setOpen('backfill')}>
              <Icon name="history" /> Catch up past days
              {openDays > 0 && <span class="value">{openDays} open</span>}
            </button>
          )}
          <div class="list-row">
            <span>Ruleset</span>
            <span class="value">{challenge.ruleset === 'purist' ? 'Purist' : 'Flexible'}</span>
          </div>
          <div class="list-row settings-soon">
            <span>Purist mode</span>
            <span class="value">Coming soon</span>
          </div>
        </Section>

        <WaterSection goalMl={board.today.water.goal_ml} />

        <Section
          title="Day rhythm"
          foot="Your day rolls over at this cutoff — a late night counts toward the day you lived it. Changes apply from today; past days keep the boundary they were lived under."
        >
          <TimePicker
            label="Day cutoff"
            value={challenge.day_cutoff_minutes}
            options={pickerOptions(0, 360, challenge.day_cutoff_minutes)}
            save={model.setDayCutoff}
          />
        </Section>
        <Section foot="Used for water pacing only — your goal is spread across these waking hours.">
          <TimePicker
            label="Waking start"
            value={challenge.waking_start_minutes}
            options={pickerOptions(240, 720, challenge.waking_start_minutes)}
            save={(minutes) => setWaking(minutes, challenge.waking_end_minutes)}
          />
          <TimePicker
            label="Waking end"
            value={challenge.waking_end_minutes}
            options={pickerOptions(900, 1380, challenge.waking_end_minutes)}
            save={(minutes) => setWaking(challenge.waking_start_minutes, minutes)}
          />
        </Section>

        <ExtrasSection />
        <AccountSection />

        <Section title="Reading" foot="Pages you log count toward the current book.">
          <TextRow
            label="Current book"
            value={challenge.current_book ?? ''}
            save={(title) => model.setCurrentBook(title.trim())}
          />
        </Section>
        <Section title="Diet" foot="Your rule, in your words. Changing it doesn’t rewrite past days.">
          <TextRow
            label="Diet description"
            value={challenge.diet_description ?? ''}
            save={model.setDietDescription}
            long
          />
        </Section>

        <Section title="Data">
          <button type="button" class="list-row settings-link" onClick={() => setOpen('backup')}>
            <span>
              Export & backup
              <small class={`num ${backupStale(last, now().epoch_secs) ? 'stale' : ''}`}>
                {last ? `Last backed up ${formatMoment(last)}` : 'Never backed up'}
              </small>
            </span>
            <Icon name="chevron" size={18} />
          </button>
        </Section>
        <InstallHint />

        <Section title="About">
          <div class="list-row">
            <span>Version</span>
            <span class="value">{version}</span>
          </div>
          <p class="list-row settings-note">
            Drome is an independent challenge tracker. It is not affiliated with, endorsed by, or connected to any other
            program or its creators.
          </p>
          <p class="list-row settings-note">
            Your data stays in this browser unless you export it, share it, or turn on an account.
          </p>
          <a class="list-row settings-link" href="/privacy/">
            <span>Privacy</span>
            <Icon name="chevron" size={18} />
          </a>
        </Section>

        <Section
          title="Start over"
          foot="Wipes this browser’s challenge, history, and photos, and returns Drome to its first screen."
        >
          <button
            type="button"
            class="list-row settings-reset"
            aria-label="Reset Drome"
            aria-description="Opens a confirmation to erase your challenge, logged history, and progress photos from this browser."
            onClick={() => setOpen('reset')}
          >
            Reset Drome…
          </button>
        </Section>
      </div>

      {open === 'startDay' && <ChangeStartDaySheet onClose={close} />}
      {open === 'backfill' && <BackfillSheet onClose={close} />}
      {open === 'backup' && <ExportBackupSheet onClose={close} />}
      {open === 'reset' && <ResetSheet onClose={close} />}
    </div>
  )
}

/** Which build this is, from its own file name: what to quote in a report. */
const version = /-([A-Z0-9]{8})\.js/i.exec(import.meta.url)?.[1] ?? 'preview'

const refuse = (why: string): false => {
  model.lastError.value = why
  return false
}

function setWaking(start: number, end: number): Promise<boolean> | false {
  if (start >= end) return refuse('The waking window must start before it ends.')
  return model.setWakingWindow(start, end)
}

function Section(props: { title?: string; foot?: string; side?: ComponentChildren; children: ComponentChildren }) {
  return (
    <section>
      {props.title && (
        <div class="settings-head">
          <h2 class="section-label list-head">{props.title}</h2>
          {props.side}
        </div>
      )}
      <div class="list-body">{props.children}</div>
      {props.foot && <p class="list-foot">{props.foot}</p>}
    </section>
  )
}

/** A field that follows the saved value until someone types in it. */
function useDraft(saved: string) {
  const [draft, setDraft] = useState(saved)
  const previous = useRef(saved)
  useEffect(() => {
    setDraft((now) => (now === previous.current ? saved : now))
    previous.current = saved
  }, [saved])
  return [draft, setDraft] as const
}

function TextRow(props: { label: string; value: string; save: (text: string) => Promise<boolean>; long?: boolean }) {
  const [draft, setDraft] = useDraft(props.value)
  const save = async (event: Event) => {
    event.preventDefault()
    if (draft !== props.value && (await props.save(draft))) setDraft(draft.trim())
  }
  const field = {
    class: 'settings-field',
    'aria-label': props.label,
    placeholder: props.label,
    value: draft,
    maxLength: props.long ? 500 : 200,
  }
  return (
    <form class="list-row settings-text" onSubmit={(event) => void save(event)}>
      {props.long ? (
        <textarea {...field} rows={2} onInput={(event) => setDraft(event.currentTarget.value)} />
      ) : (
        <input {...field} enterkeyhint="done" onInput={(event) => setDraft(event.currentTarget.value)} />
      )}
      {draft !== props.value && (
        <button type="submit" class="settings-save">
          Save
        </button>
      )}
    </form>
  )
}

function TimePicker(props: {
  label: string
  value: number
  options: number[]
  save: (minutes: number) => Promise<boolean> | false
}) {
  return (
    <label class="list-row settings-pick">
      <span>{props.label}</span>
      <select
        class="num"
        value={props.value}
        onChange={(event) => {
          const select = event.currentTarget
          // A refused change goes back to what is saved.
          void Promise.resolve(props.save(Number(select.value))).then((saved) => {
            if (!saved) select.value = String(props.value)
          })
        }}
      >
        {props.options.map((minutes) => (
          <option key={minutes} value={minutes}>
            {timeLabel(minutes)}
          </option>
        ))}
      </select>
    </label>
  )
}

// MARK: water

/** The containers as last edited here, until every save has landed, so that
 *  two quick edits cannot undo each other. */
const editing = signal<ContainerPreset[] | null>(null)
let saving = 0

async function savePresets(next: ContainerPreset[]): Promise<void> {
  editing.value = next.map((preset, index) => ({ ...preset, sort_order: index }))
  saving++
  await model.setPresets(editing.value)
  if (--saving === 0) editing.value = null
}

function WaterSection({ goalMl }: { goalMl: number }) {
  const [arranging, setArranging] = useState(false)
  const [added, setAdded] = useState<string | null>(null)
  const presets = editing.value ?? model.presets.value
  const current = () => editing.value ?? model.presets.value

  const change = (id: string, part: Partial<ContainerPreset>) =>
    void savePresets(current().map((p) => (p.id === id ? { ...p, ...part } : p)))
  const move = (id: string, by: -1 | 1) => {
    const next = [...current()]
    const from = next.findIndex((p) => p.id === id)
    const to = from + by
    if (from < 0 || !next[to]) return
    ;[next[from], next[to]] = [next[to]!, next[from]!]
    void savePresets(next)
  }
  const add = () => {
    const id = crypto.randomUUID()
    setAdded(id)
    setArranging(false)
    void savePresets([...current(), { id, name: 'New container', ml: mlFromFlOz(24), sort_order: 0 }])
  }

  return (
    <Section
      title="Water"
      side={
        presets.length > 0 && (
          <button type="button" class="settings-edit" onClick={() => setArranging(!arranging)}>
            {arranging ? 'Done' : 'Edit'}
            <span class="sr"> containers</span>
          </button>
        )
      }
      foot="1 gallon = 128 oz. Goal changes apply from today — past days keep the goal they were lived under. Tap Edit to remove or reorder containers."
    >
      <GoalRow goalMl={goalMl} />
      {presets.map((preset, index) =>
        arranging ? (
          <div class="list-row settings-arrange" key={preset.id}>
            <button
              type="button"
              class="icon-btn settings-remove"
              aria-label={`Remove ${preset.name}`}
              onClick={() => void savePresets(current().filter((p) => p.id !== preset.id))}
            >
              <Icon name="minusCircle" />
            </button>
            <span class="settings-name">{preset.name}</span>
            <span class="settings-unit num">{ozText(preset.ml)} oz</span>
            <button
              type="button"
              class="icon-btn settings-up"
              aria-label={`Move ${preset.name} up`}
              disabled={index === 0}
              onClick={() => move(preset.id, -1)}
            >
              <Icon name="chevron" size={18} />
            </button>
            <button
              type="button"
              class="icon-btn settings-down"
              aria-label={`Move ${preset.name} down`}
              disabled={index === presets.length - 1}
              onClick={() => move(preset.id, 1)}
            >
              <Icon name="chevron" size={18} />
            </button>
          </div>
        ) : (
          <PresetRow
            key={preset.id}
            preset={preset}
            isNew={preset.id === added}
            onChange={(part) => change(preset.id, part)}
          />
        ),
      )}
      <button type="button" class="list-row settings-act" onClick={add}>
        <Icon name="plus" /> Add container
      </button>
    </Section>
  )
}

function GoalRow({ goalMl }: { goalMl: number }) {
  const saved = ozText(goalMl)
  const [draft, setDraft] = useDraft(saved)
  const save = async (event: Event) => {
    event.preventDefault()
    if (draft === saved) return
    const goal = readGoal(draft)
    if ('problem' in goal) return void refuse(goal.problem)
    if (await model.setWaterGoal(goal.ml)) setDraft(ozText(goal.ml))
  }
  return (
    <form class="list-row settings-goal" onSubmit={(event) => void save(event)}>
      <label for="settings-goal">Daily goal</label>
      <input
        id="settings-goal"
        class="settings-field settings-oz num"
        inputMode="decimal"
        autocomplete="off"
        maxLength={6}
        value={draft}
        onInput={(event) => setDraft(event.currentTarget.value)}
      />
      <span class="settings-unit">oz</span>
      {draft !== saved && (
        <button type="submit" class="settings-save">
          Set
        </button>
      )}
    </form>
  )
}

/** Saved when the field is left or Enter is pressed. An empty name or amount
 *  goes back to what it was. */
function PresetRow(props: {
  preset: ContainerPreset
  isNew: boolean
  onChange: (part: Partial<ContainerPreset>) => void
}) {
  const { preset } = props
  const oz = ozText(preset.ml)
  const [name, setName] = useDraft(preset.name)
  const [amount, setAmount] = useDraft(oz)
  const first = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (!props.isNew) return
    first.current!.focus()
    first.current!.select()
  }, [])

  const saveName = () => {
    const tidy = name.trim()
    setName(tidy || preset.name)
    if (tidy && tidy !== preset.name) props.onChange({ name: tidy })
  }
  const saveAmount = () => {
    const typed = parseOz(amount)
    if (amount === oz) return
    if (!typed || typed > MAX_CONTAINER_OZ) {
      setAmount(oz)
      if (typed) refuse(`A container can hold at most ${MAX_CONTAINER_OZ} ounces.`)
      return
    }
    props.onChange({ ml: Math.max(1, mlFromFlOz(typed)) })
  }

  return (
    <form
      class="list-row settings-preset"
      onSubmit={(event) => {
        event.preventDefault()
        ;(document.activeElement as HTMLElement | null)?.blur()
      }}
    >
      <input
        ref={first}
        class="settings-field"
        aria-label="Container name"
        placeholder="Name"
        maxLength={60}
        value={name}
        onInput={(event) => setName(event.currentTarget.value)}
        onBlur={saveName}
      />
      <input
        class="settings-field settings-oz num"
        aria-label={`Ounces in ${preset.name}`}
        inputMode="decimal"
        autocomplete="off"
        maxLength={5}
        value={amount}
        onInput={(event) => setAmount(event.currentTarget.value)}
        onBlur={saveAmount}
      />
      <span class="settings-unit">oz</span>
      <button type="submit" class="sr" tabIndex={-1}>
        Save container
      </button>
    </form>
  )
}

// MARK: extras

function ExtrasSection() {
  void model.revision.value
  const extras: ExtraDef[] = model.extraDefs()
  if (!extras.length) return null
  return (
    <Section title="Extras" foot="Extras never gate your day. Weekly extras get their own smaller moment.">
      {extras.map((extra) => (
        <label class="list-row settings-extra" key={extra.id}>
          <span>
            {extra.name}
            <small>{extra.cadence === 'weekly' ? 'Weekly' : 'Daily'}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            class="switch"
            checked={extra.enabled}
            onChange={(event) => {
              const box = event.currentTarget
              void model.setExtraEnabled(extra.id, box.checked).then((saved) => {
                if (!saved) box.checked = extra.enabled
              })
            }}
          />
        </label>
      ))}
    </Section>
  )
}
