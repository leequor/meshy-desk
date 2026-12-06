import assert from "node:assert/strict"
import { test } from "node:test"
import { SdkErrorCode, SdkHttpError, UnauthorizedError } from "@modelcontextprotocol/client"
import type { CallToolResult } from "@modelcontextprotocol/client"
import type { OAuthManager } from "../src/oauth/manager.js"
import { DEFAULT_GENERATION, MeshyRemote, MeshyRemoteError, type MeshyRemoteOptions } from "../src/meshy/remote.js"

type ToolCall = { name: string; arguments?: Record<string, unknown> }

function setup(response: (call: ToolCall) => Promise<CallToolResult> | CallToolResult, onReauth: (id: string) => Promise<void> = async () => {}) {
  const calls: ToolCall[] = []
  let lockCount = 0
  const client = {
    connect: async () => {},
    callTool: async (call: ToolCall) => {
      calls.push(call)
      return response(call)
    },
    close: async () => {},
  }
  const oauth = {
    provider: () => ({}),
    withAccountLock: async (_id: string, operation: () => Promise<unknown>) => {
      lockCount++
      return operation()
    },
    markReauthRequired: onReauth,
  } as unknown as OAuthManager
  const options: MeshyRemoteOptions = { createClient: () => client as never }
  return { remote: new MeshyRemote(oauth, options), calls, locked: () => lockCount }
}

function result(structuredContent?: Record<string, unknown>, isError = false, text?: string): CallToolResult {
  return {
    isError,
    content: text ? [{ type: "text", text }] : [],
    ...(structuredContent ? { structuredContent } : {}),
  } as CallToolResult
}

test("pinned Meshy model pricing comes from the official documented 6 Lite costs", async () => {
  const remote = await import("../src/meshy/remote.js") as unknown as Record<string, unknown>
  assert.deepEqual(remote.DEFAULT_GENERATION, {
    aiModel: "meshy-6-lite",
    previewCredits: 5,
    refineCredits: 10,
    totalCredits: 15,
    source: "https://github.com/meshy-dev/meshy-mcp-server/blob/main/README.md#models--credits",
  })
})

test("hosted tool calls preserve request IDs and normalize balance, task, and download outputs", async () => {
  const signedUrl = "https://cdn.meshy.ai/model.glb?signature=private"
  const fake = setup((call) => {
    switch (call.name) {
      case "get_balance": return result({ result: { account: { balance: { available_credits: 120 } } } })
      case "text_to_3d_preview": return result({ task_id: "preview-1", status: "PENDING" })
      case "text_to_3d_refine": return result({ task_id: "refine-1", status: "PENDING" })
      case "get_task": return result({ task_id: "preview-1", status: "SUCCEEDED", model_urls: { glb: signedUrl } })
      case "download_model": return result({ url: signedUrl })
      default: throw new Error("unexpected hosted tool")
    }
  })
  const account = fake.remote.forAccount("account-1")
  const previewRequestId = "8466a4e2-3013-4d3f-93d2-4ea3307e06ba"
  const refineRequestId = "b3415be1-879f-44c8-a534-8032520980f2"

  assert.equal(await account.getBalance(), 120)
  assert.equal((await account.previewTextTo3D("a bronze owl", previewRequestId)).id, "preview-1")
  assert.equal((await account.refineTextTo3D("preview-1", "weathered copper", refineRequestId)).id, "refine-1")
  assert.equal((await account.getTask("preview-1")).model_urls?.glb, signedUrl)
  assert.equal((await account.downloadModel("preview-1") as { url: string }).url, signedUrl)

  assert.deepEqual(fake.calls.map(({ name }) => name), ["get_balance", "text_to_3d_preview", "text_to_3d_refine", "get_task", "download_model"])
  assert.deepEqual(fake.calls[1]?.arguments, { prompt: "a bronze owl", ai_model: DEFAULT_GENERATION.aiModel, request_id: previewRequestId })
  assert.deepEqual(fake.calls[2]?.arguments, { preview_task_id: "preview-1", texture_prompt: "weathered copper", request_id: refineRequestId })
  assert.equal(fake.calls[3]?.arguments?.task_id, "preview-1")
  assert.equal(fake.calls[4]?.arguments?.format, "glb")
  assert.equal(fake.locked(), 5)
})

