import { createHash, randomUUID } from "node:crypto"
import { z } from "zod"
import type { AccountStore } from "../accounts/store.js"
import type { OperationRecord, TaskRecord } from "../accounts/types.js"
import { MeshyRemoteError, type AccountRemote, type BalanceInfo, type HostedTool } from "../meshy/remote.js"
import type { OAuthManager } from "../oauth/manager.js"
import { BalanceChangedError, PLAN_LIFETIME_MS } from "./planner.js"
import { AGENT_ARTIFACTS_TOOL, CREATIVE_IMAGE_TOOL, isAgentTool, type AgentBackend } from "../meshy/web-agent.js"

const READ_TOOLS = new Set(["get_balance", "get_task", "list_tasks", "list_animations", AGENT_ARTIFACTS_TOOL])
const REPLAY_LIFETIME_MS = 29 * 24 * 60 * 60_000
type Arguments = Record<string, unknown>

export interface ToolPlan {
  id: string
  tool: string
  accountId: string
  accountLabel: string
  balance: number
  credits: number
  argumentHash: string
  requestId: string
  expiresAt: number
  replayable: boolean
  parentTaskIds: string[]
}

export class MeshyRouter {
  private readonly catalogue = new Map<string, { at: number; tools: HostedTool[] }>()
  private readonly plans = new Map<string, ToolPlan & { arguments: Arguments }>()

  constructor(
    private readonly accounts: AccountStore,
    private readonly oauth: Pick<OAuthManager, "withAccountLock">,
    private readonly remote: { forAccount(id: string): AccountRemote },
    private readonly now = Date.now,
    private readonly agent?: AgentBackend,
  ) {}

  async capabilities(tool?: string): Promise<unknown> {
    const result = []
    for (const account of await this.accounts.list()) {
      if (!account.enabled || account.status !== "connected") continue
      try {
        const tools = (await this.tools(account.id, tool)).filter((item) => !tool || item.name === tool).map((item) => tool ? item : { name: item.name, description: item.description?.slice(0, 240), parameters: Object.keys(item.inputSchema.properties ?? {}), required: item.inputSchema.required ?? [] })
        result.push({ accountId: account.id, accountLabel: account.label, tools })
      } catch { result.push({ accountId: account.id, accountLabel: account.label, error: "Catalogue unavailable; this account cannot authorize a new job." }) }
    }
    return { source: "https://mcp.meshy.ai/mcp", webAgentSource: this.agent ? "https://www.meshy.ai/agent-api/web/v4/agent" : undefined, creativeLabSource: this.agent ? "https://www.meshy.ai/meshyd-api/web/v1/creative-lab" : undefined, accounts: result, requestIds: "Managed by Meshy Desk; omit request_id from mesh_execute arguments. Website recovery reads saved chats/task IDs and never replays a generation POST.", routing: "New jobs use the first eligible account. Task and upload references stay on their owner." }
  }

  isImmediate(tool: string): boolean {
    return READ_TOOLS.has(tool) || tool === "create_upload"
  }

  async uploadAccount(minimumCredits: number, requestedAccountId?: string): Promise<{ id: string; label: string }> {
    for (const account of await this.accounts.list()) {
      if (!account.enabled || account.status !== "connected" || requestedAccountId && requestedAccountId !== account.id) continue
      try {
        if ((await this.balance(account.id)).balance >= minimumCredits) return account
      } catch (cause) { if (!(cause instanceof MeshyRemoteError) || requestedAccountId) throw cause }
    }
    throw new Error(`No connected account has ${minimumCredits} credits for the upload's next generation. Check the estimate or refresh balances.`)
  }

