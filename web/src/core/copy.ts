// The second copy of everything a person cannot get back (docs/WEB.md,
// "Durable storage"). Some browsers throw a whole IndexedDB away when they
// think it is damaged: Chrome 153 does after being killed in the middle of a
// save, and says nothing. This copy lives in Cache Storage, a store of its own
// with its own files. Nothing reads it while IndexedDB has the days.
//
// Each image is a new entry, and the one before goes only after the new one is
// in. So a browser killed at any moment leaves at least one whole.

const CACHE = 'days-copy' // Not `drome-…`: the service worker clears those.
const ROOT = '/days-copy/'
/** A cache that does not answer must not hold up a log for longer. */
const PATIENCE_MS = 4_000

export interface CopiedImage {
  rev: number
  /** Which history this is. A copy of another one is never mixed in. */
  line: string
  day: string
  bytes: Uint8Array<ArrayBuffer>
  writes?: string[]
}

export interface CopiedSettings {
  rev: number
  line: string
  values: Record<string, unknown>
}

type Kind = 'image' | 'settings'

const hex = async (bytes: BufferSource) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('')

export class Copy {
  #cache: Cache
  /** After one silence, saves stop waiting for the copy. */
  #slow = false

  private constructor(cache: Cache) {
    this.#cache = cache
  }

  /** Null where the browser has no Cache Storage. */
  static async open(): Promise<Copy | null> {
    try {
      const cache = await Promise.race([
        caches.open(CACHE),
        new Promise<null>((resolve) => setTimeout(resolve, PATIENCE_MS, null)),
      ])
      return cache && new Copy(cache)
    } catch {
      return null
    }
  }

  /** Waits for a copy to be made, but never fails a save because of it: what
   *  it copies is already in IndexedDB. */
  async settle(job: Promise<unknown>): Promise<void> {
    const quiet = job.catch((error) => console.warn('no second copy', error))
    if (this.#slow) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.#slow = true
        resolve()
      }, PATIENCE_MS)
    })
    await Promise.race([quiet.then(() => (this.#slow = false)), late])
    clearTimeout(timer)
  }

  async putImage(image: CopiedImage): Promise<void> {
    const { bytes, ...facts } = image
    await this.#put(`image/${image.line}/${image.rev}`, bytes, facts)
    await this.#clear('image', image)
  }

  async putSettings(settings: CopiedSettings): Promise<void> {
    const { values, ...facts } = settings
    await this.#put(`settings/${settings.line}/${settings.rev}`, new TextEncoder().encode(JSON.stringify(values)), facts)
    await this.#clear('settings', settings)
  }

  /** Newest first. Broken ones are left out. */
  async images(): Promise<CopiedImage[]> {
    const found = await this.#all('image')
    return found.map(({ facts, bytes }) => ({ ...(facts as Omit<CopiedImage, 'bytes'>), bytes }))
  }

  async settings(line: string): Promise<CopiedSettings | undefined> {
    const found = (await this.#all('settings')).filter(({ facts }) => facts.line === line)
    return found.map(({ facts, bytes }) => ({
      ...(facts as Omit<CopiedSettings, 'values'>),
      values: JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>,
    }))[0]
  }

  /** The newest one here, by name alone. */
  async newest(kind: Kind): Promise<{ line: string; rev: number } | undefined> {
    return (await this.#names(kind))[0]
  }

  async putPhoto(ref: string, photo: { bytes: ArrayBuffer; type: string }): Promise<void> {
    await this.#put(`photo/${encodeURIComponent(ref)}`, new Uint8Array(photo.bytes), { type: photo.type })
  }

  async photo(ref: string): Promise<{ bytes: ArrayBuffer; type: string } | undefined> {
    const found = await this.#get(`photo/${encodeURIComponent(ref)}`)
    return found && { bytes: found.bytes.buffer, type: String(found.facts.type) }
  }

  async removePhoto(ref: string): Promise<void> {
    await this.#cache.delete(`${ROOT}photo/${encodeURIComponent(ref)}`)
  }

  async photoRefs(): Promise<string[]> {
    return (await this.#paths('photo/')).map(decodeURIComponent)
  }

  async #paths(under: string): Promise<string[]> {
    const start = ROOT + under
    return (await this.#cache.keys())
      .map((request) => new URL(request.url).pathname)
      .filter((path) => path.startsWith(start))
      .map((path) => path.slice(start.length))
  }

  async #names(kind: Kind): Promise<{ line: string; rev: number }[]> {
    return (await this.#paths(`${kind}/`))
      .map((name) => ({ line: name.split('/')[0]!, rev: Number(name.split('/')[1]) }))
      .sort((a, b) => b.rev - a.rev)
  }

  async #all(kind: Kind) {
    const found = []
    for (const { line, rev } of await this.#names(kind)) {
      const entry = await this.#get(`${kind}/${line}/${rev}`)
      if (entry) found.push(entry)
    }
    return found
  }

  /** Everything `kept` replaces: older ones, and other histories. */
  async #clear(kind: Kind, kept: { line: string; rev: number }): Promise<void> {
    for (const { line, rev } of await this.#names(kind)) {
      if (line !== kept.line || rev < kept.rev) await this.#cache.delete(`${ROOT}${kind}/${line}/${rev}`)
    }
  }

  async #put(path: string, bytes: Uint8Array<ArrayBuffer>, facts: object): Promise<void> {
    const headers = { 'x-facts': encodeURIComponent(JSON.stringify(facts)), 'x-sha256': await hex(bytes) }
    await this.#cache.put(ROOT + path, new Response(bytes, { headers }))
  }

  /** Undefined when it is not here, or not whole. */
  async #get(path: string): Promise<{ facts: Record<string, unknown>; bytes: Uint8Array<ArrayBuffer> } | undefined> {
    const response = await this.#cache.match(ROOT + path)
    if (!response) return
    const bytes = new Uint8Array(await response.arrayBuffer())
    if ((await hex(bytes)) !== response.headers.get('x-sha256')) return
    return { facts: JSON.parse(decodeURIComponent(response.headers.get('x-facts') ?? '{}')), bytes }
  }
}
