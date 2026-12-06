import { Client, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client"
import type { CallToolResult } from "@modelcontextprotocol/client"
import type { OAuthManager } from "../oauth/manager.js"
import { MESHY_MCP_URL } from "../oauth/provider.js"

export const DEFAULT_GENERATION = Object.freeze({
  aiModel: "meshy-6-lite",
  previewCredits: 5,
  refineCredits: 10,
  totalCredits: 15,
  source: "https://github.com/meshy-dev/meshy-mcp-server/blob/main/README.md#models--credits",
})

export type RemoteFailureKind = "insufficient_credits" | "rejected" | "not_approved" | "reauth_required" | "uncertain" | "unavailable"

export class MeshyRemoteError extends Error {
  constructor(readonly kind: RemoteFailureKind, message: string, readonly requestId?: string) {
    super(message)
    this.name = "MeshyRemoteError"
  }
}

export interface MeshyTask {
  id: string
  status: string
  progress?: number
  model_urls?: Record<string, string>
  output?: { model_urls?: Record<string, string>; thumbnail_url?: string }
  consumed_credits?: number
  [key: string]: unknown
}

export interface AccountRemote {
  getBalance(): Promise<number>
  previewTextTo3D(prompt: string, requestId: string): Promise<MeshyTask>
  refineTextTo3D(taskId: string, prompt: string, requestId: string): Promise<MeshyTask>
  getTask(taskId: string): Promise<MeshyTask>
  downloadModel(taskId: string): Promise<unknown>
  listTools(): Promise<HostedTool[]>
  getBalanceInfo(): Promise<BalanceInfo>
  invoke(name: string, args: Record<string, unknown>, requestId?: string): Promise<unknown>
}

export type HostedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number]
export interface BalanceInfo {
  balance: number
  prices: Record<string, unknown>
  otherPrices?: Record<string, unknown>
}

type RemoteClient = Pick<Client, "connect" | "callTool" | "close"> & Partial<Pick<Client, "listTools">>

export interface MeshyRemoteOptions {
  createClient?: () => RemoteClient
}

export class MeshyRemote {
  private readonly createClient: () => RemoteClient

  constructor(private readonly oauth: OAuthManager, options: MeshyRemoteOptions = {}) {
    this.createClient = options.createClient ?? (() => new Client({ name: "meshy-account-dashboard", version: "0.1.0" }))
  }

  forAccount(accountId: string): AccountRemote {
    return {
      getBalance: () => this.call(accountId, "get_balance", {}).then(readBalance),
      previewTextTo3D: (prompt, requestId) => {
        validateRequestId(requestId)
        return this.call(accountId, "text_to_3d_preview", {
          prompt, ai_model: DEFAULT_GENERATION.aiModel, request_id: requestId,
        }, requestId).then((value) => asTask(value, requestId))
      },
      refineTextTo3D: (taskId, prompt, requestId) => {
        validateRequestId(requestId)
        return this.call(accountId, "text_to_3d_refine", {
          preview_task_id: taskId, texture_prompt: prompt, request_id: requestId,
        }, requestId).then((value) => asTask(value, requestId))
      },
      getTask: (taskId) => this.call(accountId, "get_task", { task_id: taskId }).then((value) => asTask(value)),
      downloadModel: (taskId) => this.call(accountId, "download_model", { task_id: taskId, format: "glb" }).then(downloadResult),
      getBalanceInfo: () => this.call(accountId, "get_balance", {}).then((value) => {
        const record = value as Record<string, unknown>
        return { balance: readBalance(value), prices: record.prices && typeof record.prices === "object" ? record.prices as Record<string, unknown> : {}, ...(record.other_prices && typeof record.other_prices === "object" ? { otherPrices: record.other_prices as Record<string, unknown> } : {}) }
      }),
      listTools: () => this.oauth.withAccountLock(accountId, async () => {
        const client = this.createClient()
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(MESHY_MCP_URL), { authProvider: this.oauth.provider(accountId), redirectPolicy: "same-origin" }))
          if (!client.listTools) throw new Error("Meshy catalogue discovery is unavailable")
          const tools: HostedTool[] = []
          let cursor: string | undefined
          do {
            const page = await client.listTools(cursor ? { cursor } : {})
            tools.push(...page.tools)
            cursor = page.nextCursor
            if (tools.length > 500) throw new Error("Meshy catalogue exceeds the supported size")
          } while (cursor)
          return tools
        } catch (cause) {
          if (isReauthFailure(cause)) {
            await this.oauth.markReauthRequired(accountId)
            throw new MeshyRemoteError("reauth_required", "Meshy sign-in expired or was revoked. Reconnect this account.")
          }
          throw new MeshyRemoteError("unavailable", "Meshy catalogue could not be reached; this account cannot quote a new operation.")
        } finally { await client.close().catch(() => undefined) }
      }),
      invoke: (name, args, requestId) => {
        if (requestId) validateRequestId(requestId)
        return this.call(accountId, name, args, requestId)
      },
    }
  }

  private call(accountId: string, name: string, args: Record<string, unknown>, requestId?: string): Promise<unknown> {
    return this.oauth.withAccountLock(accountId, async () => {
      let client: RemoteClient | undefined
      let submitted = false
      try {
        client = this.createClient()
        const transport = new StreamableHTTPClientTransport(new URL(MESHY_MCP_URL), {
          authProvider: this.oauth.provider(accountId),
          redirectPolicy: "same-origin",
        })
        await client.connect(transport)
        submitted = true
        const result = await client.callTool({ name, arguments: args })
        if (result.isError) throw toolFailure(result, requestId)
        const structured = result.structuredContent
        if (structured !== undefined) return structured
        const text = result.content.find((item) => item.type === "text")
        if (!text || text.type !== "text") throw new MeshyRemoteError(requestId ? "uncertain" : "unavailable", `Meshy ${name} returned no result${requestId ? `; reconcile operation ${requestId} before another submission` : ""}`, requestId)
        try { return JSON.parse(text.text) as unknown } catch { return { text: text.text } }
      } catch (cause) {
        if (cause instanceof MeshyRemoteError) {
          if (cause.kind === "reauth_required") await this.oauth.markReauthRequired(accountId)
          throw cause
        }
        if (isReauthFailure(cause)) {
          await this.oauth.markReauthRequired(accountId)
          throw new MeshyRemoteError("reauth_required", "Meshy sign-in expired or was revoked. Reconnect this account.")
        }
        if (submitted && requestId) {
          throw new MeshyRemoteError("uncertain", `Meshy may have accepted this operation. Reconcile it using the same request ID (${requestId}); do not start a new job.`, requestId)
        }
        throw new MeshyRemoteError("unavailable", "Meshy could not be reached. No operation result was received.")
      } finally {
        if (client) await client.close().catch(() => undefined)
      }
    })
  }
}

