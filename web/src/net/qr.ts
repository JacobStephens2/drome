// A small QR code writer (ISO/IEC 18004): byte mode, error correction level M,
// versions 1 to 10, which is up to 213 bytes. Invite links are drawn here so
// that no other service ever sees them.

// Per version: error correction words per block, then [blocks, data words] for
// each group of blocks. Table 9 of the standard, level M.
const BLOCKS: [number, [number, number][]][] = [
  [10, [[1, 16]]],
  [16, [[1, 28]]],
  [26, [[1, 44]]],
  [18, [[2, 32]]],
  [24, [[2, 43]]],
  [16, [[4, 27]]],
  [18, [[4, 31]]],
  [22, [[2, 38], [2, 39]]],
  [22, [[3, 36], [2, 37]]],
  [26, [[4, 43], [1, 44]]],
]
const ALIGNMENT = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]

// GF(256) with the polynomial x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i++) {
  EXP[i] = EXP[i + 255] = x
  LOG[x] = i
  x = (x << 1) ^ (x & 0x80 ? 0x11d : 0)
}
const times = (a: number, b: number) => (a && b ? EXP[LOG[a]! + LOG[b]!]! : 0)

/** Reed-Solomon error correction words for one block. */
export function correction(data: number[], count: number): number[] {
  let generator = [1]
  for (let i = 0; i < count; i++) {
    const next = [...generator, 0]
    generator.forEach((g, k) => (next[k + 1]! ^= times(g, EXP[i]!)))
    generator = next
  }
  const rest = [...data, ...Array<number>(count).fill(0)]
  for (let i = 0; i < data.length; i++) {
    const lead = rest[i]!
    if (lead) generator.forEach((g, k) => (rest[i + k]! ^= times(g, lead)))
  }
  return rest.slice(data.length)
}

function codewords(bytes: Uint8Array, version: number): number[] {
  const [ecCount, groups] = BLOCKS[version - 1]!
  const capacity = groups.reduce((sum, [n, size]) => sum + n * size, 0)
  const bits: number[] = []
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >> i) & 1)
  }
  put(0b0100, 4)
  put(bytes.length, version < 10 ? 8 : 16)
  bytes.forEach((byte) => put(byte, 8))
  put(0, Math.min(4, capacity * 8 - bits.length))
  while (bits.length % 8) bits.push(0)
  const words: number[] = []
  for (let i = 0; i < bits.length; i += 8) words.push(Number.parseInt(bits.slice(i, i + 8).join(''), 2))
  for (let pad = 0; words.length < capacity; pad++) words.push(pad % 2 ? 0x11 : 0xec)

  const blocks: number[][] = []
  let at = 0
  for (const [n, size] of groups) for (let i = 0; i < n; i++) blocks.push(words.slice(at, (at += size)))
  const checks = blocks.map((block) => correction(block, ecCount))
  const out: number[] = []
  const longest = Math.max(...blocks.map((b) => b.length))
  for (let i = 0; i < longest; i++) for (const b of blocks) if (i < b.length) out.push(b[i]!)
  for (let i = 0; i < ecCount; i++) for (const c of checks) out.push(c[i]!)
  return out
}

/** Appends a BCH remainder, for the format and version marks. */
function withRemainder(value: number, divisor: number, length: number): number {
  let rest = value << length
  const top = 31 - Math.clz32(divisor)
  for (let bit = 31 - Math.clz32(rest); rest && bit >= top; bit = 31 - Math.clz32(rest)) rest ^= divisor << (bit - top)
  return (value << length) | rest
}

const MASKS: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
]

type Grid = boolean[][]

/** How hard a finished code is to read: the standard's four penalties. */
function penalty(grid: Grid): number {
  const size = grid.length
  let score = 0
  let dark = 0
  const lines = [...grid, ...grid.map((_, c) => grid.map((row) => row[c]!))]
  for (const line of lines) {
    let run = 0
    for (let i = 0; i <= size; i++) {
      if (i > 0 && i < size && line[i] === line[i - 1]) run++
      else {
        if (run >= 5) score += run - 2
        run = 1
      }
    }
    const text = line.map((on) => (on ? 1 : 0)).join('')
    for (let i = 0; i + 11 <= size; i++) {
      const part = text.slice(i, i + 11)
      if (part === '10111010000' || part === '00001011101') score += 40
    }
  }
  for (let r = 0; r < size; r++)
    for (let c = 0; c < size; c++) {
      if (grid[r]![c]) dark++
      if (r && c) {
        const on = grid[r]![c]
        if (on === grid[r - 1]![c] && on === grid[r]![c - 1] && on === grid[r - 1]![c - 1]) score += 3
      }
    }
  return score + Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10
}

