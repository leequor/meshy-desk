import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { AccountStore } from "../src/accounts/store.js"
import { MeshyRouter } from "../src/generation/router.js"
import { MeshyWebAgent } from "../src/meshy/web-agent.js"
import { MeshyRemoteError, type AccountRemote } from "../src/meshy/remote.js"

const sourceId = "32676166-061a-4295-bcb6-02d4871f3b32"
const taskId = "a5ee27b7-fc29-4c0c-89e6-4b9f2dc8003a"
const artifactId = "img_owned_reference"
const input = { name: "One model", intent: "Make one model", image_artifact_id: artifactId, should_texture: false, target_polycount: 1000 }
const args = { action: "smart_topology", source_task_ids: [sourceId], input }

async function fixture(t: { after(fn: () => Promise<void>): void }, options: { textArtifact?: boolean; action?: string; input?: Record<string, unknown> } = {}) {
  const { textArtifact = false, action = "smart_topology" } = options
  const directory = await mkdtemp(join(tmpdir(), "meshy-actions-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, "accounts.json")
  const accounts = new AccountStore(file)
  const first = await accounts.add("First")
  const second = await accounts.add("Second")
  for (const account of [first, second]) await accounts.update(account.id, { status: "connected" })
  await accounts.saveTask({ id: sourceId, accountId: second.id, requestId: "source-request", promptHash: "", status: "SUCCEEDED", createdAt: new Date().toISOString(), agent: { projectId: "owned-project", threadId: "source-thread", phase: "submitted", taskId: sourceId } })
  let price = 5
  let proposal: Record<string, unknown> = { ...(options.input ?? input) }
  let defaults: Record<string, unknown> = {}
  let lost: "send" | "approve" | undefined
  let extra = false
  let early = false
  let wrongArtifact = false
  let invalidInput = false
  let resultModel: string | undefined
  let sessionRejected = false
  let thread: Record<string, unknown> = {}
  const mutations: string[] = []
  const patches: unknown[] = []
  const step = () => ({ turn_id: "turn-owned", tool_calls: [{ id: "call-owned", function: { name: action, arguments: JSON.stringify(proposal) } }, ...(extra ? [{ id: "extra", function: { name: "text_to_image", arguments: "{}" } }] : [])], metadata: { task_ids: early ? { "call-owned": taskId } : {}, prehook_payloads: { "call-owned": { kind: "permission", fields: [{ name: "image_artifact_id", type: "string", artifact: true, editable: false }, ...["should_texture", "target_polycount", ...Object.keys(defaults)].map(name => ({ name, editable: true, ...(name in defaults ? { default: defaults[name] } : {}) }))] } } } })
  const fetchFn: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname.replace("/agent-api/web/v4/agent", "")
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    let result: unknown
    if (path === "/pricing") result = { image_models: [{ model: "gpt-image-2-6-sunburst", text_to_image: 9 }], tools: [{ tool: "smart_topology", pricing: [{ variant: { should_texture: false }, credits: price }, { variant: { should_texture: true }, credits: price + 10 }, { variant: { should_texture: false, model: ["meshy-t3-preview"] }, credits: price + 5 }] }, { tool: "multi_image_to_3d", pricing: [{ variant: { should_texture: false }, credits: 20 }] }, { tool: "text_to_3d", pricing: [{ variant: { mode: "preview" }, credits: 20 }, { variant: { mode: "refine" }, credits: 10 }] }, { tool: "split_model_into_parts", pricing: [{ variant: null, credits: 10 }] }, { tool: "remesh", pricing: [] }] }
    else if (path === "/preferences") result = { prefs: { permission_policy: { type: "manual", allowed_tools: [] } } }
    else if (path === "/threads/source-thread") result = { id: "source-thread", project_id: "owned-project", steps: [{ metadata: { task_ids: { source: sourceId } }, tool_calls: [{ id: "source" }] }, { tool_call_id: "source", content: [{ type: "artifact", artifact_id: artifactId, artifact_type: "image" }, ...(textArtifact ? [{ type: "text", text: "Smart Topology generated an untextured 1006-face triangle GLB; Artifact ID: glb_owned_reference\nThumbnail Artifact ID: img_owned_reference\nArtifact ID: glb_foreign_reference" }] : [])] }] }
    else if (path === "/artifacts/batch") result = { list: [{ artifact_id: artifactId, artifact_type: "image", project_id: "owned-project", metadata: { meshy_task_id: wrongArtifact ? "another-task" : sourceId } }, ...(textArtifact ? [{ artifact_id: "glb_owned_reference", artifact_type: "model", project_id: "owned-project", metadata: { meshy_task_id: sourceId } }, { artifact_id: "glb_foreign_reference", artifact_type: "model", project_id: "another-project", metadata: { meshy_task_id: sourceId } }] .filter(a => body.ids.includes(a.artifact_id)) : [])] }
    else if (path.endsWith("/validate-input")) result = { ok: !invalidInput, issues: invalidInput ? [{ path: "target_polycount", message: "Unsupported value" }] : [] }
    else if (init?.method === "POST") {
      const saved = (await accounts.operations())[0]!
      assert.ok(saved.agent, "checkpoint must precede every Agent mutation")
      mutations.push(path)
      if (path.endsWith("/turns")) {
        assert.equal(saved.agent.phase, "sent")
        if (action === "text_to_3d" && proposal.mode === "preview") { assert.match(body.project_id, /^[A-Za-z0-9_-]{21}$/); assert.equal(body.project_id, saved.agent.projectId) }
        else assert.equal(body.project_id, "owned-project")
        thread = { id: saved.agent.threadId, project_id: saved.agent.projectId, status: "awaiting_input", steps: [step()] }
        if (lost === "send") throw new Error("lost send response")
      } else {
        assert.ok(path.endsWith("/continue"))
        assert.equal(saved.agent.phase, "approving")
        patches.push(body.answers[0].input_patch)
        const s = step()
        s.metadata.task_ids = { "call-owned": taskId }
        thread = { ...thread, status: "idle", steps: [s] }
        if (lost === "approve") throw new Error("lost approval response")
      }
      return new Response("data: {}\n\n")
    } else result = thread
    return Response.json({ code: "OK", result })
  }
  const remote = { forAccount: (id: string) => ({ listTools: async () => [{ name: "get_task", inputSchema: { type: "object", properties: { task_id: { type: "string" } } } }], getBalanceInfo: async () => ({ balance: 100, prices: {} }), getTask: async (task: string) => { assert.equal(id, second.id); return { id: task, status: "SUCCEEDED", ...(task === taskId && resultModel ? { ai_model: resultModel } : {}) } }, invoke: async (_name: string, value: Record<string, unknown>) => ({ id: value.task_id, status: "SUCCEEDED" }) } as unknown as AccountRemote) }
  const sessions = { has: (id: string) => id === second.id, token: async (id: string) => { assert.equal(id, second.id); if (sessionRejected) throw new MeshyRemoteError("rejected", "Web session identity changed"); return "private-web-token" } }
  const oauth = { withAccountLock: async <T>(_id: string, fn: () => Promise<T>) => fn() }
  const restart = () => new MeshyRouter(accounts, oauth, remote, Date.now, new MeshyWebAgent(accounts, sessions, remote, fetchFn))
  return { accounts, first, second, file, mutations, patches, restart, router: restart(), price: (n: number) => { price = n }, propose: (p: Record<string, unknown>) => { proposal = { ...proposal, ...p } }, defaults: (p: Record<string, unknown>) => { defaults = p }, resultModel: (model: string) => { resultModel = model }, rejectSession: () => { sessionRejected = true }, lose: (p: "send" | "approve") => { lost = p }, extra: () => { extra = true }, early: () => { early = true }, wrongArtifact: () => { wrongArtifact = true }, invalid: () => { invalidInput = true } }
}

test("Agent action uses owned artifacts, website validation and live pricing without card credits", async t => {
  const s = await fixture(t)
  const artifacts = await s.router.read("agent_artifacts", { source_task_id: sourceId }) as { accountId: string; result: { artifacts: { id: string }[] } }
  assert.equal(artifacts.accountId, s.second.id)
  assert.equal(artifacts.result.artifacts[0]?.id, artifactId)
  const plan = await s.router.prepare("agent_action", args)
  assert.equal(plan.accountId, s.second.id)
  assert.equal(plan.credits, 5)
  assert.equal(plan.replayable, false)
  await s.router.confirm(plan.id, plan.tool, args, plan.accountId)
  assert.equal(s.mutations.length, 2)
  assert.deepEqual(s.patches, [{ should_texture: false, target_polycount: 1000 }])
  assert.equal((await s.accounts.tasks()).find(t => t.id === taskId)?.accountId, s.second.id)
  await s.restart().reconcile(plan.requestId, plan.tool, args)
  assert.equal(s.mutations.length, 2)
  assert.doesNotMatch(await readFile(s.file, "utf8"), /private-web-token|Make one model/)
})

test("Agent source references reject another account, unrelated artifacts and invalid inputs before sending", async t => {
  const s = await fixture(t)
  await assert.rejects(s.router.prepare("agent_action", args, s.first.id), /another account|different Meshy accounts/)
  await assert.rejects(s.router.prepare("agent_action", { ...args, input: { ...input, image_artifact_id: "foreign" } }), /artifact|source/i)
  s.wrongArtifact()
  await assert.rejects(s.router.prepare("agent_action", args), /artifact|source/i)
  const invalid = await fixture(t)
  invalid.invalid()
  await assert.rejects(invalid.router.prepare("agent_action", args), /Unsupported value|invalid/i)
  assert.equal(s.mutations.length + invalid.mutations.length, 0)
})

test("Agent action blocks changed defaults, extra actions and premature unapproved tasks", async t => {
  for (const change of ["default", "extra", "early", "source"] as const) {
    const s = await fixture(t)
    const plan = await s.router.prepare("agent_action", args)
    if (change === "default") s.defaults({ model: "meshy-t3-preview" })
    if (change === "extra") s.extra()
    if (change === "early") s.early()
    if (change === "source") s.propose({ image_artifact_id: "foreign" })
    await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), change === "default" ? /defaults|pricing/i : /Reconcile/)
    assert.equal(s.mutations.length, 1)
    assert.equal((await s.accounts.tasks()).length, 1)
    assert.equal((await s.accounts.operations()).length, change === "default" ? 0 : 1)
  }
})

