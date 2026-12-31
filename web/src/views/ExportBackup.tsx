// Export and backup, from ios/Drome/Views/ExportBackupView.swift: the full
// history as JSON or a spreadsheet, a backup with a "last backed up" line, and
// restoring one. The files go only where the person sends them.

import type { ComponentChildren } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import {
  exportFile,
  lastBackupAt,
  loadLastBackup,
  NotABackup,
  readBackup,
  replaceWith,
  sameChallenge,
  type Backup,
  type ExportKind,
} from '../backup'
import { formatDate, now } from '../core/clock'
import type { ChallengeSummary } from '../core/types'
import * as model from '../model'
import { session } from '../net/session'
import { backupDetail, backupStale, daysPhrase } from '../setup'
import { Icon } from '../ui/Icon'
import { Dialog, Sheet } from '../ui/Sheet'
import './ExportBackup.css'

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** "Dec 31, 2026, 4:05 PM" */
export const formatMoment = (secs: number): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(secs * 1000),
  )

const shortDate = (date: string) =>
  formatDate(date, { month: 'short', day: 'numeric', year: 'numeric' })

export function ExportBackupSheet({ onClose }: { onClose: () => void }) {
  const [problem, setProblem] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  useEffect(() => void loadLastBackup(), [])

  const last = lastBackupAt.value
  const at = now().epoch_secs
  const stale = backupStale(last, at)

  const send = async (kind: ExportKind) => {
    setSaved(null)
    try {
      const how = await exportFile(kind)
      if (how) setSaved(how === 'shared' ? 'Saved.' : 'Saved to this browser’s downloads.')
    } catch (error) {
      setProblem(errorText(error))
    }
  }

  return (
    <Sheet title="Export & Backup" onClose={onClose}>
      <div class="list export">
        <section>
          <h3 class="section-label list-head">Export</h3>
          <div class="list-body">
            <button type="button" class="list-row export-act" onClick={() => void send('json')}>
              <Icon name="doc" /> Export JSON (full history)
            </button>
            <button type="button" class="list-row export-act" onClick={() => void send('csv')}>
              <Icon name="table" /> Export CSV (spreadsheet)
            </button>
          </div>
          <p class="list-foot">An export goes only where you send it.</p>
        </section>

        <section>
          <h3 class="section-label list-head">Backup</h3>
          <div class="list-body">
            <div class={`list-row export-last ${stale ? 'stale' : ''}`}>
              {stale && <Icon name="warning" />}
              <div>
                <strong class="num">{last ? `Last backed up: ${formatMoment(last)}` : 'Never backed up'}</strong>
                <p>{backupDetail(last, at)}</p>
              </div>
            </div>
            <button type="button" class="list-row export-act" onClick={() => void send('backup')}>
              <Icon name="download" /> <b>Back up now</b>
            </button>
          </div>
          <p class="list-foot">
            A backup on this device doesn’t survive losing the device — keep it in cloud storage or send it to
            yourself. Backups never include progress photos.
          </p>
        </section>

        <section>
          <h3 class="section-label list-head">Restore</h3>
          <div class="list-body">
            <Restore class="list-row export-act">
              <Icon name="history" /> Restore from backup
            </Restore>
          </div>
          <p class="list-foot">
            Loads a JSON backup made by Drome in a browser or on a phone. You’ll see what’s in it before anything
            changes.
          </p>
        </section>
      </div>
      <p class={saved ? 'export-saved' : 'sr'} role="status">
        {saved && (
          <>
            <Icon name="checkCircle" size={20} /> {saved}
          </>
        )}
      </p>
      {problem && (
        <Dialog
          title="Couldn’t export"
          message={problem}
          actions={[{ label: 'OK', run: () => setProblem(null), kind: 'primary' }]}
        />
      )}
    </Sheet>
  )
}

// MARK: restoring

type Step =
  | { at: 'idle' }
  | { at: 'reading' }
  | { at: 'offer'; backup: Backup }
  | { at: 'problem'; text: string }
  | { at: 'done' }

/** A button that opens a backup file, says exactly what restoring it will do,
 *  and does it after a yes. `whenReady` waits for the core on the first screen
 *  and answers false when it did not load (the screen says why). */
