// Screenshots of a preview build for a person or an agent to look at.
//   node test/browser/shot.mjs DIR OUT.png [hash] [width] [height] [dark] ['js to run first; may use click(text)']
import { serve } from '../../serve.mjs'
import { chromium } from './playwright.mjs'
const [dir, out, hash = '#demo', width = '390', height = '844', theme = 'light', script = ''] = process.argv.slice(2)
const site = await serve({ root: dir })
const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: +width, height: +height }, colorScheme: theme, deviceScaleFactor: 1 })
page.on('console', (m) => ['error', 'warning'].includes(m.type()) && console.log(m.type(), m.text()))
page.on('pageerror', (e) => console.log('pageerror', e))
await page.goto(`${site.url}/${hash}`)
await page.waitForTimeout(1200)
if (script) {
  const click = async (name) => { await page.getByRole('button', { name }).or(page.getByRole('tab', { name })).first().click(); await page.waitForTimeout(450) }
  await new (Object.getPrototypeOf(async () => {}).constructor)('page', 'click', script)(page, click)
  await page.waitForTimeout(500)
}
await page.screenshot({ path: out, fullPage: false })
await browser.close()
await site.close()
