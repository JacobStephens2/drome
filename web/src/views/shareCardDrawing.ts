// The share card as a picture: 360 × 640 points drawn at 3× (1080 × 1920),
// laid out like ios/Drome/Views/ShareCardView.swift. `layOut` decides where
// everything goes and `paint` puts it on a canvas. Never a photo, never a note:
// the core's ShareCardData carries neither.

import { flOz, type ShareCardData } from '../core/types'

export const CARD = { width: 360, height: 640, scale: 3 }
const PAD = 28
const INNER = CARD.width - 2 * PAD
const RIGHT = CARD.width - PAD
const MAX_WORKOUTS = 4
/** What `opacity` and colour names mean is in ui/tokens.css (`--card-*`). */
type Ink = 'sand' | 'ink' | 'clay' | 'camel' | 'done'

export type Shape =
  | { kind: 'text'; text: string; x: number; cy: number; size: number; weight: number; tracking: number; color: Ink; opacity: number }
  | { kind: 'box'; x: number; y: number; w: number; h: number; radius: number; color: Ink; opacity: number; line?: number }
  | { kind: 'check'; x: number; y: number; size: number; color: Ink }
  | { kind: 'camel'; x: number; y: number; w: number; h: number; color: Ink }

export type Measure = (text: string, size: number, weight: number, tracking: number) => number

const lineHeight = (size: number) => size * 1.193

const displayDate = (date: string) =>
  new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
    .format(new Date(`${date}T00:00:00Z`))
    .toUpperCase()

/** The six rows. Done comes from the core's flags, never from the totals:
 *  a day filled in by catch-up has no amounts. */
export function taskRows(data: ShareCardData): { title: string; detail: string; done: boolean }[] {
  const oz = (ml: number) => Math.round(flOz(ml))
  return [
    {
      title: 'WATER',
      detail: data.is_backfilled && data.water_ml === 0 ? '' : `${oz(data.water_ml)} / ${oz(data.water_goal_ml)} OZ`,
      done: data.water_done,
    },
    {
      title: 'WORKOUTS ×2',
      detail: data.workouts.length ? `${data.workouts.length} LOGGED` : '',
      done: data.outdoor_workout_done && data.second_workout_done,
    },
    { title: 'READING', detail: data.reading_pages > 0 ? `${data.reading_pages} PAGES` : '', done: data.reading_done },
    { title: 'DIET', detail: '', done: data.diet_done },
    { title: 'NO JUNK OR ALCOHOL', detail: '', done: data.no_junk_done },
    { title: 'PHOTO', detail: '', done: data.photo_done },
  ]
}

