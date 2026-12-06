// Independently implemented from the owned export contracts and the glTF 2.0 specification.
// No implementation from the replaced exporter or a third-party userscript was consulted.

export interface RobloxOptions {
  longestSide: number
  maxTexture: number
  maxTriangles: number
  center: boolean
  name: string
  log?: (message: string) => void
}

type Document = Record<string, any>
type Parsed = { json: Document; bin: Uint8Array }
type ImageConverter = (bytes: Uint8Array, mime: string, maxSize: number) => Promise<Uint8Array>
type Matrix = number[]

const componentBytes: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
const widths: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }
const identity = (): Matrix => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
const aligned = (n: number) => Math.ceil(n / 4) * 4

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) throw new Error(`${label} must be an integer >= ${minimum}`)
  return value as number
}

function list(object: Document, key: string): any[] {
  const value = object[key]
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error(`${key} must be an array`)
  return value
}

function reference(array: any[], index: unknown, label: string): any {
  if (!Number.isSafeInteger(index) || (index as number) < 0 || (index as number) >= array.length || !array[index as number] || typeof array[index as number] !== "object") throw new Error(`${label} index is invalid`)
  return array[index as number]
}

function vector(value: unknown, size: number, label: string): number[] {
  if (!Array.isArray(value) || value.length !== size || !value.every(n => typeof n === "number" && Number.isFinite(n))) throw new Error(`${label} must have ${size} finite components`)
  return value
}

function viewRange(parsed: Parsed, index: unknown, offset: unknown, length: number, label: string): number {
  const view = reference(list(parsed.json, "bufferViews"), index, `${label} bufferView`)
  const start = integer(offset ?? 0, `${label} byteOffset`)
  if (!Number.isSafeInteger(length) || length < 0 || start + length > view.byteLength) throw new Error(`${label} buffer range exceeds its bufferView`)
  return (view.byteOffset ?? 0) + start
}

function accessorLayout(parsed: Parsed, index: number, label = "accessor") {
  const accessor = reference(list(parsed.json, "accessors"), index, label)
  const bytes = componentBytes[accessor.componentType], width = widths[accessor.type]
  if (!bytes || !width) throw new Error(`${label} component format or shape is unsupported`)
  const count = integer(accessor.count, `${label} count`, 1)
  if (accessor.normalized !== undefined && typeof accessor.normalized !== "boolean" || accessor.normalized && [5125, 5126].includes(accessor.componentType)) throw new Error(`${label} normalized component format is invalid`)
  const rows = accessor.type.startsWith("MAT") ? Number(accessor.type.slice(3)) : width
  const column = accessor.type.startsWith("MAT") ? aligned(rows * bytes) : rows * bytes
  const size = accessor.type.startsWith("MAT") ? rows * column : width * bytes
  const componentOffsets = Array.from({ length: width }, (_, i) => accessor.type.startsWith("MAT") ? Math.floor(i / rows) * column + i % rows * bytes : i * bytes)
  let start = 0, stride = size
  if (accessor.bufferView !== undefined) {
    const view = reference(list(parsed.json, "bufferViews"), accessor.bufferView, `${label} bufferView`)
    stride = view.byteStride ?? size
    if (!Number.isSafeInteger(stride) || stride < size || stride % bytes) throw new Error(`${label} byteStride is invalid`)
    start = viewRange(parsed, accessor.bufferView, accessor.byteOffset, (count - 1) * stride + size, label)
    if (start % bytes || (accessor.byteOffset ?? 0) % bytes) throw new Error(`${label} byteOffset alignment is invalid`)
  } else if (accessor.byteOffset !== undefined) throw new Error(`${label} byteOffset needs a bufferView`)
  let sparse: { count: number; indices: number; values: number; componentType: number } | undefined
  if (accessor.sparse !== undefined) {
    const patch = accessor.sparse, sparseCount = integer(patch.count, `${label} sparse count`, 1)
    if (sparseCount > count || !patch.indices || !patch.values || ![5121, 5123, 5125].includes(patch.indices.componentType)) throw new Error(`${label} sparse indices format or count is invalid`)
    const indexBytes = componentBytes[patch.indices.componentType]!
    const indices = viewRange(parsed, patch.indices.bufferView, patch.indices.byteOffset, sparseCount * indexBytes, `${label} sparse indices`)
    const values = viewRange(parsed, patch.values.bufferView, patch.values.byteOffset, sparseCount * size, `${label} sparse values`)
    if (indices % indexBytes || values % bytes) throw new Error(`${label} sparse data alignment is invalid`)
    for (const descriptor of [patch.indices, patch.values]) {
      const view = reference(list(parsed.json, "bufferViews"), descriptor.bufferView, "sparse bufferView")
      if (view.byteStride !== undefined || view.target !== undefined) throw new Error(`${label} sparse bufferViews must be packed`)
    }
    const data = new DataView(parsed.bin.buffer, parsed.bin.byteOffset, parsed.bin.byteLength)
    let previous = -1
    for (let i = 0; i < sparseCount; i++) {
      const value = component(data, indices + i * indexBytes, patch.indices.componentType)
      if (value <= previous || value >= count) throw new Error(`${label} sparse indices must be increasing, unique and in range`)
      previous = value
    }
    sparse = { count: sparseCount, indices, values, componentType: patch.indices.componentType }
  }
  return { accessor, count, width, size, stride, start, componentOffsets, sparse }
}

