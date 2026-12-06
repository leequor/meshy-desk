import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { AccountStore } from "../src/accounts/store.js"
import { MeshyRouter, hashArguments, quoteCredits } from "../src/generation/router.js"
import { MeshyRemote, MeshyRemoteError, type AccountRemote, type HostedTool } from "../src/meshy/remote.js"
import type { OAuthManager } from "../src/oauth/manager.js"
import { GenerationPlanner } from "../src/generation/planner.js"
import { createHash } from "node:crypto"

const prices = { geometry: { latest: 20, "meshy-7.1": 20, "meshy-6-lite": 5, "meshy-t2.5": 5 }, geometry_resolution: { "2k": 5, "4k": 5 }, texture: { "meshy-7": { "2k": 10, "4k": 10, "8k": 15 }, "meshy-6-lite": { "2k": 10 } }, text_to_image: 9, image_to_image: 12 }
const names = ["animate_model", "check_rigging", "create_upload", "download_model", "get_balance", "get_task", "image_to_3d", "image_to_image", "image_to_relief", "list_animations", "list_tasks", "multi_image_to_3d", "remesh_model", "rig_model", "text_to_3d_preview", "text_to_3d_refine", "text_to_image", "text_to_motion", "texture_model"]
const free = new Set(["get_balance", "get_task", "list_tasks", "list_animations", "create_upload", "download_model"])
const contracts: HostedTool[] = names.map((name) => ({ name, description: name, inputSchema: {
  type: "object", properties: {
    request_id: { type: "string" }, prompt: { type: "string", minLength: 1 }, ai_model: { type: "string", enum: ["meshy-6-lite", "meshy-7.1", "nano-banana-2", "nano-banana"] },
    task_id: { type: "string" }, preview_task_id: { type: "string" }, motion_task_id: { type: "string" }, image_url: { type: "string" }, image_upload_id: { type: "string" }, texture_image_upload_id: { type: "string" }, model_upload_id: { type: "string" }, image_upload_ids: { type: "array", items: { type: "string" } },
    kind: { type: "string" }, purpose: { type: "string" }, format: { type: "string" }, size_bytes: { type: "integer", minimum: 1 }, action_ids: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 10 }, duration: { type: "number" }, mode: { type: "string" }, texture_prompt: { type: "string" }, should_texture: { type: "boolean" }, texture_resolution: { type: "string" },
  }, required: free.has(name) ? [] : ["request_id"], additionalProperties: false,
} }))
// Only task-starting tools have upstream request-ID deduplication.
for (const contract of contracts) if (free.has(contract.name)) delete contract.inputSchema.properties!.request_id

async function setup(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "meshy-router-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, "accounts.json")
  const accounts = new AccountStore(path)
  const first = await accounts.add("First")
  const backup = await accounts.add("Backup")
  for (const account of [first, backup]) await accounts.update(account.id, { status: "connected" })
  const balances = new Map([[first.id, 100], [backup.id, 100]])
  const calls: { accountId: string; name: string; args: Record<string, unknown> }[] = []
  const tasks = new Map<string, { accountId: string; status: string }>()
  let failure: MeshyRemoteError | undefined
  const remote = { forAccount: (accountId: string) => ({
    listTools: async () => contracts,
    getBalanceInfo: async () => ({ balance: balances.get(accountId)!, prices }),
    getBalance: async () => balances.get(accountId)!,
    getTask: async (id: string) => {
      const task = tasks.get(id)
      if (!task || task.accountId !== accountId) throw new MeshyRemoteError("rejected", "Not found")
      return { id, status: task.status }
    },
    invoke: async (name: string, args: Record<string, unknown>) => {
      calls.push({ accountId, name, args })
      if (failure) throw failure
      if (name === "create_upload") return { upload_id: "upload-1", upload_url: "https://assets.meshy.ai/upload", upload_headers: {} }
      if (name === "get_balance") return { balance: balances.get(accountId), prices }
      if (name === "list_tasks") return { total: tasks.size, tasks: [...tasks].filter(([, task]) => task.accountId === accountId).map(([id, task]) => ({ task_id: id, status: task.status })) }
      if (name === "get_task") {
        const task = tasks.get(String(args.task_id))!
        assert.equal(task.accountId, accountId)
        return { task_id: args.task_id, status: task.status }
      }
      if (name === "download_model") return { url: "https://assets.meshy.ai/model.glb" }
      const id = `generated-${args.request_id}`
      tasks.set(id, { accountId, status: "PENDING" })
      return { task_id: id, status: "PENDING" }
    },
  } as unknown as AccountRemote) }
  const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() }
  const router = new MeshyRouter(accounts, oauth, remote)
  return { router, accounts, first, backup, calls, tasks, balances, remote, oauth, path, fail: (error?: MeshyRemoteError) => { failure = error } }
}

