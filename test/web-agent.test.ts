import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { AccountStore } from "../src/accounts/store.js"
import { MeshyRouter } from "../src/generation/router.js"
import { MeshyWebAgent, AGENT_IMAGE_TOOL } from "../src/meshy/web-agent.js"
import type { AccountRemote } from "../src/meshy/remote.js"

const args = { prompt: "private exact robot prompt", ai_model: "gpt-image-2-6-sunburst", aspect_ratio: "1:1" }
const taskId = "e4b12292-c11e-4608-bc67-df19cce77d1b"

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "meshy-agent-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, "accounts.json")
  const accounts = new AccountStore(file)
  const first = await accounts.add("First")
  const second = await accounts.add("Second")
  for (const a of [first, second]) await accounts.update(a.id, { status: "connected" })
  const linked = new Set([second.id])
  const balances = new Map([[first.id, 100], [second.id, 100]])
  const posts: { path: string; body: Record<string, unknown>; token: string }[] = []
  let price = 9
  let proposal: Record<string, unknown> = { ...args, model: args.ai_model, aspect_ratio: args.aspect_ratio }
  delete proposal.ai_model
  let manual = true
  let extra = false
  let followup = false
  let lost: "send" | "approve" | undefined
  let webFailure = false
  let preflightFailure = false
  let taskReadFailure = false
  let taskModel: string | undefined = args.ai_model
  let earlyTask = false
  let thread: Record<string, unknown> = {}
  const step = () => ({ turn_id: "turn_original", tool_calls: [{ id: "call_original", function: { name: "text_to_image", arguments: JSON.stringify(proposal) } }, ...(extra ? [{ id: "extra", function: { name: "image_to_3d", arguments: "{}" } }] : [])], metadata: { prehook_payloads: { call_original: { kind: "permission", credits: price, fields: ["prompt", "model", "aspect_ratio", "multi_view"].map((name) => ({ name, editable: true })) } }, task_ids: {} } })
  const fetchFn: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace("/agent-api/web/v4/agent", "")
    const token = new Headers(init?.headers).get("Authorization")!
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      const saved = (await accounts.operations())[0]!
      assert.ok(saved.agent, "chat must be durable before sending")
      posts.push({ path, body, token })
      if (path.endsWith("/turns")) {
        assert.equal(saved.agent.phase, "sent")
        thread = { id: saved.agent.threadId, project_id: saved.agent.projectId, status: "awaiting_input", steps: [step()] }
        if (earlyTask) (thread.steps as ReturnType<typeof step>[])[0]!.metadata.task_ids = { call_original: taskId }
        if (lost === "send") throw new Error("connection lost after server accepted send")
      } else {
        assert.equal(saved.agent.phase, "approving", "approval intent must be durable before the payable POST")
        assert.equal(body.turn_id, "turn_original")
        const answer = (body.answers as Record<string, unknown>[])[0]!
        assert.deepEqual(answer.input_patch, { prompt: args.prompt, model: args.ai_model, aspect_ratio: args.aspect_ratio, multi_view: false })
        const s = step()
        s.metadata.task_ids = { call_original: taskId }
        thread = { ...thread, status: "idle", steps: [s, ...(followup ? [{ turn_id: "turn_original", tool_calls: [{ id: "followup", function: { name: "ask_user", arguments: "{}" } }] }] : [])] }
        if (lost === "approve") throw new Error("approval response lost after task creation")
      }
      return new Response("data: {\"type\":\"finish\"}\n\n", { headers: { "Content-Type": "text/event-stream" } })
    }
    const result = path === "/pricing" ? { image_models: [{ model: args.ai_model, text_to_image: price }] } : path === "/preferences" ? { prefs: { permission_policy: { type: manual ? "manual" : "auto", allowed_tools: [] } } } : thread
    return Response.json({ code: "OK", result })
  }
  const remote = { forAccount: (id: string) => ({ listTools: async () => [{ name: "get_task", inputSchema: { type: "object", properties: { task_id: { type: "string" } } } }], getBalanceInfo: async () => ({ balance: balances.get(id)!, prices: {} }), getTask: async (task: string) => { assert.equal(id, second.id); assert.equal(task, taskId); if (taskReadFailure) throw new Error("task response lost"); return { id: task, status: "SUCCEEDED", ...(taskModel ? { ai_model: taskModel } : {}) } }, invoke: async (name: string) => { assert.equal(name, "get_task", "Agent must not use hosted generation"); return { task_id: taskId, status: "SUCCEEDED", ...(taskModel ? { ai_model: taskModel } : {}) } } } as unknown as AccountRemote) }
  const sessions = { has: (id: string) => linked.has(id), token: async (id: string) => { assert.ok(linked.has(id)); if (webFailure || preflightFailure && (await accounts.operations()).length) throw new Error("web session expired"); return `private-token-${id}` } }
  const oauth = { withAccountLock: async <T>(_id: string, operation: () => Promise<T>) => operation() }
  const backend = new MeshyWebAgent(accounts, sessions, remote, fetchFn)
  const restart = () => new MeshyRouter(new AccountStore(file), oauth, remote, Date.now, backend)
  return { accounts, first, second, linked, balances, posts, file, restart, router: restart(), price: (n: number) => { price = n }, proposal: (patch: Record<string, unknown>) => { proposal = { ...proposal, ...patch } }, extra: () => { extra = true }, followup: () => { followup = true }, automatic: () => { manual = false }, lose: (stage: "send" | "approve") => { lost = stage }, failWeb: () => { webFailure = true }, failBeforeSend: () => { preflightFailure = true }, failTaskRead: (value: boolean) => { taskReadFailure = value }, taskModel: (value?: string) => { taskModel = value }, earlyTask: () => { earlyTask = true } }
}