function component(data: DataView, offset: number, type: number): number {
  switch (type) {
    case 5120: return data.getInt8(offset)
    case 5121: return data.getUint8(offset)
    case 5122: return data.getInt16(offset, true)
    case 5123: return data.getUint16(offset, true)
    case 5125: return data.getUint32(offset, true)
    case 5126: return data.getFloat32(offset, true)
    default: throw new Error("Unsupported accessor component type")
  }
}

function accessorReader(parsed: Parsed) {
  const cache = new Map<number, { accessor: Document; values: Float64Array; width: number }>()
  return (index: number, label = "accessor") => {
    reference(list(parsed.json, "accessors"), index, label)
    const cached = cache.get(index)
    if (cached) return cached
    const layout = accessorLayout(parsed, index, label), { accessor, count, width } = layout
    // A bounded decoder also covers implicit-zero accessors with no backing bytes.
    if (count * width > 32 * 1024 * 1024) throw new Error(`${label} exceeds the decoded component limit`)
    const values = new Float64Array(count * width), data = new DataView(parsed.bin.buffer, parsed.bin.byteOffset, parsed.bin.byteLength)
    const readElement = (element: number, offset: number) => {
      for (let c = 0; c < width; c++) values[element * width + c] = component(data, offset + layout.componentOffsets[c]!, accessor.componentType)
    }
    if (accessor.bufferView !== undefined) for (let i = 0; i < count; i++) readElement(i, layout.start + i * layout.stride)
    if (layout.sparse) {
      const sparse = layout.sparse, bytes = componentBytes[sparse.componentType]!
      for (let i = 0; i < sparse.count; i++) readElement(component(data, sparse.indices + i * bytes, sparse.componentType), sparse.values + i * layout.size)
    }
    for (let i = 0; i < values.length; i++) {
      let value = values[i]!
      if (accessor.normalized) {
        if (accessor.componentType === 5120) value = Math.max(-1, value / 127)
        if (accessor.componentType === 5121) value /= 255
        if (accessor.componentType === 5122) value = Math.max(-1, value / 32767)
        if (accessor.componentType === 5123) value /= 65535
      }
      if (!Number.isFinite(value)) throw new Error(`${label} contains non-finite values`)
      values[i] = value
    }
    const result = { accessor, values, width }
    cache.set(index, result)
    return result
  }
}

export function parseGLB(input: Uint8Array | ArrayBuffer): Parsed {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input
  if (!(bytes instanceof Uint8Array) || bytes.length < 20) throw new Error("GLB header is missing or truncated")
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (header.getUint32(0, true) !== 0x46546c67) throw new Error("Invalid GLB magic")
  if (header.getUint32(4, true) !== 2) throw new Error("Unsupported GLB version")
  if (header.getUint32(8, true) !== bytes.length) throw new Error("GLB length does not match its bytes")
  let json: Document | undefined, bin = new Uint8Array(), sawBin = false, chunk = 0
  for (let offset = 12; offset < bytes.length; chunk++) {
    if (offset + 8 > bytes.length) throw new Error("Truncated GLB chunk header")
    const length = header.getUint32(offset, true), type = header.getUint32(offset + 4, true)
    if (length % 4 || offset + 8 + length > bytes.length) throw new Error("Invalid GLB chunk length or alignment")
    const body = bytes.subarray(offset + 8, offset + 8 + length)
    if (chunk === 0 && type !== 0x4e4f534a) throw new Error("GLB first chunk must be JSON")
    if (type === 0x4e4f534a) {
      if (json) throw new Error("GLB has duplicate JSON chunks")
      try { json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) }
      catch { throw new Error("Invalid GLB JSON chunk") }
    } else if (type === 0x004e4942) {
      if (sawBin || chunk !== 1) throw new Error("GLB BIN chunk must occur once, after JSON")
      sawBin = true; bin = body.slice()
    }
    offset += 8 + length
  }
  if (!json || typeof json !== "object" || Array.isArray(json) || json.asset?.version !== "2.0") throw new Error("GLB must contain a glTF 2.0 document")
  const buffers = list(json, "buffers")
  if (buffers.length > 1 || buffers.some(buffer => buffer.uri !== undefined)) throw new Error("Only an embedded GLB buffer is supported; external buffers must be embedded first")
  for (const buffer of buffers) {
    const length = integer(buffer.byteLength, "buffer byteLength")
    if (length > bin.length || length && !sawBin) throw new Error("GLB BIN is shorter than its buffer length")
  }
  for (const view of list(json, "bufferViews")) {
    const buffer = reference(buffers, view.buffer, "bufferView buffer")
    const offset = integer(view.byteOffset ?? 0, "bufferView byteOffset"), length = integer(view.byteLength, "bufferView byteLength", 1)
    if (offset + length > buffer.byteLength || offset + length > bin.length) throw new Error("bufferView range exceeds the embedded buffer")
    if (view.byteStride !== undefined && (!Number.isSafeInteger(view.byteStride) || view.byteStride < 4 || view.byteStride > 252 || view.byteStride % 4)) throw new Error("bufferView byteStride must be an aligned value from 4 to 252")
  }
  const parsed = { json, bin }
  list(json, "accessors").forEach((_accessor, index) => accessorLayout(parsed, index))
  return parsed
}

