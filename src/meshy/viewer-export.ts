import { createHash, randomUUID } from "node:crypto"
import { link, lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises"
import { dirname, join, isAbsolute } from "node:path"
import { chromium, type Browser, type Page } from "playwright-core"
import type { MeshyWebSessions } from "./web-session.js"
import type { LocalAsset } from "./downloads.js"
import { parseGLB, validateCapturedModel, cleanGLBForRoblox, type RobloxOptions } from "./roblox-glb.js"
import { readUploadFile } from "./files.js"

const MAX_BYTES = 128 * 1024 * 1024
interface CaptureChunk { digest: string; name: "original" | "roblox"; kind: "glb"; offset: number; total: number; data: string; error?: string }

// The packaged companion runs in an isolated, identity-verified account browser.
// Only the requested task's model network responses may feed its local output directory.
export class MeshyViewerExport {
  constructor(private readonly sessions: Pick<MeshyWebSessions, "has" | "withViewer">) {}

  async save(taskId: string, accountId: string, folder: string, metadata: Record<string, unknown> = {}): Promise<{ files: LocalAsset[]; message?: string }> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskId) || !/^[A-Za-z0-9_-]{1,128}$/.test(accountId)) throw new Error("A recorded task and originating account are required")
    if (!this.sessions.has(accountId)) throw new Error("Link this task's original account with Connect Agent before browser capture can run")
    const modelPaths = [metadata.preview_glb_url, metadata.preview_model_url].flatMap(value => {
      if (typeof value !== "string") return []
      const url = new URL(value)
      return url.protocol === "https:" && /(?:^|\.)meshy\.ai$/i.test(url.hostname) ? [url.origin + url.pathname] : []
    })
    const script = await readFile(new URL("../../../artifacts/meshy-desk-roblox.user.js", import.meta.url), "utf8")
    return this.sessions.withViewer(accountId, async page => {
      let observedTarget = false, digest: string | undefined, conversionError: string | undefined
      const kind = metadata.task_type === "rigging" ? "rigging" : metadata.task_type === "animation" ? "animation" : "model"
      const rejected = new Set<string>()
      const files: LocalAsset[] = []
      const streams = new Map<string, { chunks: Buffer[]; bytes: number; total: number; error?: string }>()
      let complete!: (value: { files: LocalAsset[]; message?: string }) => void, fail!: (error: Error) => void
      const result = new Promise<{ files: LocalAsset[]; message?: string }>((resolve, reject) => { complete = resolve; fail = reject })
      void result.catch(() => undefined)
      const timer = setTimeout(() => fail(new Error("The requested model did not reach the browser capture within 90 seconds. Open it in Meshy with the companion userscript.")), 90_000)
      page.once("close", () => fail(new Error("The model viewer was closed before capture finished")))
      const modelURL = (value: string) => {
        const url = new URL(value)
        return /(?:^|\.)meshy\.ai$/i.test(url.hostname) && (modelPaths.includes(url.origin + url.pathname) || /\/misc\/cdn-models\/|\.(?:glb|fbx|bin)(?:$)/i.test(url.pathname))
      }
      const ownedModelURL = (value: string) => { const url = new URL(value); return modelURL(value) && (url.pathname.includes(taskId) || modelPaths.includes(url.origin + url.pathname)) }
      try {
        await page.context().route("**/*", route => {
          const url = route.request().url()
          return modelURL(url) && !ownedModelURL(url) ? route.abort() : route.continue()
        })
        page.on("response", response => {
          if (response.ok() && ownedModelURL(response.url())) observedTarget = true
        })
        await page.exposeBinding("__meshyDeskCaptureFile", async (source, input: unknown) => {
          try {
            const value = input as CaptureChunk
            if (source.page !== page || source.frame !== page.mainFrame() || !observedTarget || value.kind !== "glb" || !/^[a-f0-9]{64}$/.test(value.digest) || !["original", "roblox"].includes(value.name) || !Number.isSafeInteger(value.total) || value.total < 20 || value.total > MAX_BYTES || !Number.isSafeInteger(value.offset) || value.offset < 0 || typeof value.data !== "string" || value.data.length > 524288 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value.data)) throw new Error("Browser capture did not match this task's model response")
            if (rejected.has(value.digest) || digest && digest !== value.digest || value.name === "roblox" && !digest) return
            const bytes = Buffer.from(value.data, "base64")
            const key = `${value.digest}:${value.name}`
            let stream = streams.get(key)
            if (!stream) { stream = { chunks: [], bytes: 0, total: value.total }; streams.set(key, stream) }
            if (stream.bytes !== value.offset || stream.total !== value.total || !bytes.length || stream.bytes + bytes.length > stream.total) throw new Error("Browser capture chunks are out of order or oversized")
            stream.chunks.push(bytes); stream.bytes += bytes.length
            if (value.offset === 0 && value.error) stream.error = String(value.error).replace(/https?:\/\/\S+/g, "[link omitted]").slice(0, 350)
            if (stream.bytes !== stream.total) return
            const model = Buffer.concat(stream.chunks)
            parseGLB(model)
            if (value.name === "original") {
              if (createHash("sha256").update(model).digest("hex") !== value.digest) throw new Error("Browser capture hash does not match its original model")
              try { validateCapturedModel(model, kind, metadata.textured === true) }
              catch { rejected.add(value.digest); streams.delete(key); return }
              digest = value.digest
              conversionError = stream.error
            }
            files.push(await publishModel(model, join(folder, value.name === "original" ? "model-viewer.glb" : "model-roblox.glb")))
            streams.delete(key)
            if (value.name === "roblox" || conversionError) complete({ files, ...(conversionError ? { message: `Original model saved. Roblox conversion: ${conversionError}` } : {}) })
          } catch (cause) { const error = cause instanceof Error ? cause : new Error("Browser capture failed"); fail(error); throw error }
        })
        await page.addInitScript({ content: `window.__meshyDeskCaptureOptions = ${JSON.stringify({ taskId, modelPaths, automatic: false })};\n${script}` })
        // Meshy's workspace link builder uses select_task (public module 9154864).
        const sidebar = ["rigging", "animation"].includes(String(metadata.task_type)) ? "animate" : "model"
        await page.goto(`https://www.meshy.ai/workspace?sidebar=${sidebar}&select_task=${encodeURIComponent(taskId)}`, { waitUntil: "domcontentloaded", timeout: 30_000 })
        return await result
      } finally { clearTimeout(timer) }
    })
  }
}

