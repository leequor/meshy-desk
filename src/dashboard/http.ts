import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { constants } from "node:fs"
import { lstat, open, readFile, realpath } from "node:fs/promises"
import { extname, relative, resolve, sep } from "node:path"
import { createHash } from "node:crypto"
import type { Account, TaskRecord } from "../accounts/types.js"
import type { MeshyDownloads } from "../meshy/downloads.js"
import { CALLBACK_PORT } from "../oauth/provider.js"
import { MeshyAccountMismatchError, MeshyDuplicateAccountError } from "../oauth/manager.js"

type AccountPatch = Partial<Pick<Account, "label" | "order" | "enabled" | "status">> & {
  balance?: number | undefined
  balanceUpdatedAt?: string | undefined
}
type Connection = { accountId: string; authorizationUrl: string }

export interface DashboardServices {
  accounts: {
    list(): Promise<Account[]>
    tasks(): Promise<TaskRecord[]>
    update(id: string, patch: AccountPatch): Promise<Account>
  }
  oauth: {
    beginConnect(label: string): Promise<Connection>
    reconnect(id: string): Promise<Connection>
    finishConnect(callback: URL): Promise<string>
    remove(id: string): Promise<void>
    withAccountLock<T>(id: string, operation: () => Promise<T>): Promise<T>
  }
  remote: { forAccount(id: string): { getBalance(): Promise<number> } }
  refreshTasks?(): Promise<unknown>
  web?: { has(id: string): boolean; import(id: string, cookies: unknown): Promise<void>; connect(id: string): Promise<void> }
  downloads?: Pick<MeshyDownloads, "snapshot" | "enqueue" | "configure" | "runOnce">
}