function multiply(a: Matrix, b: Matrix): Matrix {
  const result = Array<number>(16).fill(0)
  for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) result[col * 4 + row]! += a[k * 4 + row]! * b[col * 4 + k]!
  return result
}

function transform(matrix: Matrix, point: number[]): number[] {
  return [0, 1, 2].map(row => matrix[row]! * point[0]! + matrix[row + 4]! * point[1]! + matrix[row + 8]! * point[2]! + matrix[row + 12]!)
}

function localMatrix(node: Document): Matrix {
  if (node.matrix !== undefined) {
    if (["translation", "rotation", "scale"].some(key => node[key] !== undefined)) throw new Error("Node matrix and TRS transforms cannot coexist")
    const matrix = vector(node.matrix, 16, "Node matrix")
    if (matrix[3] !== 0 || matrix[7] !== 0 || matrix[11] !== 0 || matrix[15] !== 1) throw new Error("Node matrix must be affine")
    return matrix
  }
  const [x, y, z, w] = vector(node.rotation ?? [0, 0, 0, 1], 4, "Node rotation") as [number, number, number, number]
  const [sx, sy, sz] = vector(node.scale ?? [1, 1, 1], 3, "Node scale") as [number, number, number]
  const [tx, ty, tz] = vector(node.translation ?? [0, 0, 0], 3, "Node translation") as [number, number, number]
  if (Math.abs(Math.hypot(x, y, z, w) - 1) > 0.001) throw new Error("Node rotation must be a unit quaternion")
  return [sx * (1 - 2 * (y * y + z * z)), sx * 2 * (x * y + z * w), sx * 2 * (x * z - y * w), 0,
    sy * 2 * (x * y - z * w), sy * (1 - 2 * (x * x + z * z)), sy * 2 * (y * z + x * w), 0,
    sz * 2 * (x * z + y * w), sz * 2 * (y * z - x * w), sz * (1 - 2 * (x * x + y * y)), 0, tx, ty, tz, 1]
}

function textureSlots(material: Document): Document[] {
  const result: Document[] = []
  function visit(object: any) {
    if (!object || typeof object !== "object") return
    for (const [key, value] of Object.entries(object)) {
      if (key === "extras") continue
      if (key.endsWith("Texture") && value && typeof value === "object" && !Array.isArray(value)) result.push(value)
      else visit(value)
    }
  }
  visit(material)
  return result
}

function imageBytes(parsed: Parsed, image: Document): { bytes: Uint8Array; mime: string } {
  if (image.bufferView !== undefined) {
    const view = reference(list(parsed.json, "bufferViews"), image.bufferView, "image bufferView")
    if (typeof image.mimeType !== "string") throw new Error("Embedded image needs a mimeType")
    return { bytes: parsed.bin.slice(view.byteOffset ?? 0, (view.byteOffset ?? 0) + view.byteLength), mime: image.mimeType }
  }
  if (typeof image.uri === "string") {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i.exec(image.uri)
    if (match) {
      try { return { bytes: Uint8Array.from(atob(match[2]!), c => c.charCodeAt(0)), mime: match[1]! } }
      catch { throw new Error("Invalid embedded image data URI") }
    }
  }
  throw new Error("External images are unsupported; embed the texture in the GLB first")
}

