import assert from "node:assert/strict"
import { mkdtemp, readFile, writeFile, mkdir, rm, unlink } from "node:fs/promises"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import test from "node:test"
import { AccountStore } from "../src/accounts/store.js"
import { MeshyDownloads } from "../src/meshy/downloads.js"
import type { MeshyRouter } from "../src/generation/router.js"
import { MeshyRemoteError } from "../src/meshy/remote.js"
import { convertLocalGlb } from "../src/meshy/viewer-export.js"
import { parseGLB } from "../src/meshy/roblox-glb.js"

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ZkAAAAASUVORK5CYII=", "base64")
const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [] }], scene: 0 }).padEnd(96, " "))
const glb = Buffer.alloc(20 + json.length)
glb.write("glTF"); glb.writeUInt32LE(2, 4); glb.writeUInt32LE(glb.length, 8); glb.writeUInt32LE(json.length, 12); glb.writeUInt32LE(0x4e4f534a, 16); json.copy(glb, 20)

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), "meshy-downloads-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const owner = await accounts.add("Owner"), other = await accounts.add("Other")
  await accounts.update(owner.id, { status: "connected" })
  await accounts.update(other.id, { status: "connected" })
  const stateFile = join(directory, "downloads.json"), output = join(directory, "outputs")
  let now = Date.parse("2026-12-06T07:00:00Z"), exports = 0, failExport = false, invalidFile = false, rejected = false
  let hold: (() => Promise<void>) | undefined
  let holdPlan: (() => Promise<void>) | undefined
  const results = new Map<string, Record<string, unknown>>()
  const reads: string[] = []
  const router = {
    read: async (_tool: string, args: { task_id: string }, accountId: string) => { assert.equal(accountId, owner.id); reads.push(args.task_id); return { accountId, result: results.get(args.task_id) } },
    prepare: async (tool: string, args: { task_id: string; format: string }, accountId: string) => { assert.equal(tool, "download_model"); assert.equal(accountId, owner.id); assert.equal(args.format, "glb"); await holdPlan?.(); return { id: "export-plan", accountId, requestId: "export-operation" } },
    confirm: async () => { exports++; await hold?.(); if (rejected) throw new MeshyRemoteError("rejected", "Meshy requires a plan upgrade for this operation"); if (failExport) throw new Error("Meshy may have accepted download_model. Reconcile operation export-operation"); return { accountId: owner.id, result: { url: "https://assets.meshy.ai/output.glb?Signature=private-signed-value" } } },
  } as unknown as Pick<MeshyRouter, "read" | "prepare" | "confirm">
  const fetchFn: typeof fetch = async (url, init) => { assert.equal(new Headers(init?.headers).has("Authorization"), false); return new Response(invalidFile ? png : String(url).includes("output.glb") ? glb : png) }
  const restart = () => new MeshyDownloads(stateFile, output, accounts, router, fetchFn, () => now, undefined, undefined, directory)
  const worker = restart()
  const add = async (id: string, image = false, imported = false) => {
    await accounts.saveTask({ id, accountId: owner.id, requestId: imported ? `imported:${id}` : `generation-${id}`, promptHash: "", status: "PENDING", createdAt: new Date(now + 1).toISOString(), tool: image ? "text_to_image" : "text_to_3d_refine" })
    results.set(id, { task_id: id, status: "SUCCEEDED", task_type: image ? "image" : "model", ...(image ? { image_urls: ["https://assets.meshy.ai/one.png"] } : { formats: ["glb"] }) })
  }
  return { directory, accounts, owner, stateFile, output, results, reads, router, restart, worker, add, exports: () => exports, failExport: () => { failExport = true }, rejectExport: () => { rejected = true }, holdExport: (fn: () => Promise<void>) => { hold = fn }, holdPrepare: (fn: () => Promise<void>) => { holdPlan = fn }, invalidFile: () => { invalidFile = true }, later: () => { now += 3600000 } }
}