  async read(tool: string, args: Arguments, requestedAccountId?: string): Promise<unknown> {
    if (!this.isImmediate(tool)) throw new Error("This operation requires host approval")
    if (tool === AGENT_ARTIFACTS_TOOL) {
      if (!this.agent) throw new Error("Website Agent is unavailable")
      const id = string(args.source_task_id)
      const owner = await this.taskOwner(id, requestedAccountId)
      validate(await this.contract(owner, tool), args)
      return this.withOwner(owner, await this.agent.artifacts(owner, [id]))
    }
    if (tool === "create_upload" && !requestedAccountId) requestedAccountId = (await this.uploadAccount(1)).id
    if (tool === "get_task") {
      const owner = await this.taskOwner(string(args.task_id), requestedAccountId)
      const known = (await this.accounts.tasks()).find(t => t.id === args.task_id)
      if (known?.creative) {
        if (!this.agent) throw new Error("Creative Lab website session is unavailable")
        z.object({ task_id: z.string().min(1) }).strict().parse(args)
        const result = await this.agent.creativeTask(owner, known.id)
        await this.rememberTask(owner, result)
        return this.withOwner(owner, result)
      }
      const result = await this.invokeChecked(owner, tool, args)
      await this.rememberTask(owner, result)
      return this.withOwner(owner, result)
    }
    const results = []
    for (const account of await this.accounts.list()) {
      if (requestedAccountId ? account.id !== requestedAccountId : !account.enabled) continue
      if (account.status !== "connected") continue
      try {
        const result = await this.invokeChecked(account.id, tool, args)
        if (tool === "list_tasks") {
          const tasks = object(result).tasks
          if (Array.isArray(tasks)) for (const task of tasks) await this.rememberTask(account.id, task)
        }
        if (tool === "create_upload") {
          const id = string(object(result).upload_id)
          await this.accounts.saveUpload({ id, accountId: account.id, purpose: string(args.purpose), expiresAt: new Date(this.now() + 24 * 60 * 60_000).toISOString() })
        }
        if (tool === "get_balance") {
          const balance = object(result).balance
          if (typeof balance === "number" && Number.isFinite(balance) && balance >= 0) await this.accounts.update(account.id, { balance, balanceUpdatedAt: new Date(this.now()).toISOString() })
        }
        results.push(await this.withOwner(account.id, result))
        if (tool === "list_animations" || tool === "create_upload") break
      } catch (cause) {
        if (tool === "create_upload" || requestedAccountId) throw cause
        results.push({ accountId: account.id, accountLabel: account.label, error: cause instanceof MeshyRemoteError ? cause.message : "Meshy read failed" })
      }
    }
    if (!results.length) throw new Error("No connected eligible Meshy account is available")
    if (results.every((item) => Object.hasOwn(item as object, "error"))) throw new Error("Meshy could not read this function on any eligible account")
    return results.length === 1 ? results[0] : { accounts: results }
  }

