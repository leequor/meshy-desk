import { createHash, randomUUID } from "node:crypto"
import type { Account, OperationRecord, TaskRecord } from "../accounts/types.js"
import type { AccountStore } from "../accounts/store.js"
import type { AccountRemote, MeshyTask } from "../meshy/remote.js"
import type { OAuthManager } from "../oauth/manager.js"

// Fixed options only: Meshy 6 Lite preview plus 2K texturing, no surcharges.
export const PREVIEW_CREDITS = 5
export const REFINE_CREDITS = 10
export const FULL_JOB_ESTIMATE = PREVIEW_CREDITS + REFINE_CREDITS
export const PRICE_SOURCE = "https://docs.meshy.ai/api/pricing"
export const PLAN_LIFETIME_MS = 10 * 60_000
const RECIPE = "meshy-6-lite-2k-v1"
const REPLAY_LIFETIME_MS = 29 * 24 * 60 * 60_000

export interface GenerationPlan {
  planId: string
  accountId: string
  accountLabel: string
  balance: number
  estimatedCredits: number
  expiresAt: string
  requestId: string
  promptHash: string
  taskId?: string
}

interface PendingPlan extends GenerationPlan {
  kind: "preview" | "refine"
  prompt: string
}

export class BalanceChangedError extends Error {
  constructor(readonly accountId: string) {
    super("Balance changed before submission. No task was created; a new account and confirmation are required.")
  }
}

export function selectEligibleAccount(accounts: Account[], balances: Map<string, number>, estimate = FULL_JOB_ESTIMATE): Account {
  if (!Number.isFinite(estimate) || estimate <= 0) throw new Error("A valid whole-job estimate is required")
  const account = [...accounts].sort((a, b) => a.order - b.order).find((item) => {
    const balance = balances.get(item.id)
    return item.enabled && item.status === "connected" && balance !== undefined && Number.isFinite(balance) && balance >= estimate
  })
  if (!account) throw new Error(`No connected account has enough credits for the ${estimate}-credit job. Connect or refresh accounts in the dashboard.`)
  return account
}

export class GenerationPlanner {
  private readonly plans = new Map<string, PendingPlan>()

  constructor(
    private readonly accounts: AccountStore,
    private readonly oauth: Pick<OAuthManager, "withAccountLock">,
    private readonly remote: { forAccount(id: string): AccountRemote },
    private readonly now = Date.now,
  ) {}

  async planTextTo3D(prompt: string, excludeAccountId?: string): Promise<GenerationPlan> {
    const cleanPrompt = validatePrompt(prompt)
    const pending = (await this.accounts.operations()).find((item) => item.kind === "preview" && item.promptHash === promptHash(cleanPrompt) || item.tool === "text_to_3d_preview" && item.sourcePromptHash === promptHash(cleanPrompt))
    if (pending) throw new Error(`Reconcile operation ${pending.id} on its original account before requesting this model again.`)
    const accounts = (await this.accounts.list()).filter((item) => item.id !== excludeAccountId)
    const balances = new Map<string, number>()
    for (const account of accounts) {
      if (!account.enabled || account.status !== "connected") continue
      try {
        balances.set(account.id, await this.refreshBalance(account.id))
      } catch {
        // Unreachable accounts cannot supply a quote; no cached balance authorizes spending.
      }
    }
    const selected = selectEligibleAccount(await this.accounts.list(), balances)
    return this.rememberPlan({
      kind: "preview", prompt: cleanPrompt, accountId: selected.id, accountLabel: selected.label,
      balance: balances.get(selected.id)!, estimatedCredits: FULL_JOB_ESTIMATE,
    })
  }

  confirmTextTo3D(planId: string, hash: string, accountId: string): Promise<TaskRecord> {
    return this.confirm(planId, hash, accountId, "preview")
  }

  async getTask(taskId: string): Promise<MeshyTask> {
    const task = await this.task(taskId)
    return this.oauth.withAccountLock(task.accountId, async () => {
      const result = await this.remote.forAccount(task.accountId).getTask(task.id)
      if (result.id !== task.id) throw new Error("Meshy returned a different task; account ownership was preserved")
      await this.accounts.saveTask({ ...task, status: result.status })
      return result
    })
  }