export async function publishModel(bytes: Uint8Array, path: string): Promise<LocalAsset> {
  if (!isAbsolute(path)) throw new Error("Use an absolute output file path")
  parseGLB(bytes)
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.part`
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 })
    try { await link(temporary, path) }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "EEXIST" || !(await lstat(path)).isFile() || createHash("sha256").update(await readFile(path)).digest("hex") !== sha256) throw cause }
    return { path, bytes: bytes.byteLength, sha256 }
  } finally { await unlink(temporary).catch(() => undefined) }
}

export async function convertLocalGlb(source: string, destination: string, options: Partial<RobloxOptions> = {}) {
  if (!isAbsolute(destination)) throw new Error("Use an absolute output file path")
  // Recompute on recovery; publishModel accepts existing bytes only if their hash matches.
  const input = await readUploadFile(source, "model")
  let browser: Browser | undefined, page: Page | undefined
  try {
    const output = await cleanGLBForRoblox(input.bytes, options, async (bytes, mime, maxSize) => {
      if (!page) {
        browser = await chromium.launch({ channel: "chrome", headless: true })
        page = await browser.newPage()
        await page.addScriptTag({ content: `window.__meshyDeskCaptureOptions={automatic:false};\n${await readFile(new URL("../../../artifacts/meshy-desk-roblox.user.js", import.meta.url), "utf8")}` })
      }
      const result = await page.evaluate(async ({ data, mime, maxSize }) => {
        const engine = window as unknown as { MeshyRoblox: { convertImageToPNG(bytes: Uint8Array, mime: string, maxSize: number): Promise<Uint8Array> } }
        const png = await engine.MeshyRoblox.convertImageToPNG(Uint8Array.from(atob(data), char => char.charCodeAt(0)), mime, maxSize)
        let text = ""
        for (let offset = 0; offset < png.length; offset += 32768) text += String.fromCharCode(...png.subarray(offset, offset + 32768))
        return btoa(text)
      }, { data: Buffer.from(bytes).toString("base64"), mime, maxSize })
      return Buffer.from(result, "base64")
    })
    return { ...await publishModel(output.data, destination), info: output.info }
  } finally { await browser?.close() }
}
