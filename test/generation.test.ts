import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { Account } from "../src/accounts/types.js"
import { AccountStore } from "../src/accounts/store.js"
import { GenerationPlanner, selectEligibleAccount } from "../src/generation/planner.js"
import type { OAuthManager } from "../src/oauth/manager.js"
import type { MeshyRemote } from "../src/meshy/remote.js"

const account = (id: string, order: number, status: Account["status"] = "connected", enabled = true): Account => ({
  id, label: id, order, status, enabled,
})

test("credit routing picks the first enabled connected account that covers the full estimate", () => {
  const selected = selectEligibleAccount([
    account("low", 0), account("paused", 1, "connected", false),
    account("backup", 2), account("later", 3),
  ], new Map([["low", 19], ["backup", 20], ["later", 500]]), 20)
  assert.equal(selected.id, "backup")
})

test("credit routing refuses when no eligible account covers the estimate", () => {
  assert.throws(() => selectEligibleAccount([
    account("reauth", 0, "reauth_required"), account("low", 1),
  ], new Map([["reauth", 100], ["low", 19]]), 20), /enough credits/i)
})

test("recovery reuses the approved account and request ID without persisting the prompt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-recovery-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const account = await store.add("Primary")
    await store.update(account.id, { status: "connected" })
    const prompt = "a bronze owl with articulated wings"
    const requestId = "b1eb9079-6a62-4430-a383-fc7a9c28068b"
    await store.saveOperation({
      id: requestId, accountId: account.id, requestId, kind: "preview",
      promptHash: createHash("sha256").update(prompt).digest("hex"),
      credits: 20, status: "uncertain", createdAt: new Date().toISOString(),
    })
    let calledWith = ""
    const remote = {
      forAccount: (accountId: string) => ({
        previewTextTo3D: async (_prompt: string, id: string) => {
          assert.equal(accountId, account.id)
          calledWith = id
          return { id: "remote-task-1", status: "PENDING" }
        },
      }),
    } as unknown as MeshyRemote
    const oauth = { withAccountLock: async (_id: string, operation: () => Promise<unknown>) => operation() } as unknown as OAuthManager
    const planner = new GenerationPlanner(store, oauth, remote)
    const task = await planner.reconcileOperation(requestId, prompt)
    assert.equal(task.id, "remote-task-1")
    assert.equal(calledWith, requestId)
    assert.deepEqual(await store.operations(), [])
    assert.equal((await store.tasks())[0]?.accountId, account.id)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("an uncertain submit survives restart, blocks a fresh duplicate, and keeps the same request ID", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-uncertain-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const first = await store.add("First")
    const second = await store.add("Backup")
    await store.update(first.id, { status: "connected" })
    await store.update(second.id, { status: "connected" })
    const calls: Array<{ accountId: string; requestId: string }> = []
    let timeout = true
    const remote = {
      forAccount: (accountId: string) => ({
        getBalance: async () => 100,
        previewTextTo3D: async (_prompt: string, requestId: string) => {
          calls.push({ accountId, requestId })
          if (timeout) throw new Error("Connection closed after submission")
          return { id: "recovered-task", status: "PENDING", model_urls: { glb: "https://assets.meshy.ai/model?signature=secret" } }
        },
      }),
    } as unknown as MeshyRemote
    const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
    const prompt = "a unique tiny brass owl"
    const planner = new GenerationPlanner(store, oauth, remote)
    const plan = await planner.planTextTo3D(prompt)
    const hash = createHash("sha256").update(prompt).digest("hex")
    await assert.rejects(planner.confirmTextTo3D(plan.planId, hash, first.id), /uncertain/i)
    const restarted = new GenerationPlanner(new AccountStore(join(directory, "accounts.json")), oauth, remote)
    await assert.rejects(restarted.planTextTo3D(prompt), /reconcile/i)
    const pending = (await store.operations())[0]!
    timeout = false
    await restarted.reconcileOperation(pending.id, prompt)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0], calls[1])
    assert.equal(calls[0]?.accountId, first.id)
    assert.equal((await store.tasks())[0]?.accountId, first.id)
    const saved = await import("node:fs/promises").then((fs) => fs.readFile(join(directory, "accounts.json"), "utf8"))
    assert.equal(saved.includes(prompt), false)
    assert.equal(saved.includes("signature="), false)
    await restarted.reconcileOperation(pending.id, prompt)
    assert.equal(calls.length, 2, "completed operation must not call Meshy again")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("stale balance, wrong confirmation, and a consumed plan cannot create another task", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-approval-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const account = await store.add("First")
    await store.update(account.id, { status: "connected" })
    let balance = 100
    let creates = 0
    const remote = { forAccount: () => ({
      getBalance: async () => balance,
      previewTextTo3D: async () => { creates++; return { id: "created", status: "PENDING" } },
    }) } as unknown as MeshyRemote
    const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
    const planner = new GenerationPlanner(store, oauth, remote)
    const prompt = "a tiny owl"
    const hash = createHash("sha256").update(prompt).digest("hex")
    const plan = await planner.planTextTo3D(prompt)
    await assert.rejects(planner.confirmTextTo3D(plan.planId, "wrong hash", account.id), /invalid|match/i)
    balance = 0
    await assert.rejects(planner.confirmTextTo3D(plan.planId, hash, account.id), /balance changed/i)
    assert.equal(creates, 0)
    balance = 100
    const nextPlan = await planner.planTextTo3D(prompt)
    await planner.confirmTextTo3D(nextPlan.planId, hash, account.id)
    await assert.rejects(planner.confirmTextTo3D(nextPlan.planId, hash, account.id), /invalid|expired|used/i)
    assert.equal(creates, 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("refine, status, and downloads stay on the original account after its priority changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-ownership-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const first = await store.add("First")
    const backup = await store.add("Backup")
    await store.update(first.id, { status: "connected" })
    await store.update(backup.id, { status: "connected" })
    const calls: string[] = []
    const remote = { forAccount: (id: string) => ({
      getBalance: async () => 100,
      previewTextTo3D: async () => ({ id: "preview", status: "PENDING" }),
      getTask: async (taskId: string) => { calls.push(`status:${id}`); return { id: taskId, status: "SUCCEEDED" } },
      refineTextTo3D: async () => { calls.push(`refine:${id}`); return { id: "refined", status: "PENDING" } },
      getBalanceInfo: async () => ({ balance: 100, prices: {} }),
      listTools: async () => [{ name: "download_model", inputSchema: { type: "object", properties: { task_id: { type: "string" }, format: { type: "string", enum: ["glb"] } }, required: ["task_id", "format"], additionalProperties: false } }],
      invoke: async (name: string, args: Record<string, unknown>) => { assert.equal(name, "download_model"); assert.deepEqual(args, { task_id: "refined", format: "glb" }); calls.push(`download:${id}`); return { url: "https://assets.meshy.ai/refined.glb?Expires=123" } },
    }) } as unknown as MeshyRemote
    const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
    const planner = new GenerationPlanner(store, oauth, remote)
    const prompt = "a wooden owl"
    const plan = await planner.planTextTo3D(prompt)
    await planner.confirmTextTo3D(plan.planId, plan.promptHash, first.id)
    await store.update(backup.id, { order: 0 })
    await planner.getTask("preview")
    const refine = await planner.planRefineTextTo3D("preview", "polished wood")
    assert.equal(refine.accountId, first.id)
    await planner.confirmRefineTextTo3D(refine.planId, refine.promptHash, first.id)
    await planner.downloadLink("refined", first.id)
    assert.ok(calls.length >= 4)
    assert.ok(calls.every((call) => call.endsWith(first.id)))
    assert.equal((await store.tasks()).find((item) => item.id === "preview")?.refinedTaskId, "refined")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("expired plans and invalid estimates fail closed", async () => {
  assert.throws(() => selectEligibleAccount([account("a", 0)], new Map([["a", 100]]), NaN), /estimate/i)
  const directory = await mkdtemp(join(tmpdir(), "meshy-expiry-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const first = await store.add("First")
    await store.update(first.id, { status: "connected" })
    let now = Date.now()
    const remote = { forAccount: () => ({ getBalance: async () => 100, previewTextTo3D: async () => { throw new Error("must not create") } }) } as unknown as MeshyRemote
    const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
    const planner = new GenerationPlanner(store, oauth, remote, () => now)
    const plan = await planner.planTextTo3D("a little owl")
    now += 600_000
    await assert.rejects(planner.confirmTextTo3D(plan.planId, plan.promptHash, first.id), /expired/i)
    assert.deepEqual(await store.operations(), [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("uncertain refinement survives restart and cannot move or replay after duplicate protection ends", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-refine-recovery-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const first = await store.add("Original")
    const backup = await store.add("Backup")
    await store.update(first.id, { status: "connected" })
    await store.update(backup.id, { status: "connected" })
    await store.saveTask({ id: "preview", accountId: first.id, requestId: "preview-request", promptHash: "preview-hash", status: "SUCCEEDED", stage: "preview", createdAt: new Date().toISOString() })
    let now = Date.now()
    let balance = 10
    let uncertain = true
    const calls: Array<{ accountId: string; requestId: string; prompt: string; previewId: string }> = []
    const remote = { forAccount: (accountId: string) => ({
      getBalance: async () => balance,
      getTask: async (id: string) => ({ id, status: "SUCCEEDED" }),
      refineTextTo3D: async (previewId: string, prompt: string, requestId: string) => {
        calls.push({ accountId, requestId, prompt, previewId })
        if (uncertain) throw new Error("Lost refinement response")
        return { id: "recovered-refinement", status: "PENDING" }
      },
    }) } as unknown as MeshyRemote
    const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
    const planner = new GenerationPlanner(store, oauth, remote, () => now)
    const plan = await planner.planRefineTextTo3D("preview", "polished copper")
    balance = 9
    await assert.rejects(planner.confirmRefineTextTo3D(plan.planId, plan.promptHash, first.id), /balance changed/i)
    assert.equal(calls.length, 0)
    balance = 10
    const approved = await planner.planRefineTextTo3D("preview", "polished copper")
    await assert.rejects(planner.confirmRefineTextTo3D(approved.planId, approved.promptHash, first.id), /uncertain/i)
    await store.update(backup.id, { order: 0 })
    const restarted = new GenerationPlanner(new AccountStore(join(directory, "accounts.json")), oauth, remote, () => now)
    const operation = (await store.operations())[0]!
    await assert.rejects(store.remove(first.id), /unfinished/i)
    await assert.rejects(restarted.planRefineTextTo3D("preview", "polished copper"), /reconcile/i)
    await assert.rejects(restarted.reconcileOperation(operation.id, "different texture"), /match/i)
    now += 29 * 24 * 60 * 60_000
    await assert.rejects(restarted.reconcileOperation(operation.id, "polished copper"), /window/i)
    assert.equal(calls.length, 1)
    now -= 24 * 60 * 60_000
    uncertain = false
    balance = 0 // The original request may already have consumed the credits.
    await restarted.reconcileOperation(operation.id, "polished copper")
    assert.deepEqual(calls[0], calls[1])
    assert.equal(calls[1]?.accountId, first.id)
    assert.equal((await store.tasks()).find((task) => task.id === "preview")?.refinedTaskId, "recovered-refinement")
    assert.deepEqual(await store.operations(), [])
    await assert.rejects(restarted.planRefineTextTo3D("preview", "polished copper"), /already/i)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
