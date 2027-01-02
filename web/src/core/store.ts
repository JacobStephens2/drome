// Durable storage (docs/WEB.md, "Durable storage"). The database lives in
// memory; its whole image is one IndexedDB record. Every change is one strict
// IndexedDB transaction that spans "is my copy current?", the core call and
// the new image, so a tab killed at any instant has all of a log or none of
// it, and two tabs cannot overwrite each other.
//
// The promise `write` returns settles only after the transaction is on disk
// and a second copy is made (copy.ts). Nothing may tell the person a log is
// saved before that. IndexedDB can come back empty or behind: some browsers
// throw it away when they think it is damaged. Then the copy is put back.

import { Core, CoreError, type Calls, type Reads } from './bridge'
import { Copy } from './copy'

const DB_NAME = 'drome'
const DB_VERSION = 1
const KV = 'kv'
const PHOTOS = 'photos'
const IMAGE = 'image'
const PREVIOUS = 'image.prev'
const LINE = 'line'

/** Written by the first change and there ever after, so its absence later
 *  means that the browser has lost the database. */
interface Line {
  id: string
  /** Goes up with every change to the settings. */
  settings: number
  /** Pictures are still to be put back from the copy. */
  restoring?: boolean
}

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
  copy?: ToCopy
}

/** What a finished transaction leaves to be copied. */
interface ToCopy {
  line: Line
  image?: ImageRecord
  settings?: boolean
  photos?: PhotoChange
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

/** The database this page was using is gone, and an empty one is in its place. */
const vanished = () => new DOMException('storage came back empty', 'DataError')

/** Collects every setting during `tx`; read the result once it is complete. */
function collectSettings(kv: IDBObjectStore): () => Record<string, unknown> {
  const parts = [IDBKeyRange.upperBound(IMAGE, true), IDBKeyRange.lowerBound(PREVIOUS, true)].map(
    (range) => [kv.getAllKeys(range), kv.getAll(range)] as const,
  )
  return () =>
    Object.fromEntries(
      parts
        .flatMap(([keys, values]) => keys.result.map((key, i) => [String(key), values.result[i]] as const))
        .filter(([key]) => key !== LINE),
    )
}

const utcDay = () => new Date().toISOString().slice(0, 10)

export class Store {
  #idb: IDBDatabase | null
  #core: Core
  #rev: number
  #line: Line | undefined
  #copy: Copy | null
  #queue: Promise<unknown> = Promise.resolve()
  #channel: BroadcastChannel | null = null
  #listeners = new Set<() => void>()

  /** False only when the browser gives no storage at all (some private modes). */
  readonly durable: boolean
  /** True when the newest image was damaged and an earlier one was opened. */
  recoveredFromEarlier = false

