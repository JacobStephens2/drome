// Progress photos (ios/Drome/PhotoStore.swift). They live in this browser's
// storage and nowhere else: never uploaded, never on a share card. The log
// keeps only a reference, "<date>-<random>.jpg", and a picture is saved in the
// same transaction as its log, so there is never one without the other.

import { now } from './core/clock'
import type { StoredPhoto } from './core/store'
import type { DayDate } from './core/types'
import * as model from './model'

const LONGEST_SIDE = 1600
const QUALITY = 0.85
const TYPE = 'image/jpeg'

/** The browser cannot decode this file. `heic` when that is the likely reason. */
export class UnreadablePicture extends Error {
  constructor(readonly heic: boolean) {
    super(heic ? 'HEIC' : 'unreadable')
  }
}

export const looksLikeHeic = (file: { name?: string; type: string }): boolean =>
  /^image\/hei[cf]/i.test(file.type) || /\.(heic|heif|hif)$/i.test(file.name ?? '')

/** The size to store: never larger than `longest`, never enlarged. */
export function fitInside(width: number, height: number, longest = LONGEST_SIDE): [number, number] {
  const scale = Math.min(1, longest / Math.max(width, height))
  return [Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale))]
}

/** Redraws the picture upright and smaller. Only pixels come through, so the
 *  place, time and camera written in the original file are gone. */
export async function shrink(file: File): Promise<ArrayBuffer> {
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.src = url
    await image.decode().catch(() => {
      throw new UnreadablePicture(looksLikeHeic(file))
    })
    // An <img> turns the picture the way its EXIF says, and so does drawing it.
    const canvas = document.createElement('canvas')
    ;[canvas.width, canvas.height] = fitInside(image.naturalWidth, image.naturalHeight)
    const context = canvas.getContext('2d')
    if (!context) throw new UnreadablePicture(false)
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const jpeg = await new Promise<Blob | null>((done) => canvas.toBlob(done, TYPE, QUALITY))
    canvas.width = canvas.height = 0 // Phones are slow to give this memory back.
    if (jpeg?.type !== TYPE) throw new UnreadablePicture(false)
    return await jpeg.arrayBuffer()
  } finally {
    URL.revokeObjectURL(url)
  }
}

const newRef = (date: DayDate) =>
  `${date}-${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('')}.jpg`

/** Shrinks a picture and logs today's photo with it. `replacing` takes the
 *  place of the day's earlier pictures. False when the save failed (reported). */
export async function attachPhoto(file: File, replacing: boolean): Promise<boolean> {
  const bytes = await shrink(file)
  const at = now()
  let ref = ''
  let dropped: string[] = []
  const saved = await model.saveLog(
    (call) => {
      dropped = []
      const { date, day } = call.today({ now: at })
      if (replacing && day.revocable.photo)
        dropped = call.revoke_task({ now: at, date, task: 'Photo' }).revoked_photo_refs
      ref = newRef(date)
      const result = call.log_photo_done({ now: at, photo_ref: ref })
      // A new picture on a finished day is not a second finish.
      return { ...result, day_became_complete: result.day_became_complete && !day.core_complete }
    },
    { photos: () => ({ remove: dropped, put: [{ ref, bytes, type: TYPE }] }) },
  )
  return saved !== null
}

interface LoggedEvent {
  kind: string
  revoked: boolean
  payload: { photo_ref?: string | null }
}

/** The pictures the log says belong to a day, oldest first. A reference starts
 *  with its day, the iPhone's ("2026-06-21.jpg") too. */
export function photoRefs(exported: string, date: DayDate): string[] {
  const { events } = JSON.parse(exported) as { events: LoggedEvent[] }
  const refs = events
    .filter((event) => event.kind === 'photo_done' && !event.revoked)
    .map((event) => event.payload.photo_ref)
    .filter((ref): ref is string => !!ref?.startsWith(date))
  return [...new Set(refs)]
}

export interface DayPhotos {
  here: { ref: string; photo: StoredPhoto }[]
  /** A picture was logged, but this browser has none of the day's. */
  elsewhere: boolean
  /** Storage did not answer: there may be a picture. */
  unread: boolean
}

export async function loadPhotos(refs: string[]): Promise<DayPhotos> {
  const store = model.openStore()
  let unread = false
  const look = (ref: string) => store.photo(ref).catch(() => void (unread = true))
  const found = await Promise.all(refs.map(async (ref) => ({ ref, photo: (await look(ref)) ?? undefined })))
  const here = found.filter((p): p is DayPhotos['here'][number] => p.photo !== undefined)
  return { here, elsewhere: !unread && refs.length > 0 && here.length === 0, unread }
}
