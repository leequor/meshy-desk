// Original passive browser adapter for Meshy Desk's independently implemented converter.
// The builder places parseGLB, validateCapturedModel and cleanGLBForRoblox in this scope.
(() => {
  if (window.__meshyDeskCaptureInstalled) return
  window.__meshyDeskCaptureInstalled = true
  const api = window.MeshyRoblox
  const configured = window.__meshyDeskCaptureOptions || {}
  const initialURL = new URL(location.href)
  const taskId = configured.taskId || initialURL.searchParams.get('select_task')
  const captureKind = initialURL.searchParams.get('meshy_desk_capture')
  const tagged = !!taskId && ['model', 'rigging', 'animation'].includes(captureKind)
  const maximum = 128 * 1024 * 1024
  const observed = new Set(), pending = new Set()
  const historyKey = 'meshy-desk:capture-history:v1'
  let history = new Set()
  try { history = new Set(JSON.parse(localStorage.getItem(historyKey) || '[]').filter(value => typeof value === 'string')) } catch {}
  let latest, panel, status

  function message(text) {
    if (!status) mount()
    if (status) status.textContent = text
  }

  function remember(key) {
    history.add(key)
    // ponytail: bound local history to 500 files; use an indexed store if longer history is needed.
    history = new Set([...history].slice(-500))
    try { localStorage.setItem(historyKey, JSON.stringify([...history])) } catch {}
  }

  function download(bytes, name) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }))
    const link = document.createElement('a')
    link.href = url; link.download = name; link.hidden = true
    document.body.append(link); link.click(); link.remove()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  }

  function base64(bytes) {
    let text = ''
    for (let offset = 0; offset < bytes.length; offset += 32768) text += String.fromCharCode(...bytes.subarray(offset, offset + 32768))
    return btoa(text)
  }

  async function deliver(bytes, name, digest, error) {
    const binding = window.__meshyDeskCaptureFile
    if (typeof binding !== 'function') return false
    for (let offset = 0; offset < bytes.length; offset += 192 * 1024) {
      await binding({ digest, name, kind: 'glb', offset, total: bytes.length, data: base64(bytes.subarray(offset, offset + 192 * 1024)), ...(offset === 0 && error ? { error } : {}) })
    }
    return true
  }

  async function convertImageToPNG(bytes, mime, maxSize) {
    if (!(bytes instanceof Uint8Array) || !bytes.length || !Number.isSafeInteger(maxSize) || maxSize < 1) throw new Error('Image data or maximum size is invalid')
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mime }), { imageOrientation: 'none', premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
    try {
      const ratio = Math.min(1, maxSize / Math.max(bitmap.width, bitmap.height))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(bitmap.width * ratio)); canvas.height = Math.max(1, Math.round(bitmap.height * ratio))
      const context = canvas.getContext('2d')
      if (!context) throw new Error('The browser cannot create a PNG canvas')
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG encoding failed')), 'image/png'))
      return new Uint8Array(await blob.arrayBuffer())
    } finally { bitmap.close() }
  }

  function currentTaskMatches() {
    return !taskId || new URL(location.href).searchParams.get('select_task') === taskId
  }

  async function process(bytes) {
    if (!currentTaskMatches()) return
    let json
    try { json = api.validateCapturedModel(bytes, tagged ? captureKind : 'model', configured.textured === true) }
    catch (error) { message(`Waiting for a complete model: ${error.message}`); return }
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), value => value.toString(16).padStart(2, '0')).join('')
    if (!currentTaskMatches()) return
    const key = `${taskId || 'automatic'}:${digest}`
    if (observed.has(key)) return
    observed.add(key)
    const joints = (json.skins || []).reduce((sum, skin) => sum + skin.joints.length, 0)
    const summary = joints ? `${joints} joints; rig preserved. ${(json.animations || []).length} animation clips.` : 'Model captured.'
    const model = { original: bytes, digest, json }
    latest = model
    if (tagged && typeof window.__meshyDeskCaptureFile !== 'function') {
      if (!history.has(key)) {
        download(bytes, `meshy-desk-${taskId}-${digest}.glb`)
        remember(key)
      }
      message(`${summary} Original ready for Meshy Desk import.`)
      return
    }
    if (typeof window.__meshyDeskCaptureFile !== 'function' && configured.automatic === false) { message(`${summary} Use Save Roblox or Save original.`); return }
    if (typeof window.__meshyDeskCaptureFile !== 'function' && history.has(key)) { message(`${summary} Already saved automatically.`); return }
    let converted, conversionError
    try { converted = await api.cleanGLBForRoblox(bytes, {}, convertImageToPNG); model.converted = converted.data }
    catch (error) { conversionError = String(error.message || error); message(`${summary} Original available. Conversion failed: ${conversionError}`) }
    if (!currentTaskMatches()) return
    if (await deliver(bytes, 'original', digest, conversionError)) {
      if (converted) await deliver(converted.data, 'roblox', digest)
    } else if (converted) {
      download(converted.data, `meshy-${digest.slice(0, 12)}_roblox.glb`)
      remember(key)
    }
    if (converted) message(`${summary} PNG textures ready. Roblox copy saved; original available.`)
  }

  function enqueue(value) {
    let bytes
    try {
      if (value instanceof ArrayBuffer) bytes = new Uint8Array(value)
      else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      else return
      if (bytes.length < 20 || bytes.length > maximum || bytes[0] !== 103 || bytes[1] !== 108 || bytes[2] !== 84 || bytes[3] !== 70) return
      bytes = bytes.slice()
    } catch { return }
    const work = process(bytes).catch(error => { message(`Capture failed: ${error.message || error}`) })
    pending.add(work)
    void work.finally(() => pending.delete(work))
  }

  function inspect(value, seen = new WeakSet(), depth = 0) {
    if (!value || depth > 5) return
    if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) { enqueue(value); return }
    if (typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (value instanceof Blob && value.size <= maximum) {
      const work = value.arrayBuffer().then(enqueue).catch(() => {})
      pending.add(work); void work.finally(() => pending.delete(work)); return
    }
    // Only examine data properties: reading getters could change viewer behavior.
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) if ('value' in descriptor) inspect(descriptor.value, seen, depth + 1)
  }

  function observePromise(original, receiver, args) {
    const result = Reflect.apply(original, receiver, args)
    void result.then(value => inspect(value), () => {})
    return result
  }

  const responseBuffer = Response.prototype.arrayBuffer
  Response.prototype.arrayBuffer = function (...args) { return observePromise(responseBuffer, this, args) }
  const blobBuffer = Blob.prototype.arrayBuffer
  Blob.prototype.arrayBuffer = function (...args) { return observePromise(blobBuffer, this, args) }
  if (window.SubtleCrypto) {
    const decrypt = SubtleCrypto.prototype.decrypt
    SubtleCrypto.prototype.decrypt = function (...args) { return observePromise(decrypt, this, args) }
  }
  const nativeFetch = window.fetch
  window.fetch = function (...args) {
    const result = Reflect.apply(nativeFetch, this, args)
    void result.then(response => {
      const type = response.headers.get('content-type') || ''
      const length = Number(response.headers.get('content-length'))
      if (response.ok && length <= maximum && /(?:\.glb(?:[?#]|$)|cdn-models)/i.test(response.url) || response.ok && length <= maximum && /model\/gltf-binary/i.test(type)) {
        const work = response.clone().arrayBuffer().then(enqueue).catch(() => {})
        pending.add(work); void work.finally(() => pending.delete(work))
      }
    }, () => {})
    return result
  }
  const send = XMLHttpRequest.prototype.send
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', () => { if (this.responseType === 'arraybuffer' || this.responseType === 'blob' || this.responseType === 'json') inspect(this.response) }, { once: true })
    return Reflect.apply(send, this, args)
  }
  if (window.Worker) {
    const NativeWorker = window.Worker
    window.Worker = new Proxy(NativeWorker, { construct(target, args, newTarget) {
      const worker = Reflect.construct(target, args, newTarget)
      worker.addEventListener('message', event => inspect(event.data))
      const post = worker.postMessage
      worker.postMessage = function (...values) {
        // Copy transferable data before the native call detaches its ArrayBuffers.
        inspect(values[0])
        return Reflect.apply(post, this, values)
      }
      return worker
    } })
  }

  async function saveOriginal() {
    if (!latest) return message('Open a model in the Meshy viewer first.')
    download(latest.original, `meshy-${latest.digest.slice(0, 12)}_original.glb`)
  }

  async function saveRoblox() {
    if (!latest) return message('Open a model in the Meshy viewer first.')
    const model = latest
    try {
      message('Converting textures and preparing the Roblox copy…')
      model.converted ||= (await api.cleanGLBForRoblox(model.original, {}, convertImageToPNG)).data
      download(model.converted, `meshy-${model.digest.slice(0, 12)}_roblox.glb`)
      message('Roblox copy saved. The original is also available.')
    } catch (error) { message(`Conversion failed: ${error.message}. Save original remains available.`) }
  }

  function mount() {
    if (panel || !document.body) return
    panel = document.createElement('section'); panel.id = 'meshy-desk-export'
    panel.setAttribute('aria-label', 'Meshy Desk model export')
    panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:320px;padding:16px;background:#15202b;color:#f5f8fa;border:1px solid #8193a6;border-radius:10px;font:14px/1.5 system-ui;box-shadow:0 4px 20px #0006'
    const title = document.createElement('strong'); title.textContent = 'Meshy Desk · Roblox export'
    status = document.createElement('p'); status.setAttribute('role', 'status'); status.textContent = 'Open a model in the viewer. Capture runs locally.'
    panel.append(title, status)
    for (const [text, action] of [['Save Roblox', saveRoblox], ['Save original', saveOriginal]]) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = text
      button.style.cssText = 'margin:0 8px 0 0;padding:8px 12px;min-height:40px;cursor:pointer;border:1px solid #8193a6;border-radius:6px;background:#fff;color:#15202b;font:inherit'
      button.addEventListener('click', action); panel.append(button)
    }
    document.body.append(panel)
  }

  api.convertImageToPNG = convertImageToPNG
  api.whenIdle = async () => {
    while (pending.size) await Promise.allSettled([...pending])
  }
  mount()
  if (!panel) document.addEventListener('DOMContentLoaded', mount, { once: true })
})()