export interface DashboardHandle {
  url: string
  callbackUrl: string
  close(): Promise<void>
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export async function startDashboard(services: DashboardServices, options: { callbackPort?: number } = {}): Promise<DashboardHandle> {
  const dashboard = createServer((request, response) => {
    void handleDashboardRequest(request, response, services).catch((error: unknown) => {
      const failure = publicError(error)
      sendJson(response, failure.status, { error: failure.message })
    })
  })
  await listen(dashboard, 0)
  const port = tcpPort(dashboard)
  const callback = createServer((request, response) => {
    void handleCallback(request, response, services).catch(() => sendHtml(response, 400, callbackPage("Sign-in could not be completed. Return to the dashboard and reconnect this account.")))
  })
  const callbackPort = options.callbackPort ?? CALLBACK_PORT
  try {
    await listen(callback, callbackPort)
  } catch {
    await close(dashboard)
    throw new Error(`OAuth callback port ${callbackPort} is unavailable. Close the other Meshy Desk session and restart.`)
  }

  let closing: Promise<void> | undefined
  return {
    url: `http://127.0.0.1:${port}`,
    callbackUrl: `http://127.0.0.1:${tcpPort(callback)}/oauth/callback`,
    close() {
      return closing ??= Promise.all([close(dashboard), close(callback)]).then(() => undefined)
    },
  }
}

async function handleDashboardRequest(request: IncomingMessage, response: ServerResponse, services: DashboardServices): Promise<void> {
  if (!isLocalHost(request)) throw new HttpError(403, "Local access only")
  const url = requestUrl(request)
  const pathname = url.pathname
  const fileMatch = pathname.match(/^\/api\/files\/([A-Za-z0-9_-]{1,128})\/(\d{1,3})$/)
  const fileNavigation = request.method === "GET" && fileMatch !== null && request.headers.origin === undefined && request.headers["sec-fetch-mode"] === "navigate" && request.headers["sec-fetch-dest"] === "document" && request.headers["sec-fetch-user"] === "?1"
  if (pathname.startsWith("/api/")) {
    if (!sameOrigin(request) && !fileNavigation) throw new HttpError(403, "Same-origin request required")
  }
  if (request.method === "GET" && pathname === "/") return sendFile(response, "index.html", "text/html; charset=utf-8")
  if (request.method === "GET" && pathname === "/app.js") return sendFile(response, "app.js", "text/javascript; charset=utf-8")
  if (request.method === "GET" && pathname === "/styles.css") return sendFile(response, "styles.css", "text/css; charset=utf-8")
  if (request.method === "GET" && pathname === "/meshy-desk-roblox.user.js") {
    const script = await readFile(new URL("../../../artifacts/meshy-desk-roblox.user.js", import.meta.url))
    response.writeHead(200, securityHeaders("text/javascript; charset=utf-8")); response.end(script); return
  }

  const mutation = ["POST", "PATCH", "DELETE", "PUT"].includes(request.method ?? "")
  const body = pathname.startsWith("/api/") && mutation ? await readJson(request) : {}
  if (request.method === "GET" && pathname === "/api/downloads") {
    if (!services.downloads) throw new HttpError(404, "Automatic downloads are unavailable")
    return sendJson(response, 200, publicDownloads(await services.downloads.snapshot()))
  }
  if (request.method === "PATCH" && pathname === "/api/downloads") {
    if (!services.downloads) throw new HttpError(404, "Automatic downloads are unavailable")
    validateKeys(body, ["enabled", "captureDirectory"])
    if (!Object.keys(body).length || Object.hasOwn(body, "enabled") && typeof body.enabled !== "boolean") throw new HttpError(400, "Provide a boolean enabled setting or a browser capture folder.")
    if (Object.hasOwn(body, "captureDirectory") && (typeof body.captureDirectory !== "string" || !body.captureDirectory.trim() || /[\x00-\x1f\x7f]/.test(body.captureDirectory))) throw new HttpError(400, "Provide an absolute browser capture folder path.")
    try { await services.downloads.configure(body.enabled as boolean | undefined, body.captureDirectory as string | undefined) }
    catch (cause) {
      if (/browser capture folder/i.test(cause instanceof Error ? cause.message : "") || ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(String((cause as NodeJS.ErrnoException).code))) throw new HttpError(400, "Browser capture folder must be an existing, accessible absolute directory.")
      throw cause
    }
    void services.downloads.runOnce().catch(() => undefined)
    return sendJson(response, 200, publicDownloads(await services.downloads.snapshot()))
  }
  const downloadMatch = pathname.match(/^\/api\/tasks\/([A-Za-z0-9_-]{1,128})\/download$/)
  if (request.method === "POST" && downloadMatch) {
    if (!services.downloads) throw new HttpError(404, "Automatic downloads are unavailable")
    validateKeys(body, ["method"])
    if (Object.hasOwn(body, "method") && body.method !== "browser") throw new HttpError(400, "The download method must be browser, or omitted for automatic saving.")
    const taskId = downloadMatch[1]!
    const task = (await services.accounts.tasks()).find((item) => item.id === taskId)
    if (!task) throw new HttpError(404, "Task not found. Refresh task status before downloading.")
    let captureUrl: string | undefined
    if (body.method === "browser") {
      const kind = browserCaptureType(task)
      if (!kind) throw new HttpError(400, "Browser capture is available only for completed model tasks.")
      const existing = (await services.downloads.snapshot()).jobs.find((job) => job.taskId === taskId)
      if (existing && (["review", "requesting", "saved"].includes(existing.status) || existing.files.length)) throw new HttpError(409, "This task has saved files or an export in progress or awaiting review. Check its download status before capturing.")
      const url = new URL("https://www.meshy.ai/workspace")
      url.searchParams.set("sidebar", kind === "model" ? "model" : "animate")
      url.searchParams.set("select_task", taskId)
      url.searchParams.set("meshy_desk_capture", kind)
      captureUrl = url.href
    }
    try {
      if (body.method === "browser") await services.downloads.enqueue(taskId, "browser")
      else await services.downloads.enqueue(taskId)
    }
    catch (error) {
      if (/task not found|queue a known/i.test(error instanceof Error ? error.message : "")) throw new HttpError(404, "Task not found. Refresh task status before downloading.")
      throw error
    }
    const snapshot = await services.downloads.snapshot()
    const job = snapshot.jobs.find((item) => item.taskId === taskId)
    void services.downloads.runOnce().catch(() => undefined)
    return sendJson(response, 202, { job: publicJob(job, taskId), ...(captureUrl ? { captureUrl } : {}) })
  }
  if (request.method === "GET" && fileMatch) {
    if (!services.downloads) throw new HttpError(404, "File not found")
    const state = await services.downloads.snapshot()
    return serveRecordedFile(response, state.directory, state.jobs.find((job) => job.taskId === fileMatch[1]), Number(fileMatch[2]))
  }
  if (request.method === "GET" && pathname === "/api/accounts") {
    return sendJson(response, 200, { accounts: (await services.accounts.list()).map((account) => ({ ...publicAccount(account), ...(services.web ? { webConnected: services.web.has(account.id) } : {}) })) })
  }
  if ((request.method === "GET" && pathname === "/api/tasks") || (request.method === "POST" && pathname === "/api/tasks/refresh")) {
    if (request.method === "POST") validateKeys(body, [])
    if (request.method === "POST" || url.searchParams.get("refresh") === "1") await services.refreshTasks?.()
    const [tasks, accounts] = await Promise.all([services.accounts.tasks(), services.accounts.list()])
    const downloadState = services.downloads ? await services.downloads.snapshot() : undefined
    return sendJson(response, 200, { tasks: tasks.map((task) => ({
      id: task.id, accountId: task.accountId,
      accountLabel: accounts.find((account) => account.id === task.accountId)?.label ?? "Removed account",
      status: task.status, createdAt: task.createdAt,
      ...(task.stage ? { stage: task.stage } : {}),
      ...(task.tool ? { tool: task.tool } : {}),
      ...(task.taskType ? { taskType: task.taskType } : {}),
      ...(downloadState && downloadState.jobs.some((job) => job.taskId === task.id) ? { download: publicJob(downloadState.jobs.find((job) => job.taskId === task.id)!, task.id) } : {}),
    })) })
  }
  if (request.method === "POST" && pathname === "/api/connect") {
    validateKeys(body, ["label"])
    return sendJson(response, 201, publicConnection(await services.oauth.beginConnect(label(body.label))))
  }

  const match = pathname.match(/^\/api\/accounts\/([a-z0-9_-]{1,128})(?:\/(refresh|enable|disable|reconnect|web-session|web-connect))?$/i)
  if (!match) throw new HttpError(404, "Not found")
  const id = match[1]!
  const action = match[2]
  const existing = (await services.accounts.list()).find((account) => account.id === id)
  if (!existing) throw new HttpError(404, "Account not found. Refresh the account list.")
  if (request.method === "POST" && action) {
    if (action === "web-session" || action === "web-connect") {
      if (!services.web) throw new HttpError(404, "Agent connection is unavailable")
      validateKeys(body, action === "web-session" ? ["cookies"] : [])
      await services.oauth.withAccountLock(id, () => action === "web-session" ? services.web!.import(id, body.cookies) : services.web!.connect(id))
      return sendJson(response, 200, { accountId: id, ...(action === "web-session" ? { webConnected: true } : { opened: true }) })
    }
    validateKeys(body, [])
    if (action === "reconnect") return sendJson(response, 200, publicConnection(await services.oauth.reconnect(id)))
    if (action === "refresh") {
      const account = await services.oauth.withAccountLock(id, async () => {
        let balance: number
        try {
          balance = await services.remote.forAccount(id).getBalance()
        } catch (error) {
          const failure = publicError(error)
          if (failure.status === 401) await services.accounts.update(id, { status: "reauth_required", balance: undefined, balanceUpdatedAt: undefined })
          throw failure
        }
        if (!Number.isFinite(balance) || balance < 0) throw new HttpError(502, "Meshy returned an unreadable balance. Try refreshing again.")
        return services.accounts.update(id, { balance, balanceUpdatedAt: new Date().toISOString(), status: "connected" })
      })
      return sendJson(response, 200, { account: publicAccount(account) })
    }
    return sendJson(response, 200, { account: publicAccount(await services.accounts.update(id, { enabled: action === "enable" })) })
  }
  if (request.method === "PATCH" && !action) {
    validateKeys(body, ["label", "order"])
    const patch: AccountPatch = {}
    if (Object.hasOwn(body, "label")) patch.label = label(body.label)
    if (Object.hasOwn(body, "order")) {
      if (!Number.isSafeInteger(body.order) || (body.order as number) < 0 || (body.order as number) >= (await services.accounts.list()).length) {
        throw new HttpError(400, "Order must be an integer within the account list.")
      }
      patch.order = body.order as number
    }
    if (!Object.keys(patch).length) throw new HttpError(400, "Provide an account name or order.")
    return sendJson(response, 200, { account: publicAccount(await services.accounts.update(id, patch)) })
  }
  if (request.method === "DELETE" && !action) {
    validateKeys(body, [])
    await services.oauth.remove(id)
    return sendJson(response, 200, { removed: true })
  }
  throw new HttpError(405, "Method not allowed")
}

function publicDownloads(state: Awaited<ReturnType<MeshyDownloads["snapshot"]>>) {
  return { enabled: state.enabled, since: state.since, directory: state.directory, captureDirectory: state.captureDirectory, jobs: state.jobs.map((job) => publicJob(job, job.taskId)) }
}

function browserCaptureType(task: TaskRecord): "model" | "rigging" | "animation" | undefined {
  if (task.status.toUpperCase() !== "SUCCEEDED" || task.creative || ["text_to_image", "image_to_image", "check_rigging", "text_to_motion"].includes(task.tool ?? "") || ["image", "rig-check", "rigcheck", "motion"].includes(task.taskType ?? "")) return
  if (task.tool === "rig_model" || task.taskType === "rigging") return "rigging"
  if (task.tool === "animate_model" || task.taskType === "animation") return "animation"
  if (task.taskType === "model" || task.stage || ["text_to_3d_preview", "text_to_3d_refine", "image_to_3d", "multi_image_to_3d", "texture_model", "remesh_model", "image_to_relief"].includes(task.tool ?? "")) return "model"
}

function publicJob(job: Awaited<ReturnType<MeshyDownloads["snapshot"]>>["jobs"][number] | undefined, taskId: string) {
  return job ? {
    taskId: job.taskId, accountId: job.accountId, status: job.status,
    files: job.files.map((file, index) => ({ path: file.path, bytes: file.bytes, sha256: file.sha256, href: `/api/files/${encodeURIComponent(taskId)}/${index}` })),
    ...(job.method ? { method: job.method } : {}),
    ...(job.operationId ? { operationId: job.operationId } : {}),
    ...(job.message ? { message: job.message.replace(/https?:\/\/\S+/gi, "[link omitted]").slice(0, 500) } : {}),
  } : { taskId, status: "waiting", files: [] }
}

async function serveRecordedFile(response: ServerResponse, directory: string, job: Awaited<ReturnType<MeshyDownloads["snapshot"]>>["jobs"][number] | undefined, index: number): Promise<void> {
  const file = job?.files[index]
  if (!file || !Number.isSafeInteger(index) || !/\.(?:png|jpg|webp|glb)$/i.test(file.path) || !/^[a-f0-9]{64}$/i.test(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0 || file.bytes > 512 * 1024 * 1024) throw new HttpError(404, "File not found")
  try {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(job!.accountId) || !/^[A-Za-z0-9_-]{1,128}$/.test(job!.taskId)) throw new Error("Invalid task identity")
    const root = await realpath(directory)
    const expectedDirectory = resolve(root, job!.accountId, job!.taskId)
    const directoryInfo = await lstat(expectedDirectory)
    const taskDirectory = await realpath(expectedDirectory)
    if (directoryInfo.isSymbolicLink() || taskDirectory !== expectedDirectory) throw new Error("Unsafe output directory")
    const recorded = resolve(file.path)
    const fileInfo = await lstat(recorded)
    const resolvedFile = await realpath(recorded)
    // Windows may record a short user-profile path or different letter casing.
    const rel = relative(expectedDirectory, resolvedFile)
    if (!rel || rel.includes(sep) || rel === ".." || resolve(expectedDirectory, rel) !== resolvedFile) throw new Error("File is outside its task directory")
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.size !== file.bytes) throw new Error("Unsafe output file")
    const handle = await open(recorded, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    let delivered = false
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size !== fileInfo.size) throw new Error("Output changed")
      const hash = createHash("sha256")
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
      if (hash.digest("hex") !== file.sha256.toLowerCase()) throw new Error("Output hash does not match")
      response.writeHead(200, {
        ...securityHeaders(contentTypeFor(recorded)),
        "Content-Length": String(file.bytes),
        "Content-Disposition": `${contentTypeFor(recorded).startsWith("image/") ? "inline" : "attachment"}; filename="${basenameSafe(recorded)}"`,
      })
      const stream = handle.createReadStream({ start: 0, autoClose: true })
      delivered = true
      stream.on("error", () => response.destroy())
      response.once("close", () => stream.destroy())
      stream.pipe(response)
    } finally { if (!delivered) await handle.close().catch(() => undefined) }
  } catch (error) {
    if (response.headersSent) { response.destroy(); return }
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new HttpError(404, "File not found")
    throw new HttpError(404, "File not found")
  }
}