  private constructor(idb: IDBDatabase | null, core: Core, rev: number, line?: Line, copy: Copy | null = null) {
    this.#idb = idb
    this.#core = core
    this.#rev = rev
    this.#line = line
    this.#copy = copy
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
    const copy = await Copy.open()
    const { current, previous, line } = await load(idb, copy)
    let store: Store
    if (!current) store = new Store(idb, new Core(null), 0, line, copy)
    else {
      try {
        store = new Store(idb, new Core(current.bytes), current.rev, line, copy)
      } catch (error) {
        console.error('newest image did not open', error)
        const others = line && copy ? (await copy.images().catch(() => [])).filter((image) => image.line === line.id) : []
        const other = [...others, ...(previous ? [previous] : [])].find(opens)
        if (!other) throw new DamagedStoreError(String(error))
        store = new Store(idb, new Core(other.bytes), current.rev, line, copy)
        store.recoveredFromEarlier = other.rev !== current.rev
      }
    }
    void store.#tidy().catch((error) => console.warn('the second copy is behind', error))
    return store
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
        await this.#copyOut(pending.copy!)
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
          await this.#copyOut({ ...pending.copy!, line: this.#line!, image: saved })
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

      const named = kv.get(LINE) as IDBRequest<Line | undefined>
      const lookup = kv.get(IMAGE) as IDBRequest<ImageRecord | undefined>
      lookup.onsuccess = () => {
        try {
          const saved = lookup.result
          if (this.#line && !named.result) throw vanished()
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
          const line: Line = named.result ? { ...named.result } : { id: crypto.randomUUID(), settings: 0 }
          if (options.kv) line.settings++
          if (options.kv || !named.result) kv.put(line, LINE)
          const photos = typeof options.photos === 'function' ? options.photos() : options.photos
          pending.copy = { line, image: record, photos, settings: options.kv !== undefined }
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
        this.#line = pending.copy!.line
        resolve(pending.value!.is as R)
      }
      tx.onabort = () => {
        over()
        // Calls that ran before the failure are in memory but not on disk.
        // Forget them: the next read must show what is saved. (If even the
        // lookup failed, nothing ran and the memory copy is still right.)
        if (lookup.readyState === 'done' && !lookup.error && (named.result || !this.#line)) this.#rollback(lookup.result)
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
    const { current, line } = await load(this.#idb, this.#copy)
    if (this.#line && !line) throw vanished()
    this.#line = line
    this.#replace(current)
    return current
  }

  /** Nothing is waiting on a picture that could not be copied: #tidy will. */
  async #copyOut({ line, image, settings, photos }: ToCopy): Promise<void> {
    const copy = this.#copy
    if (!copy) return
    await copy.settle(
      (async () => {
        if (photos?.removeAll) for (const ref of await copy.photoRefs()) await copy.removePhoto(ref)
        for (const ref of photos?.remove ?? []) await copy.removePhoto(ref)
        for (const { ref, bytes, type } of photos?.put ?? []) await copy.putPhoto(ref, { bytes, type })
        if (image) await copy.putImage({ ...image, bytes: image.bytes as Uint8Array<ArrayBuffer>, line: line.id })
        if (settings) await this.#copySettings(copy)
      })(),
    )
  }

  async #copySettings(copy: Copy): Promise<void> {
    const tx = this.#idb!.transaction(KV, 'readonly')
    const named = tx.objectStore(KV).get(LINE) as IDBRequest<Line | undefined>
    const values = collectSettings(tx.objectStore(KV))
    await finished(tx)
    if (named.result) await copy.putSettings({ rev: named.result.settings, line: named.result.id, values: values() })
  }

  /** Brings the copy level with the database: the first time, and after a
   *  save whose copy did not get made. */
  async #tidy(): Promise<void> {
    const copy = this.#copy
    if (!copy || !this.#idb) return
    const [image, settings, copied] = [await copy.newest('image'), await copy.newest('settings'), await copy.photoRefs()]
    const begin = () => this.#idb!.transaction([KV, PHOTOS], 'readwrite')
    // After `copied`: a picture is always in the database before the copy.
    const tx = begin()
    const kv = tx.objectStore(KV)
    const saved = kv.get(IMAGE) as IDBRequest<ImageRecord | undefined>
    const named = kv.get(LINE) as IDBRequest<Line | undefined>
    const refs = tx.objectStore(PHOTOS).getAllKeys()
    let line: Line | undefined
    refs.onsuccess = () => {
      line = named.result
      if (!line && saved.result) kv.put((line = { id: crypto.randomUUID(), settings: 0 }), LINE)
    }
    await finished(tx)
    if (!line || line.restoring) return
    this.#line ??= line
    const behind = (have: { line: string; rev: number } | undefined, rev: number) => have?.line !== line!.id || have.rev < rev
    if (saved.result && behind(image, saved.result.rev)) await this.#copyOut({ line, image: saved.result })
    if (behind(settings, line.settings)) await this.#copySettings(copy)
    const here = refs.result.map(String)
    for (const ref of copied.filter((ref) => !here.includes(ref))) await copy.removePhoto(ref)
    for (const ref of here.filter((ref) => !copied.includes(ref))) {
      const photo = await this.photo(ref)
      if (photo) await copy.putPhoto(ref, photo)
    }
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
        const kv = this.#idb.transaction(KV, 'readonly').objectStore(KV)
        const [saved, line] = await Promise.all([settled<ImageRecord | undefined>(kv.get(IMAGE)), settled<Line | undefined>(kv.get(LINE))])
        if (this.#line && !line) throw vanished()
        this.#line = line
        this.#adopt(saved)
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
    return this.#look((tx) => tx.objectStore(KV).get(key) as IDBRequest<T | undefined>)
  }

  async setSetting(key: string, value: unknown): Promise<void> {
    if (!this.#idb) {
      this.#memory.set(key, value)
      return
    }
    await this.#steady(async (idb) => {
      const tx = idb.transaction(KV, 'readwrite', { durability: 'strict' })
      const kv = tx.objectStore(KV)
      const named = kv.get(LINE) as IDBRequest<Line | undefined>
      if (value === undefined) kv.delete(key)
      else kv.put(value, key)
      let line: Line
      named.onsuccess = () => {
        if (this.#line && !named.result) return tx.abort()
        line = { ...(named.result ?? { id: crypto.randomUUID(), settings: 0 }) }
        line.settings++
        kv.put(line, LINE)
      }
      await finished(tx)
      this.#line = line!
      await this.#copyOut({ line: line!, settings: true })
    })
  }

  /** Undefined only when this browser has no such picture. */
  async photo(ref: string): Promise<StoredPhoto | undefined> {
    if (!this.#idb) return undefined
    return this.#look((tx) => tx.objectStore(PHOTOS).get(ref) as IDBRequest<StoredPhoto | undefined>)
  }

  async photoRefs(): Promise<string[]> {
    if (!this.#idb) return []
    return (await this.#look((tx) => tx.objectStore(PHOTOS).getAllKeys())) as string[]
  }

  /** One read. An emptied database throws: it must not pass for "nothing". */
  #look<T>(ask: (tx: IDBTransaction) => IDBRequest<T>): Promise<T> {
    return this.#steady(async (idb) => {
      const tx = idb.transaction([KV, PHOTOS])
      const [line, found] = await Promise.all([settled<Line | undefined>(tx.objectStore(KV).get(LINE)), settled(ask(tx))])
      if (this.#line && !line) throw vanished()
      return found
    })
  }

  #memory = new Map<string, unknown>()
}

interface Loaded {
  current?: ImageRecord
  previous?: ImageRecord
  line?: Line
}

function opens(image: { bytes: Uint8Array }): boolean {
  try {
    new Core(image.bytes).close()
    return true
  } catch {
    return false
  }
}

/** What is saved. If the database is empty or behind its copy, the copy is put
 *  back first. */
async function load(idb: IDBDatabase, copy: Copy | null): Promise<Loaded> {
  const look = async (tx: IDBTransaction): Promise<Loaded> => {
    const kv = tx.objectStore(KV)
    const [current, previous, line] = await Promise.all([
      settled<ImageRecord | undefined>(kv.get(IMAGE)),
      settled<ImageRecord | undefined>(kv.get(PREVIOUS)),
      settled<Line | undefined>(kv.get(LINE)),
    ])
    return { current, previous, line }
  }
  const found = await look(idb.transaction(KV, 'readonly'))
  if (!copy) return found
  /** Whether a copy holds more than the database does. */
  const ahead = (have: Loaded, image: { line: string; rev: number }) =>
    !have.current || (have.line?.id === image.line && image.rev > have.current.rev)
  try {
    const newest = await copy.newest('image')
    if (newest && ahead(found, newest)) {
      const image = (await copy.images()).find((image) => ahead(found, image) && opens(image))
      if (image) {
        const settings = await copy.settings(image.line)
        const { line, ...record } = image
        const tx = idb.transaction(KV, 'readwrite', { durability: 'strict' })
        const now = await look(tx)
        // Another tab may have put it back, or moved on, in the meantime.
        if (ahead(now, image)) {
          const kv = tx.objectStore(KV)
          kv.put(record, IMAGE)
          const since = now.line?.id === line ? now.line.settings : -1
          const newer = settings && settings.rev > since ? settings : undefined
          for (const [key, value] of Object.entries(newer?.values ?? {})) kv.put(value, key)
          kv.put({ id: line, settings: newer?.rev ?? Math.max(since, 0), restoring: true } satisfies Line, LINE)
          console.warn('this browser lost its storage; putting the copy back')
        }
        await finished(tx)
      }
    }
  } catch (error) {
    // Never start empty while there may be something to put back.
    if (!found.current && (await copy.newest('image').catch(() => undefined))) throw error
    console.warn('the second copy was not read', error)
    return found
  }
  const whole = await look(idb.transaction(KV, 'readonly'))
  if (whole.line?.restoring) whole.line = await restorePhotos(idb, copy, whole.line)
  return whole
}

async function restorePhotos(idb: IDBDatabase, copy: Copy, line: Line): Promise<Line> {
  const here = (await settled(idb.transaction(PHOTOS).objectStore(PHOTOS).getAllKeys())).map(String)
  try {
    for (const ref of await copy.photoRefs()) {
      const photo = here.includes(ref) ? undefined : await copy.photo(ref)
      if (!photo) continue
      const tx = idb.transaction(PHOTOS, 'readwrite')
      tx.objectStore(PHOTOS).put(photo, ref)
      await finished(tx)
    }
  } catch (error) {
    console.warn('not every picture is back yet', error)
    return line // The next opening goes on.
  }
  const tx = idb.transaction(KV, 'readwrite')
  const kv = tx.objectStore(KV)
  const now = (await settled<Line | undefined>(kv.get(LINE))) ?? line
  const done: Line = { id: now.id, settings: now.settings }
  kv.put(done, LINE)
  await finished(tx)
  return done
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
