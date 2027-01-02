import { signal } from '@preact/signals'

export interface Notice {
  title: string
  text?: string
  /** Leaves by itself after a few seconds. The rest wait to be dismissed. */
  brief?: boolean
}

/** One quiet line over the app (views/KeepSafe.tsx draws it). */
export const notice = signal<Notice | null>(null)

/** A problem to show in an alert. Its own title, because "That didn't save"
 *  would be untrue of a sign-in or a group. */
export const alertNotice = signal<{ title: string; message: string } | null>(null)
