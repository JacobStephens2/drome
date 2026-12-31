// Jerome's outline goes out in fewer characters and is still, point for point,
// the drawing in the iPhone's asset catalog.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { shorten } from '../../outline.mjs'

const assets = new URL('../../../ios/Drome/Assets.xcassets/', import.meta.url)

/** Every drawn segment as absolute [from, control, control, to]. */
function segments(svg) {
  const all = []
  for (const [, d, , tx = 0, ty = 0] of svg.matchAll(/<path d="([^"]*)"( transform="translate\((-?\d+),(-?\d+)\)")?/g)) {
    const t = d.match(/[a-zA-Z]|-?\d+/g)
    let [x, y, sx, sy, command, i] = [0, 0, 0, 0, '', 0]
    while (i < t.length) {
      if (/[a-z]/i.test(t[i])) command = t[i++]
      const own = command === command.toLowerCase()
      const at = () => [+t[i++] + (own ? x : +tx), +t[i++] + (own ? y : +ty)]
      if (command === 'M') [x, y] = [sx, sy] = at()
      else if (/z/i.test(command)) [x, y] = [sx, sy]
      else {
        const from = [x, y]
        const points = /c/i.test(command) ? [at(), at(), at()] : [command === 'h' ? [x + +t[i++], y] : command === 'v' ? [x, y + +t[i++]] : at()]
        all.push([from, ...points])
        ;[x, y] = points.at(-1)
      }
    }
  }
  return all
}

for (const name of ['JeromeTrace', 'JeromeEye'])
  test(`${name} keeps every point`, () => {
    const drawn = String(readFileSync(new URL(`${name}.imageset/${name}.svg`, assets)))
    const [before, after] = [segments(drawn), segments(shorten(drawn))]
    assert.ok(before.length > 10)
    assert.equal(after.length, before.length)
    before.forEach((curve, i) => {
      if (after[i].length === 4) return assert.deepEqual(after[i], curve)
      // Written as a line: same ends, and the curve never left that line.
      const [[ax, ay], [bx, by]] = after[i]
      assert.deepEqual([curve[0], curve[3]], after[i])
      for (const [px, py] of curve) {
        assert.ok((px - ax) * (by - ay) === (py - ay) * (bx - ax))
        assert.ok(Math.min(ax, bx) <= px && px <= Math.max(ax, bx) && Math.min(ay, by) <= py && py <= Math.max(ay, by))
      }
    })
  })
