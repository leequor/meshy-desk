import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { AccountStore } from "../src/accounts/store.js"

test("account store persists ordered accounts without secrets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-store-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const first = await store.add("Primary")
    const second = await store.add("Backup")
    await store.update(second.id, { order: 0, enabled: false, label: "Paused backup" })
    assert.deepEqual((await store.list()).map(({ label, order, enabled }) => ({ label, order, enabled })), [
      { label: "Paused backup", order: 0, enabled: false },
      { label: "Primary", order: 1, enabled: true },
    ])
    const saved = await readFile(join(directory, "accounts.json"), "utf8")
    assert.equal(saved.includes("access_token"), false)
    assert.equal((await store.remove(first.id)).id, first.id)
    assert.equal((await store.list()).length, 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("account store rejects blank labels and nonexistent IDs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-store-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    await assert.rejects(store.add("  "), /label/i)
    await assert.rejects(store.update("missing", { enabled: false }), /not found/i)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("account store refuses to remove an account with an unresolved submission", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-store-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const account = await store.add("Primary")
    await store.saveOperation({
      id: "b1eb9079-6a62-4430-a383-fc7a9c28068b",
      accountId: account.id,
      requestId: "b1eb9079-6a62-4430-a383-fc7a9c28068b",
      kind: "preview",
      promptHash: "a".repeat(64),
      credits: 20,
      status: "uncertain",
      createdAt: new Date().toISOString(),
    })
    await assert.rejects(store.remove(account.id), /unfinished task/i)
    assert.equal((await store.list()).length, 1)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("reordering in either direction persists exact priority and task ownership is immutable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-store-"))
  try {
    const store = new AccountStore(join(directory, "accounts.json"))
    const a = await store.add("A")
    const b = await store.add("B")
    const c = await store.add("C")
    await store.update(a.id, { order: 2 })
    assert.deepEqual((await store.list()).map((item) => item.label), ["B", "C", "A"])
    await store.update(a.id, { order: 0 })
    assert.deepEqual((await store.list()).map((item) => item.label), ["A", "B", "C"])
    const task = { id: "model-1", accountId: a.id, requestId: "request-1", promptHash: "a".repeat(64), status: "PENDING", createdAt: new Date().toISOString() }
    await store.saveTask(task)
    await assert.rejects(store.saveTask({ ...task, accountId: b.id }), /ownership/i)
    await assert.rejects(store.remove(a.id), /unfinished task/i)
    assert.equal((await store.tasks())[0]?.accountId, a.id)
    assert.equal((await store.list()).find((item) => item.id === c.id)?.order, 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