  async prepare(tool: string, args: Arguments, requestedAccountId?: string, excluded: string[] = []): Promise<ToolPlan> {
    if (this.isImmediate(tool)) throw new Error("Use the immediate route for this free tool")
    if (Object.hasOwn(args, "request_id")) throw new Error("Meshy Desk manages request_id; omit it from arguments")
    const dependencies = await this.dependencies(args, requestedAccountId)
    const owner = dependencies.accountId ?? requestedAccountId
    const argumentHash = hashArguments(tool, args)
    const sourcePromptHash = tool === "text_to_3d_preview" && typeof args.prompt === "string" ? createHash("sha256").update(args.prompt.trim()).digest("hex") : undefined
    const pending = (await this.accounts.operations()).find((item) => item.kind === "tool" && item.argumentHash === argumentHash || item.kind === "preview" && sourcePromptHash === item.promptHash || item.kind === "refine" && tool === "text_to_3d_refine" && item.previewTaskId === args.preview_task_id)
    if (pending) throw new Error(`Reconcile operation ${pending.id} with ${pending.kind === "tool" ? "mesh_reconcile_tool" : "mesh_reconcile_operation"} before requesting it again.`)
    for (const [id, plan] of this.plans) if (plan.expiresAt <= this.now()) this.plans.delete(id)
    const failures = []
    for (const account of await this.accounts.list()) {
      if (owner && account.id !== owner || excluded.includes(account.id)) continue
      if (account.status !== "connected" || !account.enabled && tool !== "download_model") continue
      try {
        const contract = (await this.tools(account.id, tool)).find((item) => item.name === tool)
        if (!contract) { failures.push(`${account.label}: Meshy does not advertise ${tool}`); continue }
        const replayable = Object.hasOwn(contract.inputSchema.properties ?? {}, "request_id")
        const requestId = randomUUID()
        try { validate(contract, { ...args, ...(replayable ? { request_id: requestId } : {}) }) }
        catch (cause) { failures.push(`${account.label}: ${cause instanceof Error ? cause.message : "unsupported options"}`); continue }
        await this.checkParents(account.id, dependencies.taskIds)
        const info = await this.balance(account.id)
        const credits = isAgentTool(tool) && this.agent ? await this.agent.quote(account.id, args, tool) : quoteCredits(tool, args, info.prices, info.otherPrices)
        if (info.balance < credits) { failures.push(`${account.label}: ${info.balance} available, ${credits} required`); continue }
        const plan = { id: randomUUID(), tool, accountId: account.id, accountLabel: account.label, balance: info.balance, credits, argumentHash, requestId, expiresAt: this.now() + PLAN_LIFETIME_MS, replayable, parentTaskIds: dependencies.taskIds }
        this.plans.set(plan.id, { ...plan, arguments: structuredClone(args) })
        return plan
      } catch (cause) {
        if (!(cause instanceof MeshyRemoteError)) throw cause
        failures.push(`${account.label}: ${cause.message}`)
      }
    }
    throw new Error(owner ? `The originating account cannot perform ${tool}. ${failures.join("; ")} Tasks and uploads cannot move between accounts.` : `No eligible account can perform ${tool}. ${failures.join("; ")}`)
  }

  async confirm(planId: string, tool: string, args: Arguments, accountId: string): Promise<unknown> {
    return this.oauth.withAccountLock(accountId, async () => {
      const plan = this.plans.get(planId)
      if (!plan || plan.accountId !== accountId || plan.tool !== tool || plan.argumentHash !== hashArguments(tool, args) || plan.expiresAt <= this.now()) throw new Error("Tool confirmation is invalid, expired or already used")
      this.plans.delete(planId)
      const account = (await this.accounts.list()).find((item) => item.id === accountId)
      if (!account || account.status !== "connected" || !account.enabled && tool !== "download_model") throw new Error("The approved account is paused or requires sign-in")
      const dependencies = await this.dependencies(args, accountId)
      if (dependencies.accountId && dependencies.accountId !== accountId) throw new Error("Input ownership changed before submission")
      const contract = await this.contract(accountId, tool)
      validate(contract, { ...args, ...(plan.replayable ? { request_id: plan.requestId } : {}) })
      await this.checkParents(accountId, plan.parentTaskIds)
      const info = await this.balance(accountId)
      const credits = isAgentTool(tool) && this.agent ? await this.agent.quote(accountId, args, tool) : quoteCredits(tool, args, info.prices, info.otherPrices)
      if (credits !== plan.credits) throw new Error("Meshy prices changed. Request a fresh quote; no operation was submitted.")
      if (info.balance < plan.credits) throw new BalanceChangedError(accountId)
      if ((await this.accounts.operations()).some((item) => item.kind === "tool" && item.argumentHash === plan.argumentHash)) throw new Error("Reconcile the existing submission before starting another")
      const operation: OperationRecord = {
        id: plan.requestId, requestId: plan.requestId, accountId, kind: "tool", tool,
        argumentHash: plan.argumentHash, promptHash: plan.argumentHash, credits: plan.credits,
        replayable: plan.replayable, parentTaskIds: plan.parentTaskIds,
        ...(tool === "text_to_3d_preview" && typeof args.prompt === "string" ? { sourcePromptHash: createHash("sha256").update(args.prompt.trim()).digest("hex") } : {}),
        status: "uncertain", createdAt: new Date(this.now()).toISOString(),
      }
      await this.accounts.saveOperation(operation)
      return this.submit(operation, args)
    })
  }

