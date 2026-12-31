// How water amounts are shown and dragged, from WaterView.swift. Storage is
// millilitres, display is whole ounces.

import { MAX_WATER_PER_LOG_ML, flOz, mlFromFlOz, type WaterState } from '../core/types'

type Totals = Pick<WaterState, 'total_ml' | 'goal_ml'>

/** Nearest ounce, for totals, goals and presets. */
export const oz = (ml: number): number => Math.max(0, Math.round(flOz(ml)))

/** Ounces left in the same rounded ounces as "X of Y oz", so the two always
 *  add up. Rounding what is left up would make 96 of 128 read "33 to go". */
export const ozToGo = (total: number, goal: number): number => Math.max(0, oz(goal) - oz(total))

/** Rounded up, so being behind never reads as "0 oz". */
export const ozCeil = (ml: number): number => Math.max(0, Math.ceil(flOz(ml)))

/** What moving the water line by `ounces` would log: up is a pour, down a
 *  correction. Never past a full or an empty Jerome, nor the core's limit for
 *  one log. */
export function previewMl(ounces: number, { total_ml, goal_ml }: Totals): number {
  const whole = Math.round(ounces)
  if (whole < 0) return -Math.min(mlFromFlOz(-whole), total_ml, MAX_WATER_PER_LOG_ML)
  return Math.min(mlFromFlOz(whole), Math.max(0, goal_ml - total_ml), MAX_WATER_PER_LOG_ML)
}

/** Whether letting go now logs the preview. Less than an ounce settles back,
 *  except when it exactly tops off the goal: "drink the final ounce" must be
 *  reachable by dragging too. */
export function commits(ml: number, { total_ml, goal_ml }: Totals): boolean {
  const ounce = mlFromFlOz(1)
  if (Math.abs(ml) >= ounce) return true
  return ml > 0 && ml === goal_ml - total_ml
}

/** "+8 oz" or "−8 oz". A top-off below one ounce shows as one. */
export const signedOz = (ml: number): string => (ml < 0 ? `−${oz(-ml)} oz` : `+${Math.max(1, oz(ml))} oz`)

export function paceText(water: WaterState): string {
  if (water.remaining_ml <= 0) return 'Goal met. You don’t need more today.'
  if (water.discourage_catch_up)
    return `It’s late and ${ozToGo(water.total_ml, water.goal_ml)} oz remain. Don’t chug to catch up — your body handles about 34 oz an hour. Log what you actually drink.`
  if (water.on_pace) return `On pace. Target by now: ${oz(water.pace_target_ml)} oz.`
  return `Behind pace by ${ozCeil(water.pace_target_ml - water.total_ml)} oz. Steady sips.`
}
