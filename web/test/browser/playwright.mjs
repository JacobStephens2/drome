// Playwright comes from the machine (CI installs it), not from package.json.
import { createRequire } from 'node:module'
export const { chromium, firefox, webkit, devices } = createRequire(import.meta.url)('playwright')