  async reconcile(operationId: string, tool: string, args: Arguments): Promise<unknown> {
    const expected = hashArguments(tool, args)
    const completed = (await this.accounts.toolCompletions()).find((item) => item.id === operationId)
    if (completed) {
      if (completed.argumentHash !== expected || completed.tool !== tool) throw new Error("Arguments do not match the original operation")
      return completed.taskId ? this.read("get_task", { task_id: completed.taskId }, completed.accountId) : this.withOwner(completed.accountId, { completed: true, operationId, message: "This operation already completed. It was not submitted again." })
    }
    const pending = (await this.accounts.operations()).find((item) => item.id === operationId)
    if (!pending || pending.kind !== "tool") throw new Error("Unresolved tool operation not found")
    return this.oauth.withAccountLock(pending.accountId, async () => {
      const operation = (await this.accounts.operations()).find((item) => item.id === operationId)
      if (!operation) return this.reconcile(operationId, tool, args)
      if (operation.argumentHash !== expected || operation.tool !== tool) throw new Error("Arguments do not match the originally approved operation")
      if (isAgentTool(tool) && this.agent) return this.submit(operation, args, true)
      if (!operation.replayable) throw new Error("This tool has no request-ID duplicate protection. Inspect the originating account before another download; this operation will not be replayed.")
      if (!Number.isFinite(Date.parse(operation.createdAt)) || this.now() - Date.parse(operation.createdAt) >= REPLAY_LIFETIME_MS) throw new Error("Meshy's duplicate-protection window is ending; this operation will not be replayed")
      const contract = await this.contract(operation.accountId, tool)
      validate(contract, { ...args, request_id: operation.requestId })
      return this.submit(operation, args)
    })
  }

  private async submit(operation: OperationRecord, args: Arguments, recovery = false): Promise<unknown> {
    let result: unknown
    try {
      result = isAgentTool(operation.tool) && this.agent ? await this.agent.run(operation, args, recovery) : await this.remote.forAccount(operation.accountId).invoke(operation.tool!, { ...args, ...(operation.replayable ? { request_id: operation.requestId } : {}) }, operation.requestId)
    } catch (cause) {
      if (operation.tool === CREATIVE_IMAGE_TOOL && (!operation.creative || cause instanceof MeshyRemoteError && cause.kind !== "uncertain" && !operation.creative.taskId)) {
        await this.accounts.removeOperation(operation.id)
        if (cause instanceof MeshyRemoteError && cause.kind === "insufficient_credits" && !operation.parentTaskIds?.length && !hasUpload(args)) throw new BalanceChangedError(operation.accountId)
        throw cause
      }
      if (isAgentTool(operation.tool) && cause instanceof MeshyRemoteError && cause.kind === "not_approved" && operation.agent?.phase === "sent") {
        await this.accounts.removeOperation(operation.id)
        throw cause
      }
      if (isAgentTool(operation.tool) && !operation.agent && !operation.creative) {
        await this.accounts.removeOperation(operation.id)
        throw new Error("Meshy Agent failed before sending a request. Reconnect its Agent session or try again; nothing was submitted.")
      }
      if (cause instanceof MeshyRemoteError && cause.kind !== "uncertain" && !operation.agent && !operation.creative) {
        await this.accounts.removeOperation(operation.id)
        if (cause.kind === "insufficient_credits" && !operation.parentTaskIds?.length && !hasUpload(args)) throw new BalanceChangedError(operation.accountId)
        throw cause
      }
      throw new Error(`Meshy may have accepted ${operation.tool}. Reconcile operation ${operation.id} with the exact tool and arguments on its original account; do not submit a replacement.`)
    }
    if (operation.tool === "download_model") {
      let url: URL
      try { url = new URL(string(object(result).url)) }
      catch { throw new Error(`Meshy returned no usable download link. Inspect operation ${operation.id} on its original account before another allowance-consuming request.`) }
      if (url.protocol !== "https:" || url.username || url.password) throw new Error(`Meshy returned an unsafe download link. Inspect operation ${operation.id} before another request.`)
    }
    const task = taskRecord(operation.accountId, result, operation)
    if ((operation.replayable || isAgentTool(operation.tool)) && (!task || ["RESULT_UNKNOWN", "CREATING"].includes(task.status))) throw new Error(`Meshy has not confirmed creation. Reconcile operation ${operation.id}; do not create a replacement.`)
    await this.accounts.finishOperation(operation.id, task)
    await this.balance(operation.accountId).catch(() => undefined)
    return this.withOwner(operation.accountId, result)
  }