function validateRequestId(requestId: string): void {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw new Error("Meshy request ID must be a UUID")
  }
}

function toolFailure(result: CallToolResult, requestId?: string): MeshyRemoteError {
  const message = result.content.filter((item) => item.type === "text").map((item) => item.type === "text" ? item.text : "").join(" ")
  if (/(?:invalid|expired|revoked) (?:access |refresh )?token|invalid_grant|unauthorized/i.test(message)) {
    return new MeshyRemoteError("reauth_required", "Meshy sign-in expired or was revoked. Reconnect this account.")
  }
  if (/\bupgrade (?:your )?plan\b/i.test(message)) {
    return new MeshyRemoteError("rejected", "Meshy requires a plan upgrade for this operation. Check the originating account's plan.")
  }
  if (/payment required\s*\(402\)|insufficient funds|(?:insufficient|not enough|requires?\s+\d+|need(?:s)?\s+\d+|out of).{0,60}(?:credits?|balance)|(?:credits?|balance).{0,60}(?:insufficient|not enough|required|need|requires)/i.test(message)) {
    return new MeshyRemoteError("insufficient_credits", "Meshy reported insufficient credits. Refresh the account balance before retrying.")
  }
  return new MeshyRemoteError(requestId ? "uncertain" : "unavailable", "Meshy returned an error without confirming the operation's outcome. Inspect its original account before retrying.", requestId)
}

function isReauthFailure(error: unknown): boolean {
  if (error instanceof SdkHttpError && error.status === 401) return true
  if (error instanceof UnauthorizedError) return true
  if (!error || typeof error !== "object") return false
  const value = error as { code?: unknown; message?: unknown }
  return value.code === "invalid_grant" || value.code === "invalid_token" ||
    typeof value.message === "string" && /(?:invalid|expired|revoked) (?:access |refresh )?token|invalid_grant/i.test(value.message)
}

function readBalance(value: unknown): number {
  let candidate = value
  for (let depth = 0; depth < 5; depth++) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) break
    const record = candidate as Record<string, unknown>
    for (const key of ["available_credits", "balance", "credits", "credit_balance", "total_credits"]) {
      const amount = record[key]
      if (typeof amount === "number" && Number.isFinite(amount) && amount >= 0) return amount
    }
    candidate = record.account ?? record.data ?? record.result ?? record.balance
  }
  throw new MeshyRemoteError("rejected", "Meshy returned an unreadable credit balance.")
}

function asTask(value: unknown, requestId?: string): MeshyTask {
  let candidate = value
  for (let depth = 0; depth < 5; depth++) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) break
    const record = candidate as Record<string, unknown>
    if (requestId && ["CREATING", "RESULT_UNKNOWN"].includes(String(record.status))) throw new MeshyRemoteError("uncertain", `Meshy is still creating this task; reconcile operation ${requestId} instead of starting another`, requestId)
    const id = typeof record.task_id === "string" ? record.task_id : record.id
    if (typeof id === "string" && id.length > 0) {
      if (record.status !== undefined && typeof record.status !== "string") break
      return { ...record, id, status: typeof record.status === "string" ? record.status : "PENDING" }
    }
    candidate = record.data ?? record.result ?? record.task
  }
  throw new MeshyRemoteError("rejected", "Meshy returned an invalid task response.")
}

function downloadResult(value: unknown): unknown {
  if (typeof value === "string") return { url: value }
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  if (typeof record.url === "string" || typeof record.glb === "string" || typeof record.download_url === "string") return value
  if (record.model_urls && typeof record.model_urls === "object") return value
  if (typeof record.text === "string") {
    try { return downloadResult(JSON.parse(record.text) as unknown) } catch {
      const url = record.text.match(/https:\/\/[^\s<>"]+/)?.[0]
      return url ? { url } : value
    }
  }
  return value
}
