// The progress photo, from ios/Drome/Views/PhotoView.swift: today's check-off,
// a true toggle, and a picture to go with it if you like. Also the parts the
// day editor shows for any other day.

import type { ComponentChildren } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import type { StoredPhoto } from '../core/store'
import type { DayDate } from '../core/types'
import * as model from '../model'
import { attachPhoto, loadPhotos, photoRefs, UnreadablePicture, type DayPhotos } from '../photos'
import { Icon } from '../ui/Icon'
import { Dialog, Sheet } from '../ui/Sheet'
import { saveFile } from './saveFile'
import { useOneAtATime } from './useOneAtATime'
import './Photo.css'

const touch = () => matchMedia('(pointer: coarse)').matches

export function PhotoSheet({ onClose }: { onClose: () => void }) {
  const today = model.today.value
  const date = today?.date ?? ''
  const done = !!today?.day.photo_done
  const revocable = !!today?.day.revocable.photo
  const photos = useDayPhotos(date, revocable)
  const hasPicture = photos.here.length > 0
  const [problem, setProblem] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const [unmark, question] = useUnmarkPhoto()
  const oneAtATime = useOneAtATime()

  const attach = (file: File) =>
    oneAtATime(async () => {
      setProblem(null)
      setWorking(true)
      try {
        await attachPhoto(file, hasPicture)
      } catch (error) {
        setProblem(
          error instanceof UnreadablePicture && error.heic
            ? 'This browser can’t open HEIC photos. Choose a JPEG or PNG' +
                (done ? '.' : ', or mark it as taken without a picture.')
            : 'Couldn’t attach that photo. Try another' +
                (done ? '.' : ', or mark it as taken without a picture.'),
        )
      }
      setWorking(false)
    })

  return (
    <Sheet title="Progress photo" onClose={onClose}>
      <div class="photo">
        <p class={`photo-status ${done ? 'done' : ''}`} role="status">
          <Icon name={done ? 'checkCircle' : 'circle'} />
          {done ? 'Photo done today' : 'Not done yet'}
        </p>

        <DayPictures date={date} photos={photos} label="Today’s progress photo" />

        {!done ? (
          <button type="button" class="btn primary photo-mark" onClick={() => oneAtATime(() => model.logPhotoDone())}>
            {problem ? 'Mark as taken without a picture' : 'Mark photo taken'}
          </button>
        ) : (
          revocable && (
            <button
              type="button"
              class="photo-unmark"
              onClick={() => oneAtATime(unmark)}
            >
              Un-mark today’s photo
            </button>
          )
        )}

        {model.storageWorks.value ? (
          <Pickers
            label={hasPicture ? 'Replace today’s photo' : 'Attach today’s photo'}
            working={working}
            onPick={attach}
          />
        ) : (
          <p class="foot">This browser isn’t letting Drome store anything, so it can’t keep a picture.</p>
        )}
        <p class="photo-problem" role="alert">
          {problem}
        </p>
        <p class="foot">Photos stay in this browser. They never appear in share cards.</p>
      </div>
      {question}
    </Sheet>
  )
}

/** A camera button and a library button on phones; one button elsewhere. */
function Pickers(props: { label: string; working: boolean; onPick: (file: File) => void }) {
  const pick = (event: Event) => {
    const input = event.currentTarget as HTMLInputElement
    const file = input.files?.[0]
    input.value = '' // So the same file can be chosen again.
    if (file) props.onPick(file)
  }
  const picker = (text: string, icon: 'camera' | 'photo', capture?: 'user') => (
    <label class={`photo-pick ${props.working ? 'busy' : ''}`}>
      <Icon name={icon} />
      {props.working ? 'Saving…' : text}
      <input
        class="sr"
        type="file"
        accept="image/*"
        capture={capture}
        disabled={props.working}
        aria-label={capture ? `${props.label} with the camera` : props.label}
        onChange={pick}
      />
    </label>
  )
  if (!touch()) return picker(props.label, 'photo')
  return (
    <div class="stack tight" role="group" aria-label={props.label}>
      <h3 class="section-label">{props.label}</h3>
      <div class="photo-picks">
        {picker('Take one', 'camera', 'user')}
        {picker('Choose one', 'photo')}
      </div>
    </div>
  )
}

