import { createHash, randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { link, mkdir, readFile, stat, unlink } from "node:fs/promises"
import { dirname, extname, isAbsolute } from "node:path"
import { Readable, Transform } from "node:stream"
import { pipeline } from "node:stream/promises"

export async function readUploadFile(path: string, purpose: "image" | "model") {
  if (!isAbsolute(path)) throw new Error("Use an absolute file path")
  const format = extname(path).slice(1).toLowerCase()
  const formats = purpose === "image" ? ["png", "jpg", "jpeg", "webp"] : ["glb", "gltf", "obj", "fbx", "stl"]
  const info = await stat(path)
  const limit = purpose === "image" ? 20_000_000 : 104_857_600
  if (!formats.includes(format) || !info.isFile() || !info.size || info.size > limit) throw new Error(`Unsupported ${purpose} format or file size`)
  const bytes = await readFile(path)
  if (bytes.length !== info.size || bytes.length > limit) throw new Error("File changed while reading; select the file again")
  return { bytes, format, sha256: createHash("sha256").update(bytes).digest("hex") }
}

export async function uploadMeshyFile(value: unknown, bytes: Buffer, fetchFn: typeof fetch = fetch): Promise<void> {
  const upload = value as { upload_url?: unknown; upload_headers?: unknown }
  if (typeof upload?.upload_url !== "string" || !upload.upload_headers || typeof upload.upload_headers !== "object") throw new Error("Meshy returned an invalid upload contract")
  const url = storageUrl(upload.upload_url, true)
  const headers = upload.upload_headers as Record<string, string>
  if (Object.values(headers).some((value) => typeof value !== "string")) throw new Error("Meshy returned invalid upload headers")
  const response = await fetchFn(url, { method: "PUT", headers, body: new Uint8Array(bytes), redirect: "error", signal: AbortSignal.timeout(120_000) }).catch(() => { throw new Error("File upload did not return a result. No generation was requested; inspect the upload before trying again.") })
  await response.body?.cancel()
  if (!response.ok) throw new Error(`Meshy storage rejected the upload (HTTP ${response.status}); no generation was requested`)
}

export async function saveMeshyFile(source: string, destination: string, fetchFn: typeof fetch = fetch) {
  if (!isAbsolute(destination)) throw new Error("Use an absolute destination file path")
  try { await stat(destination); throw new Error("Destination already exists; choose a new filename") }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause }
  let url = storageUrl(source)
  let response: Response | undefined
  for (let hop = 0; hop < 5; hop++) {
    response = await fetchFn(url, { redirect: "manual", signal: AbortSignal.timeout(120_000) })
    if (![301, 302, 303, 307, 308].includes(response.status)) break
    const location = response.headers.get("location")
    await response.body?.cancel()
    if (!location) throw new Error("Meshy storage returned a redirect without a destination")
    url = storageUrl(new URL(location, url).href)
  }
  if (!response?.ok || !response.body) { await response?.body?.cancel(); throw new Error(`Meshy file transfer failed (HTTP ${response?.status ?? "unknown"}); use a fresh link if it expired`) }
  if (/text\/html|application\/json/i.test(response.headers.get("content-type") ?? "")) { await response.body.cancel(); throw new Error("Meshy returned a page instead of an image or model file") }
  const temporary = `${destination}.${randomUUID()}.part`
  let bytes = 0
  const hash = createHash("sha256")
  try {
    await mkdir(dirname(destination), { recursive: true })
    const check = new Transform({ transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length
      if (bytes > 512 * 1024 * 1024) { done(new Error("Meshy file exceeds the 512 MiB local transfer limit")); return }
      hash.update(chunk); done(null, chunk)
    } })
    await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), check, createWriteStream(temporary, { flags: "wx", mode: 0o600 }))
    if (!bytes) throw new Error("Meshy returned an empty file")
    await link(temporary, destination)
    return { path: destination, bytes, sha256: hash.digest("hex") }
  } finally { await unlink(temporary).catch(() => undefined) }
}

function storageUrl(value: string, upload = false): URL {
  const url = new URL(value)
  const host = url.hostname.toLowerCase()
  // Upload destinations come directly from Meshy's authenticated create_upload contract.
  const domains = upload ? ["meshy.ai", "amazonaws.com", "cloudfront.net", "aliyuncs.com"] : ["meshy.ai"]
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443" || !domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) throw new Error("File transfer requires an official Meshy HTTPS storage link")
  return url
}