  async planRefineTextTo3D(taskId: string, prompt: string): Promise<GenerationPlan> {
    const cleanPrompt = validatePrompt(prompt)
    const preview = await this.task(taskId)
    if (preview.stage === "refine" || preview.refinedTaskId) throw new Error("This preview already has a refinement; use that task's status")
    if ((await this.accounts.operations()).some((item) => item.previewTaskId === taskId || item.tool === "text_to_3d_refine" && item.parentTaskIds?.includes(taskId))) throw new Error("Reconcile the unfinished refinement before requesting another")
    const status = await this.getTask(taskId)
    if (status.status !== "SUCCEEDED") throw new Error("The preview must finish before it can be refined")
    const account = (await this.accounts.list()).find((item) => item.id === preview.accountId)
    if (!account || !account.enabled || account.status !== "connected") throw new Error("The originating account is paused or needs sign-in")
    const balance = await this.refreshBalance(account.id)
    if (balance < REFINE_CREDITS) throw new Error(`The originating account needs ${REFINE_CREDITS} credits to refine this preview. It cannot move to another account.`)
    return this.rememberPlan({
      kind: "refine", prompt: cleanPrompt, taskId, accountId: account.id, accountLabel: account.label,
      balance, estimatedCredits: REFINE_CREDITS,
    })
  }

  confirmRefineTextTo3D(planId: string, hash: string, accountId: string): Promise<TaskRecord> {
    return this.confirm(planId, hash, accountId, "refine")
  }

  async reconcileOperation(operationId: string, prompt: string): Promise<TaskRecord> {
    const cleanPrompt = validatePrompt(prompt)
    const hash = promptHash(cleanPrompt)
    const completed = (await this.accounts.tasks()).find((item) => item.requestId === operationId)
    if (completed) {
      if (completed.promptHash !== hash) throw new Error("Prompt does not match the approved operation")
      return completed
    }
    const operation = (await this.accounts.operations()).find((item) => item.id === operationId)
    if (!operation) throw new Error("Unresolved operation not found")
    return this.oauth.withAccountLock(operation.accountId, async () => {
      const existing = (await this.accounts.tasks()).find((item) => item.requestId === operationId)
      if (existing) {
        if (existing.promptHash !== hash) throw new Error("Prompt does not match the approved operation")
        return existing
      }
      const current = (await this.accounts.operations()).find((item) => item.id === operationId)
      if (!current || current.promptHash !== hash) throw new Error("Prompt does not match the previously approved operation")
      if (current.recipe && current.recipe !== RECIPE) throw new Error("This operation uses an older model recipe; it cannot be resubmitted automatically")
      if (!Number.isFinite(Date.parse(current.createdAt)) || this.now() - Date.parse(current.createdAt) >= REPLAY_LIFETIME_MS) throw new Error("Meshy's duplicate-protection window is ending. Check the original account manually; this operation will not be resubmitted.")
      return this.submit(current, cleanPrompt)
    })
  }

  async downloadLink(taskId: string, expectedAccountId?: string): Promise<string> {
    const task = await this.task(taskId)
    if (expectedAccountId && task.accountId !== expectedAccountId) throw new Error("Download ownership does not match the approved account")
    const { MeshyRouter } = await import("./router.js")
    const router = new MeshyRouter(this.accounts, this.oauth, this.remote, this.now)
    const args = { task_id: taskId, format: "glb" }
    const plan = await router.prepare("download_model", args, task.accountId)
    const response = await router.confirm(plan.id, plan.tool, args, task.accountId) as { result: { url: string } }
    return response.result.url
  }

