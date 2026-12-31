// SwiftUI's springs, exactly: `.spring(response:dampingFraction:)` sampled into
// keyframes the browser plays off the main thread.

export interface Spring {
  /** Seconds, as in SwiftUI. */
  response: number
  /** Below 1 it overshoots. */
  damping: number
}

export const still = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches

/** Distance left to the target and its speed, `t` seconds after being `x` away
 *  and moving at `v` per second. */
export function springAt({ response, damping }: Spring, x: number, v: number, t: number): [number, number] {
  const w = (2 * Math.PI) / response
  const decay = damping * w
  const wd = w * Math.sqrt(1 - damping * damping)
  const a = x
  const b = (v + decay * x) / wd
  const e = Math.exp(-decay * t)
  const sin = Math.sin(wd * t)
  const cos = Math.cos(wd * t)
  return [
    e * (a * cos + b * sin),
    e * ((b * wd - decay * a) * cos - (a * wd + decay * b) * sin),
  ]
}

/** Seconds until a spring is within a thousandth of its target. */
export const settleTime = ({ response, damping }: Spring): number =>
  Math.log(1000) / ((damping * 2 * Math.PI) / response)

/** Plays `frame(progress)` from 0 to 1 along the spring, ending on the
 *  element's own style. Nothing at all under reduced motion. */
export function play(el: Element | null, spring: Spring, frame: (progress: number) => Keyframe): void {
  if (!el?.animate || still()) return
  const seconds = settleTime(spring)
  const steps = Math.ceil(seconds * 60)
  const frames = Array.from({ length: steps + 1 }, (_, i) =>
    frame(i === steps ? 1 : 1 - springAt(spring, 1, 0, (i / steps) * seconds)[0]),
  )
  el.animate(frames, { duration: seconds * 1000, easing: 'linear' })
}
