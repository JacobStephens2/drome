// The share card and the ways to send it, from
// ios/Drome/Views/ShareCardView.swift. What is shown is the file that is sent.

import { signal } from '@preact/signals'
import { useEffect, useState } from 'preact/hooks'
import type { ShareCardData } from '../core/types'
import * as model from '../model'
import { myGroups } from '../net/groups'
import { Icon } from '../ui/Icon'
import { Sheet } from '../ui/Sheet'
import { saveFile } from './saveFile'
import { describe, paint } from './shareCardDrawing'
import './ShareCard.css'

/** Where a friend can start. Someone in a group shares their group's invite. */
export const shareLink = signal('https://drome.day/app/')

export function ShareCardSheet({ data, onClose }: { onClose: () => void; data: ShareCardData }) {
  const lengthDays = model.challenge.value?.length_days ?? 75
  const [card, setCard] = useState<{ file: File; url: string } | null>(null)
  const [failed, setFailed] = useState(false)
  const [withLink, setWithLink] = useState(() => myGroups.value.length > 0)
  const [note, setNote] = useState('')
  const link = shareLink.value
  const message = `${data.out_of_range ? 'My day' : `Day ${data.day_index} of ${lengthDays}`} on Drome. Start yours in your browser: ${link}`

  useEffect(() => {
    let url = ''
    let gone = false
    paint(data, lengthDays).toBlob((blob) => {
      if (gone) return
      if (!blob) return setFailed(true)
      const file = new File([blob], 'drome-day.png', { type: 'image/png' })
      url = URL.createObjectURL(file)
      setCard({ file, url })
    }, 'image/png')
    return () => {
      gone = true
      if (url) URL.revokeObjectURL(url)
    }
  }, [])

  const canShare = !!card && !!navigator.canShare?.({ files: [card.file] })
  const [shareRefused, setShareRefused] = useState(false)

  const share = async () => {
    try {
      await navigator.share({
        files: [card!.file],
        title: `Drome — Day ${data.day_index}`,
        ...(withLink && { text: message }),
      })
    } catch (error) {
      // Closing the share sheet is not a failure.
      if ((error as DOMException).name !== 'AbortError') setShareRefused(true)
    }
  }
  const copy = async (what: 'Image' | 'Link', write: () => Promise<void>) => {
    setNote('')
    try {
      await write()
      setNote(`${what} copied.`)
    } catch {
      setNote(`This browser didn’t allow copying. ${what === 'Image' ? 'Download it instead.' : link}`)
    }
  }

  return (
    <Sheet title="Share card" onClose={onClose} class="share-card">
      <div class="share-card-preview">
        {card ? (
          <img src={card.url} width={360} height={640} alt={describe(data, lengthDays)} />
        ) : (
          <div class="share-card-wait" role="status">
            {failed ? 'This browser couldn’t draw the card.' : <span class="sr">Drawing the card</span>}
          </div>
        )}
      </div>

      <label class="share-card-link">
        <Icon name="link" />
        <span class="grow">
          <span class="share-card-link-title">Add an invite link</span>
          <span class="foot">{link.replace(/^https?:\/\//, '')}</span>
        </span>
        <input
          type="checkbox"
          role="switch"
          class="switch"
          checked={withLink}
          onChange={(event) => setWithLink(event.currentTarget.checked)}
        />
      </label>

      {!card || (canShare && !shareRefused) ? (
        <button type="button" class="btn primary share-card-send num" disabled={!card} onClick={() => void share()}>
          <Icon name="share" /> Share Day {data.day_index}
        </button>
      ) : (
        <div class="stack tight">
          <button type="button" class="btn primary share-card-send num" onClick={() => void saveFile(card.file)}>
            <Icon name="download" /> Download Day {data.day_index}
          </button>
          <div class="share-card-copies">
            {typeof ClipboardItem !== 'undefined' && (
              <button
                type="button"
                class="btn outline"
                onClick={() =>
                  void copy('Image', () => navigator.clipboard.write([new ClipboardItem({ 'image/png': card.file })]))
                }
              >
                Copy image
              </button>
            )}
            {withLink && (
              <button
                type="button"
                class="btn outline"
                onClick={() => void copy('Link', () => navigator.clipboard.writeText(message))}
              >
                Copy link
              </button>
            )}
          </div>
        </div>
      )}
      <p class="foot share-card-note" role="status">
        {note}
      </p>
    </Sheet>
  )
}
