// The few addresses the app understands. An invite is drome.day/j/#CODE: the
// code stays in the browser and out of every server log (docs/WEB.md, "Links").

declare const __PREVIEW__: boolean

const PENDING = 'drome.invite'

const CODE = /^[A-Z0-9]{6,12}$/

function clean(raw: string | null | undefined): string | null {
  const code = (raw ?? '').trim().toUpperCase().replace(/[\s-]/g, '')
  return CODE.test(code) ? code : null
}

function readInvite(): string | null {
  const { pathname, hash, searchParams } = new URL(location.href)
  const named = new URLSearchParams(hash.slice(1))
  if (/\/j(\/|$)/.test(pathname)) {
    return clean(hash.slice(1)) ?? clean(searchParams.get('c')) ?? clean(pathname.split('/j/')[1])
  }
  return clean(named.get('join'))
}

/** The invite in the address, or the one from before a reload. */
export function takeInvite(): string | null {
  const fromLink = readInvite()
  try {
    if (fromLink) sessionStorage.setItem(PENDING, fromLink)
    return fromLink ?? sessionStorage.getItem(PENDING)
  } catch {
    return fromLink
  }
}

export function clearInvite(): void {
  try {
    sessionStorage.removeItem(PENDING)
  } catch {}
  history.replaceState(null, '', __PREVIEW__ ? location.pathname : new URL('../app/', location.href).pathname)
}

/** `#group=ID&pass=ok`, where Stripe sends the organizer back to. */
export function takePassReturn(): { group: string; outcome: string } | null {
  const named = new URLSearchParams(location.hash.slice(1))
  const group = named.get('group')
  const outcome = named.get('pass')
  if (!group || !outcome) return null
  history.replaceState(null, '', location.pathname)
  return { group, outcome }
}

/** `#water`, the Home Screen icon's shortcut (static/public/manifest.webmanifest). */
export function takeWaterShortcut(): boolean {
  if (location.hash !== '#water') return false
  history.replaceState(null, '', location.pathname)
  return true
}

export function inviteLink(code: string): string {
  const here = location.protocol === 'http:' ? location.origin : 'https://drome.day'
  return `${here}/j/#${code}`
}