  private async tools(accountId: string, requestedTool?: string): Promise<HostedTool[]> {
    if (requestedTool && (isAgentTool(requestedTool) || requestedTool === AGENT_ARTIFACTS_TOOL)) return await this.agent?.tools(accountId, requestedTool).catch(() => []) ?? []
    const cached = this.catalogue.get(accountId)
    let tools = cached?.tools
    if (!cached || cached.at + 60_000 <= this.now()) {
      try {
        tools = await this.remote.forAccount(accountId).listTools()
        this.catalogue.set(accountId, { at: this.now(), tools })
      } catch (cause) {
        if (requestedTool || !this.agent) throw cause
        tools = []
      }
    }
    const webTools = !requestedTool || isAgentTool(requestedTool) || requestedTool === AGENT_ARTIFACTS_TOOL ? await this.agent?.tools(accountId).catch(() => []) ?? [] : []
    return [...tools!, ...webTools]
  }

  private async contract(accountId: string, name: string): Promise<HostedTool> {
    const tool = (await this.tools(accountId, name)).find((item) => item.name === name)
    if (!tool) throw new Error(`Meshy does not advertise ${name} on this connection. Use mesh_capabilities to inspect available functions.`)
    return tool
  }

  private async balance(accountId: string): Promise<BalanceInfo> {
    const info = await this.remote.forAccount(accountId).getBalanceInfo()
    if (!Number.isFinite(info.balance) || info.balance < 0) throw new Error("Meshy returned an invalid balance")
    await this.accounts.update(accountId, { balance: info.balance, balanceUpdatedAt: new Date(this.now()).toISOString() })
    return info
  }

  private async invokeChecked(accountId: string, tool: string, args: Arguments): Promise<unknown> {
    validate(await this.contract(accountId, tool), args)
    if (tool === "create_upload") {
      const limit = args.purpose === "image" ? 20_000_000 : 104_857_600
      const formats = args.purpose === "image" ? ["png", "jpg", "jpeg", "webp"] : ["glb", "gltf", "obj", "fbx", "stl"]
      if (!formats.includes(String(args.format)) || Number(args.size_bytes) > limit) throw new Error("The upload's format or size does not match its purpose")
    }
    return this.remote.forAccount(accountId).invoke(tool, args)
  }

