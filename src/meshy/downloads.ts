import { createHash, randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { mkdir, readFile, rename, link, unlink, writeFile, lstat, readdir } from "node:fs/promises"
import { dirname, isAbsolute, join } from "node:path"
import type { AccountStore } from "../accounts/store.js"
import type { TaskRecord } from "../accounts/types.js"
import type { MeshyRouter } from "../generation/router.js"
import { MeshyRemoteError } from "./remote.js"
import { saveMeshyFile } from "./files.js"
import { validateCapturedModel } from "./roblox-glb.js"
import { publishModel } from "./viewer-export.js"

export interface LocalAsset { path: string; bytes: number; sha256: string }
export interface DownloadJob {
  taskId: string
  accountId: string
  status: "waiting" | "requesting" | "saved" | "blocked" | "review"
  files: LocalAsset[]
  operationId?: string
  message?: string
  method?: "official" | "viewer" | "browser"
  revision?: number
}
export interface DownloadState { enabled: boolean; since: string; directory: string; captureDirectory?: string; jobs: DownloadJob[] }

export class MeshyDownloads {
  private queue: Promise<unknown> = Promise.resolve()
  private running: Promise<void> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  constructor(private readonly file: string, private readonly directory: string, private readonly accounts: AccountStore, private readonly router: Pick<MeshyRouter, "read" | "prepare" | "confirm">, private readonly fetchFn: typeof fetch = fetch, private readonly now = Date.now, private readonly capture?: (taskId: string, accountId: string, folder: string, metadata: Record<string, unknown>) => Promise<{ files: LocalAsset[]; message?: string }>, private readonly convert?: (source: string, destination: string) => Promise<LocalAsset>, private readonly browserDirectory = join(homedir(), "Downloads")) {}
  snapshot(): Promise<DownloadState> { return this.serial(() => this.read()) }

  enqueue(taskId: string, method?: "browser"): Promise<void> {
    return this.serial(async () => {
      const task = (await this.accounts.tasks()).find(task => task.id === taskId)
      if (!task || !identifier(taskId) || !identifier(task.accountId)) throw new Error("Queue a known Meshy task from its originating account")
      const state = await this.read()
      const existing = state.jobs.find(job => job.taskId === taskId)
      if (method === "browser" && (task.status.toUpperCase() !== "SUCCEEDED" || task.taskType === "image" || ["check_rigging", "text_to_motion"].includes(task.tool ?? ""))) throw new Error("Browser capture requires a completed standalone model task")
      if (method && existing && (!["blocked", "waiting"].includes(existing.status) || existing.files.length)) throw new Error("This task has saved files or an export in progress or awaiting review; inspect it before another capture")
      if (!existing) state.jobs.push({ taskId, accountId: task.accountId, status: "waiting", files: [], ...(method ? { method } : {}) })
      else if (existing.status === "blocked" || existing.status === "waiting") {
        existing.status = "waiting"
        if (method) existing.method = method
        else delete existing.method
        delete existing.message
        existing.revision = (existing.revision ?? 0) + 1
      }
      await this.write(state)
    })
  }

  configure(enabled?: boolean, captureDirectory?: string): Promise<void> {
    return this.serial(async () => {
      if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("Automatic downloads requires a boolean enabled setting")
      if (enabled === undefined && captureDirectory === undefined) throw new Error("Provide an enabled setting or browser capture folder")
      if (captureDirectory !== undefined) {
        if (typeof captureDirectory !== "string" || !isAbsolute(captureDirectory) || /[\x00-\x1f\x7f]/.test(captureDirectory)) throw new Error("Browser capture folder must be an absolute directory path")
        if (!(await lstat(captureDirectory)).isDirectory()) throw new Error("Browser capture folder must be an existing directory")
      }
      const state = await this.read()
      if (enabled !== undefined) state.enabled = enabled
      if (captureDirectory !== undefined) state.captureDirectory = captureDirectory
      await this.write(state)
    })
  }

  runOnce(): Promise<void> {
    // Coalesce overlapping timer/dashboard calls so one task cannot request two exports.
    return this.running ??= (async () => {
      const tasks = await this.accounts.tasks()
      const state = await this.serial(async () => {
        const state = await this.read()
        for (const task of tasks) {
          if (!task.requestId.startsWith("imported:") && Date.parse(task.createdAt) >= Date.parse(state.since) && identifier(task.id) && identifier(task.accountId) && !state.jobs.some(job => job.taskId === task.id)) {
            state.jobs.push({ taskId: task.id, accountId: task.accountId, status: "waiting", files: [] })
          }
        }
        await this.write(state)
        return state
      })
      for (const queued of state.jobs) {
        const current = await this.snapshot()
        if (!current.enabled) break
        const job = current.jobs.find(job => job.taskId === queued.taskId)!
        const recoveringModel = job.status === "requesting" && job.files[0]?.path === join(state.directory, job.accountId, job.taskId, "model.glb")
        if (job.status === "requesting") {
          job.status = recoveringModel || ["viewer", "browser"].includes(job.method ?? "") ? "waiting" : job.files.length ? "saved" : "review"
          job.message = job.method === "viewer" ? "Resuming this account's viewer capture." : job.method === "browser" ? "Resuming the task-tagged browser capture." : job.files.length ? "Previously saved files recovered." : "Export was interrupted. Inspect the original account/operation before another download; it was not requested again."
          if (!await this.saveJob(job)) continue
        }
        if (job.status !== "waiting") continue
        const known = tasks.find(task => task.id === job.taskId)
        if (!known || known.accountId !== job.accountId) { job.status = "blocked"; job.message = "Task ownership is unavailable"; await this.saveJob(job); continue }
        try {
          if (job.method === "browser" || recoveringModel) {
            const folder = join(state.directory, job.accountId, job.taskId)
            const saved = job.files[0]
            let source
            if (saved) {
              if (saved.path !== join(folder, "model.glb")) throw new Error("Saved original is outside this task")
              const info = await lstat(saved.path)
              if (!info.isFile() || info.isSymbolicLink() || info.size < 20 || info.size > 128 * 1024 * 1024) throw new Error("Saved original is not a supported regular GLB file")
              const bytes = await readFile(saved.path)
              if (bytes.length !== saved.bytes || createHash("sha256").update(bytes).digest("hex") !== saved.sha256) throw new Error("Saved browser original no longer matches its checkpoint")
              validateCapturedModel(bytes, captureType(known))
              source = { bytes }
            } else source = await this.browserCapture(known, current.captureDirectory!)
            if (!source) { job.message = `Waiting for the Meshy companion's task-tagged GLB in ${current.captureDirectory}. Change Browser capture folder if your browser saves elsewhere.`; await this.saveJob(job); continue }
            job.status = "requesting"
            job.message = "Importing the verified browser capture and preparing its Roblox copy."
            if (!await this.saveJob(job, true)) continue
            const original = await publishModel(source.bytes, join(folder, "model.glb"))
            job.files = [original]
            await this.saveJob(job)
            if (this.convert) {
              try { job.files.push(await this.convert(original.path, join(folder, "model-roblox.glb"))); delete job.message }
              catch (cause) { job.message = `Original captured. Roblox conversion: ${cause instanceof Error ? cause.message : "failed"}`.replace(/https?:\/\/\S+/g, "[link omitted]").slice(0, 500) }
            }
            job.status = "saved"
            await this.saveJob(job)
            continue
          }
          const response = await this.router.read("get_task", { task_id: job.taskId }, job.accountId) as { accountId: string; result: Record<string, unknown> }
          if ((await this.snapshot()).jobs.find(current => current.taskId === job.taskId)?.revision !== job.revision) continue
          const task = response.result
          if (response.accountId !== job.accountId || (task.task_id ?? task.id) !== job.taskId) throw new Error("Download task identity changed")
          if (["FAILED", "CANCELED"].includes(String(task.status))) { job.status = "blocked"; job.message = `Generation ${String(task.status).toLowerCase()}`; await this.saveJob(job); continue }
          if (task.status !== "SUCCEEDED") continue
          const urls = imageUrls(task)
          const folder = join(state.directory, job.accountId, job.taskId)
          if (urls.length) {
            if (urls.length > 8) throw new Error("Unexpected output count; inspect the task before downloading")
            if (!await this.saveJob(job, true)) continue
            for (const [index, url] of urls.entries()) {
              if (job.files[index]) continue
              job.files.push(await this.saveImage(url, folder, index + 1))
              await this.saveJob(job)
            }
          } else {
            if (["rig-check", "motion"].includes(String(task.task_type)) || ["check_rigging", "text_to_motion"].includes(known.tool ?? "")) {
              job.status = "blocked"; job.message = "This task returns metadata for follow-up actions; it has no standalone asset link."; await this.saveJob(job); continue
            }
            if (known.creative || /image/.test(String(task.task_type)) && !/3d/.test(String(task.task_type))) throw new Error("The completed task has no image output")
            try { await lstat(join(folder, "model.glb")); job.status = "blocked"; job.message = "model.glb already exists. Choose a clear destination before requesting an export."; await this.saveJob(job); continue }
            catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause }
            if (!Array.isArray(task.formats) || !task.formats.includes("glb")) {
              if (!this.capture) { job.status = "blocked"; job.message = "The originating account does not offer a GLB export for this task. Check its plan."; await this.saveJob(job); continue }
              if (!(await this.snapshot()).enabled) continue
              job.method = "viewer"; job.status = "requesting"; job.message = "Opening the original account's model viewer for capture and Roblox conversion."
              if (!await this.saveJob(job, true)) continue
              const captured = await this.capture(job.taskId, job.accountId, folder, task)
              if (!captured.files.length) throw new Error("The model viewer returned no usable files")
              job.files = captured.files; job.status = "saved"
              if (captured.message) job.message = captured.message; else delete job.message
              await this.saveJob(job)
              continue
            }
            const args = { task_id: job.taskId, format: "glb" }
            const plan = await this.router.prepare("download_model", args, job.accountId)
            if (!(await this.snapshot()).enabled) continue
            job.operationId = plan.requestId
            job.method = "official"
            job.status = "requesting"
            if (!await this.saveJob(job, true)) continue
            const exported = await this.router.confirm(plan.id, "download_model", args, job.accountId) as { accountId: string; result: { url: string } }
            if (exported.accountId !== job.accountId) throw new Error("Export account identity changed")
            job.files.push(await this.saveModel(exported.result.url, folder))
            await this.saveJob(job)
            if (this.convert) {
              try { job.files.push(await this.convert(job.files[0]!.path, join(folder, "model-roblox.glb"))); delete job.message }
              catch (cause) { job.message = `Original model saved. Roblox conversion: ${cause instanceof Error ? cause.message : "failed"}`.replace(/https?:\/\/\S+/g, "[link omitted]").slice(0, 500) }
              job.status = "saved"; await this.saveJob(job); continue
            }
          }
          job.status = "saved"
          delete job.message
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : "Asset download failed"
          if (job.method === "browser") job.status = "blocked"
          else if (job.status === "requesting") job.status = job.method === "viewer" || cause instanceof MeshyRemoteError && cause.kind === "rejected" ? "blocked" : "review"
          else if (cause instanceof MeshyRemoteError && cause.kind === "rejected" || ["EEXIST", "EACCES", "EPERM", "ENOSPC"].includes(String((cause as NodeJS.ErrnoException)?.code))) job.status = "blocked"
          // Failed GETs and image transfers can retry safely; a model export cannot be repeated after uncertainty.
          job.message = message.replace(/https?:\/\/\S+/g, "[link omitted]").slice(0, 500)
        }
        await this.saveJob(job)
      }
    })().finally(() => { this.running = undefined })
  }

  async start(): Promise<void> {
    await this.snapshot()
    if (this.timer) return
    this.timer = setInterval(() => { void this.runOnce().catch(() => console.error("Meshy automatic download update failed; inspect the output queue.")) }, 15_000)
    this.timer.unref()
    void this.runOnce().catch(() => console.error("Meshy automatic download update failed; inspect the output queue."))
  }

  async close(): Promise<void> { if (this.timer) clearInterval(this.timer); this.timer = undefined; await this.running?.catch(() => undefined); await this.queue.catch(() => undefined) }

  private saveJob(job: DownloadJob, claim = false): Promise<boolean> {
    return this.serial(async () => {
      const state = await this.read()
      const current = state.jobs.find(current => current.taskId === job.taskId)
      // A requeue invalidates snapshots held across remote I/O. Claim before any side effect.
      if (!current || current.revision !== job.revision || claim && !state.enabled) return false
      state.jobs = state.jobs.map(current => current.taskId === job.taskId ? job : current)
      await this.write(state)
      return true
    })
  }

  private async saveModel(url: string, folder: string): Promise<LocalAsset> {
    // Transfer to a unique local file, validate it, then publish without replacing an existing file.
    const temporary = join(folder, `${randomUUID()}.part`)
    try {
      const saved = await saveMeshyFile(url, temporary, this.fetchFn)
      const bytes = await readFile(temporary)
      if (bytes.length < 20 || bytes.toString("ascii", 0, 4) !== "glTF" || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a || bytes.readUInt32LE(12) > bytes.length - 20 || bytes.readUInt32LE(12) % 4) throw new Error("Meshy export is not a usable GLB 2.0 file")
      const document = JSON.parse(bytes.toString("utf8", 20, 20 + bytes.readUInt32LE(12))) as { asset?: { version?: string } }
      if (document.asset?.version !== "2.0") throw new Error("GLB asset version is invalid")
      const path = join(folder, "model.glb")
      await link(temporary, path)
      return { path, bytes: saved.bytes, sha256: saved.sha256 }
    } finally { await unlink(temporary).catch(() => undefined) }
  }

  private async saveImage(url: string, folder: string, index: number): Promise<LocalAsset> {
    const temporary = join(folder, `${randomUUID()}.part`)
    try {
      const saved = await saveMeshyFile(url, temporary, this.fetchFn)
      const bytes = await readFile(temporary)
      const format = bytes.length >= 45 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) && bytes.toString("ascii", 12, 16) === "IHDR" && bytes.toString("ascii", bytes.length - 8, bytes.length - 4) === "IEND" ? "png" : bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217 ? "jpg" : bytes.length >= 20 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP" && bytes.readUInt32LE(4) === bytes.length - 8 ? "webp" : undefined
      if (!format) throw new Error("Meshy returned an unsupported image file")
      const path = join(folder, `image-${index}.${format}`)
      try { await link(temporary, path) } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST" || !(await lstat(path)).isFile() || createHash("sha256").update(await readFile(path)).digest("hex") !== saved.sha256) throw cause
      }
      return { path, bytes: saved.bytes, sha256: saved.sha256 }
    } finally { await unlink(temporary).catch(() => undefined) }
  }

  private async browserCapture(task: TaskRecord, directory: string): Promise<{ bytes: Buffer; path: string } | undefined> {
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw cause }
    const prefix = `meshy-desk-${task.id}-`
    const matches = entries.filter(entry => entry.isFile() && entry.name.startsWith(prefix) && /^[a-f0-9]{64}\.glb$/i.test(entry.name.slice(prefix.length)))
    const captures = new Set(matches.map(entry => entry.name.slice(prefix.length, -4).toLowerCase()))
    if (!matches.length) return undefined
    if (captures.size !== 1) throw new Error("Multiple browser captures match this task; remove ambiguous files before importing")
    const entry = matches[0]!
    const path = join(directory, entry.name)
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size < 20 || info.size > 128 * 1024 * 1024) throw new Error("The task-tagged browser capture is not a supported GLB file")
    const bytes = await readFile(path)
    const digest = createHash("sha256").update(bytes).digest("hex")
    if (digest !== captures.values().next().value) throw new Error("The task-tagged browser capture SHA256 hash does not match its filename")
    validateCapturedModel(bytes, captureType(task))
    return { bytes, path }
  }

  private async read(): Promise<DownloadState> {
    try {
      const state = JSON.parse(await readFile(this.file, "utf8")) as DownloadState
      state.captureDirectory ??= this.browserDirectory
      if (typeof state.enabled !== "boolean" || !isAbsolute(state.directory) || !isAbsolute(state.captureDirectory) || !Number.isFinite(Date.parse(state.since)) || !Array.isArray(state.jobs) || state.jobs.some(job => !identifier(job.taskId) || !identifier(job.accountId) || job.revision !== undefined && (!Number.isSafeInteger(job.revision) || job.revision < 0))) throw new Error("Invalid automatic download settings")
      return state
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
      if (!isAbsolute(this.directory)) throw new Error("Automatic download directory must be absolute")
      const state: DownloadState = { enabled: true, since: new Date(this.now()).toISOString(), directory: this.directory, captureDirectory: this.browserDirectory, jobs: [] }
      await this.write(state)
      return state
    }
  }

  private async write(state: DownloadState): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true })
    const temporary = `${this.file}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(state, null, 2), { mode: 0o600 })
    await rename(temporary, this.file)
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const pending = this.queue.then(fn)
    this.queue = pending.catch(() => undefined)
    return pending
  }
}

const identifier = (value: string) => /^[A-Za-z0-9_-]{1,128}$/.test(value)
const captureType = (task: TaskRecord) => task.taskType === "rigging" || task.tool === "rig_model" ? "rigging" : task.taskType === "animation" || task.tool === "animate_model" ? "animation" : "model"
function imageUrls(task: Record<string, unknown>): string[] {
  const images = Array.isArray(task.images) ? task.images.map(image => image && typeof image === "object" ? (image as { url?: unknown }).url : undefined) : []
  return [...new Set([...(Array.isArray(task.image_urls) ? task.image_urls : []), ...images, ...(typeof task.image_url === "string" ? [task.image_url] : [])].filter((url): url is string => typeof url === "string" && !!url))]
}
