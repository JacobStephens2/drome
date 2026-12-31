// JSON over HTTP to drome-server (docs/WEB.md "Server additions",
// docs/PHASE2.md), the web twin of ios/DromeShared/DromeAPI.swift. Moves data
// and names failures; knows nothing of the store, the session or the screen.

import type { DayDate, WireEvent } from '../core/types'

export type Failure = 'offline' | 'unauthorized' | 'not_entitled' | 'client' | 'server' | 'bad_reply'

export class ApiError extends Error {
  constructor(
    readonly kind: Failure,
    readonly status = 0,
    readonly code = '',
    message = '',
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** The session itself was refused, as against a wrong code or a stale sign-in. */
export const sessionRefused = (error: unknown): boolean =>
  error instanceof ApiError &&
  error.kind === 'unauthorized' &&
  error.code !== 'bad_code' &&
  error.code !== 'recent_auth_required'

/** Worth trying again by itself: no network, a busy server, a rate limit. */
export const isTransient = (error: unknown): boolean =>
  error instanceof ApiError &&
  (error.kind === 'offline' || error.kind === 'server' || error.kind === 'bad_reply' || error.status === 429)

export interface AuthReply {
  account_id: number
  access_token: string
  refresh_token: string
  expires_at_epoch: number
}

export interface Entitlement {
  entitled: boolean
  beta_all_entitled: boolean
}

export interface SeasonInfo {
  id: string
  name: string
  start_date: DayDate
  length_days: number
  open: boolean
}

export interface WebConfig {
  group_pass: {
    enabled: boolean
    price_cents: number
    currency: string
    free_members: number
    max_members: number
  }
  seasons: SeasonInfo[]
}

export interface Invite {
  group_name: string
  organizer_name: string | null
  member_count: number
  season: string | null
  start_date: DayDate | null
  full: boolean
}

export interface GroupRef {
  id: string
  name: string
  invite_code: string
  season: string | null
  start_date: DayDate | null
}

export interface JoinReply extends GroupRef {
  status: 'member' | 'waiting'
}

export interface WaitingGroup extends GroupRef {
  my_display_name: string | null
}

export interface GroupSummary extends WaitingGroup {
  member_count: number
}

export interface MemberTasks {
  water: boolean
  outdoor_workout: boolean
  second_workout: boolean
  reading: boolean
  diet: boolean
  no_junk: boolean
  photo: boolean
}

/** Everything a group can know about one person. There is no field for a
 *  photo, a note, the diet text, an amount or the weekly extra's name: they
 *  are not on the wire. `member_handle` means nothing outside this group. */
export interface GroupMember {
  member_handle: string
  display_name: string
  is_self: boolean
  is_active: boolean
  day_index?: number
  current_run?: number
  tasks?: MemberTasks
  weekly_extra_done?: boolean
}

export interface GroupDetail extends GroupRef {
  is_organizer: boolean
  pass: { active: boolean; needed: boolean; waiting_count: number }
  members: GroupMember[]
}

export interface SyncBody {
  device_id: string
  last_server_seq: number
  events: WireEvent[]
  /** The core's own JSON, passed through untouched. */
  config: unknown
  replace_challenge_id?: string
}

export interface SyncReply {
  acked_uuids: string[]
  events: WireEvent[]
  new_last_server_seq: number
  more?: boolean
  config: unknown
  active_challenge_conflict: { archived_challenge_id: string; winner_challenge_id: string } | null
}

interface Options {
  token?: string
  body?: object
  /** Lets a small request finish after the page is gone. */
  keepalive?: boolean
}

async function call<T>(method: string, path: string, options: Options = {}): Promise<T> {
  const headers: Record<string, string> = {}
  if (options.body) headers['content-type'] = 'application/json'
  if (options.token) headers.authorization = `Bearer ${options.token}`
  let response: Response
  let text: string
  try {
    response = await fetch(`/v1/${path}`, {
      method,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      keepalive: options.keepalive,
      cache: 'no-store',
      signal: AbortSignal.timeout?.(30_000),
    })
    text = await response.text()
  } catch (error) {
    throw new ApiError('offline', 0, '', String(error))
  }
  let json: unknown
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  if (response.ok) {
    if (json === undefined && response.status !== 204) throw new ApiError('bad_reply', response.status)
    return json as T
  }
  const { error = `http_${response.status}`, message = '' } = (json ?? {}) as { error?: string; message?: string }
  const { status } = response
  const kind: Failure =
    status === 401 ? 'unauthorized' : status === 402 ? 'not_entitled' : status < 500 ? 'client' : 'server'
  throw new ApiError(kind, status, error, message)
}

const get = <T>(path: string, token?: string) => call<T>('GET', path, { token })
const post = <T>(path: string, body?: object, token?: string) => call<T>('POST', path, { body, token })
const group = (id: string) => `groups/${encodeURIComponent(id)}`

export const api = {
  webConfig: () => get<WebConfig>('web/config'),
  /** Posted, so the code stays out of every access log. */
  invite: (code: string) => post<Invite>('invites', { code }),
  count: (event: string, seconds?: number) =>
    call<void>('POST', 'count', { body: { event, seconds }, keepalive: true }),

  guest: (guest_key: string) => post<AuthReply>('auth/guest', { guest_key }),
  /** Undefined when this browser has nothing to recover. */
  recover: () => post<(AuthReply & { guest_key: string; email: string | null }) | undefined>('auth/guest/recover', {}),
  forget: () => call<void>('POST', 'auth/guest/forget', { body: {}, keepalive: true }),
  /** Moves a guest's places in groups to this account and ends the guest. */
  absorbGuest: (guest_key: string, token: string) => post<void>('account/absorb-guest', { guest_key }, token),
  refresh: (refresh_token: string) => post<AuthReply>('auth/refresh', { refresh_token }),
  requestCode: (email: string) => post<void>('auth/email/request', { email }),
  verifyCode: (email: string, code: string) => post<AuthReply>('auth/email/verify', { email, code }),
  attachEmail: (email: string, code: string, token: string) =>
    post<{ account_id: number; email: string }>('account/email', { email, code }, token),

  entitlement: (token: string) => get<Entitlement>('entitlement', token),
  deleteAccount: (token: string) => call<void>('DELETE', 'account', { token }),
  sync: (body: SyncBody, token: string) =>
    // Browsers refuse a keepalive body over 64 KB.
    call<SyncReply>('POST', 'sync', { body, token, keepalive: body.events.length < 40 }),

  // `can_wait`: this client knows what it means to wait for a place.
  groups: (token: string) => get<{ groups: GroupSummary[]; waiting?: WaitingGroup[] }>('groups', token),
  group: (id: string, token: string) => get<GroupDetail>(group(id), token),
  createGroup: (
    body: { name: string; display_name: string; start_date?: DayDate; season?: string },
    token: string,
  ) => post<GroupRef>('groups', { ...body, can_wait: true }, token),
  joinGroup: (invite_code: string, display_name: string, token: string) =>
    post<JoinReply>('groups/join', { invite_code, display_name, can_wait: true }, token),
  leaveGroup: (id: string, token: string) => post<void>(`${group(id)}/leave`, undefined, token),
  nudge: (id: string, to_member_handle: string, token: string) =>
    post<void>(`${group(id)}/nudge`, { to_member_handle }, token),
  nudges: (token: string) =>
    get<{ nudges: { from_display_name: string; group_name: string }[] }>('nudges', token),
  passCheckout: (id: string, token: string) => post<{ url: string }>(`${group(id)}/pass/checkout`, undefined, token),
}

/** What to tell the person, in the iPhone's words. */
export function explain(error: unknown): string {
  const again = 'Something went wrong. Please try again.'
  if (!(error instanceof ApiError)) return again
  switch (error.kind) {
    case 'offline':
      return 'Couldn’t reach the server. Check your connection and try again.'
    case 'unauthorized':
      // Wrong, expired, too many tries: the server's own words help. The rest
      // stay general on purpose.
      return error.code === 'bad_code' && error.message
        ? sentence(error.message)
        : 'That sign-in didn’t go through. Please try again.'
    case 'not_entitled':
      return error.message ? sentence(error.message) : 'Sync isn’t available on this account right now.'
    case 'client':
    case 'server':
      return error.message ? sentence(error.message) : again
    default:
      return again
  }
}

function sentence(text: string): string {
  const cased = text.charAt(0).toUpperCase() + text.slice(1).replace(/'/g, '’')
  return /[.!?]$/.test(cased) ? cased : `${cased}.`
}