test("normal-browser captures import the exact original on its recorded account without another remote export", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("browser-rig")
  await s.accounts.saveTask({ ...(await s.accounts.tasks())[0]!, status: "SUCCEEDED", tool: "rig_model", taskType: "rigging" })
  const bytes = await readFile(new URL("../../artifacts/meshy/khronos-fox-original.glb", import.meta.url))
  const digest = createHash("sha256").update(bytes).digest("hex")
  await Reflect.apply(s.worker.enqueue, s.worker, ["browser-rig", "browser"])
  await s.worker.runOnce()
  assert.equal(s.exports(), 0, "waiting for the companion must not request another paid export")
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "waiting")
  const source = join(s.directory, `meshy-desk-browser-rig-${digest}.glb`)
  await writeFile(source, bytes)
  const worker = new MeshyDownloads(s.stateFile, s.output, s.accounts, s.router, fetch, Date.now, undefined, async (path, destination) => {
    assert.deepEqual(await readFile(path), bytes)
    await writeFile(destination, bytes)
    return { path: destination, bytes: bytes.length, sha256: digest }
  }, s.directory)
  await worker.runOnce()
  const job = (await worker.snapshot()).jobs[0]!
  assert.equal(job.status, "saved")
  assert.equal(job.method, "browser")
  assert.equal(job.accountId, s.owner.id)
  assert.equal(job.files.length, 2)
  assert.deepEqual(await readFile(job.files[0]!.path), bytes)
  assert.deepEqual(await readFile(source), bytes, "browser's original download must remain intact")
  assert.equal(s.reads.length, 0, "local capture import must work without a fresh website or hosted session")
  await s.restart().runOnce()
  assert.equal(s.exports(), 0)
  assert.doesNotMatch(await readFile(s.stateFile, "utf8"), /https:|Bearer/)
})

test("browser imports reject a mismatched hash and a static preview for a rig while retaining user files", async t => {
  for (const validHash of [false, true]) {
    const s = await fixture(t)
    await s.worker.snapshot(); await s.add("wrong-rig")
    await s.accounts.saveTask({ ...(await s.accounts.tasks())[0]!, status: "SUCCEEDED", tool: "rig_model", taskType: "rigging" })
    const digest = validHash ? createHash("sha256").update(glb).digest("hex") : "b".repeat(64)
    const source = join(s.directory, `meshy-desk-wrong-rig-${digest}.glb`)
    await writeFile(source, glb)
    await Reflect.apply(s.worker.enqueue, s.worker, ["wrong-rig", "browser"])
    const worker = new MeshyDownloads(s.stateFile, s.output, s.accounts, s.router, fetch, Date.now, undefined, undefined, s.directory)
    await worker.runOnce()
    const job = (await worker.snapshot()).jobs[0]!
    assert.equal(job.status, "blocked")
    assert.equal(job.files.length, 0)
    assert.match(job.message!, validHash ? /rig|skeleton|skin/i : /hash|digest/i)
    assert.deepEqual(await readFile(source), glb)
    assert.equal(s.exports(), 0)
  }
})

test("a browser rig capture without joint weights cannot be reported saved", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("broken-skin")
  await s.accounts.saveTask({ ...(await s.accounts.tasks())[0]!, status: "SUCCEEDED", tool: "rig_model", taskType: "rigging" })
  const bytes = await readFile(new URL("../../artifacts/meshy/khronos-fox-original.glb", import.meta.url))
  const offset = bytes.indexOf('"WEIGHTS_0"')
  assert.ok(offset > 0)
  bytes.write('"MISSING_0"', offset)
  const digest = createHash("sha256").update(bytes).digest("hex")
  await writeFile(join(s.directory, `meshy-desk-broken-skin-${digest}.glb`), bytes)
  await s.worker.enqueue("broken-skin", "browser")
  const worker = new MeshyDownloads(s.stateFile, s.output, s.accounts, s.router, fetch, Date.now, undefined, undefined, s.directory)
  await worker.runOnce()
  const job = (await worker.snapshot()).jobs[0]!
  assert.equal(job.status, "blocked")
  assert.equal(job.files.length, 0)
  assert.match(job.message!, /WEIGHTS|skin|rig/i)
})