// MARK: a day's pictures (also used by the day editor)

/** The pictures of a day, re-read when the log changes. */
export function useDayPhotos(date: DayDate, revocable: boolean): DayPhotos {
  const revision = model.revision.value
  // Only a live log can have a picture, so most days skip reading the log.
  const refs = useMemo(() => {
    try {
      return revocable ? photoRefs(model.exportJson(), date) : []
    } catch {
      return []
    }
  }, [date, revocable, revision])
  const [photos, setPhotos] = useState<DayPhotos>({ here: [], elsewhere: false, unread: false })
  useEffect(() => {
    let current = true
    void loadPhotos(refs).then((loaded) => current && setPhotos(loaded))
    return () => void (current = false)
  }, [refs.join()])
  return photos
}

export function DayPictures({ date, photos, label }: { date: DayDate; photos: DayPhotos; label: string }) {
  if (photos.elsewhere)
    return (
      <p class="photo-elsewhere">
        <Icon name="photo" />
        <span>The picture is on another device. This browser doesn’t have a copy.</span>
      </p>
    )
  return (
    <>
      {photos.unread && (
        <p class="photo-elsewhere">
          <Icon name="photo" />
          <span>This browser couldn’t open the picture just now. Close this and try again in a moment.</span>
        </p>
      )}
      {photos.here.map(({ ref, photo }, index) => (
        <Picture
          key={ref}
          photo={photo}
          name={`drome-${date}${index ? `-${index + 1}` : ''}.jpg`}
          label={label}
        />
      ))}
    </>
  )
}

function Picture({ photo, name, label }: { photo: StoredPhoto; name: string; label: string }) {
  const [url, setUrl] = useState<string>()
  const [open, setOpen] = useState(false)
  const [file] = useState(() => new File([photo.bytes], name, { type: photo.type }))
  useEffect(() => {
    const made = URL.createObjectURL(file)
    setUrl(made)
    return () => URL.revokeObjectURL(made)
  }, [])
  if (!url) return <div class="photo-frame" />
  const save = (
    <button type="button" class="photo-save" onClick={() => void saveFile(file)}>
      <Icon name="download" size={18} /> Save to this device
    </button>
  )
  return (
    <div>
      <button type="button" class="photo-frame" aria-label={`${label}. Show it full size`} onClick={() => setOpen(true)}>
        <img src={url} alt="" />
      </button>
      {save}
      {open && (
        <Sheet title={label} full onClose={() => setOpen(false)}>
          <div class="photo-full">
            <img src={url} alt={label} />
            {save}
          </div>
        </Sheet>
      )}
    </div>
  )
}

/** The one way to un-mark a photo. It deletes the picture; on the iPhone the
 *  original stays in Photos, but one taken here may exist nowhere else, so
 *  when there is or may be one this asks. It looks when tapped, not at what is
 *  drawn.
 *  Returns the action and the question to render while it is open. */
export function useUnmarkPhoto(date?: DayDate): [unmark: () => Promise<void>, question: ComponentChildren] {
  const [asking, setAsking] = useState<DayDate | null>(null)
  const unmark = async () => {
    const day = date ?? model.today.value?.date
    if (!day) return
    const { here, unread } = await loadPhotos(photoRefs(model.exportJson(), day))
    if (here.length || unread) setAsking(day)
    else await model.revokeTask('Photo', day)
  }
  const question = asking && (
    <Dialog
      title="Un-mark and delete the picture?"
      message="It’s only kept in this browser. Save it to this device first if you want to keep it."
      actions={[
        {
          label: 'Delete the picture',
          kind: 'danger',
          run: () => {
            setAsking(null)
            void model.revokeTask('Photo', asking)
          },
        },
        { label: 'Keep it', run: () => setAsking(null) },
      ]}
    />
  )
  return [unmark, question]
}
