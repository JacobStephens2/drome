// Durable storage (docs/WEB.md, "Durable storage"). The database lives in
// memory; its whole image is one IndexedDB record. Every change is one strict
// IndexedDB transaction that spans "is my copy current?", the core call and
// the new image, so a tab killed at any instant has all of a log or none of
// it, and two tabs cannot overwrite each other.
//
// The promise `write` returns settles only after the transaction is on disk.
// Nothing may tell the person a log is saved before that.

import { Core, CoreError, type Calls, type Reads } from './bridge'

const DB_NAME = 'drome'
const DB_VERSION = 1
const KV = 'kv'
const PHOTOS = 'photos'
const IMAGE = 'image'
const PREVIOUS = 'image.prev'

interface ImageRecord {
  rev: number
  bytes: Uint8Array
  /** UTC day it was written, for keeping one earlier image per day. */
  day: string
  /** The last few changes by name, so a retry can tell that one had landed. */
  writes?: string[]
}

/** One change across its attempts. `value` is what it returned when it ran. */
interface Pending {
  id: string
  value?: { is: unknown }
}

export interface PhotoChange {
  put?: { ref: string; bytes: ArrayBuffer; type: string }[]
  remove?: string[]
  removeAll?: boolean
}

export interface StoredPhoto {
  bytes: ArrayBuffer
  type: string
}

export interface WriteOptions {
  photos?: PhotoChange | (() => PhotoChange)
  /** Small settings saved in the same transaction. `undefined` removes one. */
  kv?: Record<string, unknown>
}

/** The browser refused or lost the save; the log is not stored. */
export class SaveError extends Error {
  constructor(readonly reason: unknown) {
    super(
      reason instanceof DOMException && reason.name === 'QuotaExceededError'
        ? 'This browser is out of storage space. Free some up and try again.'
        : 'This browser couldn’t save that. Nothing was changed. Please try again.',
    )
    this.name = 'SaveError'
  }
}

/** Both the current image and the earlier one refuse to open. */
export class DamagedStoreError extends Error {}

/** Longer than any honest save. Safari can leave a request unanswered for good
 *  after the phone wakes; waiting on would freeze every later log. */
const PATIENCE_MS = 12_000

const giveUp = () => new DOMException('storage did not answer', 'TimeoutError')
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const landed = (saved: ImageRecord | undefined, id: string) => saved?.writes?.includes(id) ?? false

const settled = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    setTimeout(() => reject(giveUp()), PATIENCE_MS)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

const finished = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        tx.abort()
      } catch {}
      reject(giveUp())
    }, PATIENCE_MS)
    tx.oncomplete = () => (clearTimeout(timer), resolve())
    tx.onabort = () => reject(tx.error ?? new DOMException('aborted', 'AbortError'))
  })

const utcDay = () => new Date().toISOString().slice(0, 10)

export class Store {
  #idb: IDBDatabase | null
  #core: Core
  #rev: number
  #queue: Promise<unknown> = Promise.resolve()
  #channel: BroadcastChannel | null = null
  #listeners = new Set<() => void>()

  /** False only when the browser gives no storage at all (some private modes). */
  readonly durable: boolean
  /** True when the newest image was damaged and an earlier one was opened. */
  recoveredFromEarlier = false

  private constructor(idb: IDBDatabase | null, core: Core, rev: number) {
    this.#idb = idb
    this.#core = core
    this.#rev = rev
    this.durable = idb !== null
    if (idb && typeof BroadcastChannel !== 'undefined') {
      this.#channel = new BroadcastChannel(DB_NAME)
      this.#channel.onmessage = () => void this.catchUp()
    }
  }

  /** `expectDays`: this browser has held a challenge. Then storage that will
   *  not open is an error, never an empty app that forgets what is logged. */
  static async open(expectDays = false): Promise<Store> {
    let idb: IDBDatabase | undefined
    for (let attempt = 1; !idb; attempt++) {
      try {
        idb = await openDatabase()
      } catch (error) {
        if (attempt < 4 && typeof indexedDB !== 'undefined') {
          await pause(100 * attempt)
          continue
        }
        if (expectDays) throw error
        console.warn('no storage', error)
        return new Store(null, new Core(null), 0)
      }
    }
    const tx = idb.transaction(KV, 'readonly')
    const [current, previous] = await Promise.all([
      settled<ImageRecord | undefined>(tx.objectStore(KV).get(IMAGE)),
      settled<ImageRecord | undefined>(tx.objectStore(KV).get(PREVIOUS)),
    ])
    if (!current) return new Store(idb, new Core(null), 0)
    try {
      return new Store(idb, new Core(current.bytes), current.rev)
    } catch (error) {
      console.error('newest image did not open', error)
      if (!previous) throw new DamagedStoreError(String(error))
      try {
        const store = new Store(idb, new Core(previous.bytes), current.rev)
        store.recoveredFromEarlier = true
        return store
      } catch {
        throw new DamagedStoreError(String(error))
      }
    }
  }