function inspectModel(parsed: Parsed) {
  const { json } = parsed, read = accessorReader(parsed)
  const nodes = list(json, "nodes"), meshes = list(json, "meshes"), skins = list(json, "skins"), animations = list(json, "animations")
  const parents = Array<number>(nodes.length).fill(-1)
  for (const [index, node] of nodes.entries()) {
    localMatrix(node)
    for (const child of list(node, "children")) {
      reference(nodes, child, "child node")
      if (parents[child] !== -1) throw new Error("Node has more than one parent")
      parents[child] = index
    }
    if (node.mesh !== undefined) reference(meshes, node.mesh, "mesh")
    if (node.skin !== undefined) {
      reference(skins, node.skin, "skin")
      if (node.mesh === undefined) throw new Error("A skin node must reference a mesh")
    }
  }
  const worlds = Array<Matrix>(nodes.length), state = new Uint8Array(nodes.length)
  function world(index: number): Matrix {
    if (state[index] === 1) throw new Error("Node hierarchy contains a cycle")
    if (state[index] === 2) return worlds[index]!
    state[index] = 1
    const parent = parents[index]!, local = localMatrix(nodes[index])
    worlds[index] = parent < 0 ? local : multiply(world(parent), local)
    if (!worlds[index]!.every(Number.isFinite)) throw new Error("Node world transform is non-finite")
    state[index] = 2
    return worlds[index]!
  }
  nodes.forEach((_node, index) => world(index))
  for (const scene of list(json, "scenes")) for (const root of list(scene, "nodes")) {
    reference(nodes, root, "scene root")
    if (parents[root] !== -1) throw new Error("Scene root already has a parent")
  }
  if (json.scene !== undefined) reference(list(json, "scenes"), json.scene, "scene")
  for (const skin of skins) {
    const joints = list(skin, "joints")
    if (!joints.length || new Set(joints).size !== joints.length) throw new Error("Skin joints must be non-empty and unique")
    for (const joint of joints) reference(nodes, joint, "skin joint")
    if (skin.skeleton !== undefined) reference(nodes, skin.skeleton, "skin skeleton")
    if (skin.inverseBindMatrices !== undefined) {
      const bind = read(skin.inverseBindMatrices, "inverse bind accessor")
      if (bind.accessor.type !== "MAT4" || bind.accessor.componentType !== 5126 || bind.accessor.count < joints.length) throw new Error("Skin inverse bind matrix accessor has an invalid shape or count")
      for (let i = 0; i < joints.length; i++) if (bind.values[i * 16 + 3] !== 0 || bind.values[i * 16 + 7] !== 0 || bind.values[i * 16 + 11] !== 0 || bind.values[i * 16 + 15] !== 1) throw new Error("Skin inverse bind matrix must be affine")
    }
  }
  for (const image of list(json, "images")) imageBytes(parsed, image)
  for (const texture of list(json, "textures")) {
    const sources = [texture.source, texture.extensions?.EXT_texture_webp?.source, texture.extensions?.KHR_texture_basisu?.source].filter(value => value !== undefined)
    if (!sources.length) throw new Error("Texture has no embedded image source")
    for (const source of sources) reference(list(json, "images"), source, "texture image")
    if (texture.sampler !== undefined) reference(list(json, "samplers"), texture.sampler, "texture sampler")
  }
  for (const material of list(json, "materials")) for (const slot of textureSlots(material)) reference(list(json, "textures"), slot.index, "material texture")
  let vertices = 0, triangles = 0
  for (const mesh of meshes) for (const primitive of list(mesh, "primitives")) {
    if (primitive.extensions?.KHR_draco_mesh_compression) throw new Error("KHR_draco_mesh_compression (Draco) must be decompressed before export")
    const attributes = primitive.attributes ?? {}, position = read(attributes.POSITION, "POSITION accessor")
    if (position.accessor.type !== "VEC3") throw new Error("POSITION accessor must have VEC3 shape")
    for (const [semantic, index] of Object.entries(attributes)) {
      const attribute = read(index as number, `${semantic} accessor`)
      if (attribute.accessor.count !== position.accessor.count) throw new Error(`${semantic} accessor count must match POSITION count`)
      const shape = semantic === "POSITION" || semantic === "NORMAL" ? ["VEC3"] : semantic === "TANGENT" || /^(JOINTS|WEIGHTS)_\d+$/.test(semantic) ? ["VEC4"] : /^TEXCOORD_\d+$/.test(semantic) ? ["VEC2"] : /^COLOR_\d+$/.test(semantic) ? ["VEC3", "VEC4"] : []
      if (shape.length && !shape.includes(attribute.accessor.type)) throw new Error(`${semantic} accessor shape must be ${shape.join(" or ")}`)
      if (/^JOINTS_\d+$/.test(semantic)) {
        if (![5121, 5123].includes(attribute.accessor.componentType) || attribute.accessor.normalized) throw new Error(`${semantic} requires non-normalized unsigned integer components`)
        if (attributes[semantic.replace("JOINTS", "WEIGHTS")] === undefined) throw new Error(`${semantic} requires matching WEIGHTS attributes`)
      }
      if (/^WEIGHTS_\d+$/.test(semantic)) {
        const a = attribute.accessor
        if (!(a.componentType === 5126 && !a.normalized || [5121, 5123].includes(a.componentType) && a.normalized)) throw new Error(`${semantic} component format must be float or normalized unsigned bytes/shorts`)
        if (attributes[semantic.replace("WEIGHTS", "JOINTS")] === undefined) throw new Error(`${semantic} requires matching JOINTS attributes`)
        if (attribute.values.some(value => value < 0)) throw new Error(`${semantic} weights must be non-negative`)
      }
    }
    for (const target of list(primitive, "targets")) for (const [semantic, index] of Object.entries(target)) {
      const accessor = read(index as number, `morph ${semantic} accessor`).accessor
      if (!["POSITION", "NORMAL", "TANGENT"].includes(semantic) || accessor.type !== "VEC3" || accessor.count !== position.accessor.count) throw new Error("Morph accessor shape or count must match POSITION")
    }
    if (mesh.weights !== undefined) vector(mesh.weights, list(primitive, "targets").length, "Mesh morph weights")
    if (primitive.material !== undefined) reference(list(json, "materials"), primitive.material, "primitive material")
    let count = position.accessor.count
    if (primitive.indices !== undefined) {
      const indices = read(primitive.indices, "indices accessor")
      if (indices.accessor.type !== "SCALAR" || ![5121, 5123, 5125].includes(indices.accessor.componentType) || indices.accessor.normalized) throw new Error("Mesh indices must be unsigned integer scalars")
      if (indices.values.some(index => index >= position.accessor.count)) throw new Error("Mesh index is outside the POSITION accessor range")
      count = indices.accessor.count
    }
    const mode = primitive.mode ?? 4
    if (!Number.isInteger(mode) || mode < 0 || mode > 6 || mode === 4 && count % 3) throw new Error("Primitive topology or triangle index count is invalid")
    vertices += position.accessor.count
    triangles += mode === 4 ? count / 3 : mode >= 5 ? Math.max(0, count - 2) : 0
  }
  for (const node of nodes) if (node.mesh !== undefined) {
    const mesh = meshes[node.mesh]
    if (node.weights !== undefined) vector(node.weights, list(mesh.primitives[0] ?? {}, "targets").length, "Node morph weights")
    if (node.skin === undefined) continue
    const skin = skins[node.skin]
    for (const primitive of mesh.primitives) {
      const attributes = primitive.attributes
      if (attributes.JOINTS_0 === undefined || attributes.WEIGHTS_0 === undefined) throw new Error("Skinned geometry requires JOINTS_0 and WEIGHTS_0")
      const groups = Object.keys(attributes).filter(key => /^JOINTS_\d+$/.test(key)).map(key => ({ joints: read(attributes[key]).values, weights: read(attributes[key.replace("JOINTS", "WEIGHTS")]).values }))
      const count = read(attributes.POSITION).accessor.count
      for (let vertex = 0; vertex < count; vertex++) {
        let total = 0
        for (const group of groups) for (let c = 0; c < 4; c++) {
          const joint = group.joints[vertex * 4 + c]!, weight = group.weights[vertex * 4 + c]!
          if (joint >= skin.joints.length) throw new Error("JOINTS index is outside the referenced skin")
          total += weight
        }
        if (!Number.isFinite(total) || total <= 0) throw new Error("Skin weights must have a positive finite sum for every vertex")
      }
    }
  }
  for (const animation of animations) {
    const samplers = list(animation, "samplers")
    for (const sampler of samplers) {
      const input = read(sampler.input, "animation input accessor")
      read(sampler.output, "animation output accessor")
      if (input.accessor.type !== "SCALAR" || input.accessor.componentType !== 5126) throw new Error("Animation input accessor format is invalid")
      if (!["LINEAR", "STEP", "CUBICSPLINE"].includes(sampler.interpolation ?? "LINEAR")) throw new Error("Unsupported animation interpolation")
      if (sampler.interpolation === "CUBICSPLINE" && input.accessor.count < 2) throw new Error("Cubic animation input count must be at least two")
      for (let i = 0; i < input.values.length; i++) if (input.values[i]! < 0 || i > 0 && input.values[i]! <= input.values[i - 1]!) throw new Error("Animation timestamps must increase and be non-negative")
    }
    const targets = new Set<string>()
    for (const channel of list(animation, "channels")) {
      const sampler = reference(samplers, channel.sampler, "animation sampler"), target = channel.target
      if (!target || target.node === undefined) continue
      const node = reference(nodes, target.node, "animation target node"), path = target.path
      if (!["translation", "rotation", "scale", "weights"].includes(path)) throw new Error("Unsupported animation target path")
      if (node.matrix !== undefined && path !== "weights") throw new Error("Animation cannot target a matrix node's TRS")
      const key = `${target.node}:${path}`
      if (targets.has(key)) throw new Error("Duplicate animation channel target")
      targets.add(key)
      const input = read(sampler.input), output = read(sampler.output)
      const arity = path === "weights" ? list(meshes[node.mesh]?.primitives?.[0] ?? {}, "targets").length : 1
      const shape = path === "weights" ? "SCALAR" : path === "rotation" ? "VEC4" : "VEC3"
      if (!arity || output.accessor.type !== shape || output.accessor.count !== input.accessor.count * arity * (sampler.interpolation === "CUBICSPLINE" ? 3 : 1)) throw new Error("Animation output accessor shape or count does not match its target and keyframes")
      if (["translation", "scale"].includes(path) && output.accessor.componentType !== 5126 || ["rotation", "weights"].includes(path) && output.accessor.componentType !== 5126 && !output.accessor.normalized) throw new Error("Animation output component format is invalid")
    }
  }
  return { read, worlds, parents, vertices, triangles }
}