function contentTypeFor(path: string): string {
  return ({ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".glb": "model/gltf-binary" } as Record<string, string>)[extname(path).toLowerCase()] ?? "application/octet-stream"
}

function basenameSafe(path: string): string { return path.slice(path.lastIndexOf(sep) + 1).replace(/[^A-Za-z0-9_.-]/g, "_") }

async function handleCallback(request: IncomingMessage, response: ServerResponse, services: DashboardServices): Promise<void> {
  if (!isLocalHost(request)) return sendHtml(response, 403, callbackPage("Local access only."))
  const callbackUrl = requestUrl(request)
  if (request.method !== "GET" || callbackUrl.pathname !== "/oauth/callback") return sendHtml(response, 404, callbackPage("This sign-in link is no longer valid."))
  try {
    await services.oauth.finishConnect(callbackUrl)
    return sendHtml(response, 200, callbackPage("Meshy account connected. You can close this window."))
  } catch (error) {
    if (error instanceof MeshyAccountMismatchError || error instanceof MeshyDuplicateAccountError) return sendHtml(response, 400, callbackPage(error.message))
    return sendHtml(response, 400, callbackPage("Sign-in expired, was canceled, or could not be verified. Return to the dashboard and reconnect this account."))
  }
}

function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin
  const expected = `http://127.0.0.1:${request.socket.localPort}`
  const site = request.headers["sec-fetch-site"]
  if (site && site !== "same-origin" && site !== "none") return false
  if (origin !== undefined) return origin === expected
  return request.method === "GET" || request.method === "HEAD"
}