test("Agent transform uncertain sends and approvals stay read-only across restart", async t => {
  for (const phase of ["send", "approve"] as const) {
    const s = await fixture(t)
    s.lose(phase)
    const plan = await s.router.prepare("agent_action", args)
    await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile/)
    if (phase === "send") await assert.rejects(s.restart().reconcile(plan.requestId, plan.tool, args), /Reconcile/)
    else await s.restart().reconcile(plan.requestId, plan.tool, args)
    assert.equal(s.mutations.length, phase === "send" ? 1 : 2)
  }
})

test("Agent action prices revalidate and empty pricing never means free", async t => {
  const s = await fixture(t)
  const plan = await s.router.prepare("agent_action", args)
  s.price(6)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /prices changed/)
  await assert.rejects(s.router.prepare("agent_action", { ...args, action: "remesh" }), /price|advertise|Invalid/i)
  assert.equal(s.mutations.length, 0)
})

test("Agent artifacts include model IDs reported in tool text only after ownership verification", async t => {
  const s = await fixture(t, { textArtifact: true })
  const result = await s.router.read("agent_artifacts", { source_task_id: sourceId }) as { result: { artifacts: { id: string; type: string }[] } }
  assert.deepEqual(result.result.artifacts.map(a => [a.id, a.type]), [[artifactId, "image"], ["glb_owned_reference", "model"]])
  assert.equal(s.mutations.length, 0)
})