test("quotes cover every paid hosted function and parameter-dependent costs", () => {
  const cases: [string, Record<string, unknown>, number][] = [
    ["text_to_3d_preview", {}, 20], ["text_to_3d_preview", { ai_model: "meshy-6-lite" }, 5], ["text_to_3d_preview", { ai_model: "meshy-7.1", geometry_resolution: "4k" }, 25],
    ["text_to_3d_refine", { texture_resolution: "8k" }, 15], ["texture_model", {}, 10],
    ["image_to_3d", {}, 30], ["image_to_3d", { ai_model: "meshy-6-lite" }, 15], ["image_to_3d", { should_texture: false }, 20], ["multi_image_to_3d", {}, 30],
    ["text_to_image", {}, 9], ["image_to_image", {}, 12], ["text_to_image", { ai_model: "nano-banana-2" }, 6], ["text_to_motion", { mode: "swift" }, 3], ["text_to_motion", {}, 10],
    ["check_rigging", {}, 1], ["rig_model", {}, 5], ["remesh_model", {}, 5], ["animate_model", { action_ids: [1, 2, 3] }, 9], ["image_to_relief", {}, 20], ["download_model", {}, 0],
  ]
  for (const [tool, args, expected] of cases) assert.equal(quoteCredits(tool, args, prices), expected, `${tool} ${JSON.stringify(args)}`)
  assert.throws(() => quoteCredits("text_to_3d_preview", {}, {}), /publish a price/)
  assert.throws(() => quoteCredits("unknown_paid_tool", {}, prices), /verified spending policy/)
})

test("all 19 tools are discoverable, low credit and paused accounts rotate, and options are preserved", async (t) => {
  const s = await setup(t)
  assert.equal((await s.router.capabilities() as { accounts: { tools: unknown[] }[] }).accounts[0]!.tools.length, 19)
  s.balances.set(s.first.id, 2)
  const args = { prompt: "one teal robot", ai_model: "nano-banana-2" }
  const plan = await s.router.prepare("text_to_image", args)
  assert.equal(plan.accountId, s.backup.id)
  assert.equal(plan.credits, 6)
  assert.equal(s.calls.length, 0)
  await s.router.confirm(plan.id, plan.tool, args, plan.accountId)
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0]!.accountId, s.backup.id)
  assert.deepEqual(s.calls[0]!.args, { ...args, request_id: plan.requestId })
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /invalid|used/)
  s.balances.set(s.first.id, 100)
  await s.accounts.update(s.first.id, { enabled: false })
  assert.equal((await s.router.prepare("text_to_image", args)).accountId, s.backup.id)
})

test("a 128-account alias pool persists and routes to an eligible account at the end", async t => {
  const s = await setup(t)
  s.balances.set(s.first.id, 0); s.balances.set(s.backup.id, 0)
  let last = s.backup
  for (let index = 3; index <= 128; index++) {
    last = await s.accounts.add(`artist+meshy-${index}@example.com`)
    await s.accounts.update(last.id, { status: "connected" })
    s.balances.set(last.id, index === 128 ? 7 : 0)
  }
  const accounts = new AccountStore(s.path), restarted = new MeshyRouter(accounts, s.oauth, s.remote)
  assert.equal((await accounts.list()).length, 128)
  const plan = await restarted.prepare("text_to_image", { prompt: "alias pool routing check", ai_model: "nano-banana-2" })
  assert.equal(plan.accountId, last.id)
  assert.equal(plan.accountLabel, "artist+meshy-128@example.com")
  assert.equal(plan.balance, 7)
  assert.equal(plan.credits, 6)
  assert.equal(s.calls.length, 0, "pool verification must not create a generation")
})

