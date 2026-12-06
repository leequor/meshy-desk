import assert from "node:assert/strict"
import test from "node:test"
import { cleanGLBForRoblox, parseGLB, validateCapturedModel } from "../src/meshy/roblox-glb.js"

const png = new Uint8Array(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ZkAAAAASUVORK5CYII=", "base64"))
const convertImage = async () => png.slice()

function fixture() {
  const json: Record<string, any> = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [] }], accessors: [], bufferViews: [], buffers: [{ byteLength: 0 }] }
  const parts: Uint8Array[] = []
  let length = 0
  function view(bytes: Uint8Array, extra: Record<string, unknown> = {}) {
    const offset = Math.ceil(length / 4) * 4
    if (offset > length) parts.push(new Uint8Array(offset - length))
    parts.push(bytes.slice()); length = offset + bytes.length
    json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, ...extra })
    return json.bufferViews.length - 1
  }
  function accessor(values: number[], type = "VEC3", componentType = 5126) {
    const size = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[type]!
    const bytes = componentType === 5123 ? new Uint8Array(new Uint16Array(values).buffer) : new Uint8Array(new Float32Array(values).buffer)
    json.accessors.push({ bufferView: view(bytes), componentType, type, count: values.length / size })
    return json.accessors.length - 1
  }
  const position = accessor([0, 0, 0, 2, 0, 0, 0, 1, 0])
  json.meshes[0].primitives.push({ attributes: { POSITION: position } })
  return { json, view, accessor, glb: () => {
    const bin = new Uint8Array(length)
    let offset = 0
    for (const part of parts) { bin.set(part, offset); offset += part.length }
    json.buffers[0].byteLength = length
    return pack(json, bin)
  } }
}

function pack(json: Record<string, any>, bin: Uint8Array = new Uint8Array()) {
  const text = new TextEncoder().encode(JSON.stringify(json))
  const jsonLength = Math.ceil(text.length / 4) * 4, binLength = Math.ceil(bin.length / 4) * 4
  const output = new Uint8Array(20 + jsonLength + (bin.length ? 8 + binLength : 0))
  const header = new DataView(output.buffer)
  header.setUint32(0, 0x46546c67, true); header.setUint32(4, 2, true); header.setUint32(8, output.length, true)
  header.setUint32(12, jsonLength, true); header.setUint32(16, 0x4e4f534a, true)
  output.fill(32, 20, 20 + jsonLength); output.set(text, 20)
  if (bin.length) { header.setUint32(20 + jsonLength, binLength, true); header.setUint32(24 + jsonLength, 0x004e4942, true); output.set(bin, 28 + jsonLength) }
  return output
}

function floats(parsed: ReturnType<typeof parseGLB>, index: number): number[] {
  const accessor = parsed.json.accessors[index], view = parsed.json.bufferViews[accessor.bufferView]
  assert.equal(accessor.componentType, 5126)
  const width = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }[accessor.type as string]!
  const data = new DataView(parsed.bin.buffer, parsed.bin.byteOffset, parsed.bin.byteLength)
  return Array.from({ length: accessor.count * width }, (_, i) => data.getFloat32((view.byteOffset ?? 0) + (accessor.byteOffset ?? 0) + i * 4, true))
}

function textured(f = fixture()) {
  f.json.images = [{ bufferView: f.view(new Uint8Array([255, 216, 255, 217])), mimeType: "image/jpeg" }]
  f.json.samplers = [{ wrapS: 33071, wrapT: 33648, minFilter: 9987, magFilter: 9728 }]
  f.json.textures = [{ sampler: 0, source: 0 }]
  f.json.materials = [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0.25 }, doubleSided: true }]
  f.json.meshes[0].primitives[0].material = 0
  f.json.meshes[0].primitives[0].attributes.TEXCOORD_0 = f.accessor([0, 0, 1, 0, 0, 1], "VEC2")
  return f
}