test("Agent permission defaults cannot introduce foreign artifact inputs or extra outputs", async t => {
  for (const defaults of [{ model_artifact_id: "foreign" }, { num_outputs: 2 }]) {
    const s = await fixture(t)
    const plan = await s.router.prepare("agent_action", args)
    s.defaults(defaults)
    await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /artifact|output/i)
    assert.equal(s.mutations.length, 1, "unowned or additional default outputs cannot be approved")
    assert.equal((await s.accounts.operations()).length, 0)
  }
})

test("Agent action does not adopt a task whose reported model contradicts the requested model", async t => {
  const s = await fixture(t)
  const exact = { ...args, input: { ...input, model: "meshy-t3-preview" } }
  s.propose({ model: "meshy-t3-preview" })
  s.resultModel("meshy-t2.5")
  const plan = await s.router.prepare("agent_action", exact)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, exact, plan.accountId), /Reconcile/)
  assert.equal((await s.accounts.operations()).length, 1)
  assert.equal((await s.accounts.tasks()).length, 1)
  await assert.rejects(s.restart().reconcile(plan.requestId, plan.tool, exact), /Reconcile/)
  assert.equal(s.mutations.length, 2)
})

test("standalone Agent text-to-3D previews select an eligible account and checkpoint a fresh project", async t => {
  const text = { name: "One cube", intent: "Generate one cube", mode: "preview", prompt: "A wooden cube" }
  const s = await fixture(t, { action: "text_to_3d", input: text })
  const exact = { action: "text_to_3d", input: text }
  const plan = await s.router.prepare("agent_action", exact)
  assert.equal(plan.accountId, s.second.id)
  assert.equal(plan.credits, 20)
  await s.router.confirm(plan.id, plan.tool, exact, plan.accountId)
  const created = (await s.accounts.tasks()).find(t => t.id === taskId)!
  assert.equal(created.accountId, s.second.id)
  assert.ok(created.agent?.projectId)
  assert.notEqual(created.agent?.projectId, "owned-project")
  await s.restart().reconcile(plan.requestId, plan.tool, exact)
  assert.equal(s.mutations.length, 2)
  await assert.rejects(s.router.prepare("agent_action", { action: "text_to_3d", input: { ...text, mode: "refine" } }), /source|artifact/i)
})

