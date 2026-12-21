import type { ContextWindowMetrics, UsageProtocolFormat } from './analyticsTypes'

export type UIMode = 'split-web' | 'native-chat'

export type ThemePalette = 'obsidian-dark' | 'basalt-dark' | 'crystal-light' | 'folio-light'

export type ProviderKind = 'mock' | 'web-relay' | 'openai-api'

export type RunStatus =
  | 'IDLE'
  | 'MODEL_STREAM'
  | 'VALIDATE'
  | 'WAIT_APPROVAL'
  | 'EXECUTE'
  | 'COMPLETED'
  | 'PAUSED'
  | 'FAILED'
  | 'CANCELLED'

export type RiskLevel = 'read' | 'write' | 'command' | 'mcp'

export type AttachmentKind = 'image' | 'skill' | 'text' | 'file'

export interface ChatAttachment {
  id: string
  name: string
  absPath: string
  relPath?: string
  kind: AttachmentKind
  mimeType: string
  size: number
  previewDataUrl?: string
  skillDir?: string
}

export interface ModelImagePart {
  mimeType: string
  dataUrl: string
  label?: string
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
  images?: ModelImagePart[]
}

export interface SkillInfo {
  id: string
  name: string
  description: string
  skillDir: string
  skillFile: string
  source: 'workspace' | 'parent' | 'custom'
  enabled: boolean
}

export interface ProviderCapabilities {
  streaming: boolean
  nativeTools: boolean
  cancel: boolean
  resume: boolean
  maxContext: number
}

export type ModelEvent =
  | { type: 'text.delta'; delta: string }
  | { type: 'tool.complete'; call: ParsedToolCall }
  | { type: 'usage'; format: UsageProtocolFormat; rawUsage: Record<string, unknown>; model?: string }
  | { type: 'done'; summary?: string; rawText?: string }
  | { type: 'error'; message: string; retryable?: boolean }

export interface ToolSchema {
  name: string
  description: string
  parametersHint: string
  risk: RiskLevel
}

export interface SearchReplaceBlock {
  search: string
  replace: string
}

export interface ParsedToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  blocks?: SearchReplaceBlock[]
  rawXml?: string
}

export interface ModelRequest {
  runId: string
  turn: number
  goal: string
  messages: ModelMessage[]
  tools: ToolSchema[]
  workspaceRoot: string
  isInitialTurn: boolean
}

export interface ApprovalRequest {
  id: string
  runId: string
  callId: string
  toolName: string
  risk: RiskLevel
  summary: string
  filePath?: string
  baselineSha256?: string
  afterSha256?: string
  unifiedDiff?: string
  stagedContent?: string
  command?: string
  cwd?: string
  mcpArgs?: Record<string, unknown>
  createdAt: string
}

export interface ToolExecutionResult {
  callId: string
  toolName: string
  success: boolean
  summary: string
  output: string
  error?: string
  logPath?: string
  replayed?: boolean
  durationMs: number
}

export interface TaskCheckpoint {
  runId: string
  goal: string
  turn: number
  status: RunStatus
  modifiedFiles: string[]
  summaryText: string
  handoverPrompt: string
  createdAt: string
}

export interface McpServerConfig {
  id: string
  command: string
  args: string[]
  env?: Record<string, string>
  enabled: boolean
  trusted: boolean
  autoApproveRead?: boolean
}

export interface McpServerStatus {
  id: string
  connected: boolean
  toolCount: number
  tools: Array<{ name: string; fullName: string; description: string }>
  error?: string
}

export interface AppConfig {
  workspaceRoot: string
  uiMode: UIMode
  provider: ProviderKind
  relayUrl: string
  relayAutoBridge: boolean
  relayApiPatterns: string[]
  apiBaseUrl: string
  apiKey: string
  apiModel: string
  autoApproveRead: boolean
  autoApproveEdits: boolean
  safeCommandPrefixes: string[]
  maxTurns: number
  maxConsecutiveErrors: number
  commandTimeoutSec: number
  mcpServers: McpServerConfig[]
  analyticsEstimateFallback?: boolean
  themePalette?: ThemePalette
  customSkillDirs?: string[]
  disabledSkillIds?: string[]
}

export interface TimelineEntry {
  id: string
  seq: number
  runId: string
  kind: 'info' | 'assistant' | 'user' | 'tool' | 'approval' | 'error'
  title: string
  detail: string
  timestamp: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
  timestamp: string
  attachments?: ChatAttachment[]
  toolCalls?: ParsedToolCall[]
  toolResults?: ToolExecutionResult[]
}

export interface RuntimeSnapshot {
  runId: string | null
  status: RunStatus
  turn: number
  goal: string
  streamingText: string
  pendingApprovals: ApprovalRequest[]
  timeline: TimelineEntry[]
  messages: ChatMessage[]
  lastBootstrapPrompt: string
  lastFeedbackPrompt: string
  canRollback: boolean
  contextWindow: ContextWindowMetrics
  errorMessage?: string
}

export interface WorkspaceEntry {
  name: string
  relPath: string
  isDir: boolean
  size: number
  children?: WorkspaceEntry[]
}

export interface WebRelayStatus {
  url: string
  title: string
  loading: boolean
  debuggerAttached: boolean
  streamState: 'idle' | 'streaming' | 'captured' | 'error'
  lastCapturedLength: number
  lastError?: string
}

export interface RollbackReport {
  runId: string
  restored: string[]
  removedNewFiles: string[]
  skippedDueToUserEdit: Array<{ path: string; reason: string }>
}
