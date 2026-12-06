import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"
import type { Page } from "playwright-core"
import type { MeshyWebSessions } from "../src/meshy/web-session.js"
import { MeshyViewerExport, publishModel } from "../src/meshy/viewer-export.js"
import { parseGLB } from "../src/meshy/roblox-glb.js"

function glb() {
  const text = JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [] }], scene: 0 })
  const json = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4, " "))
  const bytes = Buffer.alloc(20 + json.length)
  bytes.write("glTF"); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8)
  bytes.writeUInt32LE(json.length, 12); bytes.writeUInt32LE(0x4e4f534a, 16); json.copy(bytes, 20)
  return bytes
}

test("captured models publish without overwrite, with validated bytes and matching-file recovery", async t => {
  const root = await mkdtemp(join(tmpdir(), "meshy-viewer-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, "model-viewer.glb"), bytes = glb()
  const first = await publishModel(bytes, path)
  assert.equal(first.sha256, createHash("sha256").update(bytes).digest("hex"))
  assert.deepEqual(await publishModel(bytes, path), first)
  const changed = Buffer.from(bytes); changed[30] = changed[30] === 32 ? 33 : 32
  await assert.rejects(publishModel(changed, path))
  assert.deepEqual(await readFile(path), bytes)
  await assert.rejects(publishModel(Buffer.from("MESHY.AI encrypted"), join(root, "invalid.glb")))
})

test("browser delivery requires the requested model response and preserves account/task binding", async t => {
  const root = await mkdtemp(join(tmpdir(), "meshy-viewer-binding-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bytes = await readFile(new URL("../../artifacts/meshy/khronos-fox-original.glb", import.meta.url)), digest = createHash("sha256").update(bytes).digest("hex")
  for (const [allowed, taskType, sidebar] of [[true, "model", "model"], [true, "rigging", "animate"], [true, "animation", "animate"], [false, "model", "model"]] as const) {
    let binding: (source: unknown, input: unknown) => Promise<void>
    let responseListener: (response: unknown) => void
    const frame = {}
    const page = {
      context: () => ({ route: async () => undefined }),
      on: (name: string, listener: typeof responseListener) => { if (name === "response") responseListener = listener },
      once: () => undefined,
      mainFrame: () => frame,
      exposeBinding: async (_name: string, handler: typeof binding) => { binding = handler },
      addInitScript: async ({ content }: { content: string }) => { assert.match(content, /"taskId":"owned-task"/); assert.doesNotMatch(content, /Bearer /) },
      goto: async (url: string) => {
        assert.equal(url, `https://www.meshy.ai/workspace?sidebar=${sidebar}&select_task=owned-task`)
        if (allowed) responseListener({ ok: () => true, url: () => "https://assets.meshy.ai/misc/cdn-models/owned-task/model.glb" })
        for (const name of ["original", "roblox"]) {
          try { await binding({ page, frame }, { digest, name, kind: "glb", offset: 0, total: bytes.length, data: bytes.toString("base64") }) }
          catch { break }
        }
      },
    } as unknown as Page
    const sessions = { has: () => true, withViewer: async (accountId: string, action: (page: Page) => Promise<unknown>) => { assert.equal(accountId, "owner"); return action(page) } } as unknown as Pick<MeshyWebSessions, "has" | "withViewer">
    const pending = new MeshyViewerExport(sessions).save("owned-task", "owner", join(root, `${taskType}-${allowed}`), { task_type: taskType })
    if (!allowed) { await assert.rejects(pending, /did not match/); continue }
    const result = await pending
    assert.equal(result.files.length, 2)
    assert.ok(result.files.every(file => file.sha256 === digest))
  }
  const unlinked = new MeshyViewerExport({ has: () => false, withViewer: async () => { throw new Error("An unlinked account must not open a browser") } })
  await assert.rejects(unlinked.save("owned-task", "owner", root), /Connect Agent/)
})

test("textured rig capture skips an animation helper before locking onto the complete character", async t => {
  const root = await mkdtemp(join(tmpdir(), "meshy-complete-rig-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const character = await readFile(new URL("../../artifacts/meshy/khronos-fox-original.glb", import.meta.url))
  const { json, bin } = parseGLB(character)
  delete json.images; delete json.textures; delete json.materials
  for (const mesh of json.meshes) for (const primitive of mesh.primitives) delete primitive.material
  const text = Buffer.from(JSON.stringify(json)), length = Math.ceil(text.length / 4) * 4
  const helper = Buffer.alloc(28 + length + bin.length, 0)
  helper.write("glTF"); helper.writeUInt32LE(2, 4); helper.writeUInt32LE(helper.length, 8)
  helper.writeUInt32LE(length, 12); helper.writeUInt32LE(0x4e4f534a, 16); helper.fill(32, 20, 20 + length); text.copy(helper, 20)
  helper.writeUInt32LE(bin.length, 20 + length); helper.writeUInt32LE(0x004e4942, 24 + length); helper.set(bin, 28 + length)
  let binding!: (source: unknown, input: unknown) => Promise<void>, response!: (value: unknown) => void
  const frame = {}
  const page = {
    context: () => ({ route: async () => undefined }),
    on: (_name: string, handler: typeof response) => { response = handler }, once() {},
    mainFrame: () => frame, addInitScript: async () => undefined,
    exposeBinding: async (_name: string, handler: typeof binding) => { binding = handler },
    goto: async () => {
      response({ ok: () => true, url: () => "https://assets.meshy.ai/misc/cdn-models/owned-rig/model.glb" })
      for (const bytes of [helper, character]) for (const name of ["original", "roblox"]) {
        await binding({ page, frame }, { digest: createHash("sha256").update(bytes).digest("hex"), name, kind: "glb", offset: 0, total: bytes.length, data: bytes.toString("base64") })
      }
    },
  } as unknown as Page
  const sessions = { has: () => true, withViewer: async (_id: string, action: (page: Page) => Promise<unknown>) => action(page) } as unknown as Pick<MeshyWebSessions, "has" | "withViewer">
  const result = await new MeshyViewerExport(sessions).save("owned-rig", "owner", root, { task_type: "rigging", textured: true })
  assert.equal(result.files.length, 2)
  assert.equal(result.files[0]!.sha256, createHash("sha256").update(character).digest("hex"), "the animation helper must not be published as the user's character")
})