test("switching to browser capture during a pending task read or quote prevents the old export", async t => {
  for (const boundary of ["read", "prepare"] as const) {
    const s = await fixture(t)
    await s.worker.snapshot(); await s.add("switch-model")
    await s.accounts.saveTask({ ...(await s.accounts.tasks())[0]!, status: "SUCCEEDED", taskType: "model" })
    let began!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { began = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const router = { ...s.router, [boundary]: async (...args: unknown[]) => {
      began(); await gate
      return Reflect.apply(s.router[boundary], s.router, args)
    } }
    const worker = new MeshyDownloads(s.stateFile, s.output, s.accounts, router, fetch, Date.now)
    const running = worker.runOnce()
    await started
    try { await worker.enqueue("switch-model", "browser") }
    finally { release(); await running }
    const job = (await worker.snapshot()).jobs[0]!
    assert.equal(job.method, "browser", boundary)
    assert.equal(job.status, "waiting", boundary)
    assert.equal(s.exports(), 0, boundary)
  }
})

test("browser and official imports recover a converted copy published before the final checkpoint", async t => {
  const original = await readFile(new URL("../../artifacts/meshy/khronos-fox-original.glb", import.meta.url))
  const converted = await readFile(new URL("../../artifacts/meshy/khronos-fox-roblox.glb", import.meta.url))
  for (const method of ["browser", "official"] as const) {
    const s = await fixture(t)
    await s.worker.snapshot(); await s.add("resume-rig")
    await s.accounts.saveTask({ ...(await s.accounts.tasks())[0]!, status: "SUCCEEDED", tool: "rig_model", taskType: "rigging" })
    const folder = join(s.output, s.owner.id, "resume-rig")
    await mkdir(folder, { recursive: true })
    const originalPath = join(folder, "model.glb"), convertedPath = join(folder, "model-roblox.glb")
    await writeFile(originalPath, original)
    await writeFile(convertedPath, converted)
    await s.worker.enqueue("resume-rig", "browser")
    const state = await s.worker.snapshot()
    Object.assign(state.jobs[0]!, { status: "requesting", method, files: [{ path: originalPath, bytes: original.length, sha256: createHash("sha256").update(original).digest("hex") }] })
    await writeFile(s.stateFile, JSON.stringify(state))
    // The browser's source may already be moved, and the official link may have expired.
    const worker = new MeshyDownloads(s.stateFile, s.output, s.accounts, s.router, fetch, Date.now, undefined, convertLocalGlb, s.directory)
    await worker.runOnce()
    const recovered = (await worker.snapshot()).jobs[0]!
    assert.equal(recovered.status, "saved", method)
    assert.equal(recovered.method, method)
    assert.equal(recovered.files.length, 2)
    assert.equal(recovered.files[1]!.path, convertedPath)
    assert.deepEqual(await readFile(convertedPath), converted)
    assert.equal(s.exports(), 0)
    assert.deepEqual(s.reads, [])
  }
})

test("a redirected browser capture folder persists and imports without remote calls", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("redirected-rig")
  await s.accounts.saveTask({ ...(await s.accounts.tasks())[0]!, status: "SUCCEEDED", tool: "rig_model", taskType: "rigging" })
  const inbox = join(s.directory, "Browser Downloads 中文")
  await mkdir(inbox)
  await s.worker.configure(undefined, inbox)
  await s.worker.enqueue("redirected-rig", "browser")
  assert.equal((await s.restart().snapshot()).captureDirectory, inbox)
  await s.restart().runOnce()
  assert.match((await s.worker.snapshot()).jobs[0]!.message!, /Browser Downloads 中文/)
  const bytes = await readFile(new URL("../../artifacts/meshy/khronos-fox-original.glb", import.meta.url))
  const digest = createHash("sha256").update(bytes).digest("hex")
  await writeFile(join(inbox, `meshy-desk-redirected-rig-${digest}.glb`), bytes)
  await s.restart().runOnce()
  assert.equal((await s.worker.snapshot()).jobs[0]!.status, "saved")
  assert.equal(s.exports(), 0)
  assert.deepEqual(s.reads, [])
  for (const path of ["relative/folder", s.stateFile]) await assert.rejects(s.worker.configure(undefined, path), /absolute|directory/)
  assert.equal((await s.worker.snapshot()).captureDirectory, inbox)
})

