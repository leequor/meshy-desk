import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { readUploadFile, saveMeshyFile, uploadMeshyFile } from "../src/meshy/files.js"

test("official redirect transfer saves exact bytes once without credentials or overwriting", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-files-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const destination = join(directory, "image.png")
  const bytes = Buffer.from("verified image bytes")
  const calls: string[] = []
  const fake = async (url: string | URL | Request, options?: RequestInit) => {
    calls.push(String(url))
    assert.equal(options?.redirect, "manual")
    assert.equal(options?.headers, undefined)
    return calls.length === 1 ? new Response(null, { status: 302, headers: { location: "https://assets.meshy.ai/output.png?signature=signed" } }) : new Response(bytes, { headers: { "content-type": "image/png" } })
  }
  const result = await saveMeshyFile("https://api.meshy.ai/image", destination, fake as typeof fetch)
  assert.deepEqual(await readFile(destination), bytes)
  assert.equal(result.bytes, bytes.length)
  assert.equal(result.sha256, createHash("sha256").update(bytes).digest("hex"))
  await assert.rejects(saveMeshyFile("https://api.meshy.ai/image", destination, fake as typeof fetch), /already exists/)
  assert.equal(calls.length, 2)
  assert.deepEqual(await readdir(directory), ["image.png"])
})

test("unsafe destinations, redirect escapes, empty responses and interrupted transfers leave no file", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-files-bad-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const destination = join(directory, "model.glb")
  for (const url of ["http://assets.meshy.ai/model", "https://assets.meshy.ai.evil.invalid/model", "https://user:secret@assets.meshy.ai/model", "https://127.0.0.1/private", "https://attacker-controlled.s3.amazonaws.com/file", "https://attacker.cloudfront.net/file"]) await assert.rejects(saveMeshyFile(url, destination), /official Meshy HTTPS/)
  const redirected = async () => new Response(null, { status: 302, headers: { location: "https://127.0.0.1/private" } })
  await assert.rejects(saveMeshyFile("https://api.meshy.ai/model", destination, redirected as typeof fetch), /official Meshy HTTPS/)
  const html = async () => new Response("<html>expired</html>", { headers: { "content-type": "text/html" } })
  await assert.rejects(saveMeshyFile("https://assets.meshy.ai/model", destination, html as typeof fetch), /page instead/)
  const empty = async () => new Response(new Uint8Array())
  await assert.rejects(saveMeshyFile("https://assets.meshy.ai/model", destination, empty as typeof fetch), /empty file/)
  const broken = async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2])); controller.error(new Error("connection lost")) } }))
  await assert.rejects(saveMeshyFile("https://assets.meshy.ai/model", destination, broken as typeof fetch), /connection lost/)
  assert.deepEqual(await readdir(directory), [])
})

test("uploads validate local purpose/size and PUT the exact file with only the signed headers", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-upload-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, "image.png")
  const bytes = Buffer.from("local image")
  await writeFile(path, bytes)
  const file = await readUploadFile(path, "image")
  assert.deepEqual(file.bytes, bytes)
  assert.equal(file.format, "png")
  await assert.rejects(readUploadFile(path, "model"), /Unsupported model/)
  let count = 0
  const fake = async (_url: unknown, options?: RequestInit) => {
    count++
    assert.equal(options?.method, "PUT")
    assert.equal(options?.redirect, "error")
    assert.deepEqual(options?.headers, { "Content-Type": "image/png" })
    assert.deepEqual(Buffer.from(options!.body as Uint8Array), bytes)
    return new Response(null, { status: 200 })
  }
  await uploadMeshyFile({ upload_url: "https://assets.meshy.ai/upload?signature=private", upload_headers: { "Content-Type": "image/png" } }, bytes, fake as typeof fetch)
  assert.equal(count, 1)
  await assert.rejects(uploadMeshyFile({ upload_url: "https://evil.invalid/upload", upload_headers: {} }, bytes, fake as typeof fetch), /official Meshy HTTPS/)
  assert.equal(count, 1)
})
