import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright-core'
import { AccountStore } from '../dist/src/accounts/store.js'
import { MeshyDownloads } from '../dist/src/meshy/downloads.js'
import { convertLocalGlb } from '../dist/src/meshy/viewer-export.js'
import { parseGLB } from '../dist/src/meshy/roblox-glb.js'

const root = new URL('../', import.meta.url)
await mkdir(new URL('reports/', root), { recursive: true })
const script = await readFile(new URL('artifacts/meshy-desk-roblox.user.js', root), 'utf8')
function fixture(name) {
  const binary = Buffer.alloc(44)
  new Float32Array(binary.buffer, binary.byteOffset, 9).set([0, 0, 0, 1, 0, 0, 0, 1, 0])
  binary.writeUInt16LE(0, 36); binary.writeUInt16LE(1, 38); binary.writeUInt16LE(2, 40)
  const document = { asset: { version: '2.0', generator: name }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }], buffers: [{ byteLength: binary.length }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] }, { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' }] }
  const text = JSON.stringify(document), json = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4, ' '))
  const output = Buffer.alloc(28 + json.length + binary.length)
  output.write('glTF'); output.writeUInt32LE(2, 4); output.writeUInt32LE(output.length, 8); output.writeUInt32LE(json.length, 12); output.writeUInt32LE(0x4e4f534a, 16); json.copy(output, 20)
  output.writeUInt32LE(binary.length, 20 + json.length); output.writeUInt32LE(0x004e4942, 24 + json.length); binary.copy(output, 28 + json.length)
  return output
}
const original = fixture('worker-fixture'), second = fixture('automatic-fixture')
const server = createServer((_request, response) => { response.setHeader('Content-Type', 'text/html'); response.end('<!doctype html><html><head><title>Capture check</title></head><body><h1>Capture check</h1></body></html>') })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const browser = await chromium.launch({ channel: 'chrome', headless: true })
const inbox = await mkdtemp(join(tmpdir(), 'meshy-companion-check-'))
try {
  const page = await browser.newPage(), chunks = [], errors = [], downloads = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('download', download => downloads.push(download.suggestedFilename()))
  await page.exposeBinding('__meshyDeskCaptureFile', (_source, chunk) => { chunks.push(chunk) })
  await page.addInitScript({ content: `window.__nativeWorker=window.Worker;\n${script}` })
  const url = `http://127.0.0.1:${server.address().port}`
  await page.goto(url)
  const native = await page.evaluate(async data => {
    const bytes = Uint8Array.from(atob(data), value => value.charCodeAt(0))
    const worker = new Worker(URL.createObjectURL(new Blob(['onmessage = event => postMessage(event.data, [event.data]);'], { type: 'text/javascript' })))
    let removedCalls = 0, objectCalls = 0
    const removed = () => removedCalls++
    worker.addEventListener('message', removed); worker.removeEventListener('message', removed)
    const listener = { handleEvent() { objectCalls++ } }
    worker.addEventListener('message', listener)
    const result = new Promise(resolve => { worker.onmessage = () => resolve({ proxyInstance: worker instanceof Worker, nativeInstance: worker instanceof window.__nativeWorker }) })
    worker.postMessage(bytes.buffer, [bytes.buffer]); const identity = await result
    worker.onmessage = null; worker.removeEventListener('message', listener); worker.terminate()
    await window.MeshyRoblox.whenIdle()
    return { ...identity, removedCalls, objectCalls }
  }, original.toString('base64'))
  assert.deepEqual(native, { proxyInstance: true, nativeInstance: true, removedCalls: 0, objectCalls: 1 })
  assert.equal(chunks.length, 2)
  assert.equal(chunks[0].digest, createHash('sha256').update(original).digest('hex'))
  assert.deepEqual(Buffer.from(chunks[0].data, 'base64'), original)
  await page.evaluate(async data => {
    const bytes = Uint8Array.from(atob(data), value => value.charCodeAt(0))
    await new Response(bytes).arrayBuffer()
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, ['encrypt', 'decrypt'])
    const iv = crypto.getRandomValues(new Uint8Array(12)), encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes)
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, encrypted)
    await window.MeshyRoblox.whenIdle()
  }, original.toString('base64'))
  assert.equal(chunks.length, 2, 'worker, Response and decrypt captures must deduplicate to one original/Roblox pair')
  await page.evaluate(() => { window.__meshyDeskCaptureFile = undefined })
  const downloading = page.waitForEvent('download')
  await page.evaluate(async data => { await new Response(Uint8Array.from(atob(data), value => value.charCodeAt(0))).arrayBuffer(); await window.MeshyRoblox.whenIdle() }, second.toString('base64'))
  const download = await downloading
  assert.match(download.suggestedFilename(), /_roblox\.glb$/)
  await page.reload()
  await page.evaluate(() => { window.__meshyDeskCaptureFile = undefined })
  await page.evaluate(async data => { await new Response(Uint8Array.from(atob(data), value => value.charCodeAt(0))).arrayBuffer(); await window.MeshyRoblox.whenIdle() }, second.toString('base64'))
  assert.equal(downloads.length, 1, 'automatic save history must prevent duplicate downloads after reload')
  assert.deepEqual(errors, [])
  const taskId = 'browser-rig-fixture'
  const rigPage = await browser.newPage()
  const rigDownloads = []
  rigPage.on('download', download => rigDownloads.push(download.suggestedFilename()))
  rigPage.on('pageerror', error => errors.push(error.message))
  const cdp = await rigPage.context().newCDPSession(rigPage)
  await cdp.send('Page.enable')
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: script, worldName: 'MeshyCompanionSandbox' })
  await rigPage.goto(`${url}?select_task=${taskId}&meshy_desk_capture=rigging`)
  const rig = await readFile(new URL('artifacts/meshy/khronos-fox-original.glb', root))
  assert.equal(await rigPage.evaluate(() => window.__meshyDeskCaptureInstalled), true, 'sandbox injection must install capture in the page itself')
  await rigPage.evaluate(async data => {
    await new Response(Uint8Array.from(atob(data), value => value.charCodeAt(0))).arrayBuffer()
    await window.MeshyRoblox.whenIdle()
  }, original.toString('base64'))
  assert.deepEqual(rigDownloads, [], 'a static preview must not become the completed rig')
  await rigPage.evaluate(async data => {
    history.replaceState({}, '', '?select_task=another-task')
    await new Response(Uint8Array.from(atob(data), value => value.charCodeAt(0))).arrayBuffer()
    await window.MeshyRoblox.whenIdle()
  }, rig.toString('base64'))
  assert.deepEqual(rigDownloads, [], 'navigation to another task must not mislabel its captures')
  await rigPage.evaluate(id => history.replaceState({}, '', `?select_task=${id}&meshy_desk_capture=rigging`), taskId)
  const rigDownloading = rigPage.waitForEvent('download', { timeout: 5000 })
  await rigPage.evaluate(async data => {
    const bytes = Uint8Array.from(atob(data), value => value.charCodeAt(0))
    await new Response(bytes).arrayBuffer()
    await window.MeshyRoblox.whenIdle()
  }, rig.toString('base64'))
  const rigDownload = await rigDownloading
  assert.deepEqual(rigDownloads, [`meshy-desk-${taskId}-${createHash('sha256').update(rig).digest('hex')}.glb`], 'task capture must download the task-tagged original GLB for local import')
  await rigDownload.saveAs(join(inbox, rigDownload.suggestedFilename()))
  const feedRig = () => rigPage.evaluate(async data => {
    await new Response(Uint8Array.from(atob(data), value => value.charCodeAt(0))).arrayBuffer()
    await window.MeshyRoblox.whenIdle()
  }, rig.toString('base64'))
  await rigPage.reload()
  await feedRig()
  assert.equal(rigDownloads.length, 1, 'task-tagged downloads must deduplicate after a reload')
  const otherTaskId = 'another-rig-fixture'
  await rigPage.goto(`${url}?select_task=${otherTaskId}&meshy_desk_capture=rigging`)
  const otherDownload = rigPage.waitForEvent('download', { timeout: 5000 })
  await feedRig()
  assert.equal((await otherDownload).suggestedFilename(), `meshy-desk-${otherTaskId}-${createHash('sha256').update(rig).digest('hex')}.glb`, 'the same GLB hash for a different task still needs its own tagged file')
  await rigPage.goto(`${url}?select_task=${taskId}&meshy_desk_capture=rigging`)
  await feedRig()
  assert.equal(rigDownloads.length, 2, 'returning to the first task must retain its download history')
  const accounts = new AccountStore(join(inbox, 'accounts.json'))
  const owner = await accounts.add('Local capture fixture')
  await accounts.saveTask({ id: taskId, accountId: owner.id, status: 'SUCCEEDED', tool: 'rig_model', taskType: 'rigging', requestId: 'fixture-only', promptHash: '', createdAt: new Date().toISOString() })
  const denyRemote = async () => { throw new Error('Local capture import must not request any Meshy API') }
  const worker = new MeshyDownloads(join(inbox, 'downloads.json'), join(inbox, 'outputs'), accounts, { read: denyRemote, prepare: denyRemote, confirm: denyRemote }, fetch, Date.now, undefined, convertLocalGlb, inbox)
  await worker.snapshot()
  await worker.enqueue(taskId, 'browser')
  await worker.runOnce()
  const job = (await worker.snapshot()).jobs[0]
  assert.equal(job.status, 'saved')
  assert.equal(job.method, 'browser')
  assert.equal(job.accountId, owner.id)
  assert.equal(job.files.length, 2)
  assert.deepEqual(await readFile(job.files[0].path), rig)
  const before = parseGLB(rig), after = parseGLB(await readFile(job.files[1].path))
  assert.deepEqual(after.json.skins, before.json.skins)
  assert.deepEqual(after.json.animations, before.json.animations)
  assert.equal(after.json.skins[0].joints.length, 24)
  assert.equal(after.json.animations.length, 3)
  for (const file of job.files) assert.equal(createHash('sha256').update(await readFile(file.path)).digest('hex'), file.sha256)
  await worker.runOnce()
  assert.deepEqual((await worker.snapshot()).jobs[0], job, 'a second poll must not import or export again')
  const rigStatus = await rigPage.locator('#meshy-desk-export p[role=status]').textContent()
  assert.match(rigStatus, /24,?\s?joints|rig preserved/i)
  assert.deepEqual(errors, [])
  const racePage = await browser.newPage()
  await racePage.addInitScript({ content: `window.__meshyDeskCaptureOptions={automatic:false};\n${script}` })
  await racePage.goto(url)
  const expectedSecond = await racePage.evaluate(async ({ first, second }) => {
    const bytes = value => Uint8Array.from(atob(value), char => char.charCodeAt(0)), a = bytes(first), b = bytes(second), api = window.MeshyRoblox
    const convert = api.cleanGLBForRoblox
    const outputA = await convert(a, {}, api.convertImageToPNG), outputB = await convert(b, {}, api.convertImageToPNG)
    let enteredA, enteredB, releaseA, releaseB, deliveredB
    const startedA = new Promise(resolve => { enteredA = resolve }), startedB = new Promise(resolve => { enteredB = resolve })
    const finishedB = new Promise(resolve => { deliveredB = resolve })
    const digestB = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b)), value => value.toString(16).padStart(2, '0')).join('')
    window.__meshyDeskCaptureFile = async chunk => { if (chunk.digest === digestB && chunk.name === 'roblox') deliveredB() }
    let count = 0
    api.cleanGLBForRoblox = () => new Promise(resolve => { if (++count === 1) { releaseA = () => resolve(outputA); enteredA() } else { releaseB = () => resolve(outputB); enteredB() } })
    await new Response(a).arrayBuffer(); await startedA
    await new Response(b).arrayBuffer(); await startedB
    releaseB(); await finishedB
    releaseA(); await api.whenIdle()
    api.cleanGLBForRoblox = convert
    let text = ''; for (const byte of outputB.data) text += String.fromCharCode(byte)
    return btoa(text)
  }, { first: original.toString('base64'), second: second.toString('base64') })
  const raceDownload = racePage.waitForEvent('download')
  await racePage.getByRole('button', { name: 'Save Roblox', exact: true }).click()
  const savedRace = await raceDownload
  await savedRace.saveAs(join(inbox, 'concurrent-capture.glb'))
  assert.deepEqual(await readFile(join(inbox, 'concurrent-capture.glb')), Buffer.from(expectedSecond, 'base64'), 'Save Roblox must use the latest model even if an older conversion finishes later')
  const report = { checkedAt: new Date().toISOString(), browser: await browser.version(), nativeWorkerEvents: native, deliveredFiles: chunks.map(({ name, total, digest }) => ({ name, total, digest })), automaticDownloads: downloads, taskCapture: { taskId, file: rigDownloads[0], verifiedSHA256: createHash('sha256').update(rig).digest('hex'), rigStatus, pageWorldInjection: true, staticPreviewRejected: true, taskNavigationGuard: true, taskSpecificReloadDeduplication: true, importedFiles: job.files.map(({bytes,sha256}) => ({bytes,sha256})), joints: 24, animations: after.json.animations.map(clip => clip.name), duplicateImportPrevented: true, remoteCalls: 0, liveMeshyRig: false }, deduplicatedAfterReload: true, errors }
  report.concurrentCaptureIsolation = true
  await writeFile(new URL('reports/userscript-browser-check.json', root), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
} finally { await browser.close(); await new Promise(resolve => server.close(resolve)); await rm(inbox, { recursive: true, force: true }) }