function rigged() {
  const f = fixture(), attributes = f.json.meshes[0].primitives[0].attributes
  attributes.JOINTS_0 = f.accessor([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "VEC4", 5123)
  attributes.WEIGHTS_0 = f.accessor([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], "VEC4")
  f.json.nodes[0].skin = 0; f.json.nodes.push({ name: "Joint" }); f.json.scenes[0].nodes.push(1)
  f.json.skins = [{ joints: [1] }]
  f.json.animations = [{ samplers: [{ input: f.accessor([0, 1], "SCALAR"), output: f.accessor([0, 0, 0, 0, 2, 0]) }], channels: [{ sampler: 0, target: { node: 1, path: "translation" } }] }]
  return f
}

test("task captures reject Meshy's armature-only helper and accept a complete untextured character", () => {
  const f = rigged()
  f.json.meshes[0].name = "Armature_mesh"
  for (const kind of ["rigging", "animation"] as const) assert.throws(() => validateCapturedModel(f.glb(), kind), /armature helper/i)
  f.json.meshes[0].name = "Character"
  validateCapturedModel(f.glb(), "rigging")
  validateCapturedModel(f.glb(), "animation")
})

test("captured rigs resolve JOINTS_0 and WEIGHTS_0 accessor references", () => {
  for (const semantic of ["WEIGHTS_0", "JOINTS_0"]) {
    const f = rigged()
    f.json.meshes[0].primitives[0].attributes[semantic] = 1000000
    assert.throws(() => validateCapturedModel(f.glb(), "rigging"), /accessor.*index/i, semantic)
  }
})

test("captured rig attributes match POSITION shape, count and buffer ranges", () => {
  const changes: [string, unknown, RegExp][] = [["type", "VEC3", /shape|VEC4/i], ["count", 2, /count/i], ["bufferView", 1000000, /bufferView.*index/i], ["byteOffset", 1000000, /range/i]]
  for (const semantic of ["JOINTS_0", "WEIGHTS_0"]) for (const [field, value, error] of changes) {
    const f = rigged(), attributes = f.json.meshes[0].primitives[0].attributes
    f.json.accessors[attributes[semantic]][field] = value
    assert.throws(() => validateCapturedModel(f.glb(), "rigging"), error, `${semantic}.${field}`)
  }
  const f = rigged()
  f.json.meshes[0].primitives[0].attributes.POSITION = 1000000
  assert.throws(() => validateCapturedModel(f.glb(), "rigging"), /POSITION.*index/i)
})

test("captured rigs reject invalid joint and weight component formats", () => {
  const changes: [(f: ReturnType<typeof rigged>, attributes: Record<string, number>) => void, RegExp][] = [
    [(f, a) => { a.JOINTS_0 = f.accessor(Array(12).fill(0), "VEC4") }, /JOINTS.*unsigned integer/i],
    [(f, a) => { f.json.accessors[a.JOINTS_0!].normalized = true }, /JOINTS.*unsigned integer/i],
    [(f, a) => { a.WEIGHTS_0 = f.accessor([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], "VEC4", 5123) }, /WEIGHTS.*(format|normalized)/i],
    [(f, a) => { f.json.accessors[a.WEIGHTS_0!].componentType = 5122; f.json.accessors[a.WEIGHTS_0!].normalized = true }, /WEIGHTS.*(format|normalized)/i],
    [(_f, a) => { a.JOINTS_1 = a.JOINTS_0! }, /JOINTS_1.*matching WEIGHTS/i],
    [(_f, a) => { a.WEIGHTS_1 = a.WEIGHTS_0! }, /WEIGHTS_1.*matching JOINTS/i],
  ]
  for (const [change, error] of changes) {
    const f = rigged()
    change(f, f.json.meshes[0].primitives[0].attributes)
    assert.throws(() => validateCapturedModel(f.glb(), "rigging"), error)
  }
})

test("captured rigs decode weight buffers and validate every vertex against its skin", async () => {
  for (const value of [-1, NaN, Infinity, 0]) {
    const f = rigged()
    f.json.meshes[0].primitives[0].attributes.WEIGHTS_0 = f.accessor([value, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], "VEC4")
    const input = f.glb(), before = input.slice()
    assert.throws(() => validateCapturedModel(input, "rigging"), /weights|non-finite/i, String(value))
    await assert.rejects(cleanGLBForRoblox(input, {}, convertImage), /weights|non-finite/i)
    assert.deepEqual(input, before)
  }
  const f = rigged(), attributes = f.json.meshes[0].primitives[0].attributes
  attributes.JOINTS_0 = f.accessor([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "VEC4", 5123)
  assert.throws(() => validateCapturedModel(f.glb(), "rigging"), /JOINTS.*outside.*skin/i)
  const sparse = rigged(), weights = sparse.json.accessors[sparse.json.meshes[0].primitives[0].attributes.WEIGHTS_0]
  weights.sparse = { count: 2, indices: { bufferView: sparse.view(new Uint8Array([1, 1])), componentType: 5121 }, values: { bufferView: sparse.view(new Uint8Array(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0]).buffer)) } }
  assert.throws(() => validateCapturedModel(sparse.glb(), "rigging"), /sparse.*indices/i)
})

