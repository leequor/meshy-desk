import { createHash, randomUUID } from "node:crypto"
import { acceptedContent, createRequestStateCodec, inputRequired, McpServer } from "@modelcontextprotocol/server"
import type { ServerContext } from "@modelcontextprotocol/server"
import { z } from "zod"
import type { AccountStore } from "../accounts/store.js"
import type { MeshyRemote } from "../meshy/remote.js"
import type { OAuthManager } from "../oauth/manager.js"
import { BalanceChangedError, PLAN_LIFETIME_MS, PREVIEW_CREDITS, REFINE_CREDITS, PRICE_SOURCE, type GenerationPlan, type GenerationPlanner } from "../generation/planner.js"
import { MeshyRouter, hashArguments, type ToolPlan } from "../generation/router.js"
import { readUploadFile, saveMeshyFile, uploadMeshyFile } from "../meshy/files.js"
import type { MeshyDownloads } from "../meshy/downloads.js"

interface SpendState {
  purpose: "preview" | "refine" | "download" | "tool" | "upload"
  id: string
  accountId: string
  promptHash?: string
  taskId?: string
  credits?: number
  requestId?: string
  tool?: string
  argumentHash?: string
  excluded?: string[]
}

export interface McpServices {
  accounts: AccountStore
  oauth: OAuthManager
  remote: MeshyRemote
  planner: GenerationPlanner
  dashboardUrl: string
  signingKey: Uint8Array
  router?: MeshyRouter
  downloads?: Pick<MeshyDownloads, "snapshot" | "enqueue" | "configure" | "runOnce">
}

const confirmation = z.object({
  approve: z.boolean().describe("Approve this specific Meshy operation and estimated credit use"),
})