/** The squares of the code, row by row; true is dark. No quiet zone. */
export function qr(text: string): Grid {
  const bytes = new TextEncoder().encode(text)
  const version = 1 + BLOCKS.findIndex(([, groups], i) => {
    const room = groups.reduce((sum, [n, size]) => sum + n * size, 0)
    return bytes.length + (i + 1 < 10 ? 2 : 3) <= room
  })
  if (version === 0) throw new RangeError('too long for this QR code')
  const size = 17 + 4 * version
  const grid: Grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const fixed: Grid = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  const set = (r: number, c: number, on: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return
    grid[r]![c] = on
    fixed[r]![c] = true
  }

  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0)
    set(i, 6, i % 2 === 0)
  }
  for (const [row, col] of [[3, 3], [3, size - 4], [size - 4, 3]] as const)
    for (let r = -4; r <= 4; r++)
      for (let c = -4; c <= 4; c++) {
        const ring = Math.max(Math.abs(r), Math.abs(c))
        set(row + r, col + c, ring !== 2 && ring !== 4)
      }
  const centres = ALIGNMENT[version - 1]!
  const last = size - 7
  for (const row of centres)
    for (const col of centres) {
      if ((row === 6 && (col === 6 || col === last)) || (row === last && col === 6)) continue
      for (let r = -2; r <= 2; r++)
        for (let c = -2; c <= 2; c++) set(row + r, col + c, Math.max(Math.abs(r), Math.abs(c)) !== 1)
    }

  const format = (mask: number) => {
    // Level M is 00, so the five bits are the mask alone.
    const bits = withRemainder(mask, 0x537, 10) ^ 0x5412
    for (let i = 0; i < 15; i++) {
      const on = ((bits >> i) & 1) === 1
      set(i < 6 ? i : i < 8 ? i + 1 : size - 15 + i, 8, on)
      set(8, i < 8 ? size - 1 - i : i === 8 ? 7 : 14 - i, on)
    }
    set(size - 8, 8, true)
  }
  format(0)
  if (version >= 7) {
    const bits = withRemainder(version, 0x1f25, 12)
    for (let i = 0; i < 18; i++) {
      const on = ((bits >> i) & 1) === 1
      set(Math.floor(i / 3), size - 11 + (i % 3), on)
      set(size - 11 + (i % 3), Math.floor(i / 3), on)
    }
  }

  const words = codewords(bytes, version)
  let bit = 0
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right = 5
    const up = ((size - 1 - right) >> 1) % 2 === 0
    for (let step = 0; step < size; step++) {
      const row = up ? size - 1 - step : step
      for (const col of [right, right - 1]) {
        if (fixed[row]![col]) continue
        grid[row]![col] = (((words[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1) === 1
        bit++
      }
    }
  }

  let best: Grid | null = null
  let lowest = Infinity
  MASKS.forEach((mask, index) => {
    format(index)
    const tried = grid.map((row, r) => row.map((on, c) => (fixed[r]![c] ? on : on !== mask(r, c))))
    const score = penalty(tried)
    if (score < lowest) [best, lowest] = [tried, score]
  })
  return best!
}

/** One SVG path over a grid with a four-square quiet zone around it. */
export function qrPath(text: string): { size: number; d: string } {
  const grid = qr(text)
  let d = ''
  grid.forEach((row, r) => {
    for (let c = 0; c < row.length; c++) {
      if (!row[c]) continue
      const from = c
      while (row[c + 1]) c++
      d += `M${from + 4} ${r + 4}h${c - from + 1}v1h-${c - from + 1}z`
    }
  })
  return { size: grid.length + 8, d }
}