test("invalid model or argument and altered confirmation cannot submit", async (t) => {
  const s = await setup(t)
  await assert.rejects(s.router.prepare("text_to_image", { prompt: "owl", ai_model: "unadvertised-model" }), /Invalid text_to_image/)
  await assert.rejects(s.router.prepare("text_to_image", { prompt: "owl", arbitrary: true }), /Invalid text_to_image/)
  await assert.rejects(s.router.prepare("text_to_image", { prompt: "owl", request_id: "caller-supplied" }), /manages request_id/)
  const args = { prompt: "owl" }
  const plan = await s.router.prepare("text_to_image", args)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, { prompt: "changed" }, plan.accountId), /invalid/)
  assert.equal(s.calls.length, 0)
})

test("imported task and upload ownership survive restart and conflicting references fail before spend", async (t) => {
  const s = await setup(t)
  s.tasks.set("existing-model", { accountId: s.backup.id, status: "SUCCEEDED" })
  await s.router.read("list_tasks", {})
  await s.router.read("create_upload", { purpose: "image", format: "png", size_bytes: 1000 })
  const restarted = new MeshyRouter(new AccountStore(s.path), s.oauth, s.remote)
  const plan = await restarted.prepare("remesh_model", { task_id: "existing-model" })
  assert.equal(plan.accountId, s.backup.id)
  await s.accounts.update(s.first.id, { order: 1 })
  assert.equal((await restarted.prepare("image_to_3d", { image_upload_id: "upload-1" })).accountId, s.first.id)
  await assert.rejects(restarted.prepare("texture_model", { task_id: "existing-model", texture_image_upload_id: "upload-1" }), /different Meshy accounts/)
  await assert.rejects(restarted.prepare("remesh_model", { task_id: "existing-model" }, s.first.id), /another account/)
  assert.equal(s.calls.filter((call) => call.args.request_id).length, 0)
})

test("unknown task discovery reads accounts without creating or moving a model", async (t) => {
  const s = await setup(t)
  s.tasks.set("outside-task", { accountId: s.backup.id, status: "SUCCEEDED" })
  const plan = await s.router.prepare("remesh_model", { task_id: "outside-task" })
  assert.equal(plan.accountId, s.backup.id)
  assert.equal((await s.accounts.tasks())[0]!.accountId, s.backup.id)
  assert.equal(s.calls.length, 0)
})

test("lost response stays on original account, exact replay survives restart and private arguments are not persisted", async (t) => {
  const s = await setup(t)
  const args = { prompt: "private reference prompt", image_url: "https://assets.meshy.ai/input?signature=private" }
  const plan = await s.router.prepare("image_to_image", args)
  s.fail(new MeshyRemoteError("uncertain", "Lost response"))
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile operation/)
  const saved = await readFile(s.path, "utf8")
  assert.equal(saved.includes(args.prompt), false)
  assert.equal(saved.includes("signature="), false)
  assert.equal((await s.accounts.operations())[0]!.accountId, s.first.id)
  await s.accounts.update(s.backup.id, { order: 0 })
  const restarted = new MeshyRouter(new AccountStore(s.path), s.oauth, s.remote)
  await assert.rejects(restarted.prepare(plan.tool, args), /Reconcile operation/)
  await assert.rejects(restarted.reconcile(plan.requestId, plan.tool, { ...args, prompt: "different" }), /match/)
  s.fail()
  await restarted.reconcile(plan.requestId, plan.tool, args)
  assert.deepEqual(s.calls[0], s.calls[1])
  assert.equal(s.calls[1]!.accountId, s.first.id)
  assert.deepEqual(await s.accounts.operations(), [])
  await restarted.reconcile(plan.requestId, plan.tool, args)
  assert.equal(s.calls.filter((call) => call.name === plan.tool).length, 2)
  assert.equal(hashArguments("x", { b: 2, a: 1 }), hashArguments("x", { a: 1, b: 2 }))
})

