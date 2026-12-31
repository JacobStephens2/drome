// How far people get (docs/WEB.md "Counts"): once each per challenge, a name
// from a fixed list and nothing else. No identifier leaves the browser, and a
// count that cannot be sent is dropped without a word.

import { effect } from '@preact/signals'
import { now } from '../core/clock'
import type { DayBoardSnapshot } from '../core/types'
import { dayBoard } from '../model'
import { api } from './api'
import { oneTab, type Settings } from './session'

declare const __PREVIEW__: boolean

export type Milestone = 'start' | 'first_log' | 'day7' | 'day30' | 'day75'
const ALL: Milestone[] = ['start', 'first_log', 'day7', 'day30', 'day75']

export interface Counted {
  challenge: string
  done: Milestone[]
}

/** Older than this at first sight: it came from a backup or another device,
 *  where it was counted already. */
const FRESH_SECS = 600

export const hasLogs = ({ summary, today }: DayBoardSnapshot): boolean =>
  summary.total_water_ml > 0 ||
  summary.total_workouts > 0 ||
  summary.total_pages > 0 ||
  summary.days_complete_count > 0 ||
  today.day.diet_done ||
  today.day.no_junk_done ||
  today.day.photo_done ||
  today.day.extras_done.length > 0

/** What this board has reached and what of it is new. */
export function reached(
  board: DayBoardSnapshot,
  counted: Counted | undefined,
  nowSecs: number,
): { counted: Counted; send: Milestone[] } {
  const day = board.summary.today_raw_day_index
  const so_far = ALL.filter((name) =>
    name === 'start' ? true : name === 'first_log' ? hasLogs(board) : day >= Number(name.slice(3)),
  )
  const { id, created_at } = board.challenge
  if (counted?.challenge !== id) {
    const fresh = nowSecs - created_at.epoch_secs < FRESH_SECS
    // Someone who starts on Day 40 has started. They have not come 30 days.
    return { counted: { challenge: id, done: fresh ? so_far : ALL }, send: fresh ? ['start'] : [] }
  }
  const send = so_far.filter((name) => !counted.done.includes(name))
  return { counted: { challenge: id, done: [...counted.done, ...send] }, send }
}

export function startCounts(settings: Settings): void {
  if (__PREVIEW__) return
  let last: Counted | undefined
  const quietly = (sent: Promise<unknown>) => void sent.catch(() => undefined)
  effect(() => {
    const board = dayBoard.value
    if (!board || (last && reached(board, last, now().epoch_secs).send.length === 0 && last.challenge === board.challenge.id)) return
    const seconds = performance.now() / 1000
    quietly(
      oneTab('counts', async () => {
        const saved = await settings.setting<Counted>('counted')
        const { counted, send } = reached(board, saved, now().epoch_secs)
        last = counted
        if (saved?.challenge === counted.challenge && send.length === 0) return
        await settings.setSetting('counted', counted)
        for (const name of send) quietly(api.count(name))
        if (send.includes('start') && board.summary.today_raw_day_index === 1)
          quietly(api.count('day1', Math.round(seconds * 10) / 10))
      }),
    )
  })
}
