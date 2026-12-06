import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { AccountStore } from "../src/accounts/store.js"
import { MeshyRouter } from "../src/generation/router.js"
import { MeshyWebAgent } from "../src/meshy/web-agent.js"
import type { AccountRemote } from "../src/meshy/remote.js"

const tool = "creative_keychain_images"
const taskId = "creative-owned-task"
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ZkAAAAASUVORK5CYII=", "base64")

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "meshy-creative-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, "accounts.json")
  const image = join(directory, "source.png")
  await writeFile(image, png)
  const accounts = new AccountStore(file)
  const first = await accounts.add("First")
  const second = await accounts.add("Second")
  const backup = await accounts.add("Backup")
  for (const a of [first, second, backup]) await accounts.update(a.id, { status: "connected" })
  const args = { image_path: image, image_sha256: createHash("sha256").update(png).digest("hex"), num_images: 1 }
  let remaining = 10, mutations = 0
  let loss: "send" | "status" | undefined
  let reject = false
  let creditRejection = false, hostedDown = false, pricingDown = false
  const submittedAccounts: string[] = []
  const fetchFn: typeof fetch = async (url, init) => {
    const u = new URL(String(url))
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer private-creative-token")
    let result: unknown
    if (u.pathname.endsWith("/agent/pricing")) { if (pricingDown) return new Response("unavailable", { status: 503 }); result = { image_models: [{ model: "gpt-image-2-6-sunburst", text_to_image: 9 }], tools: [] } }
    else if (u.pathname.endsWith("/start-design-quota")) result = { limit: 10, used: 10 - remaining, remaining, free_image_limit: 8, free_image_remaining: 8 }
    else if (u.pathname.endsWith("/me/credits")) result = { creditBalance: 0, freeCreditBalance: 100, rolloverBalance: 0, shareCreditEarned: 0 }
    else if (u.pathname.endsWith("/generate-images")) {
      assert.equal(init?.method, "POST")
      assert.equal(u.searchParams.get("product_type"), "badge")
      assert.equal(new Headers(init?.headers).has("Content-Type"), false, "FormData must supply its boundary")
      const form = init?.body as FormData
      assert.deepEqual([...form.keys()].sort(), ["image", "num_images"])
      assert.equal(form.get("num_images"), "1")
      assert.deepEqual(Buffer.from(await (form.get("image") as Blob).arrayBuffer()), png)
      const saved = JSON.parse(await readFile(file, "utf8")).operations[0]
      assert.ok(saved.creative, "a durable checkpoint must precede the payable POST")
      assert.ok([second.id, backup.id].includes(saved.accountId))
      submittedAccounts.push(saved.accountId)
      mutations++
      if (reject) return new Response("rejected", { status: 403 })
      if (creditRejection && mutations === 1) return new Response('{"code":"INSUFFICIENT_CREDITS"}', { status: 402 })
      if (loss === "send") throw new Error("lost creation response")
      result = { task_id: taskId }
    } else if (u.pathname.endsWith(`/generator/tasks/${taskId}`)) {
      if (loss === "status") { loss = undefined; throw new Error("lost status response") }
      result = { task_id: taskId, status: "SUCCEEDED", progress: 100, images: [{ url: "https://assets.meshy.ai/creative/image.png", width: 1, height: 1 }] }
    } else throw new Error(`Unexpected request ${u.pathname}`)
    return Response.json({ code: "OK", result })
  }
  const remote = { forAccount: () => ({ listTools: async () => { if (hostedDown) throw new Error("Hosted catalogue unavailable"); return [{ name: "get_task", inputSchema: { type: "object", properties: { task_id: { type: "string" } }, required: ["task_id"], additionalProperties: false } }] }, getBalanceInfo: async () => ({ balance: 100, prices: {} }), invoke: async () => { throw new Error("Creative tasks must not be read through hosted MCP") } } as unknown as AccountRemote) }
  const sessions = { has: (id: string) => [second.id, backup.id].includes(id), token: async (id: string) => { assert.ok([second.id, backup.id].includes(id)); return "private-creative-token" } }
  const oauth = { withAccountLock: async <T>(_id: string, fn: () => Promise<T>) => fn() }
  const restart = () => new MeshyRouter(new AccountStore(file), oauth, remote, Date.now, new MeshyWebAgent(new AccountStore(file), sessions, remote, fetchFn))
  return { args, accounts, first, second, backup, file, image, submittedAccounts, router: restart(), restart, mutations: () => mutations, remaining: (n: number) => { remaining = n }, lose: (p: "send" | "status") => { loss = p }, reject: () => { reject = true }, rejectCredits: () => { creditRejection = true }, hostedDown: () => { hostedDown = true }, pricingDown: () => { pricingDown = true } }
}