test("valid normalized rig weights and additional joint influences remain accepted unchanged", async () => {
  for (const componentType of [5121, 5123]) {
    const f = rigged(), attributes = f.json.meshes[0].primitives[0].attributes
    const values = [componentType === 5121 ? 255 : 65535, 0, 0, 0, componentType === 5121 ? 255 : 65535, 0, 0, 0, componentType === 5121 ? 255 : 65535, 0, 0, 0]
    attributes.WEIGHTS_0 = f.json.accessors.length
    f.json.accessors.push({ bufferView: f.view(componentType === 5121 ? new Uint8Array(values) : new Uint8Array(new Uint16Array(values).buffer)), componentType, normalized: true, type: "VEC4", count: 3 })
    const input = f.glb(), before = input.slice(), json = validateCapturedModel(input, "rigging")
    assert.deepEqual(json.skins, f.json.skins)
    assert.deepEqual(json.animations, f.json.animations)
    assert.deepEqual(input, before)
    const converted = await cleanGLBForRoblox(input, {}, convertImage)
    validateCapturedModel(converted.data, "rigging")
  }
  const f = rigged(), attributes = f.json.meshes[0].primitives[0].attributes
  attributes.JOINTS_1 = attributes.JOINTS_0; attributes.WEIGHTS_1 = attributes.WEIGHTS_0
  attributes.WEIGHTS_0 = f.accessor(Array(12).fill(0), "VEC4")
  validateCapturedModel(f.glb(), "rigging")
  await cleanGLBForRoblox(f.glb(), {}, convertImage)
})

test("GLB parsing respects Buffer offsets and rejects corrupt headers, chunk lengths and BIN ranges", () => {
  const f = fixture(), input = f.glb(), backing = Buffer.alloc(input.length + 19, 99)
  backing.set(input, 7)
  assert.equal(parseGLB(backing.subarray(7, 7 + input.length)).json.asset.version, "2.0")
  const malformed = (offset: number, value: number, pattern: RegExp) => { const bytes = input.slice(); new DataView(bytes.buffer).setUint32(offset, value, true); assert.throws(() => parseGLB(bytes), pattern) }
  malformed(0, 0, /magic|GLB/i)
  malformed(4, 1, /version/i)
  malformed(8, input.length - 4, /length/i)
  malformed(12, 3, /align|chunk/i)
  malformed(12, input.length + 4, /length|chunk/i)
  f.json.bufferViews[0].byteOffset = 100000
  assert.throws(() => parseGLB(f.glb()), /bufferView|range/i)
  const short = fixture(); short.json.accessors[0].count = 4
  assert.throws(() => parseGLB(short.glb()), /accessor|range/i)
  const badBin = fixture(); const bytes = badBin.glb(); const parsed = parseGLB(bytes)
  parsed.json.buffers[0].byteLength = parsed.bin.length + 4
  assert.throws(() => parseGLB(pack(parsed.json, parsed.bin)), /BIN|buffer.*length/i)
})

test("normalized interleaved vertex attributes become packed float32 without changing source bytes", async () => {
  const f = fixture(), data = new Uint8Array(24), view = new DataView(data.buffer)
  for (const [i, pair] of [[0, [0, 65535]], [1, [32768, 16384]], [2, [65535, 0]]] as const) {
    view.setUint16(i * 8, pair[0], true); view.setUint16(i * 8 + 2, pair[1], true)
    data.fill(127, i * 8 + 4, i * 8 + 8)
  }
  f.json.accessors.push({ bufferView: f.view(data, { byteStride: 8 }), componentType: 5123, type: "VEC2", normalized: true, count: 3 })
  f.json.meshes[0].primitives[0].attributes.TEXCOORD_0 = 1
  const input = f.glb(), original = input.slice()
  const result = await cleanGLBForRoblox(input, {}, convertImage), parsed = parseGLB(result.data)
  const uv = floats(parsed, parsed.json.meshes[0].primitives[0].attributes.TEXCOORD_0)
  assert.deepEqual(uv.slice(0, 2), [0, 1])
  assert.ok(Math.abs(uv[2]! - 32768 / 65535) < 1e-7)
  assert.ok(Math.abs(uv[3]! - 16384 / 65535) < 1e-7)
  assert.deepEqual(uv.slice(4), [1, 0])
  assert.deepEqual(input, original)
  assert.equal(result.info.triangles, 1); assert.equal(result.info.vertices, 3)
  const positions = parsed.json.accessors[parsed.json.meshes[0].primitives[0].attributes.POSITION]
  assert.deepEqual(positions.min, [0, 0, 0]); assert.deepEqual(positions.max, [2, 1, 0])
})

