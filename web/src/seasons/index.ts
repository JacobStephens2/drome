// Seasons: one short card a day, chosen by the calendar date and never by how
// far along someone is (README.md). The text is fetched only by people who are
// in a season.

import { effect, signal } from '@preact/signals'
import type { DayDate } from '../core/types'
import * as model from '../model'
import { storeReady } from '../boot'

declare const __PREVIEW__: boolean

export interface SeasonDay {
  day: number
  date: DayDate
  label: string
  title: string
  verse: string
  ref: string
  thought: string
  do: string
}

export interface Season {
  id: string
  name: string
  status: 'draft' | 'approved'
  start_date: DayDate
  length_days: number
  intro: string
  about: string
  sources: string
  days: SeasonDay[]
}

const TEXTS: Record<string, () => Promise<{ default: unknown }>> = {
  'lent-2027': () => import('./lent-2027.json'),
}

const loaded = new Map<string, Promise<Season | null>>()

/** A season's text, or null when there is none to show. A draft counts as
 *  none, except in preview builds. A failed download is tried again. */
export function loadSeason(id: string): Promise<Season | null> {
  const load = Object.hasOwn(TEXTS, id) ? TEXTS[id] : undefined
  if (!load) return Promise.resolve(null)
  let text = loaded.get(id)
  if (!text) {
    text = load().then(
      (module) => {
        const season = module.default as Season
        return season.status === 'approved' || __PREVIEW__ ? season : null
      },
      () => {
        loaded.delete(id)
        return null
      },
    )
    loaded.set(id, text)
  }
  return text
}

/** The card for a calendar date, or null outside the season. */
export async function seasonDay(seasonId: string, date: DayDate): Promise<SeasonDay | null> {
  return (await loadSeason(seasonId))?.days.find((day) => day.date === date) ?? null
}

/** The season this person is in. Set it to join one, null to leave: it saves
 *  itself under the store's `season` setting. */
export const activeSeason = signal<string | null>(null)

let saved: string | null = null

effect(() => {
  const id = activeSeason.value
  if (id === saved) return
  saved = id
  void storeReady.then((store) => store.setSetting('season', id ?? undefined)).catch(() => {})
})

// Read it back with the challenge, and let go of it when that is erased.
let challengeId: string | null = null
effect(() => {
  const id = model.challenge.value?.id ?? null
  if (id === challengeId) return
  challengeId = id
  if (!id) {
    activeSeason.value = null
    return
  }
  const before = saved
  void model
    .openStore()
    .setting<string>('season')
    .then((season) => {
      // Joining one while this was being read wins.
      if (saved === before && season) activeSeason.value = saved = season
    })
    .catch(() => undefined)
})
