import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { openMeshyBrowser, openMeshySignIn } from '../dist/src/meshy/browser.js'

// Public page/challenge loading only. No address, credential or auth request is submitted.
const window = await openMeshyBrowser()
const requests = [], errors = []
const safeURL = value => { const url = new URL(value); return url.origin + url.pathname }
window.page.on('response', response => {
  if (/^https:\/\/[^/]*hcaptcha\.com\//.test(response.url())) requests.push({ url: safeURL(response.url()), status: response.status() })
})
window.page.on('pageerror', error => errors.push(error.message.replace(/https?:\/\/\S+/g, '[URL]').slice(0, 200)))
let report, closed = false
window.onClose(() => { closed = true })
try {
  await openMeshySignIn(window.page)
  await window.page.waitForFunction(() => typeof globalThis.hcaptcha === 'object' && !!document.querySelector('iframe[title="hCaptcha challenge"]'), undefined, { timeout: 20_000 })
  const page = await window.page.evaluate(() => ({
    url: location.origin + location.pathname,
    emailInput: !!document.querySelector('input[type="email"]'),
    captchaAvailable: typeof globalThis.hcaptcha === 'object',
    challengeFrames: [...document.querySelectorAll('iframe')].filter(frame => /hcaptcha\.com/.test(frame.src)).map(frame => ({ title: frame.title, origin: new URL(frame.src).origin })),
  }))
  assert.equal(page.emailInput, true)
  assert.equal(page.captchaAvailable, true)
  assert.ok(page.challengeFrames.some(frame => frame.title === 'hCaptcha challenge'))
  assert.ok(requests.some(request => request.status === 200))
  report = { checkedAt: new Date().toISOString(), launcher: 'standard Chrome, temporary isolated profile', page, requests, errors, authSubmitted: false }
} finally { await window.close() }
assert.equal(closed, true)
await window.close()
report.closed = true
await mkdir(new URL('../reports/', import.meta.url), { recursive: true })
await writeFile(new URL('../reports/sign-in-browser-check.json', import.meta.url), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