test("texture transforms use positive Khronos rotation and extension texCoord overrides then preserve sampler/material fields", async () => {
  const f = textured(), primitive = f.json.meshes[0].primitives[0]
  primitive.attributes.TEXCOORD_1 = f.accessor([1, 0, 0, 1, 1, 1], "VEC2")
  primitive.attributes.TANGENT = f.accessor([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], "VEC4")
  f.json.extensionsUsed = ["KHR_texture_transform"]
  f.json.materials[0].pbrMetallicRoughness.baseColorTexture = { index: 0, texCoord: 0, extensions: { KHR_texture_transform: { texCoord: 1, rotation: Math.PI / 2, offset: [0.25, 0.5], scale: [2, 3] } } }
  const calls: unknown[] = [], input = f.glb(), before = input.slice()
  const result = await cleanGLBForRoblox(input, { maxTexture: 512 }, async (bytes, mime, limit) => { calls.push([Array.from(bytes), mime, limit]); bytes.fill(0); return png })
  const parsed = parseGLB(result.data), output = parsed.json.meshes[0].primitives[0]
  const expected = [0.25, 2.5, -2.75, 0.5, -2.75, 2.5]
  floats(parsed, output.attributes.TEXCOORD_0).forEach((value, i) => assert.ok(Math.abs(value - expected[i]!) < 1e-6))
  assert.equal(output.attributes.TANGENT, undefined)
  assert.deepEqual(parsed.json.samplers, f.json.samplers)
  assert.equal(parsed.json.textures[0].sampler, 0)
  assert.equal(parsed.json.materials[0].doubleSided, true)
  assert.equal(parsed.json.materials[0].pbrMetallicRoughness.metallicFactor, 0.25)
  assert.equal(parsed.json.materials[0].pbrMetallicRoughness.baseColorTexture.texCoord, 0)
  assert.equal(parsed.json.materials[0].pbrMetallicRoughness.baseColorTexture.extensions, undefined)
  assert.equal(parsed.json.extensionsUsed?.includes("KHR_texture_transform") ?? false, false)
  assert.deepEqual(calls, [[[255, 216, 255, 217], "image/jpeg", 512]])
  assert.deepEqual(input, before)
  const image = parsed.json.images[parsed.json.textures[0].source], imageView = parsed.json.bufferViews[image.bufferView]
  assert.equal(image.mimeType, "image/png")
  assert.deepEqual(parsed.bin.slice(imageView.byteOffset, imageView.byteOffset + imageView.byteLength), png)
})

test("wrapping scene roots scales and centers world bounds while preserving nodes and animation targets", async () => {
  const f = fixture()
  f.json.nodes = [{ children: [1], translation: [4, 3, 2], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2] }, { mesh: 0, scale: [2, 1, 1] }]
  const result = await cleanGLBForRoblox(f.glb(), { longestSide: 8, name: "Roblox model" }, convertImage)
  const parsed = parseGLB(result.data), root = parsed.json.nodes[parsed.json.scenes[0].nodes[0]]
  assert.deepEqual(parsed.json.nodes.slice(0, 2), f.json.nodes)
  assert.deepEqual(root.children, [0])
  assert.equal(root.name, "Roblox model")
  root.scale.forEach((value: number) => assert.ok(Math.abs(value - 2) < 1e-6))
  root.translation.forEach((value: number, i: number) => assert.ok(Math.abs(value - [-7, -10, -4][i]!) < 1e-6))
  result.info.size.forEach((value, i) => assert.ok(Math.abs(value - [2, 8, 0][i]!) < 1e-6))
  const uncentered = parseGLB((await cleanGLBForRoblox(f.glb(), { center: false }, convertImage)).data)
  const wrapper = uncentered.json.nodes[uncentered.json.scenes[0].nodes[0]]
  assert.deepEqual(wrapper.translation ?? [0, 0, 0], [0, 0, 0])
})

