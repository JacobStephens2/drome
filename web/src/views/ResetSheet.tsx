// "Start over", from ios/Drome/Views/ResetSheet.swift: the one flow that
// deletes everything. It says exactly what goes, with the real number, offers
// a backup first, and asks twice. The nudge informs; it never blocks.

import { useEffect, useState } from 'preact/hooks'
import { tab } from '../App'
import { exportFile, lastBackupAt, loadLastBackup } from '../backup'
import { now } from '../core/clock'
import * as model from '../model'
import { session } from '../net/session'
import { backupWarning, daysPhrase } from '../setup'
import { Icon } from '../ui/Icon'
import { Dialog, Sheet } from '../ui/Sheet'
import './ResetSheet.css'

export function ResetSheet({ onClose }: { onClose: () => void }) {
  const [exported, setExported] = useState(false)
  const [lastCheck, setLastCheck] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  useEffect(() => void loadLastBackup(), [])

  // Not clamped to 75, and counting days without a log: too many is the safe
  // direction for a warning about deleting.
  const summary = model.summary.value
  const days = summary ? Math.max(summary.today_day_index, summary.today_raw_day_index) : null

  const save = async () => {
    try {
      if (await exportFile('backup')) setExported(true)
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
    }
  }
  const erase = async () => {
    setLastCheck(false)
    setBusy(true)
    // On success the first screen takes over and this sheet goes with it.
    if (await model.resetEverything()) {
      lastBackupAt.value = null
      tab.value = 'today'
    } else onClose()
  }

  const what =
    days === null
      ? 'Everything, including every progress photo,'
      : `${days === 1 ? '1 day' : `${days} days`} and every progress photo`
  const warning = backupWarning(lastBackupAt.value, now().epoch_secs, exported)

  return (
    <Sheet title="Reset Drome?" bare onClose={onClose}>
      <div class="stack reset">
        <p class="title" aria-hidden="true">
          Reset Drome?
        </p>
        <p>
          Your challenge, {daysPhrase(days)}, and every progress photo in this browser. There is no undo. Photos are
          never part of a backup — a reset deletes them for good.
        </p>
        {session.value && (
          <p>
            You stay signed in, and the copy in your account isn’t touched. To erase that too, delete the account under
            Account first.
          </p>
        )}
        <button type="button" class="btn primary" disabled={busy} onClick={() => void save()}>
          <Icon name="download" /> Export a backup first
        </button>
        {exported && (
          <p class="reset-saved" role="status">
            <Icon name="checkCircle" size={18} /> Backup saved.
          </p>
        )}
        <button type="button" class="btn outline reset-delete" disabled={busy} aria-busy={busy} onClick={() => setLastCheck(true)}>
          {busy ? 'Deleting…' : 'Delete everything'}
        </button>
        <button type="button" class="btn outline" aria-label="Cancel, keep everything" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <p class="foot reset-note">
          After a reset you can restore this backup from the first screen. Backups never include progress photos.
        </p>
      </div>
      {lastCheck && (
        <Dialog
          title="Last check"
          message={`${what} will be permanently deleted.${warning ? ` ${warning}` : ''}`}
          actions={[
            { label: 'Delete everything', kind: 'danger', run: () => void erase() },
            { label: 'Cancel', run: () => setLastCheck(false) },
          ]}
        />
      )}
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
