import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'

const root = new URL('../', import.meta.url)
const reportDirectory = new URL('reports/', root)
await mkdir(reportDirectory, { recursive: true })
const assets = new Map(await Promise.all([
  ['/', 'index.html', 'text/html; charset=utf-8'], ['/app.js', 'app.js', 'text/javascript; charset=utf-8'], ['/styles.css', 'styles.css', 'text/css; charset=utf-8'],
].map(async ([path, file, type]) => [path, { bytes: await readFile(new URL(`src/dashboard/public/${file}`, root)), type }])))
let mode = 'history', enabled = true
const directory = 'C:\\Users\\Fixture account 中文\\Downloads\\Meshy Desk'
let captureDirectory = 'D:\\Fixture Downloads 中文'
const aliasConnections = [], accountActions = [], unexpected = [], errors = [], reports = [], externalRequests = []
const account = { id: 'qa-owner', label: 'Studio', order: 0, enabled: true, status: 'connected', webConnected: true, balance: 258 }
const authorizationUrl = 'https://www.meshy.ai/authorize?state=fixture&code_challenge=fixture'
const captureUrl = 'https://www.meshy.ai/workspace?sidebar=animate&select_task=qa-blocked&meshy_desk_capture=rigging'
const tasks = [
  { id: 'qa-ready', accountId: 'qa-owner', accountLabel: 'Studio', tool: 'rig_model', status: 'SUCCEEDED', createdAt: '2026-12-06T05:00:00Z', download: { taskId: 'qa-ready', status: 'saved', files: [{ path: directory + '\\qa-owner\\qa-ready\\model-roblox.glb', bytes: 32, sha256: 'a'.repeat(64), href: '/api/files/qa-ready/0' }] } },
  { id: 'qa-review', accountId: 'qa-owner', accountLabel: 'Studio', tool: 'text_to_3d_refine', status: 'SUCCEEDED', createdAt: '2026-12-06T04:00:00Z', download: { taskId: 'qa-review', status: 'review', files: [], message: 'Export was interrupted. Inspect the original account before retrying.' } },
  { id: 'qa-blocked', accountId: 'qa-owner', accountLabel: 'Studio', tool: 'rig_model', status: 'SUCCEEDED', createdAt: '2026-12-06T03:00:00Z', download: { taskId: 'qa-blocked', status: 'blocked', files: [], message: 'Link this task’s original account with Connect Agent before browser capture can run.' } },
]
const history = [...Array.from({ length: 25 }, (_, index) => ({ id: `newer-${index}`, accountId: 'qa-owner', accountLabel: 'Studio', status: 'SUCCEEDED', createdAt: `2026-12-07T00:00:${String(index).padStart(2, '0')}Z` })), ...tasks]
const server = createServer((request, response) => {
  void (async () => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    const asset = assets.get(path)
    response.setHeader('Cache-Control', 'no-store')
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    if (request.method === 'GET' && asset) { response.setHeader('Content-Type', asset.type); response.end(asset.bytes); return }
    if (path === '/favicon.ico') { response.writeHead(204); response.end(); return }
    const json = (status, body) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)) }
    if (mode === 'error' && path.startsWith('/api/')) return json(502, { error: 'Simulated service outage' })
    let body = ''
    for await (const chunk of request) body += chunk
    const input = body ? JSON.parse(body) : {}
    if (path === '/api/connect' && request.method === 'POST') { aliasConnections.push(input.label); return json(201, { accountId: 'alias-fixture', authorizationUrl }) }
    if (path === '/api/tasks/qa-blocked/download' && request.method === 'POST') {
      assert.deepEqual(input, { method: 'browser' })
      return json(202, { job: { taskId: 'qa-blocked', accountId: 'qa-owner', status: 'waiting', method: 'browser', files: [] }, captureUrl })
    }
    if (path === '/api/accounts' && request.method === 'GET') return json(200, { accounts: mode === 'empty' ? [] : [account] })
    const action = path.match(/^\/api\/accounts\/qa-owner\/(disable|enable|refresh)$/)?.[1]
    if (action && request.method === 'POST') { accountActions.push(action); if (action !== 'refresh') account.enabled = action === 'enable'; return json(200, { account }) }
    if (path === '/api/tasks' && request.method === 'GET') return json(200, { tasks: mode === 'empty' ? [] : mode === 'history' ? history : tasks })
    if (path === '/api/downloads' && ['GET', 'PATCH'].includes(request.method)) {
      if (request.method === 'PATCH') {
        if (input.enabled !== undefined) enabled = input.enabled
        if (input.captureDirectory !== undefined) captureDirectory = input.captureDirectory
      }
      return json(200, { enabled, directory, captureDirectory, jobs: mode === 'empty' ? [] : tasks.map(task => task.download) })
    }
    unexpected.push(`${request.method} ${path}`)
    json(404, { error: 'Unexpected fixture route' })
  })().catch(error => { errors.push(error.message); if (!response.headersSent) response.writeHead(500); response.end() })
})
let browser
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const url = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({ channel: 'chrome', headless: true })
  const context = await browser.newContext()
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === url) return route.continue()
    externalRequests.push(new URL(route.request().url()).origin)
    return route.abort()
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    window.open = function () {
      if (window.__blockCapturePopup) return null
      return { opener: {}, closed: false, document: { title: '', body: { textContent: '' } }, location: { replace(url) { window.__captureOpened = url } }, close() { this.closed = true } }
    }
  })
  const loaded = async () => {
    await page.goto(url)
    await page.waitForFunction(() => [...document.querySelectorAll('[aria-busy]')].every(element => element.getAttribute('aria-busy') === 'false') && !document.querySelector('#download-summary').textContent.includes('Checking background queue'))
  }
  await loaded()
  assert.equal(await page.getByRole('link', { name: 'Download model-roblox.glb', exact: true }).count(), 1, 'Saved files must remain accessible beyond the 20 recent tasks')
  assert.equal(await page.getByRole('button', { name: 'Retry saving task qa-blocked', exact: true }).count(), 1)
  assert.equal(await page.locator('.task-card').count(), 23, 'Keep 20 recent tasks plus older queued downloads')
  for (const state of ['populated', 'empty', 'error']) {
    mode = state
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 1000 })
      await loaded()
      if (state === 'populated') {
        const aliasCount = aliasConnections.length
        const email = page.getByLabel('Connect an existing Meshy email', { exact: true })
        await email.fill('bad suffix')
        await page.getByRole('button', { name: 'Connect email', exact: true }).click()
        assert.equal(aliasConnections.length, aliasCount, 'Invalid email must not start sign-in')
        const address = `fixture+studio-${width}@example.com`
        await email.fill(address)
        await page.getByRole('button', { name: 'Connect email', exact: true }).click()
        await page.waitForFunction(() => !document.querySelector('#sign-in-panel').hidden && !document.querySelector('#alias-email').disabled)
        assert.equal(aliasConnections.at(-1), address, 'The full address must be submitted unchanged')
        assert.ok((await page.locator('#sign-in-message').textContent()).includes(address))
        assert.equal(await page.getByRole('link', { name: 'Continue Meshy sign-in' }).getAttribute('href'), authorizationUrl)
        assert.equal(await page.getByRole('link', { name: 'Download model-roblox.glb', exact: true }).count(), 1)
        assert.equal(await page.getByRole('button', { name: 'Retry saving task qa-blocked', exact: true }).count(), 1)
        assert.equal(await page.getByLabel('Browser capture folder', { exact: true }).inputValue(), captureDirectory)
        const selectedFolder = `D:\\Fixture Browser Downloads ${width}`
        await page.getByLabel('Browser capture folder', { exact: true }).fill(selectedFolder)
        await page.getByRole('button', { name: 'Save capture folder', exact: true }).click()
        await page.waitForFunction(() => !document.querySelector('#capture-directory').disabled)
        assert.equal(captureDirectory, selectedFolder)
        await page.getByRole('button', { name: 'Capture task qa-blocked in Meshy', exact: true }).click()
        await page.waitForFunction(() => !document.querySelector('#capture-panel').hidden && !document.querySelector('#downloads-enabled').disabled)
        assert.equal(await page.evaluate(() => window.__captureOpened), captureUrl)
        assert.match(await page.locator('#capture-message').textContent(), /account “Studio”/)
        assert.ok((await page.locator('#capture-message').textContent()).includes(selectedFolder))
        await page.evaluate(() => { window.__captureOpened = undefined; window.__blockCapturePopup = true })
        await page.getByRole('button', { name: 'Capture task qa-blocked in Meshy', exact: true }).click()
        await page.waitForFunction(() => document.querySelector('#capture-message').textContent.includes('blocked') && !document.querySelector('#downloads-enabled').disabled)
        assert.equal(await page.getByRole('link', { name: 'Continue capture in Meshy' }).getAttribute('href'), captureUrl)
        assert.equal(await page.evaluate(() => document.activeElement.id), 'capture-link', 'Blocked popup must focus the continuation link')
        await page.getByLabel('Save new outputs automatically').uncheck()
        await page.waitForFunction(() => !document.querySelector('#downloads-enabled').disabled)
        assert.equal(enabled, false)
        await page.getByLabel('Save new outputs automatically').check()
        await page.waitForFunction(() => !document.querySelector('#downloads-enabled').disabled)
        assert.equal(enabled, true)
        await page.getByRole('button', { name: 'Pause Studio', exact: true }).click()
        await page.getByRole('button', { name: 'Enable Studio', exact: true }).waitFor({ state: 'visible' })
        assert.equal(account.enabled, false)
        await page.waitForFunction(() => !document.querySelector('#downloads-enabled').disabled)
        await page.getByRole('button', { name: 'Enable Studio', exact: true }).click()
        await page.getByRole('button', { name: 'Pause Studio', exact: true }).waitFor({ state: 'visible' })
        await page.waitForFunction(() => !document.querySelector('#downloads-enabled').disabled)
        assert.equal(account.enabled, true)
        assert.ok(await page.locator('.task-card').evaluateAll(cards => cards.every(card => {
          const copy = card.querySelector('.task-copy'), details = card.querySelector('.download-details')
          return !details || details.getBoundingClientRect().top >= copy.getBoundingClientRect().bottom
        })), 'Download details must sit below the task heading')
      } else if (state === 'empty') {
        assert.equal(await page.locator('.account-card, .task-card').count(), 0)
        assert.match(await page.locator('#account-list').textContent(), /No accounts yet/)
        assert.match(await page.locator('#task-list').textContent(), /will appear here/)
      } else {
        assert.match(await page.locator('#account-error').textContent(), /Simulated service outage/)
        assert.match(await page.locator('#task-error').textContent(), /Simulated service outage/)
        assert.match(await page.locator('#download-summary').textContent(), /Simulated service outage/)
      }
      // Small local checks, not a general accessibility audit or an external collector.
      const snapshot = await page.evaluate(() => {
        const controls = [...document.querySelectorAll('a[href], button, input, [tabindex]')]
          .filter(element => !element.disabled && element.tabIndex >= 0 && element.getClientRects().length && !element.closest('[hidden]'))
        const name = element => (element.getAttribute('aria-label') || (element.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ').trim() || [...(element.labels || [])].map(label => label.textContent).join(' ') || element.textContent || element.title || '').trim()
        return { page: { width: innerWidth, scrollWidth: document.documentElement.scrollWidth }, controls: controls.map((element, index) => ({ index, tag: element.tagName, name: name(element), id: element.id || element.dataset.focus || `control-${index}` })) }
      })
      assert.ok(snapshot.page.scrollWidth <= width, `Horizontal overflow in ${state} at ${width}`)
      assert.ok(snapshot.controls.every(control => control.name), `Unnamed control in ${state} at ${width}`)
      await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus(); document.body.removeAttribute('tabindex') })
      const seen = new Set(), focus = []
      for (let index = 0; index < snapshot.controls.length + 2; index++) {
        await page.keyboard.press('Tab')
        const probe = await page.evaluate(() => {
          const element = document.activeElement
          if (!element || element === document.body) return null
          const controls = [...document.querySelectorAll('a[href], button, input, [tabindex]')].filter(item => !item.disabled && item.tabIndex >= 0 && item.getClientRects().length && !item.closest('[hidden]'))
          const style = getComputedStyle(element), box = element.getBoundingClientRect()
          // Inline links can wrap: a union-box midpoint may land between their text lines.
          const unobscured = [...element.getClientRects()].some(rect => {
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
            return hit === element || element.contains(hit)
          })
          return { index: controls.indexOf(element), id: element.id || element.dataset.focus, indicator: (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) || style.boxShadow !== 'none', visible: box.top >= -1 && box.bottom <= innerHeight + 1 && box.left >= -1 && box.right <= innerWidth + 1, unobscured, box: { top: box.top, bottom: box.bottom, left: box.left, right: box.right } }
        })
        if (!probe) continue
        if (seen.has(probe.index)) break
        assert.ok(probe.index >= 0 && probe.indicator && probe.visible && probe.unobscured, `Keyboard focus is hidden or obscured in ${state} at ${width}: ${JSON.stringify(probe)}`)
        seen.add(probe.index); focus.push(probe)
      }
      assert.equal(seen.size, snapshot.controls.length, `Keyboard traversal must reach every control in ${state} at ${width}`)
      snapshot.keyboard = { reached: seen.size, focus }
      await writeFile(new URL(`downloads-${state}-${width}.json`, reportDirectory), JSON.stringify(snapshot, null, 2))
      await page.evaluate(() => { document.activeElement?.blur(); document.querySelector('#toast').classList.remove('show'); scrollTo(0, 0) })
      await page.screenshot({ path: fileURLToPath(new URL(`downloads-${state}-${width}.png`, reportDirectory)), fullPage: true })
      reports.push({ state, width, scrollWidth: snapshot.page.scrollWidth, focusReached: seen.size })
    }
  }
  assert.deepEqual(accountActions, ['disable', 'enable', 'disable', 'enable'])
  assert.deepEqual(unexpected, []); assert.deepEqual(externalRequests, []); assert.deepEqual(errors, [])
  mode = 'populated'
  await loaded()
  if (process.env.CI !== 'true') {
    await mkdir(new URL('docs/', root), { recursive: true })
    await page.screenshot({ path: fileURLToPath(new URL('docs/dashboard.png', root)), fullPage: true })
  }
  const report = { checkedAt: new Date().toISOString(), browser: await browser.version(), syntheticServer: true, olderDownloadsVisible: true, captureFolderControl: true, fullEmailConnectionForm: true, capturePopupFallback: true, accountToggle: true, externalRequests, layouts: reports, errors }
  await writeFile(new URL('downloads-browser-check.json', reportDirectory), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
} finally {
  await browser?.close()
  await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections() })
}