  /** Reads, from memory. */
  get read(): Reads {
    return this.#core.call
  }

  /** Runs `change` against the core and saves the result. Several calls inside
   *  one `change` are saved together or not at all. `change` may run twice, so
   *  it must do nothing but core calls. */
  write<R>(change: (call: Calls) => R, options: WriteOptions = {}): Promise<R> {
    const run = this.#queue.then(() => this.#write(change, options))
    this.#queue = run.catch(() => undefined)
    return run
  }

  async #write<R>(change: (call: Calls) => R, options: WriteOptions): Promise<R> {
    if (!this.#idb) {
      const result = change(this.#core.call)
      for (const [key, setting] of Object.entries(options.kv ?? {})) this.#memory.set(key, setting)
      return result
    }
    const pending: Pending = { id: crypto.randomUUID() }
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await this.#attempt(change, options, pending)
        this.#channel?.postMessage(this.#rev)
        return result
      } catch (error) {
        // The core said no: its own transaction rolled back, nothing to retry.
        if (error instanceof CoreError) throw error
        // A phone can cut the storage connection when the app goes to the
        // background. Start again from what is on disk, which may already
        // hold this change if the connection was cut just after it landed.
        try {
          this.#idb?.close()
        } catch {}
        if (attempt < 3) await pause(60 * attempt)
        const saved = await this.#reopen().catch(() => undefined)
        if (pending.value && landed(saved, pending.id)) {
          this.#channel?.postMessage(this.#rev)
          return pending.value.is as R
        }
        if (attempt === 3) throw new SaveError(error)
      }
    }
  }

  #attempt<R>(change: (call: Calls) => R, options: WriteOptions, pending: Pending): Promise<R> {
    return new Promise<R>((resolve, reject) => {
      const idb = this.#idb!
      const tx = idb.transaction([KV, PHOTOS], 'readwrite', { durability: 'strict' })
      // Stops this attempt for certain before another one may start.
      const stop = () => {
        try {
          tx.abort()
        } catch {}
        reject(giveUp())
      }
      const timer = setTimeout(stop, PATIENCE_MS)
      idb.addEventListener('close', stop, { once: true })
      const over = () => {
        clearTimeout(timer)
        idb.removeEventListener('close', stop)
      }
      const kv = tx.objectStore(KV)
      let refusal: unknown = null
      let nextRev = 0

      const lookup = kv.get(IMAGE) as IDBRequest<ImageRecord | undefined>
      lookup.onsuccess = () => {
        try {
          const saved = lookup.result
          this.#adopt(saved)
          const value = change(this.#core.call)
          pending.value = { is: value }
          nextRev = this.#rev + 1
          const day = utcDay()
          if (saved && saved.day !== day) kv.put(saved, PREVIOUS)
          const record: ImageRecord = { rev: nextRev, bytes: this.#core.image(), day, writes: [pending.id, ...(saved?.writes ?? [])].slice(0, 8) }
          kv.put(record, IMAGE)
          for (const [key, setting] of Object.entries(options.kv ?? {})) {
            if (setting === undefined) kv.delete(key)
            else kv.put(setting, key)
          }
          const photos = typeof options.photos === 'function' ? options.photos() : options.photos
          if (photos) {
            const store = tx.objectStore(PHOTOS)
            if (photos.removeAll) store.clear()
            for (const ref of photos.remove ?? []) store.delete(ref)
            for (const { ref, bytes, type } of photos.put ?? []) store.put({ bytes, type }, ref)
          }
        } catch (error) {
          refusal = error
          tx.abort()
        }
      }
      tx.oncomplete = () => {
        over()
        this.#rev = nextRev
        resolve(pending.value!.is as R)
      }
      tx.onabort = () => {
        over()
        // Calls that ran before the failure are in memory but not on disk.
        // Forget them: the next read must show what is saved. (If even the
        // lookup failed, nothing ran and the memory copy is still right.)
        if (lookup.readyState === 'done' && !lookup.error) this.#rollback(lookup.result)
        reject(refusal ?? tx.error)
      }
    })
  }

  /** Makes the memory copy match a saved image, if it is not already. */
  #adopt(saved: ImageRecord | undefined): void {
    const rev = saved?.rev ?? 0
    if (rev === this.#rev) return
    this.#replace(saved)
  }

  #replace(saved: ImageRecord | undefined): void {
    const fresh = new Core(saved?.bytes ?? null)
    this.#core.close()
    this.#core = fresh
    this.#rev = saved?.rev ?? 0
  }

  #rollback(saved: ImageRecord | undefined): void {
    try {
      this.#replace(saved)
    } catch (error) {
      console.error('could not reload the saved copy', error)
    }
  }

  async #reopen(): Promise<ImageRecord | undefined> {
    this.#idb = await openDatabase()
    const tx = this.#idb.transaction(KV, 'readonly')
    const saved = await settled<ImageRecord | undefined>(tx.objectStore(KV).get(IMAGE))
    this.#replace(saved)
    return saved
  }

  /** Picks up what another tab saved. Call when the page comes back into view. */
  catchUp(): Promise<void> {
    return this.#refresh()
  }

  /** `broken`: a connection that has failed and is to be replaced. */
  #refresh(broken?: IDBDatabase): Promise<void> {
    const run = this.#queue.then(async () => {
      if (!this.#idb) return
      const before = this.#rev
      try {
        if (this.#idb === broken) throw giveUp()
        const tx = this.#idb.transaction(KV, 'readonly')
        this.#adopt(await settled<ImageRecord | undefined>(tx.objectStore(KV).get(IMAGE)))
      } catch {
        try {
          this.#idb.close()
        } catch {}
        await this.#reopen().catch(() => undefined)
      }
      if (this.#rev !== before) this.#listeners.forEach((listener) => listener())
    })
    this.#queue = run.catch(() => undefined)
    return run
  }

  /** Called after another tab changed the store. */
  onOutsideChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Something small outside the log, tried again on a fresh connection if a
   *  phone has cut this one. It throws when that fails too: "could not look"
   *  must never pass for "nothing there". */
  async #steady<T>(job: (idb: IDBDatabase) => Promise<T>): Promise<T> {
    const idb = this.#idb!
    try {
      return await job(idb)
    } catch {
      await this.#refresh(idb)
      return await job(this.#idb!)
    }
  }

  // Small settings kept beside the database (session, "seen this" flags).

  async setting<T>(key: string): Promise<T | undefined> {
    if (!this.#idb) return this.#memory.get(key) as T | undefined
    return this.#steady(async (idb) => settled<T>(idb.transaction(KV).objectStore(KV).get(key)))
  }

  async setSetting(key: string, value: unknown): Promise<void> {
    if (!this.#idb) {
      this.#memory.set(key, value)
      return
    }
    await this.#steady(async (idb) => {
      const tx = idb.transaction(KV, 'readwrite', { durability: 'strict' })
      if (value === undefined) tx.objectStore(KV).delete(key)
      else tx.objectStore(KV).put(value, key)
      await finished(tx)
    })
  }

  /** Undefined only when this browser has no such picture. */
  async photo(ref: string): Promise<StoredPhoto | undefined> {
    if (!this.#idb) return undefined
    return this.#steady(async (idb) =>
      settled<StoredPhoto | undefined>(idb.transaction(PHOTOS).objectStore(PHOTOS).get(ref)),
    )
  }

  async photoRefs(): Promise<string[]> {
    if (!this.#idb) return []
    return (await settled(
      this.#idb.transaction(PHOTOS).objectStore(PHOTOS).getAllKeys(),
    )) as string[]
  }

  #memory = new Map<string, unknown>()
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    let late = false
    setTimeout(() => {
      late = true
      reject(giveUp())
    }, PATIENCE_MS)
    request.onupgradeneeded = () => {
      request.result.createObjectStore(KV)
      request.result.createObjectStore(PHOTOS)
    }
    request.onsuccess = () => {
      const db = request.result
      if (late) return db.close()
      // A newer version of the app in another tab needs to upgrade.
      db.onversionchange = () => db.close()
      resolve(db)
    }
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new DOMException('blocked', 'AbortError'))
  })
}

let persistAsked = false

/** Asks the browser not to clear Drome's data. Browsers decide silently, except
 *  Firefox, which asks the person, so only after they have something to keep. */
export async function askToKeepData(): Promise<boolean> {
  try {
    if (await navigator.storage?.persisted?.()) return true
    if (persistAsked) return false
    persistAsked = true
    return (await navigator.storage?.persist?.()) ?? false
  } catch {
    return false
  }
}
