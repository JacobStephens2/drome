// Backups in and out of the browser: the core's export as a file, a careful
// look at a file before anything is touched, and restoring it.

import { signal } from '@preact/signals'
import { Core, CoreError } from './core/bridge'
import { now, wallDate } from './core/clock'
import type { Challenge, ChallengeSummary, DayDate } from './core/types'
import * as model from './model'
import { photoRefsIn } from './setup'

/** Seconds since 1970, or null: the iPhone's `lastBackupAt`. */
export const lastBackupAt = signal<number | null>(null)

export async function loadLastBackup(): Promise<void> {
  lastBackupAt.value = (await model.openStore().setting<number>('lastBackupAt').catch(() => undefined)) ?? null
}

async function markBackedUp(): Promise<void> {
  const at = now().epoch_secs
  lastBackupAt.value = at
  await model.openStore().setSetting('lastBackupAt', at).catch((error) => console.warn(error))
}

// MARK: a throwaway core

/** Asks a question of an empty core in memory. Nothing in it is ever saved. */
function trial<R>(ask: (core: Core['call']) => R): R {
  const core = new Core(null)
  try {
    return ask(core.call)
  } finally {
    core.close()
  }
}

/** The day it is for someone who starts now: the core's answer, since a day
 *  runs until the cutoff and not until midnight. Needs the core loaded. */
export function dayItIs(cutoffMinutes: number): DayDate {
  const at = now()
  return trial((core) => {
    core.create_challenge({
      challenge: {
        created_at: at,
        ruleset: 'flexible',
        start_date: wallDate(at),
        length_days: 75,
        day_cutoff_minutes: cutoffMinutes,
        waking_start_minutes: 420,
        waking_end_minutes: 1320,
        initial_water_goal_ml: 3785,
        diet_description: null,
        current_book: null,
      },
    })
    return core.today({ now: at }).date
  })
}

export interface Backup {
  snapshot: string
  challenge: Challenge
  summary: ChallengeSummary
  /** When the file was made, seconds since 1970. */
  savedAt: number | null
}

/** Why a file cannot be restored, in words for a person. */
export class NotABackup extends Error {}

/** Opens the file in the throwaway core, which refuses exactly what the real
 *  one would, and says what is in it. */
export function readBackup(name: string, text: string): Backup {
  let saved: { exported_at?: { epoch_secs?: number }; challenge?: unknown }
  try {
    saved = JSON.parse(text)
  } catch {
    throw new NotABackup(
      /\.csv$/i.test(name) || text.startsWith('Date,Day,')
        ? 'That’s the spreadsheet export. Restoring needs the backup file, the one that ends in .json.'
        : 'That file isn’t a Drome backup.',
    )
  }
  if (!saved || typeof saved !== 'object' || !('challenge' in saved))
    throw new NotABackup('That file isn’t a Drome backup.')
  try {
    return trial((core) => {
      core.import_json({ snapshot: text })
      return {
        snapshot: text,
        challenge: core.active_challenge()!,
        summary: core.summary({ now: now() }),
        savedAt: saved.exported_at?.epoch_secs ?? null,
      }
    })
  } catch (error) {
    if (!(error instanceof CoreError)) throw error
    throw new NotABackup(`That file isn’t a Drome backup this version can read: ${error.message}.`)
  }
}

/** The backup is an earlier copy of the challenge that is here. */
export const sameChallenge = (backup: Backup): boolean =>
  backup.challenge.id === model.challenge.value?.id

/** Puts a backup in the place of what is here, in one save: there is no moment
 *  with neither. Pictures stay with the challenge they belong to. */
export async function replaceWith(backup: Backup): Promise<boolean> {
  const same = sameChallenge(backup)
  const keep = new Set(photoRefsIn(backup.snapshot))
  const remove = same ? [] : (await model.openStore().photoRefs()).filter((ref) => !keep.has(ref))
  const done = await model.save(
    (call) => {
      call.reset_all_data()
      call.import_json({ snapshot: backup.snapshot })
    },
    { photos: { remove }, kv: { lastBackupAt: undefined, ...(same ? {} : { season: undefined }) } },
  )
  if (!done) return false
  lastBackupAt.value = null
  model.pendingCompletion.value = null
  model.pendingWeekly.value = null
  model.lastWaterEventUuid.value = null
  return true
}

// MARK: files

export type ExportKind = 'json' | 'csv' | 'backup'

/** Hands the export over: the share sheet on phones that take the file, a
 *  download everywhere else. Null when the person closed the share sheet. */
export async function exportFile(kind: ExportKind): Promise<'shared' | 'downloaded' | null> {
  const csv = kind === 'csv'
  const text = csv ? model.exportCsv() : model.exportJson()
  const name = `drome-${kind === 'backup' ? 'backup' : 'export'}-${wallDate()}.${csv ? 'csv' : 'json'}`
  const file = new File([text], name, { type: csv ? 'text/csv' : 'application/json' })
  const how = await hand(file)
  if (how && kind === 'backup') await markBackedUp()
  return how
}

async function hand(file: File): Promise<'shared' | 'downloaded' | null> {
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] })
      return 'shared'
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return null
      console.warn('could not share, downloading instead', error)
    }
  }
  const url = URL.createObjectURL(file)
  const link = document.createElement('a')
  link.href = url
  link.download = file.name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return 'downloaded'
}