test("rigs, morphs, inverse bind matrices and animation buffers survive while WebP still converts to PNG", async () => {
  const f = textured(), primitive = f.json.meshes[0].primitives[0]
  f.json.images[0].mimeType = "image/webp"
  f.json.textures[0].extensions = { EXT_texture_webp: { source: 0 } }; delete f.json.textures[0].source
  f.json.extensionsUsed = ["EXT_texture_webp"]; f.json.extensionsRequired = ["EXT_texture_webp"]
  primitive.attributes.JOINTS_0 = f.accessor([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "VEC4", 5123)
  primitive.attributes.WEIGHTS_0 = f.accessor([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], "VEC4")
  primitive.targets = [{ POSITION: f.accessor([0, 0, 0, 0, 0, 0, 0, 1, 0]) }]
  f.json.meshes[0].weights = [0.25]
  f.json.nodes[0].skin = 0; f.json.nodes.push({ name: "Joint" }); f.json.scenes[0].nodes.push(1)
  const bind = f.accessor([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], "MAT4")
  f.json.skins = [{ joints: [1], skeleton: 1, inverseBindMatrices: bind }]
  f.json.animations = [{ samplers: [{ input: f.accessor([0, 1], "SCALAR"), output: f.accessor([0, 0, 0, 0, 2, 0]) }], channels: [{ sampler: 0, target: { node: 1, path: "translation" } }] }]
  const input = f.glb(), originalBin = parseGLB(input).bin.slice(), calls: string[] = []
  const result = await cleanGLBForRoblox(input, {}, async (_bytes, mime) => { calls.push(mime); return png })
  const parsed = parseGLB(result.data), attributes = parsed.json.meshes[0].primitives[0].attributes
  assert.deepEqual(parsed.json.skins, f.json.skins)
  assert.deepEqual(parsed.json.animations, f.json.animations)
  assert.deepEqual(parsed.json.nodes.slice(0, 2), f.json.nodes)
  assert.deepEqual(parsed.json.meshes[0].weights, [0.25])
  assert.equal(attributes.JOINTS_0, primitive.attributes.JOINTS_0)
  assert.deepEqual(floats(parsed, attributes.WEIGHTS_0), [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])
  assert.deepEqual(floats(parsed, parsed.json.meshes[0].primitives[0].targets[0].POSITION), [0, 0, 0, 0, 0, 0, 0, 1, 0])
  assert.deepEqual(parsed.bin.slice(0, originalBin.length), originalBin)
  assert.deepEqual(calls, ["image/webp"])
  assert.equal(result.info.rigged, true); assert.equal(result.info.animations, 1); assert.equal(result.info.images, 1)
  assert.ok(result.info.warnings.some(message => /rest|animated|pose/i.test(message)))
  assert.equal(parsed.json.textures[0].extensions, undefined)
  assert.ok(parsed.json.images.every((image: any) => image.mimeType === "image/png"))
})

test("KTX fallback exports PNG-only image references and shared sources convert once", async () => {
  const f = textured()
  f.json.images.push({ bufferView: f.view(new Uint8Array([1, 2, 3, 4])), mimeType: "image/ktx2" })
  f.json.textures[0].extensions = { KHR_texture_basisu: { source: 1 } }
  f.json.textures.push({ source: 0, sampler: 0 })
  f.json.materials[0].normalTexture = { index: 1, scale: 0.75 }
  f.json.extensionsUsed = ["KHR_texture_basisu"]
  let calls = 0
  const result = await cleanGLBForRoblox(f.glb(), {}, async () => { calls++; return png })
  const output = parseGLB(result.data).json
  assert.equal(calls, 1)
  assert.equal(output.images.length, 1)
  assert.equal(output.images[0].mimeType, "image/png")
  assert.equal(output.textures[0].source, output.textures[1].source)
  assert.equal(output.textures[0].extensions, undefined)
  assert.equal(output.materials[0].normalTexture.scale, 0.75)
})

test("sparse accessors decode safely and reject unsorted, duplicate or out-of-range sparse indices", async () => {
  const f = fixture(), sparseIndices = f.view(new Uint8Array([1, 2]))
  const sparseValues = f.view(new Uint8Array(new Float32Array([2, 0, 0, 0, 1, 0]).buffer))
  f.json.accessors[0] = { componentType: 5126, type: "VEC3", count: 3, sparse: { count: 2, indices: { bufferView: sparseIndices, componentType: 5121 }, values: { bufferView: sparseValues } } }
  const parsed = parseGLB((await cleanGLBForRoblox(f.glb(), {}, convertImage)).data)
  assert.deepEqual(floats(parsed, parsed.json.meshes[0].primitives[0].attributes.POSITION), [0, 0, 0, 2, 0, 0, 0, 1, 0])
  for (const indices of [[2, 1], [1, 1], [1, 3]]) {
    const broken = parseGLB(f.glb()), offset = broken.json.bufferViews[sparseIndices].byteOffset
    broken.bin.set(indices, offset)
    await assert.rejects(cleanGLBForRoblox(pack(broken.json, broken.bin), {}, convertImage), /sparse.*(index|indices)|indices.*sparse/i)
  }
})

test("incompatible texture transforms and UV sets fail before conversion with an actionable error", async () => {
  for (const normal of [{ index: 0, texCoord: 1 }, { index: 0, extensions: { KHR_texture_transform: { offset: [0.5, 0] } } }]) {
    const f = textured(); f.json.materials[0].normalTexture = normal
    f.json.meshes[0].primitives[0].attributes.TEXCOORD_1 = f.accessor([0, 0, 1, 0, 0, 1], "VEC2")
    let calls = 0
    await assert.rejects(cleanGLBForRoblox(f.glb(), {}, async () => { calls++; return png }), /incompatible|different.*(UV|transform)|bake.*(UV|texture)/i)
    assert.equal(calls, 0)
  }
})

test("compression, external resources, unknown required extensions and invalid mesh indices fail clearly", async () => {
  const cases: [((f: ReturnType<typeof fixture>) => void), RegExp][] = [
    [f => { f.json.meshes[0].primitives[0].extensions = { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: 0 } } } }, /Draco|KHR_draco/i],
    [f => { f.json.bufferViews[0].extensions = { EXT_meshopt_compression: {} } }, /meshopt/i],
    [f => { f.json.extensionsRequired = ["VENDOR_unknown"] }, /required.*VENDOR_unknown|VENDOR_unknown.*unsupported/i],
    [f => { f.json.buffers[0].uri = "https://example.invalid/model.bin" }, /external|embedded/i],
    [f => { textured(f); f.json.images[0] = { uri: "https://example.invalid/texture.png" } }, /external|embedded/i],
    [f => { textured(f); f.json.images[0].mimeType = "image/ktx2"; f.json.textures[0] = { extensions: { KHR_texture_basisu: { source: 0 } } } }, /KTX|basisu/i],
    [f => { f.json.meshes[0].primitives[0].indices = f.accessor([0, 1, 3], "SCALAR", 5123) }, /index|indices/i],
    [f => { f.json.nodes[0].children = [0] }, /cycle|parent|root/i],
    [f => { f.json.meshes[0].primitives[0].attributes.NORMAL = f.accessor([1, 0, 0]) }, /count/i],
  ]
  for (const [change, error] of cases) { const f = fixture(); change(f); await assert.rejects(cleanGLBForRoblox(f.glb(), {}, convertImage), error) }
})

