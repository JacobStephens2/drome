// Jerome the camel, from ios/Drome/Views/CamelView.swift: the drawing's own
// outline and eye over two gentle waves, filling bottom-up. `celebrating` adds
// a small satisfied bounce, never confetti.
//
// The waves and the bounce are CSS animations of `transform`, so the graphics
// chip keeps them smooth while a cheap phone's processor is busy. Script runs
// only while the water level itself is moving.

import { useLayoutEffect, useRef } from 'preact/hooks'
import { springAt, still, type Spring } from './spring'
import './Jerome.css'

const W = 248
const H = 280
const TAU = Math.PI * 2
const WAVELENGTH = W / 1.4
/** One wavelength wider than Jerome, so it can flow by one and start again. */
const LENGTH = W + WAVELENGTH
/** Room above the water line for the crests. */
const CREST = 7

/** `.snappy(duration: 0.6)` */
const LEVEL_SPRING: Spring = { response: 0.6, damping: 0.85 }

const LAYERS = [
  { name: 'back', phase: Math.PI / 1.6, amplitude: 0.7, nudge: 0.014 },
  { name: 'front', phase: 0, amplitude: 1, nudge: 0 },
]

/** Calm near empty and near full, so a crest never pokes past the drawing. */
const taper = (level: number) => Math.min(1, Math.min(level, 1 - level) * 10)

function wavePath(phase: number, amplitude: number): string {
  let d = `M0 ${H}`
  for (let i = 0; i <= 96; i++) {
    const x = (LENGTH * i) / 96
    d += `L${x.toFixed(1)} ${(Math.sin((x / WAVELENGTH) * TAU + phase) * amplitude).toFixed(2)}`
  }
  return `${d}L${LENGTH} ${H}Z`
}

export function Jerome(props: { fill: number; celebrating?: boolean; class?: string; decorative?: boolean }) {
  const target = Math.min(1, Math.max(0, props.fill || 0))
  const water = useRef<HTMLDivElement>(null)
  /** Where the level was heading, and how it was moving, at `at`. */
  const motion = useRef({ target, off: 0, speed: 0, at: 0 })

  useLayoutEffect(() => {
    const m = motion.current
    const layers = [...water.current!.children] as HTMLElement[]
    const drawn = layers.map(() => -1)
    const draw = (level: number) =>
      LAYERS.forEach((layer, i) => {
        const l = level > 0 ? Math.min(1, level + layer.nudge) : 0
        const style = layers[i]!.style
        style.visibility = l > 0 ? '' : 'hidden'
        style.transform = `translateY(${((1 - l) * 100).toFixed(3)}%)`
        const amplitude = Math.round(H * 0.022 * layer.amplitude * taper(l) * 20) / 20
        if (amplitude === drawn[i]) return
        drawn[i] = amplitude
        layers[i]!.querySelector('path')!.setAttribute('d', wavePath(layer.phase, amplitude))
      })

    const now = performance.now()
    if (m.target !== target) {
      // Keep the speed it already has: under a finger the target moves often.
      const [off, speed] = springAt(LEVEL_SPRING, m.off, m.speed, (now - m.at) / 1000)
      motion.current = { target, off: m.target + off - target, speed, at: now }
    }
    if (still()) motion.current = { target, off: 0, speed: 0, at: now }

    let frame = 0
    const step = () => {
      const { off, speed, at } = motion.current
      const [left, v] = springAt(LEVEL_SPRING, off, speed, (performance.now() - at) / 1000)
      if (Math.abs(left) < 0.0005 && Math.abs(v) < 0.005) return draw(target)
      draw(Math.min(1, Math.max(0, target + left)))
      frame = requestAnimationFrame(step)
    }
    step()
    return () => cancelAnimationFrame(frame)
  }, [target])

  return (
    <div
      class={`jerome ${props.celebrating ? 'glad' : ''} ${props.class ?? ''}`}
      {...(props.decorative
        ? { 'aria-hidden': true }
        : { role: 'img', 'aria-label': `Jerome the camel, ${Math.round(target * 100)} percent full of water` })}
    >
      <div ref={water} class={`fill ${target > 0 && target < 1 ? 'flowing' : ''}`}>
        {LAYERS.map((layer) => (
          <div key={layer.name} class={`jerome-water ${layer.name}`}>
            <svg viewBox={`0 ${-CREST} ${LENGTH} ${H + CREST}`} preserveAspectRatio="none">
              <path />
            </svg>
          </div>
        ))}
      </div>
      <div class="trace" />
      <div class="eye" />
    </div>
  )
}