export function validateCapturedModel(input: Uint8Array | ArrayBuffer, kind: "model" | "rigging" | "animation" = "model", textured = false): Document {
  const parsed = parseGLB(input), { json } = parsed
  inspectModel(parsed)
  const meshes = list(json, "meshes")
  if (kind !== "model") {
    if (meshes.length && meshes.every(mesh => /^armature(?:[ _-]*mesh)?$/i.test(mesh.name ?? ""))) throw new Error("Captured an armature helper; wait for the complete character model")
    if (!list(json, "skins").length || !list(json, "nodes").some(node => node.skin !== undefined && node.mesh !== undefined)) throw new Error("The captured preview has no rig skin or skeleton; wait for the rigged character")
    if (kind === "animation" && !list(json, "animations").some(animation => list(animation, "channels").length)) throw new Error("The captured rig has no animation clips")
  }
  if (textured && !meshes.some(mesh => list(mesh, "primitives").some(primitive => primitive.material !== undefined && textureSlots(json.materials[primitive.material]).length))) throw new Error("The captured helper has no character textures; wait for the complete textured model")
  return json
}

function bounds(parsed: Parsed, model: ReturnType<typeof inspectModel>): { min: number[]; max: number[] } {
  const { json } = parsed, nodes = list(json, "nodes"), meshes = list(json, "meshes"), skins = list(json, "skins")
  const roots = list(json, "scenes")[json.scene ?? 0]?.nodes ?? nodes.flatMap((_node, index) => model.parents[index] === -1 ? [index] : [])
  const active = new Set<number>(), pending = [...roots]
  while (pending.length) {
    const index = pending.pop()!
    if (active.has(index)) continue
    active.add(index); pending.push(...list(nodes[index], "children"))
  }
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
  for (const index of active) {
    const node = nodes[index]
    if (node.mesh === undefined) continue
    const mesh = meshes[node.mesh], skin = node.skin === undefined ? undefined : skins[node.skin]
    const bind = skin?.inverseBindMatrices === undefined ? undefined : model.read(skin.inverseBindMatrices).values
    const matrices: Matrix[] | undefined = skin?.joints.map((joint: number, i: number) => multiply(model.worlds[joint]!, bind ? Array.from(bind.subarray(i * 16, i * 16 + 16)) : identity()))
    for (const primitive of mesh.primitives) {
      const positions = model.read(primitive.attributes.POSITION).values
      const morphs = list(primitive, "targets").map(target => target.POSITION === undefined ? undefined : model.read(target.POSITION).values)
      const morphWeights = node.weights ?? mesh.weights ?? []
      const groups = skin ? Object.keys(primitive.attributes).filter(key => /^JOINTS_\d+$/.test(key)).map(key => ({ joints: model.read(primitive.attributes[key]).values, weights: model.read(primitive.attributes[key.replace("JOINTS", "WEIGHTS")]).values })) : []
      for (let vertex = 0; vertex < positions.length / 3; vertex++) {
        const point = Array.from(positions.subarray(vertex * 3, vertex * 3 + 3))
        morphs.forEach((morph, i) => { if (morph) for (let c = 0; c < 3; c++) point[c]! += morph[vertex * 3 + c]! * (morphWeights[i] ?? 0) })
        let placed: number[]
        if (matrices) {
          placed = [0, 0, 0]
          let total = 0
          for (const group of groups) for (let c = 0; c < 4; c++) {
            const weight = group.weights[vertex * 4 + c]!
            if (!weight) continue
            const value = transform(matrices[group.joints[vertex * 4 + c]!]!, point)
            for (let axis = 0; axis < 3; axis++) placed[axis]! += weight * value[axis]!
            total += weight
          }
          placed = placed.map(value => value / total)
        } else placed = transform(model.worlds[index]!, point)
        for (let axis = 0; axis < 3; axis++) {
          if (!Number.isFinite(placed[axis])) throw new Error("World bounds contain a non-finite position")
          min[axis] = Math.min(min[axis]!, placed[axis]!); max[axis] = Math.max(max[axis]!, placed[axis]!)
        }
      }
    }
  }
  if (!min.every(Number.isFinite)) throw new Error("The GLB has no mesh geometry in its selected scene")
  return { min, max }
}