function isLocalHost(request: IncomingMessage): boolean {
  const hosts = request.rawHeaders.filter((_, index) => index % 2 === 0 && request.rawHeaders[index]!.toLowerCase() === "host")
  return hosts.length === 1 && request.headers.host === `127.0.0.1:${request.socket.localPort}`
}

function requestUrl(request: IncomingMessage): URL {
  if (!request.url?.startsWith("/") || request.url.startsWith("//")) throw new HttpError(400, "Invalid request path")
  return new URL(request.url, `http://127.0.0.1:${request.socket.localPort}`)
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] ?? "")) throw new HttpError(415, "Send Content-Type: application/json and a JSON object.")
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size <= 16_384) chunks.push(Buffer.from(chunk))
  }
  if (size > 16_384) throw new HttpError(400, "Request body exceeds 16 KB.")
  let parsed: unknown
  try { parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { throw new HttpError(400, "Send a valid JSON object; use {} for actions without fields.") }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new HttpError(400, "Expected a JSON object.")
  return parsed as Record<string, unknown>
}

function label(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80 || /[\x00-\x1f\x7f]/.test(value)) throw new HttpError(400, "Account name must contain 1–80 characters without control characters.")
  return value.trim()
}

function validateKeys(body: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError(400, "This action contains unsupported fields.")
}