test("definite rejection clears recovery, balance races can requote, and unprotected downloads cannot replay", async (t) => {
  const s = await setup(t)
  const args = { prompt: "owl" }
  const plan = await s.router.prepare("text_to_image", args)
  s.balances.set(s.first.id, 0)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Balance changed/)
  assert.equal(s.calls.length, 0)
  const next = await s.router.prepare(plan.tool, args)
  assert.equal(next.accountId, s.backup.id)
  s.fail(new MeshyRemoteError("rejected", "Plan unavailable"))
  await assert.rejects(s.router.confirm(next.id, next.tool, args, next.accountId), /Plan unavailable/)
  assert.deepEqual(await s.accounts.operations(), [])
  s.fail()
  s.tasks.set("model", { accountId: s.backup.id, status: "SUCCEEDED" })
  const download = await s.router.prepare("download_model", { task_id: "model", format: "fbx" })
  s.fail(new MeshyRemoteError("uncertain", "Download response lost"))
  await assert.rejects(s.router.confirm(download.id, download.tool, { task_id: "model", format: "fbx" }, download.accountId), /Reconcile operation/)
  await assert.rejects(s.router.reconcile(download.requestId, download.tool, { task_id: "model", format: "fbx" }), /no request-ID duplicate protection/)
})

test("unconfirmed task IDs remain in recovery and replay the same UUID after restart", async (t) => {
  for (const status of ["RESULT_UNKNOWN", "CREATING"]) {
    const s = await setup(t)
    const base = s.remote.forAccount
    let unknown = true
    s.remote.forAccount = (id) => ({ ...base(id), invoke: async (name, args, requestId) => unknown ? { task_id: "unconfirmed", status } : base(id).invoke(name, args, requestId) })
    const args = { prompt: "one owl" }
    const plan = await s.router.prepare("text_to_image", args)
    await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile operation/)
    assert.equal((await s.accounts.operations()).length, 1)
    assert.equal((await s.accounts.tasks()).length, 0)
    const restarted = new MeshyRouter(new AccountStore(s.path), s.oauth, s.remote)
    await assert.rejects(restarted.prepare(plan.tool, args), /Reconcile/)
    unknown = false
    await restarted.reconcile(plan.requestId, plan.tool, args)
    assert.equal(s.calls[0]!.args.request_id, plan.requestId)
    assert.deepEqual(await s.accounts.operations(), [])
  }
})

test("legacy and generic routes share uncertain preview/refinement protection in both directions", async (t) => {
  const s = await setup(t)
  const prompt = "same uncertain owl"
  const promptHash = createHash("sha256").update(prompt).digest("hex")
  const legacy = new GenerationPlanner(s.accounts, s.oauth, s.remote)
  const legacyId = "f3433f01-4c73-4886-9009-a0ed92074b49"
  await s.accounts.saveOperation({ id: legacyId, requestId: legacyId, accountId: s.first.id, kind: "preview", promptHash, credits: 5, status: "uncertain", createdAt: new Date().toISOString() })
  const args = { prompt, ai_model: "meshy-6-lite" }
  await assert.rejects(s.router.prepare("text_to_3d_preview", args), /Reconcile/)
  await s.accounts.removeOperation(legacyId)
  const plan = await s.router.prepare("text_to_3d_preview", args)
  s.fail(new MeshyRemoteError("uncertain", "lost response"))
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile/)
  await assert.rejects(legacy.planTextTo3D(prompt), /Reconcile/)
  assert.equal(s.calls.length, 1)
  await assert.rejects(s.accounts.saveOperation({ id: legacyId, requestId: legacyId, accountId: s.backup.id, kind: "preview", promptHash, credits: 5, status: "uncertain", createdAt: new Date().toISOString() }), /Reconcile/)
  await s.accounts.removeOperation(plan.requestId)
  s.tasks.set("preview", { accountId: s.first.id, status: "SUCCEEDED" })
  await s.accounts.saveOperation({ id: legacyId, requestId: legacyId, accountId: s.first.id, kind: "refine", previewTaskId: "preview", promptHash, credits: 10, status: "uncertain", createdAt: new Date().toISOString() })
  await assert.rejects(s.router.prepare("text_to_3d_refine", { preview_task_id: "preview" }), /Reconcile/)
})

