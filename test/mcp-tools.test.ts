import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { AccountStore } from "../src/accounts/store.js"
import { GenerationPlanner } from "../src/generation/planner.js"
import { createMcpServer } from "../src/mcp/tools.js"
import type { MeshyRemote } from "../src/meshy/remote.js"
import type { OAuthManager } from "../src/oauth/manager.js"

test("host refusal never creates a task; host approval creates only the quoted task", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-mcp-"))
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const account = await accounts.add("Primary")
  await accounts.update(account.id, { status: "connected" })

  let creates = 0
  const remote = {
    forAccount: () => ({
      getBalance: async () => 30,
      previewTextTo3D: async (_prompt: string, requestId: string) => {
        creates++
        return { id: `task-${requestId.slice(0, 8)}`, status: "PENDING" }
      },
      getTask: async () => ({ id: "task", status: "PENDING" }),
      refineTextTo3D: async () => ({ id: "refined", status: "PENDING" }),
      downloadModel: async () => ({ url: "https://assets.meshy.ai/model.glb" }),
    }),
  } as unknown as MeshyRemote
  const oauth = {
    withAccountLock: async <T>(_accountId: string, operation: () => Promise<T>) => operation(),
  } as unknown as OAuthManager
  const planner = new GenerationPlanner(accounts, oauth, remote)
  const server = createMcpServer({
    accounts, oauth, remote, planner, dashboardUrl: "http://127.0.0.1:43180", signingKey: Buffer.alloc(32, 7),
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  let lastSignedState = ""
  const originalSend = serverTransport.send.bind(serverTransport)
  serverTransport.send = async (message, options) => {
    if ("result" in message && message.result && typeof message.result === "object") {
      const result = message.result as Record<string, unknown>
      if (result.resultType === "input_required" && typeof result.requestState === "string") lastSignedState = result.requestState
    }
    await originalSend(message, options)
  }
  const serving = serveStdio(() => server, { transport: serverTransport })
  const client = new Client({ name: "confirmation-test", version: "1.0.0" }, {
    capabilities: { elicitation: { form: {} } },
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  })
  let approve = false
  let confirmationMessage = ""
  client.setRequestHandler("elicitation/create", async (request) => {
    confirmationMessage = request.params.message
    return approve
      ? { action: "accept", content: { approve: true } }
      : { action: "decline" }
  })

  try {
    await client.connect(clientTransport)
    const prompt = "a small bronze owl"
    const declined = await client.callTool({ name: "mesh_generate_text_to_3d", arguments: { prompt } })
    assert.equal(creates, 0)
    assert.match(confirmationMessage, /Primary/)
    assert.match(confirmationMessage, /15 credits/)
    assert.match(JSON.stringify(declined), /declined/i)
    assert.ok(lastSignedState.startsWith("v1."))
    const rejectedSwap = await client.request({ method: "tools/call", params: {
      name: "mesh_generate_text_to_3d", arguments: { prompt: "a completely different model" },
      requestState: lastSignedState, inputResponses: { approval: { action: "accept", content: { approve: true } } },
    } })
    assert.equal(rejectedSwap.isError, true)
    assert.equal(creates, 0)
    await assert.rejects(client.request({ method: "tools/call", params: {
      name: "mesh_generate_text_to_3d", arguments: { prompt }, requestState: `${lastSignedState}tampered`,
      inputResponses: { approval: { action: "accept", content: { approve: true } } },
    } }), /Invalid or expired requestState/i)
    await client.callTool({ name: "mesh_generate_text_to_3d", arguments: { prompt, approve: true } })
    assert.equal(creates, 0, "a model-authored approve argument must still require host approval")

    approve = true
    const accepted = await client.callTool({ name: "mesh_generate_text_to_3d", arguments: { prompt } })
    assert.equal(creates, 1)
    assert.match(JSON.stringify(accepted), /task-/)
  } finally {
    await Promise.allSettled([client.close(), serving.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

test("a balance race asks the host to approve the replacement account before submitting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-requote-"))
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const first = await accounts.add("First")
  const backup = await accounts.add("Backup")
  await accounts.update(first.id, { status: "connected" })
  await accounts.update(backup.id, { status: "connected" })
  const balances = new Map([[first.id, 100], [backup.id, 100]])
  const creates: string[] = []
  const remote = { forAccount: (id: string) => ({
    getBalance: async () => balances.get(id)!,
    previewTextTo3D: async () => { creates.push(id); return { id: "backup-task", status: "PENDING" } },
  }) } as unknown as MeshyRemote
  const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
  const server = createMcpServer({ accounts, oauth, remote, planner: new GenerationPlanner(accounts, oauth, remote), dashboardUrl: "http://127.0.0.1:12345", signingKey: Buffer.alloc(32, 8) })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  const client = new Client({ name: "requote-test", version: "1" }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } })
  const confirmations: string[] = []
  client.setRequestHandler("elicitation/create", async (request) => {
    assert.equal(creates.length, 0)
    confirmations.push(request.params.message)
    if (confirmations.length === 1) balances.set(first.id, 0)
    return { action: "accept", content: { approve: true } }
  })
  try {
    await client.connect(clientTransport)
    const result = await client.callTool({ name: "mesh_generate_text_to_3d", arguments: { prompt: "an owl" } })
    assert.notEqual(result.isError, true)
    assert.equal(confirmations.length, 2)
    assert.match(confirmations[0]!, /First/)
    assert.match(confirmations[1]!, /Backup/)
    assert.deepEqual(creates, [backup.id])
  } finally {
    await Promise.allSettled([client.close(), serving.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

test("status and balances are free; refinement and download require separate host approvals", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-mcp-stages-"))
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const account = await accounts.add("Original")
  await accounts.update(account.id, { status: "connected" })
  await accounts.saveTask({ id: "preview", accountId: account.id, requestId: "preview-request", promptHash: "preview-hash", status: "SUCCEEDED", stage: "preview", createdAt: new Date().toISOString() })
  const paid: string[] = []
  const remote = { forAccount: (id: string) => {
    assert.equal(id, account.id)
    return {
      getBalance: async () => 100,
      getTask: async (taskId: string) => ({ id: taskId, status: "SUCCEEDED" }),
      refineTextTo3D: async () => { paid.push("refine"); return { id: "refined", status: "PENDING" } },
      getBalanceInfo: async () => ({ balance: 100, prices: {} }),
      listTools: async () => [{ name: "download_model", inputSchema: { type: "object", properties: { task_id: { type: "string" }, format: { type: "string", enum: ["glb"] } }, required: ["task_id", "format"], additionalProperties: false } }],
      invoke: async (name: string, args: Record<string, unknown>) => { assert.equal(name, "download_model"); assert.deepEqual(args, { task_id: "refined", format: "glb" }); paid.push("download"); return { url: "https://assets.meshy.ai/refined.glb" } },
    }
  } } as unknown as MeshyRemote
  const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
  const server = createMcpServer({ accounts, oauth, remote, planner: new GenerationPlanner(accounts, oauth, remote), dashboardUrl: "http://127.0.0.1:12345", signingKey: Buffer.alloc(32, 9) })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  const client = new Client({ name: "stages-test", version: "1" }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } })
  let approve = false
  const confirmations: string[] = []
  client.setRequestHandler("elicitation/create", async (request) => {
    confirmations.push(request.params.message)
    if (approve && /GLB download link/.test(request.params.message)) context.mock.timers.tick(6 * 60_000)
    return approve ? { action: "accept", content: { approve: true } } : { action: "decline" }
  })
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args })
  try {
    await client.connect(clientTransport)
    assert.equal((await client.listTools()).tools.length, 13)
    assert.match(JSON.stringify(await call("mesh_dashboard_url")), /127\.0\.0\.1:12345/)
    assert.match(JSON.stringify(await call("mesh_balances")), /100/)
    assert.match(JSON.stringify(await call("mesh_task_status", { taskId: "preview" })), /SUCCEEDED/)
    await call("mesh_refine_text_to_3d", { taskId: "preview", texturePrompt: "copper" })
    assert.deepEqual(paid, [])
    approve = true
    const refined = await call("mesh_refine_text_to_3d", { taskId: "preview", texturePrompt: "copper" })
    assert.notEqual(refined.isError, true)
    assert.deepEqual(paid, ["refine"])
    assert.match(confirmations[1]!, /10 credits/)
    assert.match(confirmations[1]!, /Original/)
    approve = false
    await call("mesh_download_link", { taskId: "refined" })
    assert.deepEqual(paid, ["refine"])
    approve = true
    context.mock.timers.enable({ apis: ["Date"], now: Date.now() })
    const download = await call("mesh_download_link", { taskId: "refined" })
    assert.match(JSON.stringify(download), /https:\/\/assets\.meshy\.ai\/refined\.glb/)
    assert.deepEqual(paid, ["refine", "download"])
    const completed = (await accounts.tasks()).find((task) => task.id === "refined")!
    const reconciled = await call("mesh_reconcile_operation", { operationId: completed.requestId, prompt: "copper" })
    assert.notEqual(reconciled.isError, true)
    assert.deepEqual(paid, ["refine", "download"], "completed reconciliation cannot submit again")
    assert.equal(confirmations.length, 4)
  } finally {
    await Promise.allSettled([client.close(), serving.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

test("mesh_downloads reports status, queues only explicit tasks and configures background saving", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-mcp-downloads-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const account = await accounts.add("Original")
  await accounts.saveTask({ id: "owned-task", accountId: account.id, requestId: "request", promptHash: "hash", status: "SUCCEEDED", createdAt: "2026-12-06T01:00:00.000Z" })
  let enabled = true
  const queued: string[] = []
  let runs = 0
  let savedFiles: { path: string; bytes: number; sha256: string }[] = []
  const downloads = {
    async snapshot() { return { enabled, since: "2026-12-06T00:00:00.000Z", directory: join(directory, "Meshy Desk"), jobs: queued.map((taskId) => ({ taskId, accountId: account.id, status: savedFiles.length ? "saved" as const : "waiting" as const, files: savedFiles })) } },
    async enqueue(taskId: string) { queued.push(taskId) },
    async configure(value: boolean) { enabled = value },
    async runOnce() { runs++; throw new Error("background worker issue") },
  }
  const remote = { forAccount: () => ({ getBalance: async () => 0 }) } as unknown as MeshyRemote
  const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
  const server = createMcpServer({ accounts, oauth, remote, planner: new GenerationPlanner(accounts, oauth, remote), dashboardUrl: "http://127.0.0.1:12345", signingKey: Buffer.alloc(32, 11), downloads })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  const client = new Client({ name: "downloads-test", version: "1" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } })
  try {
    await client.connect(clientTransport)
    const downloadsTool = (await client.listTools()).tools.find((tool) => tool.name === "mesh_downloads")!
    assert.equal(downloadsTool.annotations?.readOnlyHint, false)
    assert.match(downloadsTool.description || "", /download allowance/)
    const status = await client.callTool({ name: "mesh_downloads", arguments: {} })
    assert.notEqual(status.isError, true, JSON.stringify(status))
    const statusText = status.content.find(item => item.type === "text")
    assert.ok(statusText?.type === "text")
    assert.equal(JSON.parse(statusText.text).enabled, true)
    assert.equal(runs, 1)

    const updated = await client.callTool({ name: "mesh_downloads", arguments: { taskId: "owned-task", enabled: false } })
    assert.notEqual(updated.isError, true, JSON.stringify(updated))
    assert.deepEqual(queued, ["owned-task"])
    assert.equal(enabled, false)
    assert.equal(runs, 2)
    savedFiles = ["image-1.png", "model.glb"].map(filename => ({ path: join(directory, "Meshy Desk", account.id, "owned-task", filename), bytes: 42, sha256: "a".repeat(64) }))
    const saved = await client.callTool({ name: "mesh_downloads", arguments: {} })
    const savedText = saved.content.find(item => item.type === "text")
    assert.ok(savedText?.type === "text")
    const files = JSON.parse(savedText.text).jobs[0].files
    assert.equal(files[0].url, "http://127.0.0.1:12345/api/files/owned-task/0")
    assert.equal(files[1].url, "http://127.0.0.1:12345/api/files/owned-task/1")
    assert.equal(files[0].path, savedFiles[0]!.path)
    assert.equal(files[0].sha256, savedFiles[0]!.sha256)
    const rejected = await client.callTool({ name: "mesh_downloads", arguments: { taskId: "missing-task" } })
    assert.equal(rejected.isError, true)
    assert.doesNotMatch(JSON.stringify(rejected), /https?:\/\//)
  } finally { await Promise.allSettled([client.close(), serving.close()]) }
})

test("a quote remains valid during the host's ten-minute approval window", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-approval-window-"))
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const account = await accounts.add("2")
  await accounts.update(account.id, { status: "connected" })
  let now = Date.now()
  let creates = 0
  const remote = { forAccount: () => ({
    getBalance: async () => 100,
    previewTextTo3D: async () => { creates++; return { id: "approved-after-six-minutes", status: "PENDING" } },
  }) } as unknown as MeshyRemote
  const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
  const planner = new GenerationPlanner(accounts, oauth, remote, () => now)
  const server = createMcpServer({ accounts, oauth, remote, planner, dashboardUrl: "http://127.0.0.1:12345", signingKey: Buffer.alloc(32, 10) })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  const client = new Client({ name: "approval-window-test", version: "1" }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } })
  client.setRequestHandler("elicitation/create", async () => {
    assert.equal(creates, 0)
    now += 6 * 60_000
    return { action: "accept", content: { approve: true } }
  })
  try {
    await client.connect(clientTransport)
    const result = await client.callTool({ name: "mesh_generate_text_to_3d", arguments: { prompt: "a test cube" } })
    assert.notEqual(result.isError, true, JSON.stringify(result))
    assert.equal(creates, 1)
  } finally {
    await Promise.allSettled([client.close(), serving.close()])
    await rm(directory, { recursive: true, force: true })
  }
})
