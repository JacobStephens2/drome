// Draws the app's icons (from the iPhone's AppIcon.png) and share.png, the
// picture a message app shows under a drome.day link. Run it by hand when the
// icon or the words change, and commit what it writes to static/public.
//   node static/pictures.mjs
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shorten } from '../outline.mjs'
import { chromium } from '../test/browser/playwright.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const assets = join(here, '../../ios/Drome/Assets.xcassets')
const url = (type, bytes) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
const svg = (name) => url('image/svg+xml', shorten(String(readFileSync(join(assets, `${name}.imageset/${name}.svg`)))))
const icon = url('image/png', readFileSync(join(assets, 'AppIcon.appiconset/AppIcon.png')))
const mask = url('image/png', readFileSync(join(assets, 'JeromeFillMask.imageset/JeromeFillMask.png')))
const tokens = readFileSync(join(here, '../src/ui/tokens.css'), 'utf8')

const browser = await chromium.launch()
const page = await browser.newPage({ colorScheme: 'light' })
const save = async (name) => {
  const file = join(here, 'public', name)
  writeFileSync(file, await page.screenshot())
  console.log(name, statSync(file).size)
}

// The iPhone icon is a full-bleed square whose camel stays inside the middle
// four fifths, so the same picture is right for Android's masked icons too.
for (const size of [180, 192, 512]) {
  await page.setViewportSize({ width: size, height: size })
  await page.setContent(`<body style="margin:0"><img src="${icon}" style="display:block;width:${size}px;height:${size}px">`)
  await page.waitForFunction(() => document.images[0].complete)
  await save(`icon-${size}.png`)
}

const oasis = tokens.match(/--oasis: (#\w+)/)[1]
const crest = Array.from({ length: 41 }, (_, i) => `${i * 6.2} ${126 + 6 * Math.sin((i / 40) * 1.4 * 2 * Math.PI)}`)
const wave = url('image/svg+xml', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 248 280" preserveAspectRatio="none"><path fill="${oasis}" d="M${crest.join('L')}V280H0z"/></svg>`)
const layer = (paint, image) =>
  `<i style="background:${paint};-webkit-mask:url(${image}) center/contain no-repeat;mask:url(${image}) center/contain no-repeat"></i>`
await page.setViewportSize({ width: 1200, height: 630 })
await page.setContent(`<style>
  ${tokens}
  :root { --font: Inter, system-ui, sans-serif }
  body { margin: 0; width: 1200px; height: 630px; box-sizing: border-box; padding: 0 84px; display: flex; align-items: center;
    justify-content: space-between; color: var(--ink); font-family: var(--font); background: var(--sand) }
  h1 { margin: 26px 0 30px; font-weight: 900; font-size: 108px; line-height: 0.97; white-space: nowrap; letter-spacing: -0.045em; text-transform: uppercase }
  h1 b, .brand b { color: var(--clay); font-weight: 900 }
  .brand { font-weight: 900; font-size: 40px; letter-spacing: -0.03em; text-transform: uppercase }
  p { margin: 0; font-weight: 600; font-size: 33px; line-height: 1.35; color: var(--ink-75) }
  .jerome { position: relative; width: 390px; aspect-ratio: 2480 / 2800; flex: none }
  .jerome i { position: absolute; inset: 0 }
</style>
<div><div class="brand">Drome<b>.</b></div><h1><b>75</b> days.<br>One camel.</h1><p>Day 1 starts in your browser.<br>Free, nothing to install.</p></div>
<div class="jerome">${layer(`url(${wave}) center/100% 100%`, mask)}${layer('var(--camel)', svg('JeromeTrace'))}${layer('var(--ink)', svg('JeromeEye'))}</div>`)
await page.evaluate(() => document.fonts.ready)
await page.waitForTimeout(300)
await save('share.png')
await browser.close()