test("published other prices are used and a change during approval cannot spend", async (t) => {
  assert.equal(quoteCredits("rig_model", {}, prices, { rig_model: 50 }), 50)
  assert.equal(quoteCredits("text_to_motion", { mode: "swift" }, prices, { text_to_motion: { swift: 30 } }), 30)
  assert.equal(quoteCredits("animate_model", { action_ids: [1, 2] }, prices, { animate_model: 10 }), 20)
  assert.throws(() => quoteCredits("rig_model", {}, prices, { rig_model: null }), /publish a price/)
  const s = await setup(t)
  const base = s.remote.forAccount
  let cost = 3
  s.remote.forAccount = (id) => ({ ...base(id), getBalanceInfo: async () => ({ balance: 100, prices, otherPrices: { text_to_motion: { swift: cost } } }) })
  const args = { prompt: "wave", duration: 2, mode: "swift" }
  const plan = await s.router.prepare("text_to_motion", args)
  cost = 30
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /prices changed/)
  assert.equal(s.calls.length, 0)
})

test("catalogue failures rotate before upload and generation; upload reserves the next job estimate", async (t) => {
  const s = await setup(t)
  const base = s.remote.forAccount
  s.remote.forAccount = (id) => ({ ...base(id), listTools: async () => { if (id === s.first.id) throw new MeshyRemoteError("reauth_required", "sign-in required"); return contracts } })
  assert.equal((await s.router.prepare("text_to_image", { prompt: "owl" })).accountId, s.backup.id)
  s.balances.set(s.first.id, 0)
  assert.equal((await s.router.uploadAccount(6)).id, s.backup.id)
  s.balances.set(s.first.id, 4)
  assert.equal((await s.router.uploadAccount(6)).id, s.backup.id)
  await assert.rejects(s.router.uploadAccount(6, s.first.id), /No connected account/)
})

test("every captured live Meshy contract is covered by the generic execution route", async (t) => {
  const s = await setup(t)
  const capture = JSON.parse(await readFile(new URL("../../test/fixtures/hosted-capabilities.json", import.meta.url), "utf8")) as { tools: HostedTool[] }
  const base = s.remote.forAccount
  s.remote.forAccount = (id) => ({ ...base(id), listTools: async () => capture.tools, invoke: async (name, args, requestId) => name === "list_animations" ? { animations: [] } : base(id).invoke(name, args, requestId) })
  for (const id of ["model", "preview", "rig", "motion"]) s.tasks.set(id, { accountId: s.first.id, status: "SUCCEEDED" })
  const image_url = "https://assets.meshy.ai/image.png"
  const calls: Record<string, Record<string, unknown>> = {
    get_balance: {}, get_task: { task_id: "model" }, list_tasks: {}, list_animations: { limit: 1 }, create_upload: { purpose: "image", format: "png", size_bytes: 100 },
    text_to_3d_preview: { prompt: "owl", ai_model: "meshy-6-lite" }, text_to_3d_refine: { preview_task_id: "preview", ai_model: "meshy-6-lite", texture_prompt: "wood" },
    text_to_image: { prompt: "owl", ai_model: "nano-banana" }, image_to_image: { image_url, prompt: "blue", ai_model: "nano-banana" },
    image_to_3d: { image_url, ai_model: "meshy-6-lite", should_texture: false }, multi_image_to_3d: { image_urls: [image_url, image_url], ai_model: "meshy-6-lite", should_texture: false },
    image_to_relief: { image_url, variant: "low" }, texture_model: { task_id: "model", texture_prompt: "wood" }, remesh_model: { task_id: "model", target_polycount: 1000, topology: "triangle" },
    check_rigging: { task_id: "model" }, rig_model: { task_id: "model", animation_type: "biped" }, animate_model: { task_id: "rig", action_ids: [1] },
    text_to_motion: { prompt: "wave", duration: 2, mode: "swift" }, download_model: { task_id: "model", format: "fbx" },
  }
  assert.deepEqual(Object.keys(calls).sort(), capture.tools.map((tool) => tool.name).sort())
  for (const [name, args] of Object.entries(calls)) {
    if (s.router.isImmediate(name)) await s.router.read(name, args)
    else assert.equal((await s.router.prepare(name, args)).tool, name)
  }
  assert.equal(s.calls.filter((call) => call.args.request_id).length, 0, "contract checks do not spend")
})