  private async dependencies(args: Arguments, requestedAccountId?: string): Promise<{ accountId?: string; taskIds: string[] }> {
    const owners = new Set<string>()
    const taskIds = []
    for (const [key, value] of Object.entries(args)) {
      if (key === "source_task_ids" && Array.isArray(value)) {
        for (const id of value) { const taskId = string(id); owners.add(await this.taskOwner(taskId, requestedAccountId)); taskIds.push(taskId) }
      }
      if (/^(?:task_id|.+_task_id)$/.test(key) && typeof value === "string") {
        const owner = await this.taskOwner(value, requestedAccountId)
        owners.add(owner); taskIds.push(value)
      }
      if (/_upload_ids?$/.test(key) && value != null) {
        for (const id of Array.isArray(value) ? value : [value]) {
          const upload = (await this.accounts.uploads()).find((item) => item.id === id)
          if (!upload || Date.parse(upload.expiresAt) <= this.now()) throw new Error("Upload is unknown or expired; upload it through Meshy Desk first")
          if (upload.purpose !== (key === "model_upload_id" ? "model" : "image")) throw new Error("Upload purpose does not match this input")
          owners.add(upload.accountId)
        }
      }
    }
    if (owners.size > 1 || requestedAccountId && owners.size && !owners.has(requestedAccountId)) throw new Error("Input tasks or uploads belong to different Meshy accounts. They cannot be combined or moved.")
    const accountId = [...owners][0]
    return { ...(accountId ? { accountId } : {}), taskIds }
  }

  private async taskOwner(id: string, requestedAccountId?: string): Promise<string> {
    const known = (await this.accounts.tasks()).find((item) => item.id === id)
    if (known) {
      if (requestedAccountId && known.accountId !== requestedAccountId) throw new Error("Task belongs to another account")
      return known.accountId
    }
    for (const account of await this.accounts.list()) {
      if (account.status !== "connected" || requestedAccountId && requestedAccountId !== account.id) continue
      let task
      try { task = await this.remote.forAccount(account.id).getTask(id) }
      catch { continue } // Read-only ownership lookup may safely try the next connected account.
      if (task.id !== id) continue
      await this.rememberTask(account.id, task)
      return account.id
    }
    throw new Error("Task was not found on the connected accounts. Refresh list_tasks or reconnect the originating account.")
  }

  private async checkParents(accountId: string, ids: string[]): Promise<void> {
    for (const id of ids) {
      const task = await this.remote.forAccount(accountId).getTask(id)
      if (task.id !== id || task.status !== "SUCCEEDED") throw new Error(`Input task ${id} must succeed before this operation can start`)
      await this.rememberTask(accountId, task)
    }
  }

  private async rememberTask(accountId: string, value: unknown): Promise<void> {
    const task = taskRecord(accountId, value)
    if (!task) return
    const existing = (await this.accounts.tasks()).find((item) => item.id === task.id)
    await this.accounts.saveTask(existing ? { ...existing, status: task.status, ...(task.taskType ? { taskType: task.taskType } : {}) } : task)
  }

  private async withOwner(accountId: string, result: unknown): Promise<unknown> {
    const account = (await this.accounts.list()).find((item) => item.id === accountId)
    return { accountId, accountLabel: account?.label ?? "Removed account", result }
  }
}

export function hashArguments(tool: string, args: Arguments): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value
  return createHash("sha256").update(JSON.stringify(canonical({ tool, arguments: args }))).digest("hex")
}