function publicAccount(account: Account): Account {
  return {
    id: account.id, label: account.label, order: account.order, enabled: account.enabled, status: account.status,
    ...(account.balance !== undefined ? { balance: account.balance } : {}),
    ...(account.balanceUpdatedAt ? { balanceUpdatedAt: account.balanceUpdatedAt } : {}),
  }
}

function publicConnection(connection: Connection): Connection {
  let url: URL
  try { url = new URL(connection.authorizationUrl) } catch { throw new HttpError(502, "Meshy did not return a valid sign-in address. Try reconnecting.") }
  if (url.protocol !== "https:" || url.username || url.password || url.hash || [...url.searchParams.keys()].some((key) => /^(access_token|refresh_token|id_token|client_secret|token)$/i.test(key))) {
    throw new HttpError(502, "Meshy did not return a safe sign-in address. Try reconnecting.")
  }
  return { accountId: connection.accountId, authorizationUrl: url.href }
}

function publicError(error: unknown): HttpError {
  if (error instanceof HttpError) return error
  const value = error && typeof error === "object" ? error as { message?: unknown; status?: unknown; statusCode?: unknown; code?: unknown } : {}
  const message = typeof value.message === "string" ? value.message : ""
  if (value.status === 401 || value.statusCode === 401 || value.code === "invalid_grant" || value.code === "invalid_token" || /\b(unauthorized|invalid_grant|invalid_token|reauthoriz(?:ation|e|ing)?|(?:invalid|expired|revoked) (?:access|refresh|bearer) token|(?:needs?|requires?) (?:Meshy )?sign-in)\b/i.test(message)) return new HttpError(401, "Meshy sign-in expired or was revoked. Reconnect this account.")
  if (/account not found/i.test(message)) return new HttpError(404, "Account not found. Refresh the account list.")
  if (/unresolved operation/i.test(message)) return new HttpError(409, "Reconcile this account's unresolved submission in OpenCode before removing it.")
  if (/unfinished task|nonterminal|\bbusy\b|already (?:connecting|running)|in progress/i.test(message)) return new HttpError(409, "This account has work in progress. Wait for it to finish, then try again.")
  if (/label cannot be blank|invalid (?:label|order)|account name/i.test(message)) return new HttpError(400, "Enter an account name of 1–80 characters and a valid order.")
  if (value.status === 429 || value.statusCode === 429 || /rate limit|too many requests/i.test(message)) return new HttpError(502, "Meshy is limiting requests. Wait a moment, then refresh again.")
  if (/timeout|timed out|abort/i.test(message)) return new HttpError(502, "Meshy took too long to respond. Check your connection and try again.")
  return new HttpError(502, "The request could not be completed. Check your connection to Meshy and try again.")
}

