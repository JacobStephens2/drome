/** A light tick where the device can vibrate. iPhones can't, from a browser. */
export function haptic(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern)
  } catch {}
}