test("Creative keychain images bind approved file bytes and automatically select a linked account", async t => {
  const s = await fixture(t)
  const plan = await s.router.prepare(tool, s.args)
  assert.equal(plan.accountId, s.second.id)
  assert.equal(plan.credits, 6, "free allowance must never turn the approval into permission for an unknown debit")
  assert.equal(plan.replayable, false)
  const result = await s.router.confirm(plan.id, tool, s.args, plan.accountId) as { accountId: string; result: { id: string } }
  assert.equal(result.accountId, s.second.id)
  assert.equal(result.result.id, taskId)
  assert.equal(s.mutations(), 1)
  const read = await s.router.read("get_task", { task_id: taskId }) as { accountId: string; result: { status: string } }
  assert.equal(read.accountId, s.second.id)
  assert.equal(read.result.status, "SUCCEEDED")
  assert.doesNotMatch(await readFile(s.file, "utf8"), /private-creative-token|source\.png|https:/)
})

test("Creative file changes and exhausted design quota stop before generation", async t => {
  for (const failure of ["file", "quota"] as const) {
    const s = await fixture(t)
    const plan = await s.router.prepare(tool, s.args)
    if (failure === "file") await writeFile(s.image, "changed")
    else s.remaining(0)
    await assert.rejects(s.router.confirm(plan.id, tool, s.args, plan.accountId), /changed|hash|quota|limit/i)
    assert.equal(s.mutations(), 0)
    assert.equal((await s.accounts.operations()).length, 0)
  }
})

test("lost Creative create responses stay blocked across restart without resubmission", async t => {
  const s = await fixture(t)
  s.lose("send")
  const plan = await s.router.prepare(tool, s.args)
  await assert.rejects(s.router.confirm(plan.id, tool, s.args, plan.accountId), /Reconcile/)
  await assert.rejects(s.restart().reconcile(plan.requestId, tool, s.args), /Reconcile/)
  await assert.rejects(s.restart().prepare(tool, s.args), /Reconcile/)
  assert.equal(s.mutations(), 1)
  assert.equal((await s.accounts.operations()).length, 1)
})

test("Creative returned task IDs survive a lost status read and recover on the owning account", async t => {
  const s = await fixture(t)
  s.lose("status")
  const plan = await s.router.prepare(tool, s.args)
  await assert.rejects(s.router.confirm(plan.id, tool, s.args, plan.accountId), /Reconcile/)
  await s.restart().reconcile(plan.requestId, tool, s.args)
  await s.restart().reconcile(plan.requestId, tool, s.args)
  assert.equal(s.mutations(), 1)
  assert.equal((await s.accounts.tasks())[0]?.accountId, s.second.id)
  assert.equal((await s.accounts.operations()).length, 0)
  await assert.rejects(s.router.read("get_task", { task_id: taskId }, s.first.id), /another account/)
})

test("explicit Creative rejection releases an uncreated operation for a fresh quote", async t => {
  const s = await fixture(t)
  s.reject()
  const plan = await s.router.prepare(tool, s.args)
  await assert.rejects(s.router.confirm(plan.id, tool, s.args, plan.accountId), /rejected|403/i)
  assert.equal((await s.accounts.operations()).length, 0)
  await s.restart().prepare(tool, s.args)
  assert.equal(s.mutations(), 1)
})

test("Creative credit rejection selects a fresh eligible account without replaying the rejected create", async t => {
  const s = await fixture(t)
  s.rejectCredits()
  const plan = await s.router.prepare(tool, s.args)
  await assert.rejects(s.router.confirm(plan.id, tool, s.args, plan.accountId), (error: Error) => error.constructor.name === "BalanceChangedError")
  assert.equal((await s.accounts.operations()).length, 0)
  const replacement = await s.router.prepare(tool, s.args, undefined, [plan.accountId])
  assert.equal(replacement.accountId, s.backup.id)
  await s.router.confirm(replacement.id, tool, s.args, replacement.accountId)
  assert.deepEqual(s.submittedAccounts, [s.second.id, s.backup.id])
})

test("owned Creative status and completed reconciliation survive a hosted catalogue outage", async t => {
  const s = await fixture(t)
  const plan = await s.router.prepare(tool, s.args)
  await s.router.confirm(plan.id, tool, s.args, plan.accountId)
  s.hostedDown()
  const restarted = s.restart()
  const result = await restarted.read("get_task", { task_id: taskId }) as { result: { status: string } }
  assert.equal(result.result.status, "SUCCEEDED")
  await restarted.reconcile(plan.requestId, tool, s.args)
  await assert.rejects(restarted.read("get_task", { task_id: taskId, unknown: true }))
  assert.equal(s.mutations(), 1)
})

test("Creative discovery and creation are independent of Agent pricing and hosted catalogue outages", async t => {
  const s = await fixture(t)
  s.pricingDown()
  const catalogue = await s.router.capabilities() as { accounts: { accountId: string; tools: { name: string }[] }[] }
  assert.ok(catalogue.accounts.find(a => a.accountId === s.second.id)?.tools?.some(t => t.name === tool))
  s.hostedDown()
  const plan = await s.restart().prepare(tool, s.args)
  assert.equal(plan.accountId, s.second.id)
  assert.equal(plan.credits, 6)
  assert.equal(s.mutations(), 0)
})