test("browser recovery rejects a changed checkpoint and preserves an unrelated converted destination", async t => {
  for (const changedOriginal of [false, true]) {
    const s = await fixture(t)
    await s.worker.snapshot(); await s.add("recovery-conflict")
    await s.accounts.saveTask({ ...(await s.accounts.tasks())[0]!, status: "SUCCEEDED", tool: "rig_model", taskType: "rigging" })
    const bytes = await readFile(new URL("../../artifacts/meshy/khronos-fox-original.glb", import.meta.url))
    const digest = createHash("sha256").update(bytes).digest("hex")
    const capturePath = join(s.directory, `meshy-desk-recovery-conflict-${digest}.glb`)
    await writeFile(capturePath, bytes)
    await s.worker.enqueue("recovery-conflict", "browser")
    const worker = new MeshyDownloads(s.stateFile, s.output, s.accounts, s.router, fetch, Date.now, undefined, undefined, s.directory)
    await worker.runOnce()
    const state = await worker.snapshot(), originalPath = state.jobs[0]!.files[0]!.path
    const convertedPath = join(s.output, s.owner.id, "recovery-conflict", "model-roblox.glb")
    await writeFile(convertedPath, "user file")
    if (changedOriginal) {
      const changed = Buffer.from(bytes)
      changed[0] = changed[0]! ^ 1
      await writeFile(originalPath, changed)
    }
    state.jobs[0]!.status = "requesting"
    await writeFile(s.stateFile, JSON.stringify(state))
    await unlink(capturePath)
    const recovered = new MeshyDownloads(s.stateFile, s.output, s.accounts, s.router, fetch, Date.now, undefined, convertLocalGlb, s.directory)
    await recovered.runOnce()
    const job = (await recovered.snapshot()).jobs[0]!
    assert.equal(job.status, changedOriginal ? "blocked" : "saved")
    assert.match(job.message!, changedOriginal ? /checkpoint/ : /conversion/i)
    assert.equal(job.files.length, 1)
    assert.equal(await readFile(convertedPath, "utf8"), "user file")
    assert.equal(s.exports(), 0)
  }
})

test("browser imports validate referenced weight accessors before publishing the original", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("bad-weight")
  await s.accounts.saveTask({ ...(await s.accounts.tasks())[0]!, status: "SUCCEEDED", tool: "rig_model", taskType: "rigging" })
  const source = await readFile(new URL("../../artifacts/meshy/khronos-fox-original.glb", import.meta.url))
  const { json: document, bin } = parseGLB(source)
  document.meshes[0].primitives[0].attributes.WEIGHTS_0 = 1000000
  const text = JSON.stringify(document), json = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4, " "))
  const bytes = Buffer.alloc(28 + json.length + bin.length)
  bytes.write("glTF"); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8)
  bytes.writeUInt32LE(json.length, 12); bytes.writeUInt32LE(0x4e4f534a, 16); json.copy(bytes, 20)
  bytes.writeUInt32LE(bin.length, 20 + json.length); bytes.writeUInt32LE(0x004e4942, 24 + json.length); bytes.set(bin, 28 + json.length)
  const digest = createHash("sha256").update(bytes).digest("hex")
  await writeFile(join(s.directory, `meshy-desk-bad-weight-${digest}.glb`), bytes)
  await s.worker.enqueue("bad-weight", "browser")
  const worker = new MeshyDownloads(s.stateFile, s.output, s.accounts, s.router, fetch, Date.now, undefined, undefined, s.directory)
  await worker.runOnce()
  const job = (await worker.snapshot()).jobs[0]!
  assert.equal(job.status, "blocked")
  assert.equal(job.files.length, 0)
  assert.match(job.message!, /accessor|WEIGHTS/i)
})