test("Agent rotation skips unlinked accounts, quotes live prices, binds exact options and records ownership", async (t) => {
  const s = await fixture(t)
  const plan = await s.router.prepare(AGENT_IMAGE_TOOL, args)
  assert.equal(plan.accountId, s.second.id)
  assert.equal(plan.credits, 9)
  assert.equal(plan.replayable, false)
  assert.equal(s.posts.length, 0)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, { ...args, ai_model: "another" }, plan.accountId), /invalid/)
  await s.router.confirm(plan.id, plan.tool, args, plan.accountId)
  assert.equal(s.posts.length, 2)
  assert.ok(s.posts.every((p) => p.token === `Bearer private-token-${s.second.id}`))
  const task = (await s.accounts.tasks())[0]!
  assert.equal(task.accountId, s.second.id)
  assert.equal(task.model, args.ai_model)
  assert.equal(task.agent?.phase, "submitted")
  await s.restart().reconcile(plan.requestId, plan.tool, args)
  assert.equal(s.posts.length, 2, "completed recovery must never approve or send again")
  assert.doesNotMatch(await readFile(s.file, "utf8"), /private exact|private-token/)
})

test("lost approval recovers after restart through only the saved owning chat and task", async (t) => {
  const s = await fixture(t)
  s.lose("approve")
  s.followup()
  const plan = await s.router.prepare(AGENT_IMAGE_TOOL, args)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile/)
  assert.equal((await s.accounts.operations())[0]!.agent?.phase, "approving")
  await s.accounts.update(s.first.id, { order: 1 })
  await assert.rejects(s.restart().reconcile(plan.requestId, plan.tool, { ...args, prompt: "altered" }), /match/)
  await s.restart().reconcile(plan.requestId, plan.tool, args)
  assert.equal(s.posts.length, 2)
  assert.deepEqual(await s.accounts.operations(), [])
  assert.equal((await s.accounts.tasks())[0]!.accountId, s.second.id)
})

