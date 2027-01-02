// Runs the browser tests: two files at a time, then the speed test on its own,
// so nothing else is using the processor while it measures.
//   npm run test:browser              all of them
//   npm run test:browser join speed   only these files
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const wanted = process.argv.slice(2)
const all = readdirSync(here)
  .filter((file) => file.endsWith('.test.mjs'))
  .map((file) => file.replace('.test.mjs', ''))
const unknown = wanted.filter((name) => !all.includes(name))
if (unknown.length) {
  console.error(`no such test: ${unknown.join(', ')}. There are: ${all.join(', ')}`)
  process.exit(64)
}
const chosen = wanted.length ? wanted : all
const run = (names) =>
  names.length === 0 ||
  spawnSync(process.execPath, ['--test', '--test-force-exit', '--test-concurrency=2', '--test-reporter=spec', ...names.map((name) => join(here, `${name}.test.mjs`))], { stdio: 'inherit' }).status === 0

const together = run(chosen.filter((name) => name !== 'speed'))
const alone = run(chosen.filter((name) => name === 'speed'))
process.exit(together && alone ? 0 : 1)