test("insufficient-credit tool errors are definite and safe to report", async () => {
  for (const message of ["Only 4 credits available; 5 required.", "Error: Payment required (402). Insufficient funds."]) {
    const fake = setup(() => result(undefined, true, message))
    await assert.rejects(fake.remote.forAccount("account-1").previewTextTo3D("owl", "8466a4e2-3013-4d3f-93d2-4ea3307e06ba"), (error: unknown) =>
      error instanceof MeshyRemoteError && error.kind === "insufficient_credits" && !error.message.includes(message),
    )
  }
})

test("a lost create response is uncertain and retains its exact request ID for reconciliation", async () => {
  const requestId = "8466a4e2-3013-4d3f-93d2-4ea3307e06ba"
  const fake = setup(async () => { throw new Error("socket closed after request") })
  await assert.rejects(fake.remote.forAccount("account-1").previewTextTo3D("owl", requestId), (error: unknown) =>
    error instanceof MeshyRemoteError && error.kind === "uncertain" && error.requestId === requestId && error.message.includes(requestId),
  )
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0]?.arguments?.request_id, requestId)
})

test("only an authentication failure marks the account for reauthorization", async () => {
  const reauthorized: string[] = []
  for (const failure of [
    () => new UnauthorizedError("unauthorized"),
    () => new SdkHttpError(SdkErrorCode.ClientHttpAuthentication, "unauthorized after refresh", { status: 401 }),
  ]) {
    const fake = setup(async () => { throw failure() }, async (id) => { reauthorized.push(id) })
    await assert.rejects(fake.remote.forAccount("account-1").getBalance(), (error: unknown) =>
      error instanceof MeshyRemoteError && error.kind === "reauth_required",
    )
  }
  assert.deepEqual(reauthorized, ["account-1", "account-1"])

  const toolAuthFailure = setup(() => result(undefined, true, "Expired refresh token"), async (id) => { reauthorized.push(id) })
  await assert.rejects(toolAuthFailure.remote.forAccount("account-2").getBalance(), (error: unknown) =>
    error instanceof MeshyRemoteError && error.kind === "reauth_required",
  )
  assert.deepEqual(reauthorized, ["account-1", "account-1", "account-2"])
})

test("plan-restricted downloads explain the upgrade requirement without signing the account out", async () => {
  const reauthorized: string[] = []
  const fake = setup(() => result(undefined, true, "Please upgrade plan to download models"), async (id) => { reauthorized.push(id) })
  await assert.rejects(fake.remote.forAccount("account-2").downloadModel("refined-task"), (error: unknown) =>
    error instanceof MeshyRemoteError && error.kind === "rejected" && /plan upgrade/i.test(error.message),
  )
  assert.deepEqual(reauthorized, [])
  assert.equal(fake.calls.length, 1, "a plan restriction must not trigger a retry")
})

test("empty create responses and unknown creation states retain uncertainty and request IDs", async () => {
  const requestId = "8466a4e2-3013-4d3f-93d2-4ea3307e06ba"
  const empty = setup(() => result())
  await assert.rejects(empty.remote.forAccount("one").invoke("text_to_image", { request_id: requestId }, requestId), (cause: unknown) => cause instanceof MeshyRemoteError && cause.kind === "uncertain" && cause.requestId === requestId)
  for (const status of ["RESULT_UNKNOWN", "CREATING"]) {
    const unknown = setup(() => result({ task_id: "unconfirmed", status }))
    await assert.rejects(unknown.remote.forAccount("one").previewTextTo3D("owl", requestId), (cause: unknown) => cause instanceof MeshyRemoteError && cause.kind === "uncertain")
  }
})

test("balance info preserves other_prices and catalogue auth/network errors are normalized", async () => {
  const wire = setup(() => result({ balance: 100, prices: {}, other_prices: { rig_model: 50, text_to_motion: { swift: 30 } } }))
  assert.deepEqual((await wire.remote.forAccount("one").getBalanceInfo()).otherPrices, { rig_model: 50, text_to_motion: { swift: 30 } })
  const invalidated: string[] = []
  const oauth = { provider: () => ({}), withAccountLock: async <T>(_id: string, run: () => Promise<T>) => run(), markReauthRequired: async (id: string) => { invalidated.push(id) } } as unknown as OAuthManager
  const remote = new MeshyRemote(oauth, { createClient: () => ({ connect: async () => { throw new UnauthorizedError("expired token") }, callTool: async () => result(), close: async () => {} }) as never })
  await assert.rejects(remote.forAccount("expired").listTools(), (cause: unknown) => cause instanceof MeshyRemoteError && cause.kind === "reauth_required")
  assert.deepEqual(invalidated, ["expired"])
})