test("new generated images and official models save automatically with owner binding and no duplicate exports", async t => {
  const s = await fixture(t)
  await s.worker.snapshot()
  await s.add("new-model")
  await s.add("new-image", true)
  await s.add("imported-model", false, true)
  await Promise.all([s.worker.runOnce(), s.worker.runOnce()])
  const state = await s.worker.snapshot()
  assert.equal(state.jobs.length, 2)
  assert.ok(state.jobs.every(job => job.status === "saved" && job.accountId === s.owner.id && job.files.length === 1))
  assert.equal(s.exports(), 1)
  const model = state.jobs.find(job => job.taskId === "new-model")!
  assert.deepEqual(await readFile(model.files[0]!.path), glb)
  assert.match(model.files[0]!.path, /\.glb$/)
  assert.match(model.files[0]!.sha256, /^[a-f0-9]{64}$/)
  await s.restart().runOnce()
  assert.equal(s.exports(), 1)
  assert.doesNotMatch(await readFile(s.stateFile, "utf8"), /https:|private-signed-value/)
})

test("lost export responses stay inspectable through restart and never consume allowance twice", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("uncertain-model"); s.failExport()
  await s.worker.runOnce()
  const job = (await s.worker.snapshot()).jobs[0]!
  assert.equal(job.status, "review")
  assert.equal(job.operationId, "export-operation")
  await s.restart().runOnce()
  await s.restart().enqueue("uncertain-model")
  await s.restart().runOnce()
  assert.equal(s.exports(), 1)
})

test("automatic saving waits for completion, persists pause and permits explicit existing task queueing", async t => {
  const s = await fixture(t)
  await s.add("older-image", true)
  s.later(); await s.worker.snapshot(); await s.worker.runOnce()
  assert.equal((await s.worker.snapshot()).jobs.length, 0)
  await s.worker.enqueue("older-image")
  s.results.get("older-image")!.status = "IN_PROGRESS"
  await s.worker.runOnce()
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "waiting")
  await s.worker.configure(false)
  s.results.get("older-image")!.status = "SUCCEEDED"
  await s.restart().runOnce()
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "waiting")
  await s.worker.configure(true); await s.worker.runOnce()
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "saved")
  await assert.rejects(s.worker.enqueue("../foreign"))
  await assert.rejects(s.worker.enqueue("unknown-task"))
})

test("existing output files are never overwritten and unusable GLB bytes are not reported ready", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("invalid-model"); s.invalidFile()
  await s.worker.runOnce()
  assert.notEqual((await s.worker.snapshot()).jobs[0]?.status, "saved")
  assert.equal((await s.worker.snapshot()).jobs[0]?.files.length, 0)
  assert.equal(s.exports(), 1)
  await s.restart().runOnce()
  assert.equal(s.exports(), 1)
  await s.add("existing-image", true)
  const destination = join(s.output, s.owner.id, "existing-image", "image-1.png")
  await mkdir(join(s.output, s.owner.id, "existing-image"), { recursive: true })
  await writeFile(destination, "user file")
  await s.worker.runOnce()
  assert.equal(await readFile(destination, "utf8"), "user file")
  assert.equal((await s.worker.snapshot()).jobs.find(job => job.taskId === "existing-image")?.status, "blocked")
})

test("download status and persistent pause remain responsive while a remote export is slow", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("slow-model")
  let release!: () => void, started!: () => void
  const began = new Promise<void>(resolve => { started = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  s.holdExport(async () => { started(); await blocked })
  const running = s.worker.runOnce()
  await began
  try {
    const state = await Promise.race([s.worker.snapshot(), new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("Download status blocked behind the remote export")), 500); timer.unref() })])
    assert.equal(state.jobs[0]?.status, "requesting")
    await s.worker.configure(false)
    await s.add("queued-while-exporting", true)
    await s.worker.enqueue("queued-while-exporting")
  } finally { release(); await running }
  const persisted = await s.restart().snapshot()
  assert.equal(persisted.enabled, false)
  assert.equal(persisted.jobs.find(job => job.taskId === "queued-while-exporting")?.status, "waiting")
})