test("PNG converter failures and invalid settings reject instead of returning a mislabeled file", async () => {
  const f = textured(), input = f.glb(), before = input.slice()
  await assert.rejects(cleanGLBForRoblox(input, {}, async () => { throw new Error("decode failed") }), /image|decode failed/i)
  await assert.rejects(cleanGLBForRoblox(input, {}, async () => new Uint8Array([255, 216, 255, 217])), /PNG/i)
  for (const opts of [{ longestSide: 0 }, { maxTexture: NaN }, { maxTriangles: -1 }, { center: "yes" }]) await assert.rejects(cleanGLBForRoblox(input, opts as any, convertImage), /option|longestSide|maxTexture|maxTriangles|center/i)
  assert.deepEqual(input, before)
})

test("triangle limits report the particular primitive without pretending to decimate geometry", async () => {
  const f = fixture()
  f.json.meshes[0].primitives[0].indices = f.accessor([0, 1, 2, 0, 2, 1], "SCALAR", 5123)
  const logs: string[] = []
  const result = await cleanGLBForRoblox(f.glb(), { maxTriangles: 1, log: message => logs.push(message) }, convertImage)
  assert.equal(result.info.triangles, 2)
  assert.ok(result.info.warnings.some(message => /primitive 0/i.test(message) && /2/.test(message)))
  assert.ok(logs.some(message => /primitive 0/i.test(message)))
  assert.equal(parseGLB(result.data).json.accessors[parseGLB(result.data).json.meshes[0].primitives[0].indices].count, 6)
})

