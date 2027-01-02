// The website, a real drome-server behind it, and the people who use them.
import { execFileSync, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '../../serve.mjs'
import { chromium } from './playwright.mjs'

const web = join(dirname(fileURLToPath(import.meta.url)), '../..')
const HOOK_SECRET = 'local-webhook-secret'

const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

export async function world(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'drome-people-'))
  execFileSync('node', ['build.mjs', '--out', join(dir, 'site')], { cwd: web })
  execFileSync('cargo', ['build', '-q', '-p', 'drome-server'], { cwd: join(web, '../server') })
  const port = await freePort()
  const api = `http://127.0.0.1:${port}`
  const { RESEND_API_KEY: _mail, STRIPE_SECRET_KEY: _pay, ...inherited } = process.env
  const server = spawn(join(web, '../core/target/debug/drome-server'), {
    env: {
      ...inherited,
      DROME_DB: join(dir, 'server.db'),
      DROME_BIND: `127.0.0.1:${port}`,
      DROME_DEV_AUTH: '1',
      DROME_INSECURE_COOKIES: '1',
      DROME_SIGNUP_NOTIFY_TO: '',
      ...env,
    },
  })
  let log = ''
  server.stderr.on('data', (chunk) => (log += chunk))
  server.stdout.on('data', (chunk) => (log += chunk))
  const site = await serve({ root: join(dir, 'site'), api })
  const until = async (what, look) => {
    for (let i = 0; i < 100; i++) {
      const found = await look()
      if (found) return found
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`never happened: ${what}\n${log.slice(-2000)}`)
  }
  await until('the server is up', () => fetch(`${api}/healthz`).then((r) => r.ok, () => false))
  const browser = await chromium.launch()

  /** Calls the server as someone with an iPhone would. */
  const call = async (method, path, token, body) => {
    const reply = await fetch(`${api}/v1${path}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body && JSON.stringify(body),
    })
    const text = await reply.text()
    if (!reply.ok) throw new Error(`${method} ${path}: ${reply.status} ${text}`)
    return text ? JSON.parse(text) : null
  }
  /** Someone on an iPhone. */
  const friend = async (key) => (await call('POST', '/auth/dev', null, { account_key: key })).access_token
  const group = (token, about = {}) => call('POST', '/groups', token, { name: 'Morning Crew', display_name: 'Ana', can_wait: true, ...about })

  /** A browser of its own: another person, or the same one elsewhere. */
  const person = (options = {}) =>
    browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'en-US', timezoneId: 'America/New_York', ...options })
  const open = async (context, path = '/app/') => {
    const page = await context.newPage()
    page.setDefaultTimeout(7000)
    page.problems = []
    page.on('pageerror', (error) => page.problems.push(String(error)))
    page.on('console', (said) => ['error', 'warning'].includes(said.type()) && (log += `[page] ${said.text()}\n`))
    page.on('response', (r) => r.status() >= 400 && (log += `[page] ${r.status()} ${r.url()}\n`))
    page.tap = (name, exact = false) => page.getByRole('button', { name, exact }).first().click()
    page.go = (name) => page.getByRole('tab', { name }).click()
    page.see = (text) => page.getByText(text).first().waitFor()
    /** Closes every sheet, the top one first. A sheet is in the page a moment
     *  before it opens, and Chromium ignores an Escape in the instant it does,
     *  so this presses until none is left. */
    page.closeAll = async () => {
      for (let tries = 0; tries < 8 && (await page.locator('dialog').count()) > 0; tries++) {
        await page.keyboard.press('Escape')
        await page.waitForTimeout(250)
      }
    }
    page.day = (n) => page.getByRole('heading', { name: `DAY ${n} of 75` }).waitFor()
    /** One value from the app's saved settings. */
    page.setting = (key) =>
      page.evaluate(async (key) => {
        for (const { name } of await indexedDB.databases()) {
          const db = await new Promise((ok, no) => {
            const ask = indexedDB.open(name)
            ask.onsuccess = () => ok(ask.result)
            ask.onerror = () => no(ask.error)
          })
          if (!db.objectStoreNames.contains('kv')) continue
          const got = await new Promise((ok) => {
            const ask = db.transaction('kv').objectStore('kv').get(key)
            ask.onsuccess = () => ok(ask.result)
          })
          db.close()
          return got ?? null
        }
        return null
      }, key)
    await page.goto(site.url + path)
    return page
  }
  const join_ = async (page, name = 'Ben', button = 'Start Day 1') => {
    await page.getByLabel('Your first name').fill(name)
    await page.tap(button)
  }
  /** Lets the server email the same address again without the 30 seconds' wait. */
  const noWait = () => {
    const db = new DatabaseSync(join(dir, 'server.db'))
    db.exec('PRAGMA busy_timeout = 2000; UPDATE email_code_limit SET resend_after_epoch = 0')
    db.close()
  }
  /** Fills an account to the last entry the server allows. */
  const fill = (account, events) => {
    const db = new DatabaseSync(join(dir, 'server.db'))
    db.exec(`PRAGMA busy_timeout = 2000;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${events})
      INSERT INTO event (account_id, uuid, server_seq, device_id, challenge_id, logged_at_epoch, tz_offset_secs, effective_date, kind, payload, schema_version)
      SELECT ${account}, 'fill-' || i, -i, 'fill', 'fill', 0, 0, '2026-01-01', 'diet_ok', '{}', 1 FROM n`)
    db.close()
  }
  /** The code the server would have emailed. */
  const mailed = (email) =>
    until(`a code for ${email}`, () => [...log.matchAll(new RegExp(`login code for ${email}: (\\d{6})`, 'g'))].at(-1)?.[1])
  /** Stripe telling the server that someone has paid. */
  const paid = async (group) => {
    const body = JSON.stringify({
      id: `evt_${group}`,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: `cs_${group}`, object: 'checkout.session', mode: 'payment', payment_status: 'paid',
          amount_total: 1900, currency: 'usd', client_reference_id: group, payment_intent: `pi_${group}`,
          metadata: { product: 'drome_group_pass', group_id: group },
        },
      },
    })
    const t = Math.floor(Date.now() / 1000)
    const v1 = createHmac('sha256', HOOK_SECRET).update(`${t}.${body}`).digest('hex')
    const reply = await fetch(`${api}/v1/stripe/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${v1}` },
      body,
    })
    if (!reply.ok) throw new Error(`webhook: ${reply.status} ${await reply.text()}`)
  }
  const close = async () => {
    await browser.close()
    await site.close()
    if (server.exitCode === null) {
      const gone = new Promise((r) => server.once('exit', r))
      server.kill()
      await gone
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, api, site, call, friend, group, person, open, join: join_, mailed, noWait, fill, paid, until, close, log: () => log }
}

/** Dummies: nothing in these tests ever reaches Stripe. */
export const PASS_ENV = { GROUP_PASS_ENABLED: '1', STRIPE_SECRET_KEY: 'dummy', STRIPE_WEBHOOK_SECRET: HOOK_SECRET }

const DAY = 86400

/** What a person does to have days, a backup and an email. */
export function steps(world) {
  const today = (page) => page.getByRole('tab', { name: 'Today' }).waitFor()
  const diet = (page) => page.getByRole('button', { name: /diet/i }).first()

  /** Starts a challenge some days ago and comes back now. */
  async function started(daysAgo = 0) {
    const context = await world().person()
    const first = await context.newPage()
    await first.addInitScript((back) => {
      window.__dromeClock = () => ({
        epoch_secs: Math.floor(Date.now() / 1000) - back,
        tz_offset_secs: -new Date().getTimezoneOffset() * 60,
      })
    }, daysAgo * DAY)
    await first.goto(`${world().site.url}/app/`)
    await first.getByRole('button', { name: 'Start Day 1' }).click()
    await today(first)
    await diet(first).click()
    await first.waitForTimeout(200)
    await first.close()
    const page = await world().open(context)
    await today(page)
    return { context, page }
  }
  async function backUp(page) {
    await page.tap('Back them up')
    await page.getByRole('dialog').getByRole('button', { name: 'Keep my days safe' }).click()
    await page.see('Your days are safe')
  }
  async function email(page, address) {
    await page.getByLabel('Your email').fill(address)
    await page.tap('Email code')
    await page.see('Enter the 6-digit code')
    // The sixth digit sends it.
    await page.getByPlaceholder('6-digit code').pressSequentially(await world().mailed(address))
  }
  return { today, diet, started, backUp, email }
}

/** What Safari does to a site nobody opened for a week. Cookies stay. */
export async function clearStorage(context, w) {
  const page = await context.newPage()
  await page.goto(`${w.site.url}/healthz`)
  await page.evaluate(async () => {
    localStorage.clear()
    for (const { name } of await indexedDB.databases())
      await new Promise((ok) => (indexedDB.deleteDatabase(name).onsuccess = ok))
    for (const key of await caches.keys()) await caches.delete(key)
  })
  await page.close()
}