test("lost send remains inspectable and recovery performs zero approvals or replacement sends", async (t) => {
  const s = await fixture(t)
  s.lose("send")
  const plan = await s.router.prepare(AGENT_IMAGE_TOOL, args)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile/)
  await assert.rejects(s.restart().reconcile(plan.requestId, plan.tool, args), /Reconcile/)
  await assert.rejects(s.restart().prepare(plan.tool, args), /Reconcile/)
  assert.equal(s.posts.length, 1)
  assert.equal((await s.accounts.operations()).length, 1)
})

test("changed model, count, ratio, price and extra calls cannot pass the payable Agent boundary", async (t) => {
  for (const patch of [{ model: "nano-banana-pro" }, { multi_view: true }, { aspect_ratio: "16:9" }, { count: 2 }]) {
    const s = await fixture(t)
    const plan = await s.router.prepare(AGENT_IMAGE_TOOL, args)
    s.proposal(patch)
    await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile/)
    assert.equal(s.posts.length, 1)
  }
  const changed = await fixture(t)
  const plan = await changed.router.prepare(AGENT_IMAGE_TOOL, args)
  changed.price(12)
  await assert.rejects(changed.router.confirm(plan.id, plan.tool, args, plan.accountId), /prices changed/)
  assert.equal(changed.posts.length, 0)
  const extra = await fixture(t)
  extra.extra()
  const p = await extra.router.prepare(AGENT_IMAGE_TOOL, args)
  await assert.rejects(extra.router.confirm(p.id, p.tool, args, p.accountId), /Reconcile/)
  assert.equal(extra.posts.length, 1)
  const automatic = await fixture(t)
  automatic.automatic()
  await assert.rejects(automatic.router.prepare(AGENT_IMAGE_TOOL, args), /Always Ask/)
  assert.equal(automatic.posts.length, 0)
})

test("saved submitted task recovers through hosted OAuth when the web session expires", async (t) => {
  const s = await fixture(t)
  const plan = await s.router.prepare(AGENT_IMAGE_TOOL, args)
  s.failTaskRead(true)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile/)
  assert.equal((await s.accounts.operations())[0]!.agent?.taskId, taskId)
  s.failTaskRead(false)
  s.failWeb()
  await s.restart().reconcile(plan.requestId, plan.tool, args)
  assert.equal(s.posts.length, 2)
  assert.deepEqual(await s.accounts.operations(), [])
})

test("Agent identity failure before the chat checkpoint cannot strand an unsent operation", async (t) => {
  const s = await fixture(t)
  const plan = await s.router.prepare(AGENT_IMAGE_TOOL, args)
  s.failBeforeSend()
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId))
  assert.equal(s.posts.length, 0)
  assert.deepEqual(await s.accounts.operations(), [])
  assert.equal((await s.router.prepare(AGENT_IMAGE_TOOL, args)).accountId, s.second.id)
})

test("unapproved external tasks are not adopted and absent result models are reported as unknown", async (t) => {
  const unapproved = await fixture(t)
  unapproved.earlyTask()
  const plan = await unapproved.router.prepare(AGENT_IMAGE_TOOL, args)
  await assert.rejects(unapproved.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile/)
  await assert.rejects(unapproved.restart().reconcile(plan.requestId, plan.tool, args), /Reconcile/)
  assert.equal((await unapproved.accounts.tasks()).length, 0)
  assert.equal(unapproved.posts.length, 1)
  const unknown = await fixture(t)
  unknown.taskModel()
  const p = await unknown.router.prepare(AGENT_IMAGE_TOOL, args)
  const value = await unknown.router.confirm(p.id, p.tool, args, p.accountId) as { result: Record<string, unknown> }
  assert.equal(value.result.ai_model, undefined)
  assert.equal(value.result.model_verified, false)
  assert.equal(value.result.requested_model, args.ai_model)
  assert.equal((await unknown.accounts.tasks())[0]!.model, undefined)
  assert.equal((await unknown.accounts.tasks())[0]!.requestedModel, args.ai_model)
})
