import { useRef } from 'preact/hooks'

/** Saving takes a few milliseconds here, where the iPhone's is instant. A
 *  second tap that lands in between must not undo or repeat the first. */
export function useOneAtATime(): (job: () => Promise<unknown>) => Promise<void> {
  const busy = useRef(false)
  return async (job) => {
    if (busy.current) return
    busy.current = true
    try {
      await job()
    } finally {
      busy.current = false
    }
  }
}