test("plan rejection stays blocked and interrupted export checkpoints cannot request twice", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("plan-model"); s.rejectExport()
  await s.worker.runOnce()
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "blocked")
  const state = await s.worker.snapshot()
  state.jobs[0]!.status = "requesting"
  await writeFile(s.stateFile, JSON.stringify(state))
  await s.restart().runOnce()
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "review")
  assert.equal(s.exports(), 1)
  await s.add("no-download-entitlement")
  delete s.results.get("no-download-entitlement")!.formats
  await s.worker.runOnce()
  assert.equal((await s.worker.snapshot()).jobs.find(job => job.taskId === "no-download-entitlement")?.status, "blocked")
  assert.equal(s.exports(), 1)
  s.results.get("no-download-entitlement")!.formats = ["glb"]
  await s.worker.enqueue("no-download-entitlement")
  assert.equal((await s.worker.snapshot()).jobs.find(job => job.taskId === "no-download-entitlement")?.status, "waiting")
})

test("enabling automatic downloads starts background completion checks without a foreground status request", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("background-image", true)
  t.after(() => s.worker.close())
  const saved = new Promise<void>(resolve => {
    const interval = setInterval(() => { void s.worker.snapshot().then(state => { if (state.jobs.some(job => job.status === "saved")) { clearInterval(interval); resolve() } }) }, 10)
    t.after(async () => { clearInterval(interval) })
  })
  await s.worker.start()
  await Promise.race([saved, new Promise<never>((_, reject) => { const timer = setTimeout(() => reject(new Error("Background saving did not run")), 1500); timer.unref() })])
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "saved")
  await s.worker.close()
})

test("viewer captures stay on the owning task and resume without an allowance-consuming export", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("viewer-model")
  delete s.results.get("viewer-model")!.formats
  let captures = 0
  const worker = new MeshyDownloads(s.stateFile, s.output, s.accounts, {
    read: async (_tool: string, args: Record<string, unknown>, accountId?: string) => ({ accountId, result: s.results.get(String(args.task_id)) }),
    prepare: async () => { throw new Error("Viewer capture must not request an official export") },
    confirm: async () => { throw new Error("Viewer capture must not consume an export allowance") },
  } as unknown as Pick<MeshyRouter, "read" | "prepare" | "confirm">, fetch, Date.now, async (taskId, accountId, folder) => {
    assert.equal(taskId, "viewer-model"); assert.equal(accountId, s.owner.id); assert.equal(folder, join(s.output, s.owner.id, taskId)); captures++
    return { files: [{ path: join(folder, "model-roblox.glb"), bytes: 20, sha256: "a".repeat(64) }] }
  })
  await worker.runOnce()
  const state = await worker.snapshot()
  assert.equal(state.jobs[0]?.status, "saved")
  assert.equal(state.jobs[0]?.method, "viewer")
  assert.equal(captures, 1)
  state.jobs[0]!.status = "requesting"; state.jobs[0]!.files = []
  await writeFile(s.stateFile, JSON.stringify(state))
  await worker.runOnce()
  assert.equal((await worker.snapshot()).jobs[0]?.status, "saved")
  assert.equal(captures, 2)
  assert.equal(s.exports(), 0)
})

test("model destinations are checked before export and matching images recover after a missing checkpoint", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("user-owned-file")
  const folder = join(s.output, s.owner.id, "user-owned-file")
  await mkdir(folder, { recursive: true }); await writeFile(join(folder, "model.glb"), "user file")
  await s.worker.runOnce()
  assert.equal(s.exports(), 0)
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "blocked")
  await s.add("image-published-before-checkpoint", true)
  const imageFolder = join(s.output, s.owner.id, "image-published-before-checkpoint")
  await mkdir(imageFolder, { recursive: true }); await writeFile(join(imageFolder, "image-1.png"), png)
  await s.worker.runOnce()
  assert.equal((await s.worker.snapshot()).jobs.find(job => job.taskId === "image-published-before-checkpoint")?.status, "saved")
})

test("pausing while a quote is pending prevents its allowance-consuming confirmation", async t => {
  const s = await fixture(t)
  await s.worker.snapshot(); await s.add("paused-before-confirm")
  let release!: () => void, started!: () => void
  const gate = new Promise<void>(resolve => { release = resolve }), began = new Promise<void>(resolve => { started = resolve })
  s.holdPrepare(async () => { started(); await gate })
  const running = s.worker.runOnce()
  await began
  try { await s.worker.configure(false) } finally { release(); await running }
  assert.equal(s.exports(), 0)
  assert.equal((await s.worker.snapshot()).jobs[0]?.status, "waiting")
})
