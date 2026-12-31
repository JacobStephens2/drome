// The only place the app asks what time it is (docs/WEB.md). The core is
// clock-free: every call that needs "now" gets a LocalInstant from here.

export interface LocalInstant {
  epoch_secs: number
  tz_offset_secs: number
}

declare global {
  interface Window {
    /** Set by tests before the app loads; never by the app. */
    __dromeClock?: () => LocalInstant
  }
}

export function now(): LocalInstant {
  if (window.__dromeClock) return window.__dromeClock()
  const d = new Date()
  return {
    epoch_secs: Math.floor(d.getTime() / 1000),
    tz_offset_secs: -d.getTimezoneOffset() * 60,
  }
}

/** Today's calendar date on the wall, "YYYY-MM-DD". For default start dates
 *  only: which day a log belongs to is the core's decision. */
export function wallDate(at: LocalInstant = now()): string {
  return new Date((at.epoch_secs + at.tz_offset_secs) * 1000).toISOString().slice(0, 10)
}

/** Calendar arithmetic on "YYYY-MM-DD" strings, free of time zones. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}

/** "Thursday, December 31" style, in the reader's own language and order. */
export function formatDate(
  date: string,
  options: Intl.DateTimeFormatOptions = { weekday: 'long', month: 'long', day: 'numeric' },
): string {
  return new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`),
  )
}

/** Clock time of a logged instant, in the time zone it was logged in. */
export function formatTime(at: LocalInstant): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  }).format(new Date((at.epoch_secs + at.tz_offset_secs) * 1000))
}