function textureMapping(slot: Document) {
  const extension = slot.extensions?.KHR_texture_transform ?? {}
  const texCoord = integer(extension.texCoord ?? slot.texCoord ?? 0, "Texture texCoord")
  const offset = vector(extension.offset ?? [0, 0], 2, "Texture transform offset"), scale = vector(extension.scale ?? [1, 1], 2, "Texture transform scale")
  const rotation = extension.rotation ?? 0
  if (typeof rotation !== "number" || !Number.isFinite(rotation)) throw new Error("Texture transform rotation must be finite")
  return { texCoord, offset, scale, rotation, key: JSON.stringify([texCoord, ...offset, ...scale, rotation]) }
}

function removeExtension(object: Document, name: string) {
  if (!object.extensions) return
  delete object.extensions[name]
  if (!Object.keys(object.extensions).length) delete object.extensions
}

// Check the PNG container and chunk checksums before preserving its original bytes.
const pngCRC = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ crc >>> 1 : crc >>> 1
  return crc >>> 0
})

function preservedPNGSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  if (bytes.length < 45 || [137, 80, 78, 71, 13, 10, 26, 10].some((value, i) => bytes[i] !== value)) return
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (data.getUint32(8) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return
  const width = data.getUint32(16), height = data.getUint32(20)
  const bitDepth = bytes[24]!, colorType = bytes[25]!, allowed: Record<number, number[]> = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
  if (!width || !height || !allowed[colorType]?.includes(bitDepth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28]! > 1) return
  let imageData = false
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = data.getUint32(offset), end = offset + length + 12
    if (end > bytes.length) return
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8))
    let crc = 0xffffffff
    for (let i = offset + 4; i < end - 4; i++) crc = crc >>> 8 ^ pngCRC[(crc ^ bytes[i]!) & 255]!
    if ((~crc >>> 0) !== data.getUint32(end - 4) || type === "IHDR" && offset !== 8) return
    if (type === "IDAT" && length > 0) imageData = true
    if (type === "IEND") return length === 0 && end === bytes.length && imageData ? { width, height } : undefined
    offset = end
  }
  return
}

function packGLB(json: Document, bin: Uint8Array): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(json)), textLength = aligned(text.length), binLength = aligned(bin.length)
  const length = 20 + textLength + (bin.length ? 8 + binLength : 0)
  if (length > 0xfffffffc) throw new Error("Export exceeds the GLB length limit")
  const result = new Uint8Array(length), header = new DataView(result.buffer)
  header.setUint32(0, 0x46546c67, true); header.setUint32(4, 2, true); header.setUint32(8, length, true)
  header.setUint32(12, textLength, true); header.setUint32(16, 0x4e4f534a, true)
  result.fill(32, 20, 20 + textLength); result.set(text, 20)
  if (bin.length) {
    header.setUint32(20 + textLength, binLength, true); header.setUint32(24 + textLength, 0x004e4942, true)
    result.set(bin, 28 + textLength)
  }
  return result
}