export function createMcpServer(services: McpServices): McpServer {
  const router = services.router ?? new MeshyRouter(services.accounts, services.oauth, services.remote)
  const connectionId = randomUUID()
  const downloads = new Map<string, { taskId: string; accountId: string; expires: number }>()
  const codec = createRequestStateCodec<SpendState>({
    key: services.signingKey,
    ttlSeconds: PLAN_LIFETIME_MS / 1000,
    bind: (context: ServerContext) => `${connectionId}\0${context.mcpReq.method}\0${context.mcpReq._meta?.["ai.opencode/sessionID"] ?? ""}`,
  })
  const server = new McpServer(
    { name: "meshy-account-manager", version: "0.1.0" },
    {
      requestState: { verify: (state, context) => codec.verify(state, context) },
      inputRequired: { roundTimeoutMs: PLAN_LIFETIME_MS, maxRounds: 4 },
    },
  )

  server.registerTool("mesh_dashboard_url", {
    title: "Open Meshy account dashboard",
    description: "Return the local-only dashboard URL for connecting and managing Meshy accounts.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async () => text(`Meshy Desk is available at ${services.dashboardUrl}`))

  server.registerTool("mesh_balances", {
    title: "Refresh Meshy account balances",
    description: "Read each connected account's own Meshy credit balance. Balances are never pooled; this does not create a task.",
    inputSchema: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async () => {
    const results = await Promise.all((await services.accounts.list()).map(async (account) => {
      if (account.status !== "connected") return { label: account.label, status: account.status }
      try {
        const balance = await services.oauth.withAccountLock(account.id, () => services.remote.forAccount(account.id).getBalance())
        await services.accounts.update(account.id, { balance, balanceUpdatedAt: new Date().toISOString() })
        return { label: account.label, status: "connected", credits: balance }
      } catch {
        return { label: account.label, status: account.status, balance: account.balance, error: "Balance refresh failed; no job was created." }
      }
    }))
    const unresolvedOperations = (await services.accounts.operations()).map(({ id, accountId, kind, createdAt }) => ({ id, accountId, kind, createdAt }))
    return text(JSON.stringify({ accounts: results, unresolvedOperations }, null, 2))
  })

  server.registerTool("mesh_generate_text_to_3d", {
    title: "Generate a Meshy 3D model",
    description: "Plan a text-to-3D job and show the account plus complete preview/refine credit estimate. Meshy is called only after OpenCode displays its confirmation form and the user approves it.",
    inputSchema: z.object({ prompt: z.string().min(1).max(800) }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ prompt }, context) => {
    const state = context.mcpReq.requestState<SpendState>()
    if (state) {
      if (state.purpose !== "preview" || !state.promptHash || !matchesHash(prompt, state.promptHash)) return error("The confirmation does not match this exact prompt.")
      const answer = acceptedContent(context.mcpReq.inputResponses, "approval", confirmation)
      if (!answer) return text(`Generation ${action(context) === "decline" ? "declined" : "cancelled"}. No Meshy task was created.`)
      if (!answer.approve) return text("Generation declined. No Meshy task was created.")
      try {
        const task = await services.planner.confirmTextTo3D(state.id, state.promptHash, state.accountId)
        return text(`Meshy preview submitted to the approved account. Task ID: ${task.id}; status: ${task.status}. Use mesh_task_status to check progress.`)
      } catch (cause) {
        if (cause instanceof BalanceChangedError) {
          try {
            return await askForApproval(await services.planner.planTextTo3D(prompt, cause.accountId), "preview", context)
          } catch (failure) {
            return error(failure instanceof Error ? failure.message : "No eligible account remains; no new job was created.")
          }
        }
        return error(cause instanceof Error ? cause.message : "Meshy could not submit the approved operation.")
      }
    }

    try {
      const plan = await services.planner.planTextTo3D(prompt)
      return askForApproval(plan, "preview", context)
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : "No eligible Meshy account is available.")
    }
  })

  server.registerTool("mesh_task_status", {
    title: "Check a Meshy task",
    description: "Read progress for a Meshy task using the account that originally created it.",
    inputSchema: z.object({ taskId: z.string().min(1) }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ taskId }) => {
    try {
      const known = (await services.accounts.tasks()).find(t => t.id === taskId)
      return text(JSON.stringify(known?.creative ? await router.read("get_task", { task_id: taskId }) : await services.planner.getTask(taskId), null, 2))
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : "Could not read the Meshy task.")
    }
  })

  server.registerTool("mesh_downloads", {
    title: "Check or queue automatic Meshy downloads",
    description: "Read the local automatic-download queue, queue one known task, or enable/pause future saving. Model exports use the originating Meshy account's normal download allowance; no host approval flow is added. Returns saved local paths and browser-openable loopback HTTP URLs. Use each file's url for clickable links: images open in the browser and models download. Read again after a service restart for the current port.",
    inputSchema: z.object({ taskId: z.string().min(1).optional(), enabled: z.boolean().optional() }),
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, async ({ taskId, enabled }) => {
    if (!services.downloads) return error("Automatic downloads are unavailable.")
    try {
      if (taskId) {
        if (!(await services.accounts.tasks()).some((task) => task.id === taskId)) return error("Task not found in a connected Meshy account.")
        await services.downloads.enqueue(taskId)
      }
      if (enabled !== undefined) await services.downloads.configure(enabled)
      const state = await services.downloads.snapshot()
      void services.downloads.runOnce().catch(() => undefined)
      return text(JSON.stringify({ ...state, jobs: state.jobs.map(job => ({ ...job, files: job.files.map((file, index) => ({ ...file, url: new URL(`/api/files/${encodeURIComponent(job.taskId)}/${index}`, services.dashboardUrl).href })) })) }, null, 2))
    } catch (cause) { return error(message(cause)) }
  })

  server.registerTool("mesh_refine_text_to_3d", {
    title: "Refine a Meshy preview",
    description: `Plan 2K texture refinement for a completed preview in its originating account. Estimated ${REFINE_CREDITS} credits; requires separate OpenCode confirmation.`,
    inputSchema: z.object({ taskId: z.string().min(1), texturePrompt: z.string().min(1).max(800) }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ taskId, texturePrompt }, context) => {
    const state = context.mcpReq.requestState<SpendState>()
    const promptHash = hash(texturePrompt.trim())
    if (state) {
      if (state.purpose !== "refine" || state.taskId !== taskId || !state.promptHash || state.promptHash !== promptHash) return error("The confirmation does not match this exact refinement.")
      const answer = acceptedContent(context.mcpReq.inputResponses, "approval", confirmation)
      if (!answer?.approve) return text("Refinement cancelled or declined. No Meshy task was created.")
      try {
        const task = await services.planner.confirmRefineTextTo3D(state.id, state.promptHash, state.accountId)
        return text(`Meshy refinement submitted to the originating account. Task ID: ${task.id}; status: ${task.status}.`)
      } catch (cause) {
        return error(cause instanceof Error ? cause.message : "Meshy could not submit the approved refinement.")
      }
    }
    try {
      const plan = await services.planner.planRefineTextTo3D(taskId, texturePrompt)
      return askForApproval(plan, "refine", context)
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : "Could not prepare the Meshy refinement.")
    }
  })

  server.registerTool("mesh_reconcile_operation", {
    title: "Reconcile an uncertain Meshy submission",
    description: "Retry the exact previously approved operation using its original request ID and account. The prompt must match the original; this does not create a new approval or a new job.",
    inputSchema: z.object({ operationId: z.string().uuid(), prompt: z.string().min(1).max(800) }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ operationId, prompt }) => {
    try {
      const task = await services.planner.reconcileOperation(operationId, prompt)
      return text(`Reconciled on the original Meshy account. Task ID: ${task.id}; status: ${task.status}.`)
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : "The approved operation could not be reconciled.")
    }
  })

  server.registerTool("mesh_download_link", {
    title: "Get a Meshy model download link",
    description: "Request a GLB download link for a completed task. This uses the task's originating account and may count against that account's monthly download allowance; requires explicit confirmation.",
    inputSchema: z.object({ taskId: z.string().min(1) }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ taskId }, context) => {
    const state = context.mcpReq.requestState<SpendState>()
    if (state) {
      const pending = downloads.get(state.id)
      if (state.purpose !== "download" || state.taskId !== taskId || !pending || pending.taskId !== taskId || pending.accountId !== state.accountId || pending.expires <= Date.now()) return error("The download confirmation is invalid, expired, or already used.")
      downloads.delete(state.id)
      const answer = acceptedContent(context.mcpReq.inputResponses, "approval", confirmation)
      if (!answer?.approve) return text("Download request cancelled or declined.")
      try {
        return text(`Download link: ${await services.planner.downloadLink(taskId, state.accountId)}`)
      } catch (cause) {
        return error(cause instanceof Error ? cause.message : "Meshy did not return a download link.")
      }
    }
    try {
      const task = (await services.accounts.tasks()).find((item) => item.id === taskId)
      if (!task) return error("Task not found")
      for (const [id, value] of downloads) if (value.expires <= Date.now()) downloads.delete(id)
      const id = randomUUID()
      downloads.set(id, { taskId, accountId: task.accountId, expires: Date.now() + PLAN_LIFETIME_MS })
      const requestState = await codec.mint({ purpose: "download", id, taskId, accountId: task.accountId }, context)
      return inputRequired({
        requestState,
        inputRequests: {
          approval: inputRequired.elicit({
            message: `Request a GLB download link for task ${taskId}? This may use one download from account “${(await services.accounts.list()).find((item) => item.id === task.accountId)?.label ?? "Meshy account"}”.`,
            requestedSchema: confirmation,
          }),
        },
      })
    } catch (cause) {
      return error(cause instanceof Error ? cause.message : "Could not prepare the download request.")
    }
  })

  server.registerTool("mesh_capabilities", {
    title: "Discover all Meshy functions and model options",
    description: "Discover the live Meshy tool catalogue for connected accounts. Specify a name for complete schemas and model options. Verified website sessions add agent_text_to_image (including Sunburst), agent_artifacts, agent_action (eleven priced image/model actions) and creative_keychain_images (local photo to candidate designs, estimated 6 credits/image). Creative Lab 3D build/export is not implemented. Hosted functions remain available. Does not spend credits.",
    inputSchema: z.object({ tool: z.string().min(1).optional() }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ tool }) => {
    try { return text(JSON.stringify(await router.capabilities(tool), null, 2)) }
    catch (cause) { return error(message(cause)) }
  })

  const toolInput = z.object({
    tool: z.string().min(1).describe("Exact tool name from mesh_capabilities"),
    arguments: z.record(z.string(), z.unknown()).describe("Exact upstream arguments, without request_id; Meshy Desk manages duplicate protection"),
    accountId: z.string().min(1).optional().describe("Normally omit: account selection is automatic and dependent tasks/uploads bind their own account"),
  })
  server.registerTool("mesh_execute", {
    title: "Use a Meshy function with automatic account rotation",
    description: "Execute any live advertised Meshy function with its full options. New jobs automatically select the first enabled account with enough credits. Follow-ups and uploads stay on their originating account. Read-only functions and create_upload run without credit spend; generation and allowance-consuming downloads require host approval. Never pass request_id. Never retry an uncertain result as a new job: use mesh_reconcile_tool. Inspect mesh_capabilities first; unsupported models are never silently replaced.",
    inputSchema: toolInput,
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ tool, arguments: args, accountId }, context) => {
    const state = context.mcpReq.requestState<SpendState>()
    try {
      if (state) {
        if (state.purpose !== "tool" || state.tool !== tool || state.argumentHash !== hashArguments(tool, args) || accountId && accountId !== state.accountId) return error("The approval does not match the exact Meshy tool and arguments")
        if (!acceptedContent(context.mcpReq.inputResponses, "approval", confirmation)?.approve) return text("Meshy operation cancelled or declined; nothing was submitted.")
        try { return text(JSON.stringify(await router.confirm(state.id, tool, args, state.accountId), null, 2)) }
        catch (cause) {
          if (!(cause instanceof BalanceChangedError)) throw cause
          const excluded = [...state.excluded ?? [], cause.accountId]
          return await askToolApproval(await router.prepare(tool, args, accountId, excluded), context, excluded)
        }
      }
      if (router.isImmediate(tool)) return text(JSON.stringify(await router.read(tool, args, accountId), null, 2))
      return await askToolApproval(await router.prepare(tool, args, accountId), context)
    } catch (cause) { return error(message(cause)) }
  })

  server.registerTool("mesh_reconcile_tool", {
    title: "Recover an uncertain Meshy tool submission",
    description: "Reconcile the exact previously approved tool and arguments on the original account. Survives service restarts and never rotates an uncertain job. Agent recovery only reads its saved chat/task. Creative Lab only reads a durably returned task ID; a lost creation response without an ID remains blocked. Website generations and approvals are never replayed. Other tools without request-ID duplicate protection are not replayed.",
    inputSchema: z.object({ operationId: z.string().uuid(), tool: z.string().min(1), arguments: z.record(z.string(), z.unknown()) }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ operationId, tool, arguments: args }) => {
    try { return text(JSON.stringify(await router.reconcile(operationId, tool, args), null, 2)) }
    catch (cause) { return error(message(cause)) }
  })

  server.registerTool("mesh_upload_file", {
    title: "Upload a local image or model to Meshy",
    description: "Upload a local image (PNG/JPEG/WebP, at most 20 MB) or model (GLB/glTF/OBJ/FBX/STL, at most 100 MiB). Set minimumCredits to the full next generation estimate so automatic selection skips underfunded accounts. Host approval covers the exact file bytes and owning account. Returns an account-owned upload_id for mesh_execute. Upload itself costs no credits.",
    inputSchema: z.object({ path: z.string().min(1), purpose: z.enum(["image", "model"]), minimumCredits: z.number().finite().nonnegative().default(1).describe("Credit estimate of the generation that will consume this upload; default 1 skips empty accounts"), accountId: z.string().min(1).optional() }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ path, purpose, minimumCredits, accountId }, context) => {
    try {
      const file = await readUploadFile(path, purpose)
      const args = { path, purpose, minimumCredits, digest: file.sha256 }
      const state = context.mcpReq.requestState<SpendState>()
      if (state) {
        const pending = downloads.get(state.id)
        if (state.purpose !== "upload" || state.argumentHash !== hashArguments("upload", args) || !pending || pending.accountId !== state.accountId || accountId && accountId !== state.accountId || pending.expires <= Date.now()) return error("The upload approval is invalid, expired, changed or already used")
        downloads.delete(state.id)
        if (!acceptedContent(context.mcpReq.inputResponses, "approval", confirmation)?.approve) return text("File upload cancelled or declined.")
        await router.uploadAccount(minimumCredits, state.accountId)
        const upload = await router.read("create_upload", { purpose, format: file.format, size_bytes: file.bytes.length }, state.accountId) as { accountId: string; accountLabel: string; result: unknown }
        await uploadMeshyFile(upload.result, file.bytes)
        const { upload_id } = upload.result as { upload_id: string }
        return text(JSON.stringify({ accountId: upload.accountId, accountLabel: upload.accountLabel, upload_id, bytes: file.bytes.length, sha256: file.sha256 }, null, 2))
      }
      const selected = await router.uploadAccount(minimumCredits, accountId)
      const id = randomUUID()
      downloads.set(id, { taskId: "upload", accountId: selected.id, expires: Date.now() + PLAN_LIFETIME_MS })
      return inputRequired({ requestState: await codec.mint({ purpose: "upload", id, accountId: selected.id, argumentHash: hashArguments("upload", args) }, context), inputRequests: { approval: inputRequired.elicit({ message: `Upload ${path} (${file.bytes.length} bytes) to Meshy account “${selected.label}”? No credits are spent. Its upload ID belongs to this account.`, requestedSchema: confirmation }) } })
    } catch (cause) { return error(message(cause)) }
  })

  server.registerTool("mesh_save_file", {
    title: "Save an official Meshy image or model link locally",
    description: "Save a fresh HTTPS image URL from get_task or model URL from download_model to an absolute local destination. Does not request another model download or spend credits. Follows only official storage redirects, sends no OAuth credentials, refuses overwrite, and returns a SHA256/byte count. For model links, first use mesh_execute download_model on the owning account.",
    inputSchema: z.object({ url: z.string().url(), destination: z.string().min(1) }),
    annotations: { readOnlyHint: false, openWorldHint: true },
  }, async ({ url, destination }) => {
    try { return text(JSON.stringify(await saveMeshyFile(url, destination), null, 2)) }
    catch (cause) { return error(message(cause)) }
  })

  return server

  async function askToolApproval(plan: ToolPlan, context: ServerContext, excluded: string[] = []) {
    const requestState = await codec.mint({ purpose: "tool", id: plan.id, tool: plan.tool, accountId: plan.accountId, argumentHash: plan.argumentHash, credits: plan.credits, excluded }, context)
    return inputRequired({ requestState, inputRequests: { approval: inputRequired.elicit({ message: `Run Meshy ${plan.tool} in account “${plan.accountLabel}”? Estimated ${plan.credits} credits; current balance ${plan.balance}.${plan.tool === "download_model" ? " This may use one download from the account's monthly allowance." : ""} Exact requested options are preserved. Existing task/upload inputs remain on their owning account.`, requestedSchema: confirmation }) } })
  }

  async function askForApproval(plan: GenerationPlan, purpose: "preview" | "refine", context: ServerContext) {
    const requestState = await codec.mint({
      purpose, id: plan.planId, accountId: plan.accountId, promptHash: plan.promptHash,
      requestId: plan.requestId, credits: plan.estimatedCredits,
      ...(plan.taskId ? { taskId: plan.taskId } : {}),
    }, context)
    return inputRequired({
      requestState,
      inputRequests: {
        approval: inputRequired.elicit({
          message: purpose === "preview"
            ? `Create this model in “${plan.accountLabel}” with Meshy 6 Lite? Estimated ${plan.estimatedCredits} credits total: ${PREVIEW_CREDITS} for the preview now, plus ${REFINE_CREDITS} for 2K textures after a separate refinement approval. Current balance: ${plan.balance}. Published price: ${PRICE_SOURCE}. No task is submitted without your approval.`
            : `Refine preview ${plan.taskId} in its originating account “${plan.accountLabel}” with Meshy 6 Lite 2K textures? Estimated ${plan.estimatedCredits} credits. Current balance: ${plan.balance}. Published price: ${PRICE_SOURCE}. No task is submitted without your approval.`,
          requestedSchema: confirmation,
        }),
      },
    })
  }
}

function action(context: ServerContext): string | undefined {
  const response = context.mcpReq.inputResponses?.approval
  return response && typeof response === "object" && "action" in response && typeof response.action === "string" ? response.action : undefined
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex")
}

function matchesHash(value: string, expected: string): boolean {
  return hash(value.trim()) === expected
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] }
}

function error(value: string) {
  return { isError: true, content: [{ type: "text" as const, text: value }] }
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Meshy operation failed"
}