test("quantized POSITION and signed normalized NORMAL decode without removing rig integer attributes", async () => {
  const f = fixture()
  f.json.extensionsUsed = ["KHR_mesh_quantization"]
  f.json.extensionsRequired = ["KHR_mesh_quantization"]
  f.json.accessors[0] = { bufferView: f.view(new Uint8Array(new Int16Array([0, 0, 0, 4, 0, 0, 0, 2, 0]).buffer)), componentType: 5122, type: "VEC3", count: 3 }
  f.json.accessors.push({ bufferView: f.view(new Uint8Array([128, 0, 127, 128, 0, 127, 128, 0, 127])), componentType: 5120, normalized: true, type: "VEC3", count: 3 })
  f.json.meshes[0].primitives[0].attributes.NORMAL = 1
  const result = await cleanGLBForRoblox(f.glb(), {}, convertImage), output = parseGLB(result.data)
  const attributes = output.json.meshes[0].primitives[0].attributes
  assert.deepEqual(floats(output, attributes.POSITION), [0, 0, 0, 4, 0, 0, 0, 2, 0])
  assert.deepEqual(floats(output, attributes.NORMAL), [-1, 0, 1, -1, 0, 1, -1, 0, 1])
  assert.deepEqual(output.json.nodes[output.json.scenes[0].nodes[0]].scale, [2.5, 2.5, 2.5])
  assert.equal(output.json.extensionsRequired, undefined)
})

test("scene roots shared between scenes retain unique parents and matrix transforms size from world coordinates", async () => {
  const f = fixture()
  f.json.nodes[0].matrix = [1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 5, 4, 3, 1]
  f.json.scenes.push({ name: "Alternate", nodes: [0] })
  const result = await cleanGLBForRoblox(f.glb(), {}, convertImage), output = parseGLB(result.data).json
  assert.equal(output.scenes[0].nodes[0], output.scenes[1].nodes[0])
  const root = output.nodes[output.scenes[0].nodes[0]]
  assert.deepEqual(root.scale, [5, 5, 5])
  assert.deepEqual(root.translation, [-30, -25, -15])
  assert.deepEqual(result.info.size, [10, 10, 0])
  await cleanGLBForRoblox(result.data, {}, convertImage)
})

test("skinned rest bounds use joint matrices and default morph weights before root sizing", async () => {
  const f = fixture(), primitive = f.json.meshes[0].primitives[0]
  primitive.attributes.JOINTS_0 = f.accessor([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], "VEC4", 5123)
  primitive.attributes.WEIGHTS_0 = f.accessor([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], "VEC4")
  primitive.targets = [{ POSITION: f.accessor([0, 0, 0, 2, 0, 0, 0, 0, 0]) }]
  f.json.meshes[0].weights = [0.5]
  f.json.nodes = [{ mesh: 0, skin: 0, translation: [100, 0, 0] }, { scale: [2, 1, 1], translation: [10, 0, 0] }]
  f.json.scenes[0].nodes = [0, 1]
  f.json.skins = [{ joints: [1] }]
  const result = await cleanGLBForRoblox(f.glb(), { longestSide: 12 }, convertImage)
  const output = parseGLB(result.data).json
  assert.deepEqual(result.info.size, [12, 2, 0])
  assert.deepEqual(output.nodes[output.scenes[0].nodes[0]].scale, [2, 2, 2])
  assert.deepEqual(output.nodes[output.scenes[0].nodes[0]].translation, [-26, -1, 0])
})

test("referenced material/image/skin/animation ranges reject instead of leaving broken references", async () => {
  const changes: [(f: ReturnType<typeof fixture>) => void, RegExp][] = [
    [f => { f.json.meshes[0].primitives[0].material = 9 }, /material.*index/i],
    [f => { textured(f); f.json.textures[0].source = 9 }, /image.*index/i],
    [f => { textured(f); f.json.images[0].bufferView = 9 }, /bufferView.*index/i],
    [f => { f.json.nodes[0].skin = 9 }, /skin.*index/i],
    [f => { f.json.skins = [{ joints: [9] }] }, /joint.*index/i],
    [f => { f.json.animations = [{ samplers: [{ input: 9, output: 0 }], channels: [{ sampler: 0, target: { node: 0, path: "translation" } }] }] }, /accessor.*index/i],
    [f => { f.json.animations = [{ samplers: [{ input: f.accessor([0, 1], "SCALAR"), output: 0 }], channels: [{ sampler: 0, target: { node: 0, path: "translation" } }] }] }, /animation.*count/i],
  ]
  for (const [change, error] of changes) { const f = fixture(); change(f); await assert.rejects(cleanGLBForRoblox(f.glb(), {}, convertImage), error) }
})

