import assert from "node:assert/strict"
import { request, type IncomingHttpHeaders } from "node:http"
import test, { type TestContext } from "node:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runInNewContext } from "node:vm"
import { createHash } from "node:crypto"
import { AccountStore } from "../src/accounts/store.js"
import { startDashboard, type DashboardServices } from "../src/dashboard/http.js"
import { CALLBACK_PORT } from "../src/oauth/provider.js"
import { MeshyAccountMismatchError, MeshyDuplicateAccountError } from "../src/oauth/manager.js"

type Reply = { status: number; headers: IncomingHttpHeaders; text: string; peer: string | undefined }

async function http(url: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: options.method ?? "GET", headers: { ...(options.body !== undefined ? { "Content-Length": String(Buffer.byteLength(options.body)) } : {}), ...options.headers }, agent: false }, (response) => {
      const chunks: Buffer[] = []
      const peer = response.socket.remoteAddress
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, text: Buffer.concat(chunks).toString("utf8"), peer }))
      response.on("error", reject)
    })
    req.on("error", reject)
    req.end(options.body)
  })
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "meshy-dashboard-"))
  const accounts = new AccountStore(join(directory, "accounts.json"))
  let remoteError: Error | undefined
  let removalError: Error | undefined
  let callbackError: Error | undefined
  let remoteBalance = 120
  let insideLock = false
  let refreshCount = 0
  let downloadEnabled = true
  let captureDirectory = join(directory, "Browser Downloads")
  let downloadJobs: { taskId: string; accountId: string; status: "waiting" | "requesting" | "saved" | "blocked" | "review"; files: { path: string; bytes: number; sha256: string }[]; message?: string; method?: "official" | "viewer" | "browser" }[] = []
  let downloadRuns = 0
  let removed = false
  let connectionUrl = "https://www.meshy.ai/authorize?state=fake-state&code_challenge=fake-challenge"
  const callbacks: URL[] = []
  const services: DashboardServices = {
    accounts,
    oauth: {
      async beginConnect(label) {
        const account = await accounts.add(label)
        return { accountId: account.id, authorizationUrl: connectionUrl, access_token: "never-serve-this" }
      },
      async reconnect(id) {
        await accounts.update(id, { status: "connecting" })
        return { accountId: id, authorizationUrl: connectionUrl }
      },
      async finishConnect(callback) {
        callbacks.push(callback)
        if (callbackError) throw callbackError
        if (callback.searchParams.get("state") !== "fake-state" || !callback.searchParams.has("code")) throw new Error("Secret upstream detail: fake-only")
        return "fake-account"
      },
      async remove(id) {
        if (removalError) throw removalError
        await accounts.remove(id)
        removed = true
      },
      async withAccountLock(_id, operation) {
        insideLock = true
        try { return await operation() } finally { insideLock = false }
      },
    },
    downloads: {
      async snapshot() { return { enabled: downloadEnabled, since: "2026-12-06T00:00:00.000Z", directory, captureDirectory, jobs: downloadJobs } },
      async enqueue(taskId: string, method?: "browser") {
        const task = (await accounts.tasks()).find((item) => item.id === taskId)
        if (!task) throw new Error("Queue a known Meshy task from its originating account")
        if (!downloadJobs.some((job) => job.taskId === taskId)) downloadJobs.push({ taskId, accountId: task.accountId, status: "waiting", files: [], ...(method ? { method } : {}) })
      },
      async configure(enabled, folder) { if (enabled !== undefined) downloadEnabled = enabled; if (folder !== undefined) captureDirectory = folder },
      async runOnce() { downloadRuns++; throw new Error("background worker issue") },
    },
    remote: {
      forAccount() {
        assert.equal(insideLock, true, "balance lookup must use the OAuth account lock")
        return { async getBalance() { if (remoteError) throw remoteError; return remoteBalance } }
      },
    },
    async refreshTasks() { refreshCount++ },
  }
  const dashboard = await startDashboard(services, { callbackPort: 0 })
  t.after(async () => {
    await dashboard.close()
    await rm(directory, { recursive: true, force: true })
  })
  const send = (path: string, method: string, value: unknown = {}) => http(`${dashboard.url}${path}`, {
    method, headers: { Origin: dashboard.url, "Content-Type": "application/json" }, body: JSON.stringify(value),
  })
  return {
    ...dashboard, accounts, callbacks, send,
    failRemote(error: Error | undefined) { remoteError = error },
    failRemoval(error: Error | undefined) { removalError = error },
    failCallback(error: Error | undefined) { callbackError = error },
    balance(value: number) { remoteBalance = value },
    authorizationUrl(value: string) { connectionUrl = value },
    refreshCount: () => refreshCount,
    downloadJobs: () => downloadJobs,
    downloadRuns: () => downloadRuns,
    downloadsEnabled: () => downloadEnabled,
    setDownloadJobs(value: typeof downloadJobs) { downloadJobs = value },
    removed: () => removed,
  }
}