test("malformed download success preserves its journal and blocks a second allowance-consuming request", async (t) => {
  const s = await setup(t)
  const base = s.remote.forAccount
  s.remote.forAccount = (id) => ({ ...base(id), invoke: async () => ({}) })
  s.tasks.set("model", { accountId: s.first.id, status: "SUCCEEDED" })
  const args = { task_id: "model", format: "glb" }
  const plan = await s.router.prepare("download_model", args)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /no usable download link/)
  assert.equal((await s.accounts.operations())[0]!.id, plan.requestId)
  assert.equal((await s.accounts.toolCompletions()).length, 0)
  await assert.rejects(s.router.prepare("download_model", args), /Reconcile operation/)
  await assert.rejects(s.router.reconcile(plan.requestId, plan.tool, args), /no request-ID duplicate protection/)
})

test("unclassified upstream tool errors retain the journal and block a replacement after restart", async t => {
  const s = await setup(t)
  let creates = 0
  const oauth = { ...s.oauth, provider: () => ({}), markReauthRequired: async () => {} } as unknown as OAuthManager
  const remote = new MeshyRemote(oauth, { createClient: () => ({
    connect: async () => {}, close: async () => {}, listTools: async () => ({ tools: contracts }),
    callTool: async ({ name }: { name: string }) => {
      if (name === "get_balance") return { content: [], structuredContent: { balance: 100, prices } }
      creates++
      return { isError: true, content: [{ type: "text", text: "Internal timeout while waiting for task creation" }] }
    },
  }) as never })
  const router = new MeshyRouter(s.accounts, oauth, remote), args = { prompt: "timeout fixture" }
  const plan = await router.prepare("text_to_image", args)
  await assert.rejects(router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile operation/)
  assert.equal((await s.accounts.operations())[0]?.id, plan.requestId)
  const restarted = new MeshyRouter(new AccountStore(s.path), oauth, remote)
  await assert.rejects(restarted.prepare("text_to_image", args), /Reconcile operation/)
  assert.equal(creates, 1)
})

test("legacy and generic download routes share uncertain-export protection across restart", async t => {
  for (const route of ["legacy", "generic"]) {
    const s = await setup(t), base = s.remote.forAccount
    let exports = 0
    const interrupted = async () => { exports++; throw new MeshyRemoteError("uncertain", "Export response lost") }
    s.remote.forAccount = id => ({ ...base(id), downloadModel: interrupted, invoke: async (name, args, requestId) => name === "download_model" ? interrupted() : base(id).invoke(name, args, requestId) })
    s.tasks.set("export-task", { accountId: s.first.id, status: "SUCCEEDED" })
    await s.accounts.saveTask({ id: "export-task", accountId: s.first.id, requestId: "imported:export-task", promptHash: "", status: "SUCCEEDED", createdAt: new Date().toISOString() })
    const args = { task_id: "export-task", format: "glb" }, planner = new GenerationPlanner(s.accounts, s.oauth, s.remote)
    if (route === "legacy") await assert.rejects(planner.downloadLink("export-task", s.first.id))
    else { const plan = await s.router.prepare("download_model", args); await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId)) }
    assert.equal((await s.accounts.operations()).length, 1, route)
    const restartedStore = new AccountStore(s.path), restarted = new MeshyRouter(restartedStore, s.oauth, s.remote)
    await assert.rejects(new GenerationPlanner(restartedStore, s.oauth, s.remote).downloadLink("export-task", s.first.id), /Reconcile operation/)
    await assert.rejects(restarted.prepare("download_model", args), /Reconcile operation/)
    assert.equal(exports, 1, route)
  }
})