  private async confirm(planId: string, hash: string, accountId: string, kind: PendingPlan["kind"]): Promise<TaskRecord> {
    return this.oauth.withAccountLock(accountId, async () => {
      const plan = this.plans.get(planId)
      if (!plan || plan.kind !== kind || plan.promptHash !== hash || plan.accountId !== accountId || Date.parse(plan.expiresAt) <= this.now()) throw new Error("Generation plan is invalid, expired, or already used")
      const account = (await this.accounts.list()).find((item) => item.id === accountId)
      if (!account?.enabled || account.status !== "connected") throw new Error("The selected account is paused or needs sign-in")
      if (kind === "refine") {
        const task = await this.task(plan.taskId!)
        if (task.accountId !== accountId || task.refinedTaskId || task.stage === "refine") throw new Error("The preview is no longer available for refinement")
        if ((await this.remote.forAccount(accountId).getTask(task.id)).status !== "SUCCEEDED") throw new Error("The preview must finish before refinement")
      }
      if ((await this.accounts.operations()).some((item) => (kind === "preview" ? item.kind === "preview" && item.promptHash === hash || item.tool === "text_to_3d_preview" && item.sourcePromptHash === hash : item.previewTaskId === plan.taskId || item.tool === "text_to_3d_refine" && !!plan.taskId && item.parentTaskIds?.includes(plan.taskId)))) throw new Error("Reconcile the previous submission before starting another")
      const balance = await this.refreshBalance(accountId)
      if (balance < plan.estimatedCredits) {
        this.plans.delete(planId)
        throw new BalanceChangedError(accountId)
      }
      const operation: OperationRecord = {
        id: plan.requestId, accountId, requestId: plan.requestId, kind, promptHash: hash,
        credits: kind === "preview" ? PREVIEW_CREDITS : REFINE_CREDITS,
        recipe: RECIPE, status: "uncertain", createdAt: new Date(this.now()).toISOString(),
        ...(plan.taskId ? { previewTaskId: plan.taskId } : {}),
      }
      await this.accounts.saveOperation(operation)
      this.plans.delete(planId)
      return this.submit(operation, plan.prompt)
    })
  }

  private async submit(operation: OperationRecord, prompt: string): Promise<TaskRecord> {
    if (operation.kind === "tool") throw new Error("Use mesh_reconcile_tool with the exact tool arguments for this operation")
    try {
      const remote = this.remote.forAccount(operation.accountId)
      const result = operation.kind === "preview"
        ? await remote.previewTextTo3D(prompt, operation.requestId)
        : await remote.refineTextTo3D(operation.previewTaskId!, prompt, operation.requestId)
      const task: TaskRecord = {
        id: result.id, accountId: operation.accountId, requestId: operation.requestId,
        promptHash: operation.promptHash, status: result.status, stage: operation.kind,
        createdAt: operation.createdAt,
        ...(operation.previewTaskId ? { previewTaskId: operation.previewTaskId } : {}),
      }
      await this.accounts.completeOperation(operation.id, task)
      return task
    } catch (cause) {
      if (cause && typeof cause === "object" && "kind" in cause && cause.kind === "insufficient_credits") {
        await this.accounts.removeOperation(operation.id)
        throw new BalanceChangedError(operation.accountId)
      }
      throw new Error(`Meshy submission outcome is uncertain. Reconcile operation ${operation.id} on its original account with the exact original prompt before requesting another job.`)
    }
  }

  private async refreshBalance(accountId: string): Promise<number> {
    return this.oauth.withAccountLock(accountId, async () => {
      const balance = await this.remote.forAccount(accountId).getBalance()
      if (!Number.isFinite(balance) || balance < 0) throw new Error("Meshy returned an unreadable credit balance")
      await this.accounts.update(accountId, { balance, balanceUpdatedAt: new Date(this.now()).toISOString() })
      return balance
    })
  }

  private rememberPlan(input: Omit<PendingPlan, "planId" | "expiresAt" | "promptHash" | "requestId">): GenerationPlan {
    for (const [id, value] of this.plans) if (Date.parse(value.expiresAt) <= this.now()) this.plans.delete(id)
    const plan: PendingPlan = {
      ...input, planId: randomUUID(), requestId: randomUUID(), promptHash: promptHash(input.prompt),
      expiresAt: new Date(this.now() + PLAN_LIFETIME_MS).toISOString(),
    }
    this.plans.set(plan.planId, plan)
    const { prompt: _prompt, kind: _kind, ...publicPlan } = plan
    return publicPlan
  }

  private async task(id: string): Promise<TaskRecord> {
    const task = (await this.accounts.tasks()).find((item) => item.id === id)
    if (!task) throw new Error("Task not found")
    return task
  }
}

function validatePrompt(prompt: string): string {
  if (!prompt.trim() || prompt.trim().length > 800) throw new Error("Prompt must contain 1–800 characters")
  return prompt.trim()
}

function promptHash(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex")
}