test("independent scene roots retain their own scene membership after normalization", async () => {
  const f = fixture()
  f.json.nodes.push({ mesh: 0, translation: [20, 0, 0] })
  f.json.scenes.push({ name: "Other geometry", nodes: [1] })
  const result = parseGLB((await cleanGLBForRoblox(f.glb(), {}, convertImage)).data)
  const first = result.json.nodes[result.json.scenes[0].nodes[0]]
  const second = result.json.nodes[result.json.scenes[1].nodes[0]]
  assert.deepEqual(first.children, [0])
  assert.deepEqual(second.children, [1])
  assert.notEqual(result.json.scenes[0].nodes[0], result.json.scenes[1].nodes[0])
  assert.deepEqual(first.scale, second.scale)
  assert.deepEqual(first.translation, second.translation)
  await cleanGLBForRoblox(pack(result.json, result.bin), {}, convertImage)
})

test("cubic morph animation samples retain all incoming/value/outgoing weight elements", async () => {
  const f = fixture(), primitive = f.json.meshes[0].primitives[0]
  primitive.targets = [{ POSITION: f.accessor(Array(9).fill(0)) }, { POSITION: f.accessor(Array(9).fill(0)) }]
  f.json.meshes[0].weights = [0, 0]
  const input = f.accessor([0, 1], "SCALAR"), output = f.accessor([0, 0, 0.25, 0.75, 0, 0, 0, 0, 0.75, 0.25, 0, 0], "SCALAR")
  f.json.animations = [{ samplers: [{ input, output, interpolation: "CUBICSPLINE" }], channels: [{ sampler: 0, target: { node: 0, path: "weights" } }] }]
  const converted = parseGLB((await cleanGLBForRoblox(f.glb(), {}, convertImage)).data)
  assert.deepEqual(converted.json.animations, f.json.animations)
  assert.deepEqual(floats(converted, output), [0, 0, 0.25, 0.75, 0, 0, 0, 0, 0.75, 0.25, 0, 0])
  f.json.accessors[output].count = 10
  await assert.rejects(cleanGLBForRoblox(f.glb(), {}, convertImage), /animation.*count/i)
})

test("matrix accessor range validation accounts for padded integer columns", () => {
  const f = fixture(), view = f.view(new Uint8Array(24))
  f.json.accessors.push({ bufferView: view, componentType: 5122, type: "MAT3", count: 1 })
  parseGLB(f.glb())
  f.json.bufferViews[view].byteLength = 18
  assert.throws(() => parseGLB(f.glb()), /accessor.*range/i)
})

test("embedded data URI images convert locally and reject invalid PNG dimensions", async () => {
  const f = textured()
  f.json.images = [{ uri: "data:image/jpeg;base64,/9j/2Q==" }]
  let calls = 0
  const result = await cleanGLBForRoblox(f.glb(), {}, async (bytes, mime) => {
    assert.deepEqual(bytes, new Uint8Array([255, 216, 255, 217]))
    assert.equal(mime, "image/jpeg"); calls++
    return png
  })
  assert.equal(calls, 1)
  assert.equal(parseGLB(result.data).json.images[0].uri, undefined)
  const invalid = png.slice()
  new DataView(invalid.buffer).setUint32(16, 0)
  await assert.rejects(cleanGLBForRoblox(f.glb(), {}, async () => invalid), /PNG dimensions/i)
})

test("valid PNGs fitting the texture limit retain exact bytes without invoking a browser decoder", async () => {
  const f = textured()
  // Produce a valid PNG from this test's fixed bytes with corrected chunk checksums.
  const valid = png.slice(), data = new DataView(valid.buffer)
  for (let offset = 8; offset + 12 <= valid.length;) {
    const length = data.getUint32(offset), end = offset + 12 + length
    let crc = 0xffffffff
    for (let i = offset + 4; i < end - 4; i++) {
      crc ^= valid[i]!
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ crc >>> 1 : crc >>> 1
    }
    data.setUint32(end - 4, ~crc >>> 0)
    offset = end
  }
  f.json.images = [{ bufferView: f.view(valid), mimeType: "image/png" }]
  const output = parseGLB((await cleanGLBForRoblox(f.glb(), {}, async () => { throw new Error("PNG must not be re-encoded") })).data)
  const view = output.json.bufferViews[output.json.images[0].bufferView]
  assert.deepEqual(output.bin.slice(view.byteOffset, view.byteOffset + view.byteLength), valid)
  const broken = valid.slice(); broken[broken.length - 1]! ^= 1
  f.json.images[0].bufferView = f.view(broken)
  let calls = 0
  await cleanGLBForRoblox(f.glb(), {}, async () => { calls++; return png })
  assert.equal(calls, 1, "a corrupt PNG container must be decoded instead of preserved")
})