export function layOut(data: ShareCardData, lengthDays: number, measure: Measure): Shape[] {
  const shapes: Shape[] = []
  type Style = { size: number; weight?: number; tracking?: number; color?: Ink; opacity?: number }
  /** Draws a line of text, smaller if it would pass `max`. Returns its width. */
  const text = (value: string, x: number, cy: number, style: Style, max = RIGHT - x, right = false): number => {
    const { weight = 900, tracking = 0, color = 'ink', opacity = 1 } = style
    const natural = measure(value, style.size, weight, tracking)
    const fit = Math.min(1, max / natural)
    const width = natural * fit
    shapes.push({
      kind: 'text', text: value, x: right ? x - width : x, cy, size: style.size * fit, weight, tracking: tracking * fit, color, opacity,
    })
    return width
  }
  const rule = (y: number, h: number, opacity = 1) =>
    shapes.push({ kind: 'box', x: PAD, y, w: INNER, h, radius: 0, color: 'ink', opacity })

  // Heights first, so what is left over can be shared out between the blocks.
  const shown = data.workouts.slice(0, MAX_WORKOUTS)
  const more = data.workouts.length - shown.length
  const badges = [data.is_backfilled && 'BACKFILLED', data.out_of_range && 'OUTSIDE CHALLENGE'].filter((b) => !!b) as string[]
  const badgeStyle = { size: 10, weight: 900, tracking: 1.5 }
  const badgeWidth = (label: string) => measure(label, badgeStyle.size, badgeStyle.weight, badgeStyle.tracking) + 12
  const date = displayDate(data.date)
  const dateStyle = { size: 14, weight: 600, tracking: 2, opacity: 0.7 }
  const dateWidth = measure(date, dateStyle.size, dateStyle.weight, dateStyle.tracking)
  const badgesBelow = badges.length > 0 && dateWidth + badges.reduce((sum, b) => sum + 8 + badgeWidth(b), 0) > INNER

  const rows = taskRows(data)
  const HEADER = 31
  const DAY = lineHeight(84) + 4 + lineHeight(14) + (badgesBelow ? 22 : 0)
  const workouts =
    lineHeight(11) + (shown.length ? shown.length * (8 + 20) : 8 + lineHeight(14)) + (more > 0 ? 8 + lineHeight(12) : 0)
  const RUN = 11 + lineHeight(24)
  const FOOTER = 16 + lineHeight(10)
  let rowPad = 6
  const gap = () =>
    (CARD.height - 2 * PAD - HEADER - DAY - (11 + rows.length * (22 + 2 * rowPad)) - workouts - RUN - FOOTER) / 4
  while (gap() < 10 && rowPad > 1) rowPad -= 0.5 // A long day: closer rows, same words.
  const space = gap()

  // Jerome, the name, and COMPLETE only for a finished day.
  let y = PAD
  shapes.push({ kind: 'camel', x: PAD, y, w: 27, h: 31, color: 'camel' })
  text('DROME', PAD + 35, y + HEADER / 2, { size: 15, tracking: 3 })
  if (data.core_complete) {
    const width = text('COMPLETE', RIGHT, y + HEADER / 2, { size: 12, tracking: 1.5, color: 'done' }, 150, true)
    shapes.push({ kind: 'check', x: RIGHT - width - 4 - 13, y: y + HEADER / 2 - 6.5, size: 13, color: 'done' })
  }
  y += HEADER + space

  text(`DAY ${data.day_index}`, PAD, y + lineHeight(84) / 2, { size: 84, tracking: -3 })
  y += lineHeight(84) + 4
  let x = PAD + text(date, PAD, y + lineHeight(14) / 2, dateStyle) + 8
  let badgeY = y + lineHeight(14) / 2
  y += lineHeight(14)
  if (badgesBelow) {
    x = PAD
    badgeY = y + 14
    y += 22
  }
  for (const label of badges) {
    const width = badgeWidth(label)
    shapes.push({ kind: 'box', x, y: badgeY - 8, w: width, h: 16, radius: 4, color: 'ink', opacity: 0.35, line: 1 })
    text(label, x + 6, badgeY, { ...badgeStyle, opacity: 0.55 })
    x += width + 8
  }
  y += space

  rule(y, 3)
  y += 11
  for (const row of rows) {
    const cy = y + rowPad + 11
    if (row.done) shapes.push({ kind: 'check', x: PAD, y: cy - 10, size: 20, color: 'done' })
    else shapes.push({ kind: 'box', x: PAD + 1, y: cy - 9, w: 18, h: 18, radius: 4, color: 'ink', opacity: 0.35, line: 2 })
    const width = text(row.title, PAD + 31, cy, { size: 16, tracking: 1 })
    if (row.detail)
      text(row.detail, RIGHT, cy, { size: 14, weight: 600, tracking: 0.5, opacity: 0.65 }, INNER - 31 - width - 10, true)
    y += 22 + 2 * rowPad
  }
  y += space

  text('WORKOUTS', PAD, y + lineHeight(11) / 2, { size: 11, tracking: 2.5, opacity: 0.55 })
  y += lineHeight(11)
  if (!shown.length) {
    text(data.is_backfilled ? 'LOGGED VIA BACKFILL' : 'NONE LOGGED', PAD, y + 8 + lineHeight(14) / 2, {
      size: 14, weight: 600, tracking: 1, opacity: 0.45,
    })
    y += 8 + lineHeight(14)
  }
  for (const workout of shown) {
    const cy = y + 8 + 10
    text(`${workout.duration_min} MIN`, PAD, cy, { size: 16 })
    if (workout.outdoor) {
      const width = measure('OUTDOOR', 10, 900, 1.5) + 16
      shapes.push({ kind: 'box', x: RIGHT - width, y: cy - 10, w: width, h: 20, radius: 10, color: 'clay', opacity: 1 })
      text('OUTDOOR', RIGHT - width + 8, cy, { size: 10, tracking: 1.5, color: 'sand' })
    }
    y += 28
  }
  if (more > 0) {
    text(`+ ${more} MORE`, PAD, y + 8 + lineHeight(12) / 2, { size: 12, tracking: 1.5, opacity: 0.5 })
    y += 8 + lineHeight(12)
  }
  y += space

  rule(y, 1, 0.25)
  y += 11
  text('CURRENT RUN', PAD, y + lineHeight(24) / 2 + 3, { size: 12, tracking: 2, opacity: 0.6 })
  text(data.current_run === 1 ? '1 DAY' : `${data.current_run} DAYS`, RIGHT, y + lineHeight(24) / 2, { size: 24, tracking: -0.5 }, 170, true)
  y += lineHeight(24) + 16

  const footer = { size: 10, weight: 600, opacity: 0.45 }
  const site = text('drome.day', RIGHT, y + lineHeight(10) / 2, { ...footer, tracking: 1 }, 100, true)
  text(
    `${data.ruleset_label.toUpperCase()} MODE · ${data.day_index} OF ${lengthDays}`,
    PAD, y + lineHeight(10) / 2, { ...footer, tracking: 2 }, INNER - site - 12,
  )
  return shapes
}

