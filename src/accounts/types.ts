export type AccountStatus = "connected" | "reauth_required" | "connecting"

export interface Account {
  id: string
  label: string
  order: number
  enabled: boolean
  status: AccountStatus
  balance?: number
  balanceUpdatedAt?: string
}

export interface TaskRecord {
  id: string
  accountId: string
  requestId: string
  promptHash: string
  status: string
  createdAt: string
  stage?: "preview" | "refine"
  previewTaskId?: string
  refinedTaskId?: string
  tool?: string
  taskType?: string
  model?: string
  requestedModel?: string
  agent?: AgentCheckpoint
  creative?: { taskId?: string }
}

export interface OperationRecord {
  id: string
  accountId: string
  requestId: string
  kind: "preview" | "refine" | "tool"
  promptHash: string
  previewTaskId?: string
  credits: number
  recipe?: string
  status: "uncertain"
  createdAt: string
  tool?: string
  argumentHash?: string
  replayable?: boolean
  parentTaskIds?: string[]
  sourcePromptHash?: string
  agent?: AgentCheckpoint
  creative?: { taskId?: string }
}

export interface AgentCheckpoint {
  projectId: string
  threadId: string
  phase: "sent" | "approving" | "submitted"
  turnId?: string
  callId?: string
  taskId?: string
}

export interface UploadRecord {
  id: string
  accountId: string
  purpose: string
  expiresAt: string
}

export interface ToolCompletion {
  id: string
  accountId: string
  tool: string
  argumentHash: string
  taskId?: string
}
