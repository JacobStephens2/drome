// Writes Jerome's outline in fewer characters, and changes nothing else. The
// traced drawing (assets/melissa-jerome) is whole-number curves from an origin
// of their own; here the same curves are measured from the point before, and a
// curve that is exactly a straight line is written as one. No point is moved,
// rounded or left out: it is a family member's drawing and stays as drawn.
// test/unit/outline.test.mjs checks that.
const PATH = /<path d="([^"]*)" transform="translate\((-?\d+),(-?\d+)\)"[^>]*\/>/g

export function shorten(svg) {
  return svg
    .replace(/<title>.*?<\/title>/s, '')
    .replace(PATH, (_, d, x, y) => `<path d="${relative(d, +x, +y)}"/>`)
    .replace(/<\/?g\b[^>]*>/g, '')
    .replace(/\n\s*/g, '')
}

function relative(d, dx, dy) {
  const tokens = d.match(/[A-Z]|-?[\d.]+/g)
  let i = 0
  let [x, y, startX, startY] = [0, 0, 0, 0]
  let out = ''
  let last = ''
  const put = (command, ...numbers) => {
    const text = numbers.map((n, k) => (k && n >= 0 ? ' ' : '') + n).join('')
    out += (command !== last ? command : numbers[0] < 0 ? '' : ' ') + text
    last = command
  }
  const point = () => [+tokens[i++] + dx, +tokens[i++] + dy]
  while (i < tokens.length) {
    const command = tokens[i++]
    if (command === 'M') {
      ;[x, y] = [startX, startY] = point()
      put('M', x, y)
    } else if (command === 'Z') {
      ;[x, y] = [startX, startY]
      put('z')
    } else if (command === 'C') {
      const [a, b, end] = [point(), point(), point()].map(([px, py]) => [px - x, py - y])
      const [ex, ey] = end
      const along = ([px, py]) => {
        const t = px * ex + py * ey
        return px * ey === py * ex && t >= 0 && t <= ex * ex + ey * ey
      }
      if (!along(a) || !along(b)) put('c', ...a, ...b, ...end)
      else if (ey === 0) put('h', ex)
      else if (ex === 0) put('v', ey)
      else put('l', ex, ey)
      x += ex
      y += ey
    } else throw new Error(`outline: unexpected ${command}`)
  }
  return out
}
