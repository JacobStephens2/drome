// Loads the core (drome-core as WebAssembly) and gives it a typed face.
// Knows nothing about saving: see store.ts.

import init, { Core as WasmCore } from './generated/core.js'
import type { LocalInstant } from './clock'
import type * as T from './types'

type At = { now: LocalInstant }
type Dated = At & { effective_date?: T.DayDate | null }

/** Calls that change nothing. */
export interface Reads {
  active_challenge(a?: object): T.Challenge | null
  container_presets(a?: object): T.ContainerPreset[]
  extra_defs(a?: object): T.ExtraDef[]
  day_state(a: At & { date: T.DayDate }): T.DayState
  water_log(a: At & { date: T.DayDate }): T.WaterLogEntry[]
  today(a: At): T.TodayState
  summary(a: At): T.ChallengeSummary
  calendar(a: At & { from_date: T.DayDate; to_date: T.DayDate }): T.DayBrief[]
  day_board_snapshot(a: At & { include_history: boolean }): T.DayBoardSnapshot | null
  water_state(a: At): T.WaterState
  check_chug(a: At & { add_ml: number }): T.ChugCheck
  share_card(a: At & { date: T.DayDate }): T.ShareCardData
  export_json(a: At): string
  export_csv(a: At): string
}

/** Calls that change the store. */
export interface Writes {
  create_challenge(a: { challenge: T.NewChallenge }): T.Challenge
  update_presets(a: At & { presets: T.ContainerPreset[] }): null
  set_extra_enabled(a: At & { id: string; enabled: boolean }): null
  set_current_book(a: At & { title: string }): null
  set_water_goal(a: At & { ml: number }): null
  set_day_cutoff(a: At & { minutes: number }): null
  set_diet_description(a: At & { desc: string }): null
  set_waking_window(a: At & { start_minutes: number; end_minutes: number }): null
  set_start_date(a: At & { start_date: T.DayDate }): null
  log_water(a: Dated & { ml: number }): T.LogResult
  log_water_adjustment(a: Dated & { ml: number }): T.LogResult
  log_workout(
    a: Dated & {
      duration_min: number
      outdoor: boolean
      note?: string | null
      started_at?: LocalInstant | null
    },
  ): T.LogResult
  log_reading(a: Dated & { book_title: string; pages: number }): T.LogResult
  log_diet_ok(a: Dated): T.LogResult
  log_no_junk_ok(a: Dated): T.LogResult
  log_photo_done(a: Dated & { photo_ref?: string | null }): T.LogResult
  log_extra_done(a: Dated & { extra_id: string }): T.LogResult
  close_day(a: At & { date: T.DayDate }): T.DayState
  revoke_event(a: At & { event_uuid: string }): null
  revoke_task(a: At & { date: T.DayDate; task: T.RevocableTask }): T.LogResult
  backfill_days(a: At & { days: T.BackfilledDay[] }): null
  import_json(a: { snapshot: string }): null
  reset_all_data(a?: object): null
  prepare_sync(a: { context: string; limit: number }): T.PreparedSync
  apply_sync_response(a: {
    local_context: T.SyncContext
    response: T.SyncResponseChanges
  }): T.PullResult
}

export type Calls = Reads & Writes

export class CoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'CoreError'
  }
}

/** One open database, in memory. */
export class Core {
  readonly call: Calls
  #wasm: WasmCore

  constructor(image: Uint8Array | null) {
    const wasm = new WasmCore(image)
    this.#wasm = wasm
    this.call = new Proxy({} as Calls, {
      get: (_target, method: string) => (args: object = {}) => {
        const reply = JSON.parse(wasm.call(method, JSON.stringify(args)))
        if (reply.err) throw new CoreError(reply.err.code, reply.err.message)
        return reply.ok
      },
    })
  }

  image(): Uint8Array {
    return this.#wasm.image()
  }

  close(): void {
    this.#wasm.free()
  }
}

/** Fetches the core as WebAssembly. The file is stored gzipped because the web
 *  server does not compress it; a server that unpacks it on the way is fine
 *  too. It comes out as a stream, so the browser compiles while it downloads. */
async function wasmResponse(url: string, plainUrl: string): Promise<Response> {
  const unpacks = typeof DecompressionStream !== 'undefined'
  const response = await fetch(unpacks ? url : plainUrl)
  if (!response.ok) throw new Error(`core: HTTP ${response.status}`)
  const headers = { 'content-type': 'application/wasm' }
  if (!unpacks || !response.body) return new Response(await response.arrayBuffer(), { headers })
  const reader = response.body.getReader()
  const first = await reader.read()
  const all = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      if (first.value) controller.enqueue(first.value)
    },
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) controller.close()
      else controller.enqueue(value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  // WebAssembly starts with a zero byte, gzip never does.
  const packed = first.value?.[0] !== 0
  return new Response(packed ? all.pipeThrough(new DecompressionStream('gzip')) : all, { headers })
}

let loading: Promise<void> | null = null

/** Loads the core once. A failed load can be tried again. */
export function loadCore(url: string, plainUrl: string): Promise<void> {
  loading ??= wasmResponse(url, plainUrl)
    .then((response) => init({ module_or_path: response }))
    .then(
      () => undefined,
      (error) => {
        loading = null
        throw error
      },
    )
  return loading
}
