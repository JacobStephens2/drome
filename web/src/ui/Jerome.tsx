// Jerome the camel, from ios/Drome/Views/CamelView.swift: the drawing's own
// outline and eye over two gentle waves, filling bottom-up. `celebrating` adds
// a small satisfied bounce, never confetti.

import { useEffect, useRef } from 'preact/hooks'

const W = 248
const H = 280
const TAU = Math.PI * 2

function wavePath(level: number, phase: number, amplitudeScale: number, nudge: number): string {
  const l = Math.min(1, Math.max(0, level + (level > 0 ? nudge : 0)))
  if (l <= 0) return ''
  const surface = H - H * l
  const taper = Math.min(1, Math.min(l, 1 - l) * 10)
  const amplitude = H * 0.022 * amplitudeScale * taper
  const wavelength = W / 1.4
  let d = ''
  for (let x = 0; x <= W; x += W / 40) {
    const y = surface + Math.sin((x / wavelength) * TAU + phase) * amplitude
    d += `${d ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(2)}`
  }
  return `${d}L${W} ${H}L0 ${H}Z`
}

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches

export function Jerome(props: { fill: number; celebrating?: boolean; class?: string; decorative?: boolean }) {
  const target = Math.min(1, Math.max(0, props.fill || 0))
  const celebrating = !!props.celebrating
  const root = useRef<HTMLDivElement>(null)
  const back = useRef<SVGPathElement>(null)
  const front = useRef<SVGPathElement>(null)
  const shown = useRef(target)

  useEffect(() => {
    const draw = (t: number) => {
      back.current?.setAttribute('d', wavePath(shown.current, t * 1.1 + Math.PI / 1.6, 0.7, 0.014))
      front.current?.setAttribute('d', wavePath(shown.current, t * 1.5, 1, 0))
      const wiggle = celebrating ? Math.sin(t * 4.5) : 0
      if (root.current)
        root.current.style.transform = celebrating
          ? `translateY(${-Math.abs(wiggle) * 3}px) rotate(${wiggle * 2}deg)`
          : ''
    }
    if (still()) {
      shown.current = target
      draw(0)
      return
    }
    const from = shown.current
    const began = performance.now()
    let frame = 0
    const step = (ms: number) => {
      const p = Math.min(1, (ms - began) / 600)
      shown.current = from + (target - from) * (1 - (1 - p) ** 3)
      draw(ms / 1000)
      // Nothing moves on an empty or a full Jerome: let the phone rest.
      if (p < 1 || celebrating || (target > 0 && target < 1)) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [target, celebrating])

  const label = `Jerome the camel, ${Math.round(target * 100)} percent full of water`
  return (
    <div
      ref={root}
      class={`jerome ${props.class ?? ''}`}
      style={{ transformOrigin: 'bottom' }}
      {...(props.decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label })}
    >
      <svg class="fill" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <path ref={back} class="wave" opacity="0.45" d={wavePath(shown.current, Math.PI / 1.6, 0.7, 0.014)} />
        <path ref={front} class="wave" d={wavePath(shown.current, 0, 1, 0)} />
      </svg>
      <div class="trace" />
      <div class="eye" />
    </div>
  )
}