export async function cleanGLBForRoblox(input: Uint8Array | ArrayBuffer, options: Partial<RobloxOptions> = {}, convertImage?: ImageConverter) {
  const settings = { longestSide: 10, maxTexture: 1024, maxTriangles: 20000, center: true, name: "Roblox model", ...options }
  for (const key of ["longestSide", "maxTexture", "maxTriangles"] as const) if (typeof settings[key] !== "number" || !Number.isFinite(settings[key]) || settings[key] <= 0 || key !== "longestSide" && !Number.isSafeInteger(settings[key])) throw new Error(`Invalid ${key} option`)
  if (typeof settings.center !== "boolean" || typeof settings.name !== "string" || settings.log !== undefined && typeof settings.log !== "function") throw new Error("Invalid center, name or log option")
  const parsed = parseGLB(input), { json } = parsed
  const handled = ["KHR_texture_transform", "KHR_mesh_quantization", "EXT_texture_webp", "KHR_texture_basisu"]
  for (const extension of list(json, "extensionsRequired")) if (![...handled, "KHR_materials_unlit"].includes(extension)) throw new Error(`Unsupported required extension: ${extension}`)
  for (const view of list(json, "bufferViews")) if (view.extensions?.EXT_meshopt_compression) throw new Error("EXT_meshopt_compression must be decompressed before export")
  const model = inspectModel(parsed), extent = bounds(parsed, model)
  const materials = list(json, "materials"), meshes = list(json, "meshes"), textures = list(json, "textures"), sourceImages = list(json, "images")
  const mappings = materials.map(material => {
    const slots = textureSlots(material), plans = slots.map(textureMapping)
    if (plans.some(plan => plan.key !== plans[0]?.key)) throw new Error("Material textures use incompatible UV sets or transforms; bake the textures to one UV layout before export")
    return { slots, mapping: plans[0] }
  })
  const sourceIndices = textures.map(texture => {
    const choices: number[] = [texture.source, texture.extensions?.EXT_texture_webp?.source, texture.extensions?.KHR_texture_basisu?.source].filter(value => value !== undefined)
    const choice = choices.find(index => ["image/png", "image/jpeg", "image/webp"].includes(imageBytes(parsed, sourceImages[index]).mime))
    if (choice === undefined) throw new Error("KTX/basisu textures need an embedded PNG, JPEG or WebP fallback before export")
    return choice
  })
  // Resolve all layouts before invoking image conversion, which may be expensive.
  for (const mesh of meshes) for (const primitive of mesh.primitives) {
    const mapping = mappings[primitive.material]?.mapping
    if (mapping && primitive.attributes[`TEXCOORD_${mapping.texCoord}`] === undefined) throw new Error(`Material requires missing TEXCOORD_${mapping.texCoord}; bake the texture UVs before export`)
  }
  const parts: { offset: number; bytes: Uint8Array }[] = [{ offset: 0, bytes: parsed.bin }]
  let length = parsed.bin.length
  json.bufferViews ??= []; json.accessors ??= []
  function append(bytes: Uint8Array): number {
    const offset = aligned(length)
    parts.push({ offset, bytes }); length = offset + bytes.length
    json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length })
    return json.bufferViews.length - 1
  }
  function appendFloats(values: ArrayLike<number>, type: string, template: Document = {}, withBounds = false): number {
    const bytes = new Uint8Array(values.length * 4), view = new DataView(bytes.buffer), width = widths[type]!
    const min = Array<number>(width).fill(Infinity), max = Array<number>(width).fill(-Infinity)
    for (let i = 0; i < values.length; i++) {
      const value = Math.fround(values[i]!)
      if (!Number.isFinite(value)) throw new Error("Converted accessor contains a non-finite float32 value")
      view.setFloat32(i * 4, value, true)
      min[i % width] = Math.min(min[i % width]!, value); max[i % width] = Math.max(max[i % width]!, value)
    }
    const accessor: Document = { ...template, bufferView: append(bytes), componentType: 5126, type, count: values.length / width }
    delete accessor.byteOffset; delete accessor.sparse; delete accessor.normalized
    if (withBounds || template.min !== undefined || template.max !== undefined) { accessor.min = min; accessor.max = max }
    json.accessors.push(accessor)
    return json.accessors.length - 1
  }
  const converted = new Map<number, number>()
  function packed(index: number, position = false): number {
    const existing = converted.get(index)
    if (existing !== undefined) return existing
    const source = model.read(index), result = appendFloats(source.values, source.accessor.type, source.accessor, position)
    converted.set(index, result)
    return result
  }
  const warnings: string[] = []
  function warn(message: string) { warnings.push(message); settings.log?.(message) }
  for (const [meshIndex, mesh] of meshes.entries()) for (const [primitiveIndex, primitive] of mesh.primitives.entries()) {
    const attributes = primitive.attributes, originalUV = mappings[primitive.material]?.mapping
    const uv = originalUV ? model.read(attributes[`TEXCOORD_${originalUV.texCoord}`]).values : undefined
    const positionCount = model.read(attributes.POSITION).accessor.count
    const count = primitive.indices === undefined ? positionCount : model.read(primitive.indices).accessor.count, mode = primitive.mode ?? 4
    const triangles = mode === 4 ? count / 3 : mode >= 5 ? Math.max(0, count - 2) : 0
    if (triangles > settings.maxTriangles) warn(`Mesh ${meshIndex} primitive ${primitiveIndex} has ${triangles} triangles, above the ${settings.maxTriangles} limit; geometry was preserved without decimation`)
    for (const [semantic, index] of Object.entries(attributes)) if (!/^JOINTS_\d+$/.test(semantic)) attributes[semantic] = packed(index as number, semantic === "POSITION")
    for (const target of list(primitive, "targets")) for (const [semantic, index] of Object.entries(target)) target[semantic] = packed(index as number, semantic === "POSITION")
    if (uv && originalUV) {
      const values = new Float64Array(uv.length), { scale, offset, rotation } = originalUV, cos = Math.cos(rotation), sin = Math.sin(rotation)
      for (let i = 0; i < uv.length; i += 2) {
        const u = uv[i]! * scale[0]!, v = uv[i + 1]! * scale[1]!
        values[i] = offset[0]! + cos * u - sin * v; values[i + 1] = offset[1]! + sin * u + cos * v
      }
      attributes.TEXCOORD_0 = appendFloats(values, "VEC2")
      if (originalUV.texCoord !== 0 || rotation !== 0 || scale[0] !== 1 || scale[1] !== 1 || offset[0] !== 0 || offset[1] !== 0) delete attributes.TANGENT
    }
  }
  const images: Document[] = [], imageMap = new Map<number, number>()
  for (const [index, texture] of textures.entries()) {
    const source = sourceIndices[index]!
    let output = imageMap.get(source)
    if (output === undefined) {
      const image = imageBytes(parsed, sourceImages[source])
      const originalSize = image.mime === "image/png" ? preservedPNGSize(image.bytes) : undefined
      let png: Uint8Array
      try {
        if (originalSize && originalSize.width <= settings.maxTexture && originalSize.height <= settings.maxTexture) png = image.bytes.slice()
        else {
          if (!convertImage) throw new Error("PNG image conversion requires an image converter")
          png = await convertImage(image.bytes.slice(), image.mime, settings.maxTexture)
        }
      }
      catch (cause) { throw new Error(`Image ${source} conversion failed: ${cause instanceof Error ? cause.message : String(cause)}`) }
      const signature = [137, 80, 78, 71, 13, 10, 26, 10]
      if (!(png instanceof Uint8Array) || png.length < 33 || signature.some((value, i) => png[i] !== value) || String.fromCharCode(...png.subarray(12, 16)) !== "IHDR") throw new Error(`Image ${source} converter did not return a PNG`)
      const header = new DataView(png.buffer, png.byteOffset, png.byteLength), width = header.getUint32(16), height = header.getUint32(20)
      if (header.getUint32(8) !== 13 || !width || !height || width > settings.maxTexture || height > settings.maxTexture) throw new Error(`Image ${source} PNG dimensions exceed the requested size or are invalid`)
      output = images.length
      const convertedImage = { ...sourceImages[source], bufferView: append(png.slice()), mimeType: "image/png" }
      delete convertedImage.uri
      images.push(convertedImage); imageMap.set(source, output)
    }
    texture.source = output
    removeExtension(texture, "EXT_texture_webp"); removeExtension(texture, "KHR_texture_basisu")
  }
  if (sourceImages.length || textures.length) json.images = images
  for (const { slots } of mappings) for (const slot of slots) { slot.texCoord = 0; removeExtension(slot, "KHR_texture_transform") }
  for (const key of ["extensionsUsed", "extensionsRequired"]) if (json[key]) {
    json[key] = json[key].filter((name: string) => !handled.includes(name))
    if (!json[key].length) delete json[key]
  }
  const size = extent.max.map((value, i) => value - extent.min[i]!), longest = Math.max(...size)
  const factor = longest > 0 ? settings.longestSide / longest : 1
  if (!Number.isFinite(factor)) throw new Error("Model scale is not finite")
  const translation = extent.min.map((value, i) => settings.center ? -(value + size[i]! / 2) * factor : 0)
  json.nodes ??= []
  if (!list(json, "scenes").length) { json.scenes = [{ nodes: model.parents.flatMap((parent, index) => parent < 0 ? [index] : []) }]; json.scene = 0 }
  const wrappers = new Map<number, number>()
  for (const scene of json.scenes) scene.nodes = list(scene, "nodes").map(root => {
    let index = wrappers.get(root)
    if (index === undefined) {
      index = json.nodes.length as number
      json.nodes.push({ name: settings.name, children: [root], scale: [factor, factor, factor], translation: [...translation] })
      wrappers.set(root, index)
    }
    return index
  })
  const rigged = list(json, "nodes").some(node => node.skin !== undefined)
  if (rigged || list(json, "animations").length || meshes.some(mesh => mesh.primitives.some((primitive: Document) => list(primitive, "targets").length))) warn("Sizing uses the rest pose and default morph weights; animated poses may extend beyond these bounds")
  const bin = new Uint8Array(length)
  for (const part of parts) bin.set(part.bytes, part.offset)
  json.buffers = [{ ...json.buffers?.[0], byteLength: bin.length }]
  const data = packGLB(json, bin)
  parseGLB(data)
  return { data, info: { vertices: model.vertices, triangles: model.triangles, size: size.map(value => value * factor), images: images.length, rigged, animations: list(json, "animations").length, warnings } }
}
