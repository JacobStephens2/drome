// The day's season card: quiet, optional, folds away. It changes no rules.

import { useEffect, useState } from 'preact/hooks'
import type { DayDate } from '../core/types'
import { Icon } from '../ui/Icon'
import { activeSeason, seasonDay, type SeasonDay } from '.'
import './SeasonCard.css'

/** Only how the card was left, so it may live outside the durable store. */
const FOLDED = 'drome.season.folded'
const wasFolded = () => {
  try {
    return localStorage.getItem(FOLDED) === '1'
  } catch {
    return false
  }
}
const rememberFolded = (folded: boolean) => {
  try {
    if (folded) localStorage.setItem(FOLDED, '1')
    else localStorage.removeItem(FOLDED)
  } catch {}
}

export function SeasonCard({ date }: { date: DayDate }) {
  const season = activeSeason.value
  const [card, setCard] = useState<SeasonDay | null>(null)

  useEffect(() => {
    let current = true
    if (!season) setCard(null)
    else void seasonDay(season, date).then((day) => current && setCard(day))
    return () => void (current = false)
  }, [season, date])

  if (!season || card?.date !== date) return null
  return (
    <details
      class="season"
      open={!wasFolded()}
      onToggle={(event) => rememberFolded(!event.currentTarget.open)}
    >
      <summary>
        <span class="season-head">
          <span class="season-label">{card.label}</span>
          <span class="season-title">{card.title}</span>
        </span>
        <Icon name="chevron" size={18} />
      </summary>
      <figure>
        <blockquote>{card.verse}</blockquote>
        <figcaption>{card.ref}</figcaption>
      </figure>
      <p class="season-thought">{card.thought}</p>
      <p class="season-do">
        <span>If you like</span> {card.do}
      </p>
    </details>
  )
}
