import { randomBytes } from "node:crypto"
import type { AccountStore } from "../accounts/store.js"
import type { OperationRecord } from "../accounts/types.js"
import { MeshyRemoteError, type HostedTool, type MeshyTask } from "./remote.js"
import type { MeshyWebSessions } from "./web-session.js"
import { readUploadFile } from "./files.js"

const ORIGIN = "https://www.meshy.ai"
export const AGENT_IMAGE_TOOL = "agent_text_to_image"
export const AGENT_ACTION_TOOL = "agent_action"
export const AGENT_ARTIFACTS_TOOL = "agent_artifacts"
export const CREATIVE_IMAGE_TOOL = "creative_keychain_images"
export const isAgentTool = (tool?: string): boolean => tool === AGENT_IMAGE_TOOL || tool === AGENT_ACTION_TOOL || tool === CREATIVE_IMAGE_TOOL
const actions = new Set(["image_to_image", "image_to_3d", "multi_image_to_3d", "text_to_3d", "smart_topology", "image_to_relief", "retexture", "texture_multiview", "split_model_into_parts", "edit_model", "repair_printability"])
const ratios = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"]
type Args = Record<string, unknown>
const object = (value: unknown): Args => value && typeof value === "object" && !Array.isArray(value) ? value as Args : {}
const creativeImageTool: HostedTool = { name: CREATIVE_IMAGE_TOOL, description: "Create Creative Lab keychain candidate images from one local PNG/JPEG/WebP up to 10 MiB using this account's website credits. Supply the file's lowercase SHA256 to bind approval to its bytes. Maximum estimate is 6 credits per image; free allowances may reduce the actual debit. Returns candidate images, not a finished 3D keychain. Follow with get_task; uncertain creates are never replayed.", inputSchema: { type: "object", properties: { image_path: { type: "string", minLength: 1 }, image_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" }, num_images: { type: "integer", minimum: 1, maximum: 8, default: 1 } }, required: ["image_path", "image_sha256"], additionalProperties: false } }

export interface AgentBackend {
  tools(accountId: string, tool?: string): Promise<HostedTool[]>
  quote(accountId: string, args: Args, tool?: string): Promise<number>
  run(operation: OperationRecord, args: Args, recovery?: boolean): Promise<unknown>
  artifacts(accountId: string, taskIds: string[]): Promise<{ artifacts: { id: string; type: string; projectId: string; taskId: string }[] }>
  creativeTask(accountId: string, taskId: string): Promise<MeshyTask>
}

export class MeshyWebAgent implements AgentBackend {
  constructor(
    private readonly accounts: AccountStore,
    private readonly sessions: Pick<MeshyWebSessions, "has" | "token">,
    private readonly remote: { forAccount(id: string): { getTask(id: string): Promise<MeshyTask> } },
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async tools(accountId: string, tool?: string): Promise<HostedTool[]> {
    if (!this.sessions.has(accountId)) return []
    if (tool === CREATIVE_IMAGE_TOOL) return [creativeImageTool]
    let pricing: Args, models: Args[]
    try { pricing = await this.json(await this.sessions.token(accountId), "/pricing"); models = this.models(pricing) }
    catch { return [creativeImageTool] }
    const available = (Array.isArray(pricing.tools) ? pricing.tools.map(object) : []).filter(t => actions.has(String(t.tool)) && Array.isArray(t.pricing) && t.pricing.length)
    return [
      creativeImageTool,
      { name: AGENT_IMAGE_TOOL, description: "Website Agent image generation, including GPT Image 2.6 Sunburst. One image, exact prompt/model/aspect ratio, live price, manual permission, isolated verified account session. Uncertain submissions are inspected, never replayed.", inputSchema: { type: "object", properties: { prompt: { type: "string", minLength: 1, maxLength: 800 }, ai_model: { type: "string", enum: models.map((model) => String(model.model)) }, aspect_ratio: { type: "string", enum: ratios, default: "1:1" } }, required: ["prompt", "ai_model"], additionalProperties: false } },
      { name: AGENT_ARTIFACTS_TOOL, description: "Read the verified website artifact IDs for a succeeded Agent task owned by this account. Use these IDs in agent_action inputs; no generation or approval is performed.", inputSchema: { type: "object", properties: { source_task_id: { type: "string", minLength: 1 } }, required: ["source_task_id"], additionalProperties: false } },
      ...(available.length ? [{ name: AGENT_ACTION_TOOL, description: "Execute exactly one website Agent action. First read agent_artifacts for source tasks; only text_to_3d in preview mode can start without sources. Supply literal upstream input options, including name/intent where required. Every artifact must come from source_task_ids in one project/account. Live variant prices, exact editable overrides, manual permissions and read-only uncertain recovery apply.", inputSchema: { type: "object" as const, properties: { action: { type: "string", enum: available.map(t => String(t.tool)), description: `Live pricing variants: ${JSON.stringify(available.map(t => ({ action: t.tool, pricing: t.pricing })))}` }, source_task_ids: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 10, uniqueItems: true, description: "Required for source-based actions. Omit only for text_to_3d preview." }, input: { type: "object", additionalProperties: true, description: "Exact upstream input. Obtain artifact IDs with agent_artifacts. Credit-sensitive settings such as should_texture must be explicit. Never use task/upload IDs inside input." } }, required: ["action", "input"], additionalProperties: false } }] : []),
    ]
  }

  async quote(accountId: string, args: Args, tool = AGENT_IMAGE_TOOL): Promise<number> {
    if (tool === CREATIVE_IMAGE_TOOL) {
      await this.creativeFile(args)
      const quota = await this.creativeJson(accountId, "/v1/creative-lab/start-design-quota")
      if (typeof quota.remaining !== "number" || !Number.isFinite(quota.remaining) || quota.remaining < 1) throw new MeshyRemoteError("unavailable", "Creative Lab design quota is exhausted or unreadable")
      // The observed website price gate uses 6 per image. Keep the full bound even when a free allowance exists.
      return 6 * Number(args.num_images ?? 1)
    }
    const token = await this.sessions.token(accountId)
    await this.manual(token)
    if (tool === AGENT_ACTION_TOOL) {
      await this.actionInput(accountId, token, args)
      return actionPrice(await this.json(token, "/pricing"), String(args.action), object(args.input))
    }
    const model = this.models(await this.json(token, "/pricing")).find((item) => item.model === args.ai_model)
    if (!model || typeof model.text_to_image !== "number" || !Number.isFinite(model.text_to_image) || model.text_to_image < 0) throw new MeshyRemoteError("unavailable", "The Agent did not publish a price for this exact image model")
    return model.text_to_image
  }

  async run(operation: OperationRecord, args: Args, recovery = false): Promise<unknown> {
    if (operation.tool === CREATIVE_IMAGE_TOOL) return this.runCreative(operation, args, recovery)
    if (operation.tool === AGENT_ACTION_TOOL) return this.runAction(operation, args, recovery)
    if (operation.agent?.phase === "submitted" && operation.agent.taskId) return this.createdTask(operation, args)
    const token = await this.sessions.token(operation.accountId)
    if (!recovery) await this.manual(token)
    if (!operation.agent) {
      if (recovery) throw new MeshyRemoteError("uncertain", "This Agent operation has no saved chat; inspect the originating account before another request")
      operation.agent = { projectId: randomBytes(16).toString("base64url").slice(0, 21), threadId: randomBytes(16).toString("base64url").slice(0, 21), phase: "sent" }
      await this.accounts.saveOperation(operation)
      await this.post(token, `/threads/${operation.agent.threadId}/turns`, { project_id: operation.agent.projectId, idempotency_key: operation.requestId, locale: "en", content: [{ type: "text", text: `Call text_to_image exactly once, then stop. Do not use any other tool or generate alternatives. Ask for manual approval. Use model ${String(args.ai_model)}, aspect_ratio ${String(args.aspect_ratio ?? "1:1")}, multi_view false, and this literal prompt: ${JSON.stringify(args.prompt)}` }] })
    }
    const checkpoint = operation.agent
    let thread = await this.json(token, `/threads/${checkpoint.threadId}`)
    if (thread.id !== checkpoint.threadId || thread.project_id !== checkpoint.projectId) throw new MeshyRemoteError("uncertain", "The saved Agent chat did not match its project")
    const calls = (Array.isArray(thread.steps) ? thread.steps : []).flatMap((value) => {
      const step = object(value)
      return (Array.isArray(step.tool_calls) ? step.tool_calls : []).map((value) => ({ step, call: object(value) }))
    })
    const imageCalls = calls.filter(({ call }) => object(call.function).name === "text_to_image")
    if (imageCalls.length !== 1 || checkpoint.phase === "sent" && calls.length !== 1) throw new MeshyRemoteError("uncertain", "The Agent has not proposed exactly one image call. Inspect the saved chat; no approval was repeated.")
    const { call, step } = imageCalls[0]!
    const callId = call.id
    const turnId = step.turn_id
    if (typeof callId !== "string" || typeof turnId !== "string" || checkpoint.callId && checkpoint.callId !== callId || checkpoint.turnId && checkpoint.turnId !== turnId) throw new MeshyRemoteError("uncertain", "The Agent call identity changed")
    let input: Args
    try { input = object(JSON.parse(String(object(call.function).arguments))) } catch { throw new MeshyRemoteError("uncertain", "The Agent returned unreadable options") }
    const permission = object(object(object(step.metadata).prehook_payloads)[callId])
    if (input.model !== args.ai_model || input.aspect_ratio !== (args.aspect_ratio ?? "1:1") || input.multi_view === true || Object.keys(input).some((key) => !["name", "model", "intent", "prompt", "aspect_ratio", "multi_view"].includes(key)) || permission.kind !== "permission" || permission.credits !== operation.credits) throw new MeshyRemoteError("uncertain", "The Agent model, image count, aspect ratio or price differs from the approved request. Nothing further was approved.")
    const taskId = object(object(step.metadata).task_ids)[callId]
    if (typeof taskId === "string" && /^[0-9a-f-]{36}$/i.test(taskId)) {
      if (checkpoint.phase === "sent") throw new MeshyRemoteError("uncertain", "The Agent created a task before the exact options were approved. Inspect the saved chat; this result is not verified.")
      operation.agent = { ...checkpoint, phase: "submitted", callId, turnId, taskId }
      await this.accounts.saveOperation(operation)
      return this.createdTask(operation, args)
    }
    if (recovery || checkpoint.phase !== "sent") throw new MeshyRemoteError("uncertain", "Agent approval may already have been received. Inspect this chat again later; recovery is read-only and approval will not be repeated.")
    const received = (Array.isArray(thread.steps) ? thread.steps : []).some((value) => { const s = object(value); return s.tool_call_id === callId && object(s.metadata).resume_status === "input_received" })
    if (received || !["awaiting_input", "awaiting_user"].includes(String(thread.status))) throw new MeshyRemoteError("uncertain", "The Agent is not awaiting its original permission. It will not be submitted again.")
    const fields = Array.isArray(permission.fields) ? permission.fields.map(object).filter((f) => f.editable === true).map((f) => f.name) : []
    if (!["prompt", "model", "aspect_ratio", "multi_view"].every((key) => fields.includes(key))) throw new MeshyRemoteError("uncertain", "The Agent no longer supports exact image-option overrides")
    operation.agent = { ...checkpoint, phase: "approving", callId, turnId }
    await this.accounts.saveOperation(operation)
    await this.post(token, `/threads/${checkpoint.threadId}/continue`, { turn_id: turnId, idempotency_key: `${operation.requestId}:approval`, answers: [{ tool_call_id: callId, dismissed: false, input_patch: { prompt: args.prompt, model: args.ai_model, aspect_ratio: args.aspect_ratio ?? "1:1", multi_view: false } }] })
    return this.run(operation, args, true)
  }

  async creativeTask(accountId: string, taskId: string): Promise<MeshyTask> {
    const task = (await this.accounts.tasks()).find(t => t.id === taskId)
    if (!task?.creative || task.accountId !== accountId) throw new MeshyRemoteError("rejected", "Creative Lab task must be read on its recorded owning account")
    return this.creativeStatus(accountId, taskId)
  }

  private async creativeFile(args: Args) {
    const file = await readUploadFile(String(args.image_path), "image")
    if (file.bytes.length > 10 * 1024 * 1024 || file.sha256 !== args.image_sha256) throw new MeshyRemoteError("rejected", "Creative Lab image exceeds 10 MiB or its file hash changed")
    return file
  }

  private async runCreative(operation: OperationRecord, args: Args, recovery: boolean): Promise<MeshyTask> {
    if (operation.creative?.taskId) return this.creativeStatus(operation.accountId, operation.creative.taskId)
    if (recovery || operation.creative) throw new MeshyRemoteError("uncertain", "Creative Lab received no recoverable task ID. Inspect this account's resumable tasks; creation will not be repeated.")
    const file = await this.creativeFile(args)
    const form = new FormData()
    form.set("image", new Blob([new Uint8Array(file.bytes)], { type: file.format === "jpg" || file.format === "jpeg" ? "image/jpeg" : `image/${file.format}` }), `source.${file.format}`)
    form.set("num_images", String(args.num_images ?? 1))
    operation.creative = {}
    await this.accounts.saveOperation(operation)
    const result = await this.creativeJson(operation.accountId, "/v1/creative-lab/generator/generate-images?product_type=badge", form)
    const id = result.task_id
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new MeshyRemoteError("uncertain", "Creative Lab did not return a usable task ID; do not create a replacement")
    operation.creative = { taskId: id }
    await this.accounts.saveOperation(operation)
    return this.creativeStatus(operation.accountId, id)
  }

  private async creativeStatus(accountId: string, taskId: string): Promise<MeshyTask> {
    const result = await this.creativeJson(accountId, `/v1/creative-lab/generator/tasks/${encodeURIComponent(taskId)}`)
    if (result.task_id !== taskId || !["PENDING", "IN_PROGRESS", "SUCCEEDED", "FAILED", "CANCELED"].includes(String(result.status))) throw new MeshyRemoteError("uncertain", "Creative Lab returned an unexpected task identity or status")
    if (result.status === "SUCCEEDED" && (!Array.isArray(result.images) || !result.images.length)) throw new MeshyRemoteError("uncertain", "Creative Lab succeeded without candidate images; inspect the saved task before another generation")
    return { ...result, id: taskId, status: String(result.status), task_type: "image" }
  }

  private async creativeJson(accountId: string, path: string, body?: FormData): Promise<Args> {
    const token = await this.sessions.token(accountId)
    try {
      const response = await this.fetchFn(`${ORIGIN}/meshyd-api/web${path}`, { ...(body ? { method: "POST", body } : {}), headers: { Authorization: `Bearer ${token}`, "X-Device-Id": accountId }, redirect: "error", signal: AbortSignal.timeout(body ? 45_000 : 15_000) })
      if (!response.ok) {
        const creditRejection = body && response.status === 402 && /insufficient[ _-]*(?:credits?|balance|funds)|(?:not[ _-]*enough|out[ _-]*of)[ _-]*credits?/i.test(await response.text())
        throw new MeshyRemoteError(creditRejection ? "insufficient_credits" : body && ![400, 401, 402, 403, 422, 429].includes(response.status) ? "uncertain" : "rejected", `Creative Lab request rejected (${response.status})`)
      }
      const envelope = object(await response.json())
      if (envelope.code !== "OK" || !envelope.result || typeof envelope.result !== "object") throw new MeshyRemoteError(body ? "uncertain" : "unavailable", "Creative Lab returned an unreadable response")
      return object(envelope.result)
    } catch (cause) {
      if (cause instanceof MeshyRemoteError) throw cause
      throw new MeshyRemoteError(body ? "uncertain" : "unavailable", "Creative Lab returned no result; inspect the saved operation before another generation")
    }
  }

  async artifacts(accountId: string, taskIds: string[]): Promise<{ artifacts: { id: string; type: string; projectId: string; taskId: string }[] }> {
    const token = await this.sessions.token(accountId)
    const artifacts = []
    for (const id of taskIds) {
      const task = (await this.accounts.tasks()).find(t => t.id === id)
      if (!task || task.accountId !== accountId || !task.agent) throw new MeshyRemoteError("rejected", "Source task must be an owned Agent task with a saved project and chat")
      const current = await this.remote.forAccount(accountId).getTask(id)
      if (current.id !== id || current.status !== "SUCCEEDED") throw new MeshyRemoteError("rejected", "Source task must succeed before its artifacts can be used")
      const thread = await this.json(token, `/threads/${encodeURIComponent(task.agent.threadId)}`)
      if (thread.id !== task.agent.threadId || thread.project_id !== task.agent.projectId) throw new MeshyRemoteError("rejected", "Source chat does not match its saved project")
      const ids = [...new Set((Array.isArray(thread.steps) ? thread.steps.map(object) : []).flatMap(s => (Array.isArray(s.content) ? s.content.map(object) : []).flatMap(c => c.type === "artifact" && typeof c.artifact_id === "string" ? [c.artifact_id] : s.tool_call_id && c.type === "text" && typeof c.text === "string" ? [...c.text.matchAll(/\bArtifact ID:\s*([A-Za-z0-9_-]+)/g)].map(match => match[1]!) : [])))]
      if (!ids.length || ids.length > 100) throw new MeshyRemoteError("rejected", "Source chat has no bounded artifact list")
      const result = await this.json(token, "/artifacts/batch", { ids })
      const owned = (Array.isArray(result.list) ? result.list.map(object) : []).filter(a => ids.includes(String(a.artifact_id)) && a.project_id === task.agent!.projectId && object(a.metadata).meshy_task_id === id)
      if (!owned.length) throw new MeshyRemoteError("rejected", "No artifact could be verified against the source task and project")
      for (const a of owned) artifacts.push({ id: String(a.artifact_id), type: String(a.artifact_type), projectId: task.agent.projectId, taskId: id })
    }
    return { artifacts }
  }

  private async actionInput(accountId: string, token: string, args: Args): Promise<{ projectId?: string }> {
    const action = String(args.action)
    if (!actions.has(action)) throw new MeshyRemoteError("rejected", "This Agent action has no verified spending policy")
    const input = object(args.input)
    const refs: string[] = []
    const inspect = (value: Args): void => {
      for (const [key, child] of Object.entries(value)) {
        if (["__proto__", "constructor", "prototype"].includes(key) || /(?:task|upload)_ids?$/.test(key)) throw new MeshyRemoteError("rejected", "Use source_task_ids for owned inputs, not nested task or upload references")
        if (/(?:^|_)artifact(?:s|_ids?)?$/.test(key)) {
          const ids = Array.isArray(child) ? child : [child]
          if (ids.some(id => typeof id !== "string" || !id)) throw new MeshyRemoteError("rejected", "Artifact references must contain identifiers")
          refs.push(...ids as string[])
        } else if (Array.isArray(child)) child.forEach(c => { if (c && typeof c === "object") inspect(object(c)) })
        else if (child && typeof child === "object") inspect(object(child))
      }
    }
    inspect(input)
    if (input.multi_view === true || ["count", "batch_size", "num_outputs", "num_images"].some(key => input[key] !== undefined && input[key] !== 1)) throw new MeshyRemoteError("rejected", "Agent actions support one output request at a time")
    const taskIds = Array.isArray(args.source_task_ids) ? args.source_task_ids.map(String) : []
    if (!taskIds.length) {
      if (action !== "text_to_3d" || input.mode !== "preview" || refs.length) throw new MeshyRemoteError("rejected", "This action requires owned source_task_ids and artifact inputs")
      await this.validateInput(token, action, input)
      return {}
    }
    const { artifacts } = await this.artifacts(accountId, taskIds)
    const projects = new Set(artifacts.map(a => a.projectId))
    if (projects.size !== 1 || !refs.length || refs.some(id => !artifacts.some(a => a.id === id)) || taskIds.some(id => !artifacts.some(a => a.taskId === id && refs.includes(a.id)))) throw new MeshyRemoteError("rejected", "All input artifacts must match the declared source tasks in one owning project")
    await this.validateInput(token, action, input)
    return { projectId: artifacts[0]!.projectId }
  }

  private async validateInput(token: string, action: string, input: Args): Promise<void> {
    const validation = await this.json(token, `/tools/${encodeURIComponent(action)}/validate-input`, { input })
    if (validation.ok !== true) throw new MeshyRemoteError("rejected", `Invalid Agent input: ${(Array.isArray(validation.issues) ? validation.issues.map(object) : []).map(i => `${String(i.path)}: ${String(i.message)}`).join("; ")}`)
  }

  private async runAction(operation: OperationRecord, args: Args, recovery: boolean): Promise<unknown> {
    const wanted = object(args.input)
    if (operation.agent?.phase === "submitted" && operation.agent.taskId) return this.actionTask(operation, wanted)
    const token = await this.sessions.token(operation.accountId)
    if (!operation.agent) {
      if (recovery) throw new MeshyRemoteError("uncertain", "No saved Agent chat exists; recovery cannot submit a replacement")
      await this.manual(token)
      const { projectId } = await this.actionInput(operation.accountId, token, args)
      operation.agent = { projectId: projectId ?? randomBytes(16).toString("base64url").slice(0, 21), threadId: randomBytes(16).toString("base64url").slice(0, 21), phase: "sent" }
      await this.accounts.saveOperation(operation)
      await this.post(token, `/threads/${operation.agent.threadId}/turns`, { project_id: operation.agent.projectId, idempotency_key: operation.requestId, locale: "en", content: [{ type: "text", text: `Propose exactly one ${String(args.action)} call with these literal input options: ${JSON.stringify(wanted)}. Stop at Always Ask. Do not call another tool, approve anything, generate alternatives, or change any requested setting.` }] })
    }
    const checkpoint = operation.agent
    const thread = await this.json(token, `/threads/${checkpoint.threadId}`)
    if (thread.id !== checkpoint.threadId || thread.project_id !== checkpoint.projectId) throw new MeshyRemoteError("uncertain", "Saved Agent action chat identity changed")
    const calls = (Array.isArray(thread.steps) ? thread.steps.map(object) : []).flatMap(step => (Array.isArray(step.tool_calls) ? step.tool_calls.map(object) : []).map(call => ({ step, call })))
    const candidates = calls.filter(({ call }) => object(call.function).name === args.action)
    if (candidates.length !== 1 || checkpoint.phase === "sent" && calls.length !== 1) throw new MeshyRemoteError("uncertain", "Agent must propose exactly the requested action before approval")
    const { step, call } = candidates[0]!
    const callId = call.id, turnId = step.turn_id
    if (typeof callId !== "string" || typeof turnId !== "string" || checkpoint.callId && checkpoint.callId !== callId || checkpoint.turnId && checkpoint.turnId !== turnId) throw new MeshyRemoteError("uncertain", "Agent action call identity changed")
    let proposed: Args
    try { proposed = object(JSON.parse(String(object(call.function).arguments))) } catch { throw new MeshyRemoteError("uncertain", "Unreadable Agent action inputs") }
    const permission = object(object(object(step.metadata).prehook_payloads)[callId])
    const fields = Array.isArray(permission.fields) ? permission.fields.map(object) : []
    if (permission.kind !== "permission") throw new MeshyRemoteError("uncertain", "Agent action is missing its manual permission contract")
    const patch: Args = {}
    const effective = { ...Object.fromEntries(fields.filter(f => f.default !== undefined).map(f => [String(f.name), f.default])), ...proposed }
    for (const [key, value] of Object.entries(wanted)) {
      if (fields.some(f => f.name === key && f.editable === true)) { patch[key] = value; effective[key] = value }
      else if (JSON.stringify(proposed[key]) !== JSON.stringify(value)) throw new MeshyRemoteError("uncertain", "Agent changed a requested option that cannot be overridden")
    }
    for (const [key, value] of Object.entries(proposed)) {
      if (Object.hasOwn(wanted, key) || ["name", "intent"].includes(key)) continue
      const field = fields.find(f => f.name === key)
      if (!field || field.default === undefined || JSON.stringify(field.default) !== JSON.stringify(value)) throw new MeshyRemoteError("uncertain", "Agent added an unrequested nondefault option")
    }
    const price = actionPrice(await this.json(token, "/pricing"), String(args.action), effective)
    const priceMatches = price === operation.credits && (permission.credits === undefined || permission.credits === price)
    const taskId = object(object(step.metadata).task_ids)[callId]
    if (taskId !== undefined && (typeof taskId !== "string" || !/^[0-9a-f-]{36}$/i.test(taskId))) throw new MeshyRemoteError("uncertain", "Agent returned an unreadable task identity")
    if (typeof taskId === "string" && /^[0-9a-f-]{36}$/i.test(taskId)) {
      if (checkpoint.phase === "sent" || !priceMatches) throw new MeshyRemoteError("uncertain", "Agent created an action task before approval or with changed pricing; it cannot be adopted")
      operation.agent = { ...checkpoint, phase: "submitted", callId, turnId, taskId }
      await this.accounts.saveOperation(operation)
      return this.actionTask(operation, wanted)
    }
    if (recovery || checkpoint.phase !== "sent") throw new MeshyRemoteError("uncertain", "Agent recovery only reads its saved chat; approval will not be repeated")
    const received = (Array.isArray(thread.steps) ? thread.steps.map(object) : []).some(s => s.tool_call_id === callId && object(s.metadata).resume_status === "input_received")
    if (received || !["awaiting_input", "awaiting_user"].includes(String(thread.status))) throw new MeshyRemoteError("uncertain", "Agent is no longer awaiting its original approval")
    await this.manual(token)
    if (!priceMatches) throw new MeshyRemoteError("not_approved", "Agent defaults or pricing differ from the approved quote. The permission was not approved; request a fresh quote with explicit options.")
    try { await this.actionInput(operation.accountId, token, { ...args, input: effective }) }
    catch (cause) {
      if (cause instanceof MeshyRemoteError && cause.kind === "rejected") throw new MeshyRemoteError("not_approved", cause.message)
      throw cause
    }
    operation.agent = { ...checkpoint, phase: "approving", callId, turnId }
    await this.accounts.saveOperation(operation)
    await this.post(token, `/threads/${checkpoint.threadId}/continue`, { turn_id: turnId, idempotency_key: `${operation.requestId}:approval`, answers: [{ tool_call_id: callId, dismissed: false, input_patch: patch }] })
    return this.runAction(operation, args, true)
  }

  private async actionTask(operation: OperationRecord, input: Args): Promise<unknown> {
    const task = await this.remote.forAccount(operation.accountId).getTask(operation.agent!.taskId!)
    if (task.id !== operation.agent!.taskId || typeof input.model === "string" && task.ai_model !== undefined && task.ai_model !== input.model) throw new MeshyRemoteError("uncertain", "Agent returned another task identity or model")
    return { ...task, task_id: task.id, ...(typeof input.model === "string" ? { requested_model: input.model, model_verified: task.ai_model === input.model } : {}), agent: { projectId: operation.agent!.projectId, threadId: operation.agent!.threadId } }
  }

  private async createdTask(operation: OperationRecord, args: Args): Promise<unknown> {
    const checkpoint = operation.agent!
    const task = await this.remote.forAccount(operation.accountId).getTask(checkpoint.taskId!)
    if (task.id !== checkpoint.taskId || task.ai_model !== undefined && task.ai_model !== args.ai_model || typeof task.prompt === "string" && task.prompt !== args.prompt) throw new MeshyRemoteError("uncertain", "The created task does not match the approved Agent operation")
    return { ...task, task_id: checkpoint.taskId, requested_model: args.ai_model, model_verified: task.ai_model === args.ai_model, agent: { projectId: checkpoint.projectId, threadId: checkpoint.threadId } }
  }

  private models(value: Args): Args[] {
    const models = Array.isArray(value.image_models) ? value.image_models.map(object).filter((m) => typeof m.model === "string") : []
    if (!models.length) throw new MeshyRemoteError("unavailable", "The Agent image model catalogue is unavailable")
    return models
  }

  private async manual(token: string): Promise<void> {
    const policy = object(object((await this.json(token, "/preferences")).prefs).permission_policy)
    if (policy.type !== "manual" || !Array.isArray(policy.allowed_tools) || policy.allowed_tools.length) throw new MeshyRemoteError("unavailable", "Set Meshy Agent permissions to Always Ask with no automatic tool approvals before connecting it")
  }

  private async json(token: string, path: string, body?: unknown): Promise<Args> {
    const response = await this.fetchFn(`${ORIGIN}/agent-api/web/v4/agent${path}`, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, redirect: "error", signal: AbortSignal.timeout(15_000) })
    if (!response.ok) throw new MeshyRemoteError("unavailable", `Meshy Agent read failed (${response.status}); reconnect its web session if needed`)
    const envelope = object(await response.json())
    if (envelope.code !== "OK" || !envelope.result || typeof envelope.result !== "object") throw new MeshyRemoteError("unavailable", "Meshy Agent returned an unreadable response")
    return object(envelope.result)
  }

  private async post(token: string, path: string, body: unknown): Promise<void> {
    try {
      const response = await this.fetchFn(`${ORIGIN}/agent-api/web/v4/agent${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "text/event-stream" }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(45_000) })
      if (!response.ok) throw new Error()
      // Consume the observed SSE transport once. Recovery reads the saved chat instead of replaying a POST.
      await response.text()
    } catch { throw new MeshyRemoteError("uncertain", "Meshy Agent may have received this request. Reconcile its saved operation; do not send a replacement.") }
  }
}

function actionPrice(pricing: Args, action: string, input: Args): number {
  const tool = (Array.isArray(pricing.tools) ? pricing.tools.map(object) : []).find(t => t.tool === action)
  const rows = (Array.isArray(tool?.pricing) ? tool.pricing.map(object) : []).filter(row => Object.entries(object(row.variant)).every(([key, value]) => Array.isArray(value) ? value.includes(input[key]) : value === input[key]))
  const specificity = Math.max(-1, ...rows.map(row => Object.keys(object(row.variant)).length))
  const best = rows.filter(row => Object.keys(object(row.variant)).length === specificity)
  const credits = best[0]?.credits
  if (!best.length || typeof credits !== "number" || !Number.isFinite(credits) || credits < 0 || best.some(row => row.credits !== credits)) throw new MeshyRemoteError("unavailable", `The Agent did not publish an unambiguous price for these ${action} options`)
  if (input.add_low_poly === true && !Object.hasOwn(object(best[0]!.variant), "add_low_poly")) throw new MeshyRemoteError("unavailable", "No exact live price covers this additional low-poly output")
  return credits
}
