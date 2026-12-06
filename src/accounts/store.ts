import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { Account, OperationRecord, TaskRecord, UploadRecord, ToolCompletion } from "./types.js"

interface StoreState {
  accounts: Account[]
  tasks: TaskRecord[]
  operations: OperationRecord[]
  uploads: UploadRecord[]
  toolCompletions: ToolCompletion[]
}

export class AccountStore {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly file: string) {}

  async list(): Promise<Account[]> {
    return (await this.read()).accounts.sort((a, b) => a.order - b.order)
  }

  async add(label: string): Promise<Account> {
    if (!label.trim()) throw new Error("Account label cannot be blank")
    return this.change(async (state) => {
      const account: Account = {
        id: randomUUID(), label: label.trim().slice(0, 80),
        order: state.accounts.length, enabled: true, status: "connecting",
      }
      state.accounts.push(account)
      return account
    })
  }

  async update(id: string, patch: Partial<Pick<Account, "label" | "order" | "enabled" | "status">> & { balance?: number | undefined; balanceUpdatedAt?: string | undefined }): Promise<Account> {
    return this.change(async (state) => {
      const account = state.accounts.find((item) => item.id === id)
      if (!account) throw new Error("Account not found")
      if (patch.label !== undefined && !patch.label.trim()) throw new Error("Account label cannot be blank")
      if (patch.order !== undefined && (!Number.isSafeInteger(patch.order) || patch.order < 0 || patch.order >= state.accounts.length)) throw new Error("Invalid order")
      const ordered = [...state.accounts].sort((a, b) => a.order - b.order)
      Object.assign(account, patch.label === undefined ? patch : { ...patch, label: patch.label.trim().slice(0, 80) })
      if (Object.hasOwn(patch, "balance") && patch.balance === undefined) delete account.balance
      if (Object.hasOwn(patch, "balanceUpdatedAt") && patch.balanceUpdatedAt === undefined) delete account.balanceUpdatedAt
      if (patch.order !== undefined) {
        const [moved] = ordered.splice(ordered.findIndex((item) => item.id === id), 1)
        ordered.splice(Math.max(0, Math.min(patch.order, ordered.length)), 0, moved!)
        ordered.forEach((item, order) => { item.order = order })
        state.accounts = ordered
      }
      return account
    })
  }

  async remove(id: string): Promise<Account> {
    return this.change(async (state) => {
      if (state.operations.some((operation) => operation.accountId === id) || state.tasks.some((task) => task.accountId === id && !["SUCCEEDED", "FAILED", "CANCELED"].includes(task.status.toUpperCase()))) {
        throw new Error("Account has an unfinished task")
      }
      const index = state.accounts.findIndex((item) => item.id === id)
      if (index < 0) throw new Error("Account not found")
      const [removed] = state.accounts.splice(index, 1)
      state.accounts.forEach((account, order) => { account.order = order })
      return removed!
    })
  }

  async tasks(): Promise<TaskRecord[]> {
    return (await this.read()).tasks
  }

  async uploads(): Promise<UploadRecord[]> {
    return (await this.read()).uploads
  }

  async saveUpload(upload: UploadRecord): Promise<void> {
    await this.change(async (state) => {
      const existing = state.uploads.find((item) => item.id === upload.id)
      if (existing && existing.accountId !== upload.accountId) throw new Error("Upload ownership cannot be changed")
      if (!state.accounts.some((item) => item.id === upload.accountId)) throw new Error("Account not found")
      state.uploads = state.uploads.filter((item) => Date.parse(item.expiresAt) > Date.now() && item.id !== upload.id)
      state.uploads.push(upload)
    })
  }

  async saveTask(task: TaskRecord): Promise<void> {
    await this.change(async (state) => {
      const index = state.tasks.findIndex((item) => item.id === task.id)
      if (index >= 0 && (state.tasks[index]!.accountId !== task.accountId || state.tasks[index]!.requestId !== task.requestId)) throw new Error("Task ownership cannot be changed")
      if (!state.accounts.some((item) => item.id === task.accountId)) throw new Error("Account not found")
      if (index < 0) state.tasks.push(task)
      else state.tasks[index] = task
    })
  }

  async operations(): Promise<OperationRecord[]> {
    return (await this.read()).operations
  }

  async toolCompletions(): Promise<ToolCompletion[]> {
    return (await this.read()).toolCompletions
  }

  async saveOperation(operation: OperationRecord): Promise<void> {
    await this.change(async (state) => {
      const index = state.operations.findIndex((item) => item.id === operation.id)
      if (index >= 0 && state.operations[index]!.accountId !== operation.accountId) throw new Error("Operation ownership cannot be changed")
      if (state.operations.some((item) => item.id !== operation.id && operationsConflict(item, operation))) throw new Error("Reconcile the existing submission before starting another")
      if (index < 0) state.operations.push(operation)
      else state.operations[index] = operation
    })
  }

  async removeOperation(id: string): Promise<void> {
    await this.change(async (state) => {
      state.operations = state.operations.filter((item) => item.id !== id)
    })
  }

  async completeOperation(operationId: string, task: TaskRecord): Promise<void> {
    return this.finishOperation(operationId, task)
  }

  async finishOperation(operationId: string, task?: TaskRecord): Promise<void> {
    await this.change(async (state) => {
      const operation = state.operations.find((item) => item.id === operationId)
      if (!operation || task && (operation.accountId !== task.accountId || operation.requestId !== task.requestId) || !task && operation.kind !== "tool") throw new Error("Task ownership does not match the approved operation")
      if (operation.previewTaskId && task) {
        const preview = state.tasks.find((item) => item.id === operation.previewTaskId)
        if (!preview || preview.accountId !== task.accountId || (preview.refinedTaskId && preview.refinedTaskId !== task.id)) throw new Error("Refinement ownership does not match the preview")
        preview.refinedTaskId = task.id
      }
      if (task) {
        const index = state.tasks.findIndex((item) => item.id === task.id)
        if (index >= 0 && state.tasks[index]!.accountId !== task.accountId) throw new Error("Task ownership cannot be changed")
        if (index < 0) state.tasks.push(task)
        else state.tasks[index] = task
      }
      if (operation.kind === "tool") state.toolCompletions.push({ id: operation.id, accountId: operation.accountId, tool: operation.tool!, argumentHash: operation.argumentHash!, ...(task ? { taskId: task.id } : {}) })
      state.operations = state.operations.filter((item) => item.id !== operationId)
    })
  }

  private async read(): Promise<StoreState> {
    try {
      const value = JSON.parse(await readFile(this.file, "utf8")) as Partial<StoreState>
      return { accounts: value.accounts ?? [], tasks: value.tasks ?? [], operations: value.operations ?? [], uploads: value.uploads ?? [], toolCompletions: value.toolCompletions ?? [] }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { accounts: [], tasks: [], operations: [], uploads: [], toolCompletions: [] }
      throw error
    }
  }

  private async change<T>(fn: (state: StoreState) => Promise<T>): Promise<T> {
    const operation = this.queue.then(async () => {
      const state = await this.read()
      const result = await fn(state)
      await mkdir(dirname(this.file), { recursive: true })
      const temporary = `${this.file}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 })
      await rename(temporary, this.file)
      return result
    })
    this.queue = operation.catch(() => undefined)
    return operation
  }
}

export function operationsConflict(first: OperationRecord, second: OperationRecord): boolean {
  if (first.kind === "tool" && second.kind === "tool") return first.argumentHash === second.argumentHash
  const legacy = first.kind === "tool" ? second : first
  const generic = first.kind === "tool" ? first : second
  if (generic.kind !== "tool") return legacy.kind === generic.kind && (legacy.kind === "preview" ? legacy.promptHash === generic.promptHash : legacy.previewTaskId === generic.previewTaskId)
  return legacy.kind === "preview" && generic.tool === "text_to_3d_preview" && legacy.promptHash === generic.sourcePromptHash || legacy.kind === "refine" && generic.tool === "text_to_3d_refine" && !!legacy.previewTaskId && !!generic.parentTaskIds?.includes(legacy.previewTaskId)
}
