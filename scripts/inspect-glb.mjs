import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"

const [path, ...flags] = process.argv.slice(2)
assert.ok(path, "Usage: node scripts/inspect-glb.mjs <file.glb> [--rigged] [--animated]")
const bytes = await readFile(path)
assert.equal(bytes.toString("ascii", 0, 4), "glTF")
assert.equal(bytes.readUInt32LE(4), 2)
assert.equal(bytes.readUInt32LE(8), bytes.length)
const chunks = []
for (let offset = 12; offset < bytes.length;) {
  assert.ok(offset + 8 <= bytes.length, "Truncated GLB chunk header")
  const size = bytes.readUInt32LE(offset), type = bytes.readUInt32LE(offset + 4)
  assert.equal(size % 4, 0)
  offset += 8
  assert.ok(offset + size <= bytes.length, "Truncated GLB chunk")
  chunks.push({ type, data: bytes.subarray(offset, offset + size) })
  offset += size
}
assert.equal(chunks[0]?.type, 0x4e4f534a)
const model = JSON.parse(chunks[0].data.toString("utf8"))
assert.equal(model.asset.version, "2.0")
assert.ok(model.meshes?.length, "The GLB has no meshes")
const binary = chunks.find(chunk => chunk.type === 0x004e4942)?.data
assert.ok(binary?.length, "The GLB has no embedded geometry")
for (const view of model.bufferViews ?? []) {
  assert.equal(view.buffer, 0)
  assert.ok((view.byteOffset ?? 0) + view.byteLength <= binary.length, "A buffer view exceeds the file")
}
for (const buffer of model.buffers ?? []) assert.ok(!buffer.uri, "GLB requires an external buffer")
for (const image of model.images ?? []) assert.ok(!image.uri || image.uri.startsWith("data:"), "GLB requires an external texture")
const skins = model.skins ?? [], animations = model.animations ?? []
if (flags.includes("--rigged")) {
  assert.ok(skins.length && skins.every(skin => skin.joints?.length), "The GLB has no skeleton")
  assert.ok(model.nodes?.some(node => node.skin !== undefined), "The skeleton is not bound to a mesh")
}
if (flags.includes("--animated")) assert.ok(animations.length && animations.every(animation => animation.channels?.length && animation.samplers?.length), "The GLB has no animation channels")
console.log(JSON.stringify({ path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), meshes: model.meshes.length, materials: model.materials?.length ?? 0, textures: model.textures?.length ?? 0, nodes: model.nodes?.length ?? 0, skins: skins.length, joints: skins.map(skin => skin.joints.length), animations: animations.map(animation => ({ name: animation.name, channels: animation.channels.length })) }, null, 2))
