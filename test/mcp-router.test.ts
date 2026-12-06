import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Client, InMemoryTransport } from "@modelcontextprotocol/client"
import { serveStdio } from "@modelcontextprotocol/server/stdio"
import { AccountStore } from "../src/accounts/store.js"
import { createMcpServer } from "../src/mcp/tools.js"
import { GenerationPlanner } from "../src/generation/planner.js"
import type { MeshyRemote } from "../src/meshy/remote.js"
import type { OAuthManager } from "../src/oauth/manager.js"

test("generic MCP route binds host approval to exact options, reapproves credit fallback and discovers schemas", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "meshy-mcp-router-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const accounts = new AccountStore(join(directory, "accounts.json"))
  const first = await accounts.add("First")
  const backup = await accounts.add("Backup")
  for (const account of [first, backup]) await accounts.update(account.id, { status: "connected" })
  const balances = new Map([[first.id, 100], [backup.id, 100]])
  const paid: string[] = []
  const remote = { forAccount: (id: string) => ({
    listTools: async () => [{ name: "text_to_image", description: "One image", inputSchema: { type: "object", properties: { request_id: { type: "string" }, prompt: { type: "string" }, ai_model: { enum: ["nano-banana-2"], type: "string" } }, required: ["request_id", "prompt"], additionalProperties: false } }],
    getBalanceInfo: async () => ({ balance: balances.get(id)!, prices: { text_to_image: 9 } }),
    invoke: async () => { paid.push(id); return { task_id: "image-task", status: "PENDING" } },
  }) } as unknown as MeshyRemote
  const oauth = { withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run() } as unknown as OAuthManager
  const server = createMcpServer({ accounts, oauth, remote, planner: new GenerationPlanner(accounts, oauth, remote), dashboardUrl: "http://127.0.0.1:12345", signingKey: Buffer.alloc(32, 5) })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const serving = serveStdio(() => server, { transport: serverTransport })
  const client = new Client({ name: "full-router-test", version: "1" }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } })
  let approve = false
  let race = false
  let savedState = ""
  const messages: string[] = []
  const send = serverTransport.send.bind(serverTransport)
  serverTransport.send = async (message, options) => {
    if ("result" in message && message.result && typeof message.result === "object" && "requestState" in message.result) savedState = String(message.result.requestState)
    await send(message, options)
  }
  client.setRequestHandler("elicitation/create", async (request) => {
    messages.push(request.params.message)
    if (race && /First/.test(request.params.message)) balances.set(first.id, 0)
    return approve ? { action: "accept", content: { approve: true } } : { action: "decline" }
  })
  try {
    await client.connect(clientTransport)
    const capabilities = await client.callTool({ name: "mesh_capabilities", arguments: { tool: "text_to_image" } })
    assert.match(JSON.stringify(capabilities), /nano-banana-2/)
    assert.equal(paid.length, 0)
    const args = { tool: "text_to_image", arguments: { prompt: "robot", ai_model: "nano-banana-2" } }
    const declined = await client.callTool({ name: "mesh_execute", arguments: args })
    assert.match(JSON.stringify(declined), /declined/)
    assert.equal(paid.length, 0)
    const swapped = await client.request({ method: "tools/call", params: { name: "mesh_execute", arguments: { ...args, arguments: { prompt: "changed", ai_model: "nano-banana-2" } }, requestState: savedState, inputResponses: { approval: { action: "accept", content: { approve: true } } } } })
    assert.equal(swapped.isError, true)
    assert.equal(paid.length, 0)
    approve = true; race = true
    const result = await client.callTool({ name: "mesh_execute", arguments: args })
    assert.notEqual(result.isError, true, JSON.stringify(result))
    assert.deepEqual(paid, [backup.id])
    assert.match(messages.at(-2)!, /First/)
    assert.match(messages.at(-1)!, /Backup/)
    assert.ok(messages.every((message) => /6 credits/.test(message)))
    assert.equal((await accounts.tasks())[0]!.accountId, backup.id)
  } finally { await Promise.allSettled([client.close(), serving.close()]) }
})