export function quoteCredits(tool: string, args: Arguments, prices: Record<string, unknown>, otherPrices: Record<string, unknown> = {}): number {
  const number = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error(`Meshy did not publish a price for these ${tool} parameters`)
    return value
  }
  const model = typeof args.ai_model === "string" ? args.ai_model : "latest"
  const geometry = () => number(object(prices.geometry)[model]) + (args.geometry_resolution && args.geometry_resolution !== "standard" ? number(object(prices.geometry_resolution)[String(args.geometry_resolution)]) : 0)
  const texture = (name: string) => number(object(object(prices.texture)[name] ?? object(prices.texture)["meshy-7"])[String(args.texture_resolution ?? "2k")])
  const other = (name: string, documented: number) => number(Object.hasOwn(otherPrices, name) ? otherPrices[name] : documented)
  switch (tool) {
    case "text_to_3d_preview": return geometry()
    case "text_to_3d_refine":
    case "texture_model": return texture(model === "latest" ? "meshy-7" : model)
    case "image_to_3d":
    case "multi_image_to_3d": return geometry() + (args.should_texture === false ? 0 : texture(String(args.texture_model ?? (model === "meshy-6-lite" ? model : "meshy-7"))))
    case "text_to_image":
    case "image_to_image": return model === "latest" ? number(prices[tool]) : number(({ "nano-banana": 3, "nano-banana-2": 6, "nano-banana-2-lite": 3, "nano-banana-2-1": 4, "nano-banana-pro": 9 } as Record<string, number>)[model])
    case "text_to_motion": return Object.hasOwn(otherPrices, tool) ? number(object(otherPrices[tool])[String(args.mode ?? "prime")]) : args.mode === "swift" ? 3 : 10
    case "animate_model": return other(tool, 3) * (Array.isArray(args.action_ids) ? args.action_ids.length : 1)
    case "check_rigging": return other(tool, 1)
    case "rig_model":
    case "remesh_model": return other(tool, 5)
    case "image_to_relief": return other(tool, 20)
    case "download_model": return 0
    default: throw new Error(`Meshy Desk has no verified spending policy for ${tool}; it will not guess a price`)
  }
}

function validate(tool: HostedTool, args: Arguments): void {
  const parsed = z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(args)
  if (!parsed.success) throw new Error(`Invalid ${tool.name} arguments: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; ")}`)
  const present = (key: string) => args[key] !== undefined && args[key] !== null
  const exactlyOne = (keys: string[]) => { if (keys.filter(present).length !== 1) throw new Error(`Invalid ${tool.name} arguments: provide exactly one of ${keys.join(", ")}`) }
  if (["image_to_3d", "image_to_image", "image_to_relief"].includes(tool.name)) exactlyOne(["image_url", "image_file", "image_upload_id"])
  if (tool.name === "multi_image_to_3d") exactlyOne(["image_urls", "image_upload_ids"])
  if (tool.name === "texture_model") exactlyOne(["task_id", "model_upload_id"])
  if (tool.name === "animate_model") exactlyOne(["action_ids", "motion_task_id"])
  for (const key of ["prompt", "texture_prompt"]) if (typeof args[key] === "string" && (!args[key].trim() || args[key].length > (tool.name === "text_to_motion" ? 400 : 800))) throw new Error(`${key} must contain 1–${tool.name === "text_to_motion" ? 400 : 800} characters`)
  if (args.page !== undefined && (!Number.isSafeInteger(args.page) || Number(args.page) < 1) || args.page_size !== undefined && (!Number.isSafeInteger(args.page_size) || Number(args.page_size) < 1 || Number(args.page_size) > 100)) throw new Error("Task pagination must use page >= 1 and page_size 1–100")
}

function taskRecord(accountId: string, value: unknown, operation?: OperationRecord): TaskRecord | undefined {
  const record = object(value)
  const id = record.task_id ?? record.id
  if (typeof id !== "string" || !id) return undefined
    return { id, accountId, requestId: operation?.requestId ?? `imported:${id}`, promptHash: operation?.argumentHash ?? "", status: typeof record.status === "string" ? record.status : "PENDING", createdAt: operation?.createdAt ?? new Date().toISOString(), ...(operation?.tool ? { tool: operation.tool } : {}), ...(typeof record.task_type === "string" ? { taskType: record.task_type } : {}), ...(typeof record.ai_model === "string" ? { model: record.ai_model } : {}), ...(typeof record.requested_model === "string" ? { requestedModel: record.requested_model } : {}), ...(operation?.agent ? { agent: operation.agent } : {}), ...(operation?.creative ? { creative: operation.creative } : {}) }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function string(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("A nonempty Meshy identifier is required")
  return value
}

function hasUpload(args: Arguments): boolean {
  return Object.keys(args).some((key) => /_upload_ids?$/.test(key))
}