async function sendFile(response: ServerResponse, filename: string, contentType: string): Promise<void> {
  for (const directory of [new URL("./public/", import.meta.url), new URL("../../../src/dashboard/public/", import.meta.url)]) {
    try {
      const content = await readFile(new URL(filename, directory))
      response.writeHead(200, securityHeaders(contentType))
      response.end(content)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") break
    }
  }
  sendHtml(response, 500, callbackPage("Dashboard assets are missing. Restore the dashboard public files, then restart Meshy Desk."))
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent || response.destroyed) return
  response.writeHead(status, securityHeaders("application/json; charset=utf-8"))
  response.end(JSON.stringify(value))
}

function sendHtml(response: ServerResponse, status: number, html: string): void {
  if (response.headersSent || response.destroyed) return
  response.writeHead(status, securityHeaders("text/html; charset=utf-8"))
  response.end(html)
}

function securityHeaders(contentType: string): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  }
}

function callbackPage(message: string): string {
  const safeMessage = message.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!)
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Meshy sign-in</title><body><main><h1>${safeMessage}</h1><p>You may close this tab and return to the local dashboard.</p></main></body></html>`
}

function tcpPort(server: Server): number {
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Dashboard did not bind to a TCP port")
  return address.port
}

function listen(server: Server, port: number): Promise<void> {
  server.requestTimeout = 15_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 1_000
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject)
      resolve()
    })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
}