/** CamelMarkShape, as percentages of its box. */
const CAMEL =
  'M4 19C6 14 11 11 16 9Q20 3 21 2Q24 4 23 8Q27 3 27 2Q30 5 28 9C32 20 31 33 35 38C39 41 44 40 48 37' +
  'C54 32 56 19 62 17C76 11 83 28 88 48C94 55 91 69 94 76L98 80L95 79L93 82C89 70 94 58 90 52C89 59 87 67 86 74' +
  'Q90 76 88 78L88 94Q87 99 81 98Q78 97 79 94L80 79Q77 77 78 75L75 62L73 75Q77 77 75 79L74 94Q73 99 67 98Q64 97 65 94' +
  'L67 61C62 62 56 63 51 61L52 75Q56 77 54 79L53 94Q52 99 46 98Q43 97 44 94L45 63L41 75Q45 77 43 79L41 94' +
  'Q40 99 33 98Q30 97 31 94L34 55C30 51 25 47 25 42L25 27Q22 24 18 21Q13 26 10 25Q2 24 4 19Z'

export function paint(data: ShareCardData, lengthDays: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = CARD.width * CARD.scale
  canvas.height = CARD.height * CARD.scale
  const c = canvas.getContext('2d')!
  const tokens = getComputedStyle(document.documentElement)
  const color = (name: Ink) => tokens.getPropertyValue(`--card-${name}`).trim()
  const family = tokens.getPropertyValue('--font')
  const setFont = (size: number, weight: number) => (c.font = `${weight} ${size}px ${family}`)

  c.scale(CARD.scale, CARD.scale)
  c.textBaseline = 'alphabetic'
  c.fillStyle = color('sand')
  c.fillRect(0, 0, CARD.width, CARD.height)

  // Not every browser can track canvas text, so each letter is placed.
  const measure: Measure = (text, size, weight, tracking) => {
    setFont(size, weight)
    return c.measureText(text).width + tracking * (text.length - 1)
  }
  for (const shape of layOut(data, lengthDays, measure)) {
    c.fillStyle = c.strokeStyle = color(shape.color)
    c.globalAlpha = 'opacity' in shape ? shape.opacity : 1
    switch (shape.kind) {
      case 'text': {
        setFont(shape.size, shape.weight)
        const baseline = shape.cy + shape.size * 0.355
        for (let i = 0; i < shape.text.length; i++)
          c.fillText(
            shape.text[i]!,
            shape.x + c.measureText(shape.text.slice(0, i + 1)).width - c.measureText(shape.text[i]!).width + i * shape.tracking,
            baseline,
          )
        break
      }
      case 'box':
        rounded(c, shape.x, shape.y, shape.w, shape.h, shape.radius)
        if (shape.line) {
          c.lineWidth = shape.line
          c.stroke()
        } else c.fill()
        break
      case 'check': {
        const { x, y, size } = shape
        rounded(c, x, y, size, size, size * 0.22)
        c.fill()
        c.strokeStyle = color('sand')
        c.lineWidth = size * 0.13
        c.lineCap = c.lineJoin = 'round'
        c.beginPath()
        c.moveTo(x + size * 0.27, y + size * 0.53)
        c.lineTo(x + size * 0.43, y + size * 0.7)
        c.lineTo(x + size * 0.73, y + size * 0.31)
        c.stroke()
        break
      }
      case 'camel':
        c.save()
        c.translate(shape.x, shape.y)
        c.scale(shape.w / 100, shape.h / 100)
        c.fill(new Path2D(CAMEL))
        c.restore()
        break
    }
  }
  return canvas
}

function rounded(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radius: number): void {
  const r = Math.min(radius, w / 2, h / 2)
  c.beginPath()
  c.moveTo(x + r, y)
  c.arcTo(x + w, y, x + w, y + h, r)
  c.arcTo(x + w, y + h, x, y + h, r)
  c.arcTo(x, y + h, x, y, r)
  c.arcTo(x, y, x + w, y, r)
  c.closePath()
}

/** The whole card in words, for people who can't see the picture. */
export function describe(data: ShareCardData, lengthDays: number): string {
  const rows = taskRows(data).map(
    (row) => `${row.title.toLowerCase().replace('×2', 'two')}${row.detail ? ` ${row.detail.toLowerCase()}` : ''}, ${row.done ? 'done' : 'not done'}`,
  )
  const marks = [data.core_complete && 'complete', data.is_backfilled && 'backfilled', data.out_of_range && 'outside challenge']
  return (
    [`Day ${data.day_index} of ${lengthDays}`, displayDate(data.date), ...marks].filter(Boolean).join(', ') +
    `. ${rows.join('; ')}. Current run: ${data.current_run === 1 ? '1 day' : `${data.current_run} days`}. ${data.ruleset_label} mode.`
  )
}