export function Restore(props: {
  class: string
  children: ComponentChildren
  whenReady?: () => Promise<boolean>
  onRestored?: () => void
}) {
  const [step, setStep] = useState<Step>({ at: 'idle' })
  const input = useRef<HTMLInputElement>(null)
  const idle = () => setStep({ at: 'idle' })

  const read = async () => {
    const file = input.current!.files?.[0]
    if (!file) return
    setStep({ at: 'reading' })
    try {
      const text = await file.text()
      input.current!.value = '' // The same file can be picked again.
      if (props.whenReady && !(await props.whenReady())) return idle()
      setStep({ at: 'offer', backup: readBackup(file.name, text) })
    } catch (error) {
      setStep({
        at: 'problem',
        text: error instanceof NotABackup ? error.message : `Couldn’t read that file: ${errorText(error)}`,
      })
    }
  }

  return (
    <>
      <button
        type="button"
        class={props.class}
        aria-busy={step.at === 'reading'}
        disabled={step.at === 'reading'}
        onClick={() => input.current!.click()}
      >
        {step.at === 'reading' ? 'Opening the backup…' : props.children}
      </button>
      <input
        ref={input}
        type="file"
        accept=".json,application/json,text/plain"
        aria-label="Backup file"
        hidden
        onChange={() => void read()}
        // Closing the file picker must not close the sheet around it.
        onCancel={(event) => event.stopPropagation()}
      />
      {step.at === 'offer' && (
        <RestoreOffer
          backup={step.backup}
          onClose={idle}
          onProblem={(text) => setStep({ at: 'problem', text })}
          onDone={() => {
            setStep({ at: 'done' })
            props.onRestored?.()
          }}
        />
      )}
      {step.at === 'problem' && (
        <Dialog
          title="Couldn’t restore"
          message={step.text.includes('Nothing was changed') ? step.text : `${step.text} Nothing was changed.`}
          actions={[{ label: 'OK', run: idle, kind: 'primary' }]}
        />
      )}
      {step.at === 'done' && (
        <Dialog
          title="Backup restored"
          message="Your history is back in this browser."
          actions={[{ label: 'OK', run: idle, kind: 'primary' }]}
        />
      )}
    </>
  )
}

function Facts({ title, summary, made }: { title: string; summary: ChallengeSummary; made?: number | null }) {
  const raw = summary.today_raw_day_index
  return (
    <div class="tile restore-facts">
      <h3 class="section-label">{title}</h3>
      <dl class="num">
        <dt>Started</dt>
        <dd>{shortDate(summary.start_date)}</dd>
        <dt>Today is</dt>
        <dd>
          {raw < 1
            ? 'before Day 1'
            : raw > summary.length_days
              ? `after Day ${summary.length_days}`
              : `Day ${raw} of ${summary.length_days}`}
        </dd>
        <dt>Days complete</dt>
        <dd>{summary.days_complete_count}</dd>
        {made && (
          <>
            <dt>Backup made</dt>
            <dd>{formatMoment(made)}</dd>
          </>
        )}
      </dl>
    </div>
  )
}

function RestoreOffer(props: {
  backup: Backup
  onClose: () => void
  onProblem: (text: string) => void
  onDone: () => void
}) {
  const { backup } = props
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [lastCheck, setLastCheck] = useState(false)
  // What is here now, as it was when the question was asked.
  const [here] = useState(() => model.summary.value)
  const [same] = useState(() => sameChallenge(backup))
  const lived = here ? Math.max(here.today_day_index, here.today_raw_day_index) : 0

  const restore = async () => {
    setBusy(true)
    try {
      if (here) {
        // A failed save has already said so, and nothing was touched.
        if (await replaceWith(backup)) props.onDone()
        else props.onClose()
      } else {
        await model.importBackup(backup.snapshot)
        props.onDone()
      }
    } catch (error) {
      props.onProblem(errorText(error))
    }
  }
  const saveFirst = async () => {
    try {
      if (await exportFile('backup')) setSaved(true)
    } catch (error) {
      props.onProblem(errorText(error))
    }
  }

  return (
    <Sheet title="Restore from backup" closeLabel="Cancel" onClose={props.onClose}>
      <div class="stack restore">
        <Facts title="In the backup" summary={backup.summary} made={backup.savedAt} />
        {here ? (
          <>
            <Facts title="In this browser now" summary={here} />
            <p>
              Restoring <strong>replaces what’s here</strong>, {daysPhrase(lived)}, with what’s in the backup. There is no
              undo.{' '}
              {same
                ? 'Photos aren’t part of a backup, so the ones in this browser stay as they are.'
                : 'Photos aren’t part of a backup, and the ones in this browser belong to the challenge being replaced: they are deleted.'}
            </p>
            {same && session.value && (
              <p>Your account still has every day of this challenge, so newer days come back at the next sync.</p>
            )}
            <button type="button" class="btn primary" onClick={() => void saveFirst()}>
              <Icon name="download" /> Back up what’s here first
            </button>
            {saved && (
              <p class="export-saved" role="status">
                <Icon name="checkCircle" size={20} /> Backup saved.
              </p>
            )}
            <button type="button" class="btn outline restore-replace" disabled={busy} onClick={() => setLastCheck(true)}>
              Replace with this backup
            </button>
          </>
        ) : (
          <>
            <p>
              This loads the full history from your backup file into this browser. Photos aren’t part of a backup: those
              days keep their check, without the picture.
            </p>
            <button type="button" class="btn primary" disabled={busy} aria-busy={busy} onClick={() => void restore()}>
              {busy ? 'Restoring…' : 'Restore'}
            </button>
          </>
        )}
      </div>
      {lastCheck && here && (
        <Dialog
          title="Last check"
          message={`${lived === 1 ? '1 day' : `${lived} days`} in this browser will be replaced by the backup.${
            saved ? '' : ' Anything that isn’t in a backup is gone for good.'
          }`}
          actions={[
            {
              label: 'Replace',
              kind: 'danger',
              run: () => {
                setLastCheck(false)
                void restore()
              },
            },
            { label: 'Cancel', run: () => setLastCheck(false) },
          ]}
        />
      )}
    </Sheet>
  )
}