test("Agent multiview generation prices and retains its declared source artifacts", async t => {
  const s = await fixture(t, { action: "multi_image_to_3d", input: { name: "One model", intent: "Use reference views", image_artifact_ids: [artifactId], should_texture: false } })
  const exact = { action: "multi_image_to_3d", source_task_ids: [sourceId], input: { name: "One model", intent: "Use reference views", image_artifact_ids: [artifactId], should_texture: false } }
  const plan = await s.router.prepare("agent_action", exact)
  assert.equal(plan.credits, 20)
  assert.equal(plan.accountId, s.second.id)
  await s.router.confirm(plan.id, plan.tool, exact, plan.accountId)
  assert.equal((await s.accounts.tasks()).find(t => t.id === taskId)?.agent?.projectId, "owned-project")
  await assert.rejects(s.router.prepare("agent_action", { ...exact, input: { ...exact.input, image_artifact_ids: ["foreign"] } }), /artifact|source/i)
})

test("known pre-approval price rejection allows a fresh quote without replaying the abandoned chat", async t => {
  const s = await fixture(t)
  const plan = await s.router.prepare("agent_action", args)
  s.defaults({ model: "meshy-t3-preview" })
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /defaults|pricing/i)
  assert.equal((await s.accounts.operations()).length, 0)
  s.defaults({})
  const fresh = await s.restart().prepare("agent_action", args)
  assert.notEqual(fresh.requestId, plan.requestId)
  assert.equal(s.mutations.length, 1, "quoting must not continue the abandoned permission")
})

test("a rejected web session cannot release an uncertain sent operation", async t => {
  const s = await fixture(t)
  s.lose("send")
  const plan = await s.router.prepare("agent_action", args)
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /Reconcile/)
  s.rejectSession()
  await assert.rejects(s.restart().reconcile(plan.requestId, plan.tool, args), /Reconcile/)
  assert.equal((await s.accounts.operations()).length, 1)
  await assert.rejects(s.router.prepare("agent_action", args), /Reconcile/)
  assert.equal(s.mutations.length, 1)
})

test("Agent style references and bare artifact IDs obey source ownership in explicit and default inputs", async t => {
  const s = await fixture(t)
  for (const reference of [{ style_artifact: "foreign" }, { artifact_id: "foreign" }, { artifact_ids: ["foreign"] }]) {
    await assert.rejects(s.router.prepare("agent_action", { ...args, input: { ...input, ...reference } }), /artifact|source/i)
  }
  assert.equal(s.mutations.length, 0)
  const plan = await s.router.prepare("agent_action", args)
  s.defaults({ style_artifact: "foreign" })
  await assert.rejects(s.router.confirm(plan.id, plan.tool, args, plan.accountId), /artifact|source/i)
  assert.equal(s.mutations.length, 1)
  assert.equal((await s.accounts.operations()).length, 0)
})