test("dashboard rejects foreign and null Origin on sensitive reads and mutations", async (t) => {
  const app = await fixture(t)
  for (const path of ["/api/accounts", "/api/tasks", "/api/tasks?refresh=1", "/api/downloads", "/api/files/task/0"]) {
    for (const origin of ["https://foreign.example", "null", `${app.url}/`, "http://localhost:43173"]) {
      const response = await http(`${app.url}${path}`, { headers: { Origin: origin } })
      assert.equal(response.status, 403)
    }
    assert.equal((await http(`${app.url}${path}`, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403)
  }
  assert.equal(app.refreshCount(), 0)
  assert.equal((await http(`${app.url}/api/accounts`, { headers: { Origin: app.url, "Sec-Fetch-Site": "same-origin" } })).status, 200)
  assert.equal((await http(`${app.url}/api/connect`, { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"label":"test"}' })).status, 403)
  assert.equal((await http(`${app.url}/api/connect`, { method: "POST", headers: { Origin: "https://foreign.example", "Content-Type": "application/json" }, body: '{"label":"test"}' })).status, 403)
  assert.deepEqual(await app.accounts.list(), [])
})

test("automatic download routes queue known tasks, persist settings and expose local files only", async (t) => {
  const app = await fixture(t)
  const account = await app.accounts.add("Original account")
  await app.accounts.saveTask({ id: "task-download-1", accountId: account.id, requestId: "request", promptHash: "hash", status: "SUCCEEDED", createdAt: "2026-12-06T01:00:00.000Z" })
  const get = (path: string) => http(`${app.url}${path}`, { headers: { Origin: app.url } })

  const initial = await get("/api/downloads")
  assert.equal(initial.status, 200)
  assert.equal(JSON.parse(initial.text).enabled, true)
  assert.equal((await app.send("/api/tasks/task-missing/download", "POST")).status, 404)

  const queued = await app.send("/api/tasks/task-download-1/download", "POST")
  assert.equal(queued.status, 202)
  assert.equal(JSON.parse(queued.text).job.status, "waiting")
  assert.equal(JSON.parse(queued.text).captureUrl, undefined)
  assert.equal(JSON.parse(queued.text).job.method, undefined)
  assert.equal(app.downloadRuns(), 1)
  assert.deepEqual(app.downloadJobs().map((job) => [job.taskId, job.accountId]), [["task-download-1", account.id]])

  const paused = await app.send("/api/downloads", "PATCH", { enabled: false })
  assert.equal(paused.status, 200)
  assert.equal(JSON.parse(paused.text).enabled, false)
  assert.equal(app.downloadsEnabled(), false)
  assert.equal((await app.send("/api/downloads", "PATCH", { enabled: "false" })).status, 400)
  const inbox = join(JSON.parse(initial.text).directory, "Redirected Downloads 中文")
  const configured = await app.send("/api/downloads", "PATCH", { captureDirectory: inbox })
  assert.equal(configured.status, 200)
  assert.equal(JSON.parse(configured.text).captureDirectory, inbox)
  assert.equal(JSON.parse(configured.text).enabled, false)
  assert.equal(JSON.parse((await get("/api/downloads")).text).captureDirectory, inbox)
  for (const value of [{}, { captureDirectory: null }, { captureDirectory: 123 }, { captureDirectory: "" }, { captureDirectory: "bad\npath" }]) assert.equal((await app.send("/api/downloads", "PATCH", value)).status, 400)

  const root = join(JSON.parse((await get("/api/downloads")).text).directory, account.id, "task-download-1")
  await mkdir(root, { recursive: true })
  const asset = join(root, "image-1.png")
  const content = "recorded-image"
  await writeFile(asset, content)
  const sha256 = createHash("sha256").update(content).digest("hex")
  app.setDownloadJobs([{ taskId: "task-download-1", accountId: account.id, status: "saved", files: [{ path: asset, bytes: Buffer.byteLength(content), sha256 }] }])

  const taskList = await get("/api/tasks")
  const task = JSON.parse(taskList.text).tasks[0]
  assert.equal(task.download.status, "saved")
  assert.equal(task.download.files[0].href, "/api/files/task-download-1/0")
  assert.doesNotMatch(taskList.text, /signature=|access_token/)
  const file = await get(task.download.files[0].href)
  assert.equal(file.status, 200)
  assert.equal(file.text, "recorded-image")
  assert.equal(file.headers["content-type"], "image/png")
  assert.equal(file.headers["content-disposition"], 'inline; filename="image-1.png"')
  assert.equal((await app.send("/api/files/task-download-1/1", "GET")).status, 404)
  app.setDownloadJobs([{ taskId: "task-download-1", accountId: account.id, status: "saved", files: [{ path: join(root, "..", "outside.png"), bytes: Buffer.byteLength(content), sha256 }] }])
  assert.equal((await app.send("/api/files/task-download-1/0", "GET")).status, 404)
  app.setDownloadJobs([{ taskId: "task-download-1", accountId: account.id, status: "saved", files: [{ path: asset, bytes: Buffer.byteLength(content), sha256: "a".repeat(64) }] }])
  assert.equal((await get("/api/files/task-download-1/0")).status, 404)
})

test("saved images open from chat links while models download and cross-site reads stay blocked", async t => {
  const app = await fixture(t)
  const account = await app.accounts.add("Original")
  const state = JSON.parse((await http(`${app.url}/api/downloads`)).text)
  const root = join(state.directory, account.id, "chat-asset")
  await mkdir(root, { recursive: true })
  const content = "recorded-asset"
  const sha256 = createHash("sha256").update(content).digest("hex")
  for (const extension of ["png", "jpg", "webp", "glb"]) {
    const path = join(root, `asset.${extension}`)
    await writeFile(path, content)
    app.setDownloadJobs([{ taskId: "chat-asset", accountId: account.id, status: "saved", files: [{ path, bytes: Buffer.byteLength(content), sha256 }] }])
    const url = `${app.url}/api/files/chat-asset/0`
    const navigation = await http(url, { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-User": "?1" } })
    assert.equal(navigation.status, 200, extension)
    assert.equal(navigation.text, content)
    assert.equal(navigation.headers["content-disposition"], `${extension === "glb" ? "attachment" : "inline"}; filename="asset.${extension}"`)
    assert.equal((await http(url, { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" } })).status, 403)
    assert.equal((await http(url, { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" } })).status, 403)
    assert.equal((await http(url, { headers: { Origin: "https://foreign.example", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-User": "?1" } })).status, 403)
  }
  assert.equal((await http(`${app.url}/api/accounts`, { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document", "Sec-Fetch-User": "?1" } })).status, 403)
})

test("saved-file delivery accepts equivalent Windows path spelling while enforcing the canonical task directory", async t => {
  if (process.platform !== "win32") return
  const app = await fixture(t), account = await app.accounts.add("Fixture")
  const state = JSON.parse((await http(`${app.url}/api/downloads`)).text)
  const folder = join(state.directory, account.id, "case-task"), content = "canonical-path-fixture"
  await mkdir(folder, { recursive: true })
  const path = join(folder, "CaseAsset.png")
  await writeFile(path, content)
  app.setDownloadJobs([{ taskId: "case-task", accountId: account.id, status: "saved", files: [{ path: path.toLowerCase(), bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") }] }])
  const reply = await http(`${app.url}/api/files/case-task/0`)
  assert.equal(reply.status, 200)
  assert.equal(reply.text, content)
})

test("browser capture queue returns a task-bound normal-browser link without weakening same-origin controls", async t => {
  const app = await fixture(t)
  const owner = await app.accounts.add("Owner")
  const base = { accountId: owner.id, status: "SUCCEEDED", requestId: "r", promptHash: "", createdAt: new Date().toISOString() }
  for (const [id, metadata, kind, sidebar] of [
    ["owned-rig", { tool: "rig_model" }, "rigging", "animate"],
    ["owned-rig-type", { taskType: "rigging" }, "rigging", "animate"],
    ["owned-animation", { tool: "animate_model" }, "animation", "animate"],
    ["owned-animation-type", { taskType: "animation" }, "animation", "animate"],
    ["owned-model", { taskType: "model" }, "model", "model"],
    ["owned-image-model", { tool: "image_to_3d" }, "model", "model"],
    ["owned-preview", { stage: "preview" }, "model", "model"],
  ] as const) {
    await app.accounts.saveTask({ ...base, id, ...metadata })
    const queued = await app.send(`/api/tasks/${id}/download`, "POST", { method: "browser" })
    assert.equal(queued.status, 202, id)
    const result = JSON.parse(queued.text)
    assert.equal(result.captureUrl, `https://www.meshy.ai/workspace?sidebar=${sidebar}&select_task=${id}&meshy_desk_capture=${kind}`)
    assert.equal(result.job.method, "browser")
    assert.equal(result.job.accountId, owner.id)
  }
  const jobs = JSON.parse((await app.send("/api/downloads", "GET")).text).jobs
  assert.ok(jobs.every((job: { method: string }) => job.method === "browser"))
  const foreign = await http(`${app.url}/api/tasks/owned-rig/download`, { method: "POST", headers: { Origin: "https://www.meshy.ai", "Content-Type": "application/json" }, body: '{"method":"browser"}' })
  assert.equal(foreign.status, 403)
  for (const method of ["other", "official", "viewer", "", null, true, {}]) assert.equal((await app.send("/api/tasks/owned-rig/download", "POST", { method })).status, 400)
  assert.equal((await app.send("/api/tasks/owned-rig/download", "POST", { method: "browser", url: "https://foreign.example" })).status, 400)
  assert.equal((await app.send("/api/tasks/unknown-task/download", "POST", { method: "browser" })).status, 404)
})

test("browser capture rejects non-model or unfinished tasks and preserves protected download jobs", async t => {
  const app = await fixture(t)
  const owner = await app.accounts.add("Owner")
  const base = { accountId: owner.id, status: "SUCCEEDED", requestId: "r", promptHash: "", createdAt: new Date().toISOString() }
  for (const [id, metadata] of [
    ["image", { taskType: "image" }],
    ["image-tool", { tool: "text_to_image" }],
    ["creative", { creative: { taskId: "image" }, taskType: "model" }],
    ["rig-check", { taskType: "rig-check" }],
    ["rig-check-tool", { tool: "check_rigging" }],
    ["motion", { taskType: "motion" }],
    ["motion-tool", { tool: "text_to_motion" }],
    ["unfinished", { taskType: "model", status: "IN_PROGRESS" }],
    ["failed", { taskType: "model", status: "FAILED" }],
    ["untyped", {}],
  ] as const) {
    await app.accounts.saveTask({ ...base, id, ...metadata })
    assert.equal((await app.send(`/api/tasks/${id}/download`, "POST", { method: "browser" })).status, 400, id)
  }
  assert.equal(app.downloadRuns(), 0)
  assert.deepEqual(app.downloadJobs(), [])
  await app.accounts.saveTask({ ...base, id: "protected-model", taskType: "model" })
  for (const status of ["review", "requesting", "saved", "blocked"] as const) {
    const files = status === "blocked" ? [{ path: "existing.glb", bytes: 1, sha256: "a".repeat(64) }] : []
    const jobs = [{ taskId: "protected-model", accountId: owner.id, status, files, method: "official" as const }]
    app.setDownloadJobs(structuredClone(jobs))
    assert.equal((await app.send("/api/tasks/protected-model/download", "POST", { method: "browser" })).status, 409, status)
    assert.deepEqual(app.downloadJobs(), jobs)
  }
  assert.equal(app.downloadRuns(), 0)
})

test("loopback Host and separate callback listener are enforced; close is reliable", async (t) => {
  const app = await fixture(t)
  assert.notEqual(new URL(app.url).port, new URL(app.callbackUrl).port)
  const response = await http(`${app.url}/api/accounts`)
  assert.equal(response.peer, "127.0.0.1")
  assert.equal((await http(app.callbackUrl)).peer, "127.0.0.1")
  for (const host of ["foreign.example", `localhost:${new URL(app.url).port}`, "127.0.0.1:1", `[::1]:${new URL(app.url).port}`]) {
    assert.equal((await http(`${app.url}/api/accounts`, { headers: { Host: host } })).status, 403)
    assert.equal((await http(app.callbackUrl, { headers: { Host: host } })).status, 403)
  }
  assert.equal((await http(`${app.url}/oauth/callback?state=fake-state&code=fake-code`)).status, 404)
  assert.equal((await http(new URL("/api/accounts", app.callbackUrl).href)).status, 404)
  await app.close()
  await app.close()
  await assert.rejects(http(app.url), /ECONNREFUSED/)
  await assert.rejects(http(app.callbackUrl), /ECONNREFUSED/)
})

test("callback verifies through its test listener without live OAuth; production constant stays fixed", async (t) => {
  assert.equal(CALLBACK_PORT, 43173)
  const app = await fixture(t)
  const invalid = await http(`${app.callbackUrl}?state=wrong&code=fake-code`)
  assert.equal(invalid.status, 400)
  assert.doesNotMatch(invalid.text, /fake-only|fake-code|wrong/)
  const valid = await http(`${app.callbackUrl}?state=fake-state&code=fake-code`)
  assert.equal(valid.status, 200)
  assert.match(valid.text, /account connected/)
  assert.equal(app.callbacks.length, 2)
  app.failCallback(new MeshyAccountMismatchError())
  const mismatch = await http(`${app.callbackUrl}?state=fake-state&code=fake-code`)
  assert.equal(mismatch.status, 400)
  assert.match(mismatch.text, /different account.*original account/)
  assert.doesNotMatch(mismatch.text, /fake-code|fake-state/)
  app.failCallback(new MeshyDuplicateAccountError("existing-private-id"))
  const duplicate = await http(`${app.callbackUrl}?state=fake-state&code=fake-code`)
  assert.equal(duplicate.status, 400)
  assert.match(duplicate.text, /already connected.*existing entry/)
  assert.doesNotMatch(duplicate.text, /existing-private-id|fake-code|fake-state/)
})

test("mutations require bounded JSON objects and validated labels/order", async (t) => {
  const app = await fixture(t)
  const account = await app.accounts.add("Studio")
  for (const body of ["", "{", "null", "[]", '"label"', JSON.stringify({ label: "x".repeat(16_385) })]) {
    const response = await http(`${app.url}/api/connect`, { method: "POST", headers: { Origin: app.url, "Content-Type": "application/json" }, body })
    assert.equal(response.status, 400, body.slice(0, 30))
  }
  for (const method of ["POST", "PATCH", "DELETE"]) {
    const response = await http(`${app.url}/api/accounts/${account.id}${method === "POST" ? "/disable" : ""}`, { method, headers: { Origin: app.url, "Content-Type": "text/plain" }, body: "{}" })
    assert.equal(response.status, 415)
  }
  for (const value of [{}, { label: " " }, { label: 1 }, { label: "x".repeat(81) }, { label: "name\ncontrol" }, { label: "Okay", enabled: true }]) {
    assert.equal((await app.send("/api/connect", "POST", value)).status, 400)
  }
  for (const value of [{}, { label: 1 }, { order: -1 }, { order: 1 }, { order: 0.5 }, { order: "0" }, { enabled: false }]) {
    assert.equal((await app.send(`/api/accounts/${account.id}`, "PATCH", value)).status, 400)
  }
  assert.equal((await app.send(`/api/accounts/${account.id}/refresh`, "POST", { unexpected: true })).status, 400)
  assert.equal((await app.send("/api/accounts/missing/refresh", "POST")).status, 404)
  assert.equal((await http(`${app.url}/api/accounts/${account.id}`)).status, 405)
})

test("account controls preserve identity, reorder, pause, rename, refresh and remove", async (t) => {
  const app = await fixture(t)
  const connection = await app.send("/api/connect", "POST", { label: " Studio " })
  assert.equal(connection.status, 201)
  const { accountId } = JSON.parse(connection.text) as { accountId: string }
  assert.doesNotMatch(connection.text, /access_token|never-serve/)
  const second = await app.accounts.add("Second")
  assert.equal((await app.send(`/api/accounts/${second.id}`, "PATCH", { order: 0 })).status, 200)
  assert.deepEqual((await app.accounts.list()).map((account) => account.id), [second.id, accountId])
  assert.equal((await app.send(`/api/accounts/${accountId}`, "PATCH", { label: "<img src=x onerror=alert(1)>" })).status, 200)
  assert.equal((await app.send(`/api/accounts/${accountId}/disable`, "POST")).status, 200)
  assert.equal((await app.accounts.list()).find((account) => account.id === accountId)?.enabled, false)
  assert.equal((await app.send(`/api/accounts/${accountId}/reconnect`, "POST")).status, 200)
  assert.equal((await app.accounts.list()).length, 2)
  assert.equal((await app.accounts.list()).find((account) => account.id === accountId)?.status, "connecting")
  assert.equal((await app.send(`/api/accounts/${accountId}/refresh`, "POST")).status, 200)
  const refreshed = (await app.accounts.list()).find((account) => account.id === accountId)!
  assert.equal(refreshed.balance, 120)
  assert.equal(refreshed.status, "connected")
  assert.ok(refreshed.balanceUpdatedAt && Number.isFinite(Date.parse(refreshed.balanceUpdatedAt)))
  assert.equal((await app.send(`/api/accounts/${accountId}/enable`, "POST")).status, 200)
  assert.equal((await app.send(`/api/accounts/${accountId}`, "DELETE")).status, 200)
  assert.equal(app.removed(), true)
  assert.deepEqual((await app.accounts.list()).map((account) => account.id), [second.id])
})

test("network failures preserve connection; authentication failures require reconnect", async (t) => {
  const app = await fixture(t)
  const account = await app.accounts.add("Studio")
  await app.accounts.update(account.id, { status: "connected", balance: 33, balanceUpdatedAt: "2026-12-05T00:00:00Z" })
  for (const error of [new Error("fetch failed: secret-token-not-public"), new Error("Meshy returned invalid JSON: unexpected token secret-token-not-public"), new Error("Meshy timeout: secret-token-not-public"), Object.assign(new Error("rate limit"), { status: 429 })]) {
    app.failRemote(error)
    const response = await app.send(`/api/accounts/${account.id}/refresh`, "POST")
    assert.equal(response.status, 502)
    assert.doesNotMatch(response.text, /secret-token-not-public/)
    assert.equal((await app.accounts.list())[0]?.status, "connected")
    assert.equal((await app.accounts.list())[0]?.balance, 33)
  }
  app.failRemote(Object.assign(new Error("private auth detail"), { status: 401 }))
  const unauthorized = await app.send(`/api/accounts/${account.id}/refresh`, "POST")
  assert.equal(unauthorized.status, 401)
  assert.match(unauthorized.text, /Reconnect this account/)
  assert.doesNotMatch(unauthorized.text, /private auth detail/)
  assert.equal((await app.accounts.list())[0]?.status, "reauth_required")
  assert.equal((await app.accounts.list())[0]?.balance, undefined)
  app.failRemote(undefined)
  app.balance(-1)
  assert.equal((await app.send(`/api/accounts/${account.id}/refresh`, "POST")).status, 502)
})

test("tasks expose ownership metadata only, refresh read-only status, and block unsafe removal", async (t) => {
  const app = await fixture(t)
  const account = await app.accounts.add("Original workspace")
  await app.accounts.saveTask(Object.assign({
    id: "task-123", accountId: account.id, requestId: "request-private", promptHash: "hash-private", status: "IN_PROGRESS", createdAt: "2026-12-05T01:00:00Z", stage: "preview" as const,
  }, { modelUrl: "https://files.example/model?signature=private", prompt: "private prompt", tokens: "never-browser" }))
  const response = await http(`${app.url}/api/tasks`)
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.text), { tasks: [{ id: "task-123", accountId: account.id, accountLabel: "Original workspace", status: "IN_PROGRESS", createdAt: "2026-12-05T01:00:00Z", stage: "preview" }] })
  assert.doesNotMatch(response.text, /signature|prompt|private|tokens|modelUrl/)
  assert.equal((await http(`${app.url}/api/tasks?refresh=1`)).status, 200)
  assert.equal((await app.send("/api/tasks/refresh", "POST")).status, 200)
  assert.equal(app.refreshCount(), 2)
  const blocked = await app.send(`/api/accounts/${account.id}`, "DELETE")
  assert.equal(blocked.status, 409)
  assert.match(blocked.text, /work in progress/)
  assert.equal((await app.accounts.list()).length, 1)
})

test("unsafe sign-in URLs and credential fields are never served", async (t) => {
  const app = await fixture(t)
  for (const url of ["javascript:alert(1)", "http://www.meshy.ai/authorize", "https://user:password@www.meshy.ai/authorize", "https://www.meshy.ai/authorize?access_token=fake-secret", "https://www.meshy.ai/authorize#access_token=fake-secret"]) {
    app.authorizationUrl(url)
    const response = await app.send("/api/connect", "POST", { label: "Studio" })
    assert.equal(response.status, 502)
    assert.doesNotMatch(response.text, /fake-secret|password|javascript/)
  }
})

test("removing an account with an unresolved submission explains reconciliation", async (t) => {
  const app = await fixture(t)
  const account = await app.accounts.add("2")
  app.failRemoval(new Error("Account has an unresolved operation"))
  const response = await app.send(`/api/accounts/${account.id}`, "DELETE")
  assert.equal(response.status, 409)
  assert.match(response.text, /reconcile.*unresolved/i)
  assert.equal((await app.accounts.list()).length, 1)
  assert.equal(app.removed(), false)
})

test("assets load independently of cwd with local-only CSP and hardened browser sources", async (t) => {
  const app = await fixture(t)
  // The test runner is launched from an unrelated directory in the dedicated verification command.
  for (const [path, type] of [["/", "text/html"], ["/styles.css", "text/css"], ["/app.js", "text/javascript"]]) {
    const response = await http(`${app.url}${path}`)
    assert.equal(response.status, 200)
    assert.match(response.headers["content-type"]!, new RegExp(type!))
    assert.equal(response.headers["cache-control"], "no-store")
    assert.equal(response.headers["cross-origin-resource-policy"], "same-origin")
    assert.match(String(response.headers["content-security-policy"]), /frame-ancestors 'none'/)
    assert.doesNotMatch(String(response.headers["content-security-policy"]), /unsafe-inline|https?:/)
    assert.doesNotMatch(response.text, /fonts\.googleapis|@import|innerHTML|insertAdjacentHTML/)
  }
  const script = await readFile(new URL("../../src/dashboard/public/app.js", import.meta.url), "utf8")
  assert.ok(script.indexOf('window.open("about:blank"') < script.indexOf('await api(path, { method: "POST"'), "popup must be opened synchronously before the sign-in request")
  assert.match(script, /sign-in-link/)
  assert.match(script, /\.textContent\s*=/)
})

test("ordinary and email sign-ins open before the async request and a blocked popup leaves a safe clickable link", async () => {
  const script = await readFile(new URL("../../src/dashboard/public/app.js", import.meta.url), "utf8")
  for (const blocked of [false, true]) for (const alias of [false, true]) {
    const events: string[] = []
    const listeners = new Map<string, (event: { preventDefault(): void }) => void>()
    type Element = ReturnType<typeof element>
    function element(id = "") {
      return {
        id, textContent: "", value: "Studio", hidden: true, disabled: false, href: "",
        dataset: {} as Record<string, string>, children: [] as unknown[],
        className: "", classList: { toggle() {}, add() {}, remove() {} },
        addEventListener(type: string, callback: (event: { preventDefault(): void }) => void) { listeners.set(`${id}:${type}`, callback) },
        setAttribute() {}, removeAttribute() {}, focus() {}, contains() { return false },
        append(...children: unknown[]) { this.children.push(...children) },
        replaceChildren(...children: unknown[]) { this.children = children },
        querySelector() { return { textContent: "" } }, querySelectorAll() { return [] },
      }
    }
    const elements = new Map<string, Element>()
    const get = (selector: string) => {
      let value = elements.get(selector)
      if (!value) { value = element(selector); elements.set(selector, value) }
      return value
    }
    const popup = {
      opener: {}, closed: false, document: { title: "", body: { textContent: "" } },
      location: { replace(url: string) { events.push(`navigate:${url}`) } }, close() { this.closed = true },
    }
    const signInUrl = "https://www.meshy.ai/authorize?state=fake-state&code_challenge=fake-challenge"
    let completeSignIn!: (value: { ok: boolean; json(): Promise<unknown> }) => void
    runInNewContext(script, {
      document: { querySelector: get, querySelectorAll: () => [], createElement: () => element(), hidden: false, activeElement: element() },
      window: { open(url: string) { events.push(`open:${url}`); return blocked ? null : popup }, addEventListener() {} },
      fetch(path: string, options: { headers: Record<string, string>; body: string }) {
        if (path === "/api/connect") {
          events.push("request:connect")
          assert.equal(options.headers["Content-Type"], "application/json")
          assert.deepEqual(JSON.parse(options.body), { label: alias ? "artist+studio@example.com" : "Studio" })
          return new Promise((resolve) => { completeSignIn = resolve })
        }
        if (path === "/api/downloads") return Promise.resolve({ ok: true, json: async () => ({ enabled: true, directory: "C:/Downloads/Meshy Desk", jobs: [] }) })
        return Promise.resolve({ ok: true, json: async () => path === "/api/accounts" ? { accounts: [] } : { tasks: [] } })
      },
      URL, AbortSignal, setTimeout() {}, clearTimeout() {}, setInterval() {},
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (alias) for (const email of ["wrong suffix", "missing-at.example.com", "x".repeat(80) + "@example.com"]) {
      get("#alias-email").value = email
      listeners.get("#alias-connect-form:submit")!({ preventDefault() {} })
      assert.deepEqual(events, [], "invalid alias must not open a window or start an OAuth flow")
    }
    get("#alias-email").value = "artist+studio@example.com"
    listeners.get(alias ? "#alias-connect-form:submit" : "#connect-form:submit")!({ preventDefault() {} })
    assert.deepEqual(events, ["open:about:blank", "request:connect"])
    if (!blocked) assert.equal(popup.opener, null)
    completeSignIn({ ok: true, json: async () => ({ accountId: "fake-account", authorizationUrl: signInUrl }) })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(get("#sign-in-panel").hidden, false)
    assert.equal(get("#sign-in-link").href, signInUrl)
    assert.match(get("#sign-in-message").textContent, blocked ? /blocked/ : /Complete sign-in/)
    if (alias) assert.match(get("#sign-in-message").textContent, /artist\+studio@example\.com/)
    if (!blocked) assert.equal(events.at(-1), `navigate:${signInUrl}`)
  }
})

test("capture opens before queueing, filters task buttons and validates the popup fallback link", async () => {
  const script = await readFile(new URL("../../src/dashboard/public/app.js", import.meta.url), "utf8")
  const captureUrl = "https://www.meshy.ai/workspace?sidebar=animate&select_task=owned-rig&meshy_desk_capture=rigging"
  for (const [blocked, returnedUrl] of [
    [false, captureUrl], [true, captureUrl],
    [false, captureUrl.replace("www.meshy.ai", "foreign.example")],
    [true, captureUrl.replace("owned-rig", "another-task")],
  ] as const) {
    const events: string[] = []
    const listeners = new Map<string, () => void>()
    function element(id = "") {
      return {
        id, textContent: "", value: "", hidden: true, disabled: false, href: "", focused: false,
        dataset: {} as Record<string, string>, children: [] as unknown[],
        className: "", classList: { toggle() {}, add() {}, remove() {} },
        addEventListener(type: string, callback: () => void) { listeners.set(`${id || this.dataset.focus}:${type}`, callback) },
        setAttribute() {}, removeAttribute(name: string) { if (name === "href") this.href = "" },
        focus() { this.focused = true }, contains() { return false },
        append(...children: unknown[]) { this.children.push(...children) },
        replaceChildren(...children: unknown[]) { this.children = children },
        querySelector() { return { textContent: "" } }, querySelectorAll() { return [] },
      }
    }
    type Element = ReturnType<typeof element>
    const elements = new Map<string, Element>()
    const get = (selector: string) => {
      let value = elements.get(selector)
      if (!value) { value = element(selector); elements.set(selector, value) }
      return value
    }
    const popup = {
      opener: {}, closed: false, document: { title: "", body: { textContent: "" } },
      location: { replace(url: string) { events.push(`navigate:${url}`) } }, close() { this.closed = true },
    }
    const base = { accountId: "owner", accountLabel: "Original Studio", status: "SUCCEEDED", createdAt: "2026-12-06T01:00:00.000Z" }
    const tasks = [
      { ...base, id: "owned-rig", tool: "rig_model", download: { status: "blocked", files: [] } },
      { ...base, id: "image", taskType: "image" },
      { ...base, id: "motion", tool: "text_to_motion" },
      { ...base, id: "rig-check", taskType: "rig-check" },
      { ...base, id: "unfinished", taskType: "model", status: "IN_PROGRESS" },
      ...["saved", "review", "requesting"].map((status) => ({ ...base, id: status, taskType: "model", download: { status, files: [] } })),
      { ...base, id: "has-files", taskType: "model", download: { status: "blocked", files: [{ path: "model.glb", href: "/api/files/has-files/0", sha256: "a".repeat(64) }] } },
    ]
    let completeCapture!: (value: { ok: boolean; json(): Promise<unknown> }) => void
    runInNewContext(script, {
      document: { querySelector: get, querySelectorAll: () => [], createElement: () => element(), hidden: false, activeElement: element() },
      window: { open(url: string) { events.push(`open:${url}`); return blocked ? null : popup }, addEventListener() {} },
      fetch(path: string, options: { method: string; headers: Record<string, string>; body: string }) {
        if (path === "/api/tasks/owned-rig/download") {
          events.push("request:capture")
          assert.equal(options.method, "POST")
          assert.equal(options.headers["Content-Type"], "application/json")
          assert.deepEqual(JSON.parse(options.body), { method: "browser" })
          return new Promise((resolve) => { completeCapture = resolve })
        }
        return Promise.resolve({ ok: true, json: async () => path === "/api/accounts" ? { accounts: [] } : path === "/api/downloads" ? { enabled: true, directory: "C:/Downloads/MeshyDesk", jobs: [] } : { tasks } })
      },
      URL, AbortSignal, setTimeout() {}, clearTimeout() {}, setInterval() {},
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    const captureButtons = (get("#task-list").children as Element[]).flatMap((card) => card.children as Element[]).filter((control) => control.textContent === "Capture in Meshy")
    assert.equal(captureButtons.length, 1)
    listeners.get("Capture task owned-rig in Meshy:click")!()
    assert.deepEqual(events, ["open:about:blank", "request:capture"])
    if (!blocked) assert.equal(popup.opener, null)
    completeCapture({ ok: true, json: async () => ({ captureUrl: returnedUrl }) })
    await new Promise<void>((resolve) => setImmediate(resolve))
    if (returnedUrl !== captureUrl) {
      assert.equal(get("#capture-panel").hidden, true)
      assert.equal(get("#capture-link").href, "")
      assert.equal(events.some((event) => event.startsWith("navigate:")), false)
      if (!blocked) assert.equal(popup.closed, true)
      assert.match(get("#toast").textContent, /unsafe capture address/)
      continue
    }
    assert.equal(get("#capture-panel").hidden, false)
    assert.equal(get("#capture-link").href, captureUrl)
    assert.match(get("#capture-message").textContent, /Original Studio.*Downloads/)
    if (blocked) {
      assert.match(get("#capture-message").textContent, /blocked/)
      assert.equal(get("#capture-link").focused, true)
    } else assert.equal(events.at(-1), `navigate:${captureUrl}`)
  }
})
