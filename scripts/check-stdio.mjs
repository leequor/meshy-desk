import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, parse, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Entry } from "@napi-rs/keyring"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { AccountStore } from "../dist/src/accounts/store.js"
import { WindowsVault } from "../dist/src/accounts/vault.js"
import { MeshyDownloads } from "../dist/src/meshy/downloads.js"

// Only this disposable profile and keyring namespace are read, written or cleaned up.
const root = fileURLToPath(new URL("../", import.meta.url))
const entry = fileURLToPath(new URL("../dist/src/index.js", import.meta.url))
const reports = join(root, "reports")
const temporary = await mkdtemp(join(tmpdir(), "meshy-stdio-check-"))
const profile = join(temporary, "profile"), localData = join(temporary, "LocalAppData")
const dataDirectory = join(localData, "Meshy Account Dashboard")
const directory = join(profile, "Downloads", "Meshy Desk")
const captureDirectory = join(profile, "Redirected Downloads 中文")
const service = `Meshy Desk offline check ${randomUUID()}`
const entries = new Set(["request-state-signing-key"])
const isolatedEntry = name => { entries.add(name); return new Entry(service, name) }
const vault = new WindowsVault(isolatedEntry)
const networkAudit = join(temporary, "outbound-attempts.txt")
const guard = join(temporary, "deny-network.mjs")
const childEnv = {
  LOCALAPPDATA: localData, APPDATA: join(profile, "AppData", "Roaming"), USERPROFILE: profile,
  HOMEDRIVE: parse(profile).root.slice(0, 2), HOMEPATH: profile.slice(parse(profile).root.length - 1),
  TEMP: join(temporary, "tmp"), TMP: join(temporary, "tmp"),
  MESHY_DESK_VAULT_SERVICE: service, MESHY_DESK_OFFLINE_CHECK: "1",
}
const cycles = []
let cleaned = false
try {
  await Promise.all([mkdir(dataDirectory, { recursive: true }), mkdir(captureDirectory, { recursive: true }), mkdir(childEnv.APPDATA, { recursive: true }), mkdir(childEnv.TEMP, { recursive: true }), mkdir(reports, { recursive: true })])
  assert.ok(isolatedEntry("request-state-signing-key").getSecret() == null, "Test vault namespace must start empty")
  await writeFile(guard, `import { appendFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { homedir } from 'node:os';
if (homedir() !== ${JSON.stringify(profile)} || process.env.LOCALAPPDATA !== ${JSON.stringify(localData)} || process.env.MESHY_DESK_VAULT_SERVICE !== ${JSON.stringify(service)} || process.env.MESHY_DESK_OFFLINE_CHECK !== '1') throw new Error('Offline child environment is not isolated');
const deny = () => { appendFileSync(${JSON.stringify(networkAudit)}, 'blocked\\n'); throw new Error('Network disabled during offline verification'); };
globalThis.fetch = deny;
Socket.prototype.connect = deny;
`)
  const accounts = new AccountStore(join(dataDirectory, "accounts.json"))
  const owner = await accounts.add("Offline fixture")
  vault.set(owner.id, { subject: "synthetic-offline-subject" })
  const since = Date.parse("2026-12-06T00:00:00Z")
  const task = id => ({ id, accountId: owner.id, requestId: `fixture-${id}`, promptHash: "", status: "SUCCEEDED", tool: "text_to_image", taskType: "image", createdAt: new Date(since + 1).toISOString() })
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9ZkAAAAASUVORK5CYII=", "base64")
  const denyRemote = async () => { throw new Error("Fixture must not contact Meshy") }
  const downloads = new MeshyDownloads(join(dataDirectory, "downloads.json"), directory, accounts, {
    read: async (_tool, args, accountId) => {
      assert.equal(args.task_id, "fixture-saved"); assert.equal(accountId, owner.id)
      return { accountId, result: { task_id: args.task_id, status: "SUCCEEDED", image_urls: ["https://assets.meshy.ai/offline-fixture.png"] } }
    }, prepare: denyRemote, confirm: denyRemote,
  }, async url => { assert.equal(String(url), "https://assets.meshy.ai/offline-fixture.png"); return new Response(png) }, () => since, undefined, undefined, join(profile, "Downloads"))
  await downloads.snapshot()
  await accounts.saveTask(task("fixture-saved"))
  await downloads.runOnce()
  await accounts.saveTask({ ...task("fixture-queued"), status: "PENDING" })
  await downloads.enqueue("fixture-queued")
  await downloads.configure(false, captureDirectory)
  const seeded = await downloads.snapshot()
  assert.deepEqual(seeded.jobs.map(job => job.status), ["saved", "waiting"])
  assert.equal(seeded.jobs[0].files.length, 1, "Restart check must include a real saved fixture file")
  await downloads.close()
  const fixtureState = await readFile(join(dataDirectory, "downloads.json"), "utf8")
  let firstDownloads, signingKey
  for (let cycle = 1; cycle <= 2; cycle++) {
    const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", pathToFileURL(guard).href, entry], cwd: temporary, env: childEnv, stderr: "pipe" })
    transport.stderr?.on("data", () => {})
    const client = new Client({ name: "meshy-isolated-offline-check", version: "1.0.0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } })
    try {
      await client.connect(transport)
      assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28")
      const tools = (await client.listTools()).tools.map(tool => tool.name)
      assert.equal(tools.length, 13)
      assert.ok(["mesh_generate_text_to_3d", "mesh_capabilities", "mesh_execute", "mesh_reconcile_tool", "mesh_upload_file", "mesh_save_file", "mesh_downloads"].every(name => tools.includes(name)))
      const result = await client.callTool({ name: "mesh_dashboard_url", arguments: {} })
      assert.ok(!result.isError, "Dashboard URL tool must succeed")
      const url = JSON.stringify(result).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
      assert.ok(url)
      const page = await fetch(url, { signal: AbortSignal.timeout(5000) })
      assert.equal(page.status, 200)
      const html = await page.text()
      assert.match(html, /Meshy Desk/); assert.match(html, /id="alias-connect-form"/)
      const getJSON = async path => {
        const response = await fetch(`${url}${path}`, { signal: AbortSignal.timeout(5000) })
        assert.equal(response.status, 200)
        return response.json()
      }
      const accountState = await getJSON("/api/accounts")
      assert.equal(accountState.accounts.length, 1)
      assert.equal(accountState.accounts[0].id, owner.id)
      const tasks = (await getJSON("/api/tasks")).tasks
      assert.deepEqual(tasks.map(task => task.id), ["fixture-saved", "fixture-queued"])
      // mesh_downloads runs a worker pass; HTTP GET only reads its persisted snapshot.
      const state = await getJSON("/api/downloads")
      assert.equal(state.enabled, false)
      assert.equal(state.directory, directory); assert.equal(state.captureDirectory, captureDirectory)
      for (const path of [state.directory, state.captureDirectory]) assert.ok(isAbsolute(path) && !relative(temporary, path).startsWith(".."), "All output paths must stay in the disposable profile")
      assert.deepEqual(state.jobs.map(job => job.status), ["saved", "waiting"])
      firstDownloads ??= state
      assert.deepEqual(state, firstDownloads, "Fixture queue, settings and file records must survive the restart")
      let savedFiles = 0
      for (const job of state.jobs) for (const file of job.files) {
        const delivered = await fetch(`${url}${file.href}`, { signal: AbortSignal.timeout(5000) })
        assert.equal(delivered.status, 200)
        const bytes = Buffer.from(await delivered.arrayBuffer())
        assert.deepEqual(bytes, png)
        assert.equal(bytes.length, file.bytes)
        assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256)
        savedFiles++
      }
      assert.equal(savedFiles, 1)
      const denied = await fetch(`${url}/api/connect`, {
        method: "POST", headers: { Origin: "https://foreign.example", "Content-Type": "application/json" },
        body: JSON.stringify({ label: "must-not-connect" }), signal: AbortSignal.timeout(5000),
      })
      assert.equal(denied.status, 403)
      assert.equal((await getJSON("/api/accounts")).accounts.length, 1)
      const persistedKey = isolatedEntry("request-state-signing-key").getSecret()
      assert.ok(persistedKey?.length === 32, "Service must create a key in the unique test vault")
      signingKey ??= Buffer.from(persistedKey)
      assert.ok(Buffer.from(vault.requestStateKey()).equals(signingKey), "Isolated signing key must survive restart")
      cycles.push({ cycle, pid: transport.pid, protocol: client.getNegotiatedProtocolVersion(), tools: tools.length, dashboardStatus: page.status, savedFiles, originStatus: denied.status, signingKeyPersisted: true })
    } finally {
      await client.close()
      await transport.close()
    }
    assert.equal(await readFile(join(dataDirectory, "downloads.json"), "utf8"), fixtureState, "Offline startup must not rewrite or process the fixture queue")
    await assert.rejects(access(join(dataDirectory, "service.json")), { code: "ENOENT" }, "Service must remove its own descriptor on shutdown")
  }
  assert.equal(vault.get(owner.id).subject, "synthetic-offline-subject")
  await assert.rejects(access(networkAudit), { code: "ENOENT" }, "No child process may attempt an outbound connection")
} finally {
  const failures = []
  for (const name of entries) {
    try {
      const credential = new Entry(service, name)
      if (credential.getSecret() != null) credential.deleteCredential()
      assert.ok(credential.getSecret() == null, "Unique test credential must be removed")
    } catch (error) { failures.push(error) }
  }
  try { await rm(temporary, { recursive: true, force: true }); await assert.rejects(access(temporary), { code: "ENOENT" }) }
  catch (error) { failures.push(error) }
  if (failures.length) throw new AggregateError(failures, "Isolated verification cleanup failed")
  cleaned = true
}
const report = { checkedAt: new Date().toISOString(), cycles, syntheticState: true, isolatedProfile: true, uniqueVaultNamespace: true, outboundAttempts: 0, cleaned }
await writeFile(join(reports, "stdio-check.json"), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report, null, 2))
