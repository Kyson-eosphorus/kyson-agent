export type UsageSource = 'reported' | 'estimated' | 'unknown'

export type UsageProtocolFormat =
  | 'openai-responses'
  | 'openai-chat'
  | 'anthropic-messages'
  | 'gemini-generate'

export type AttemptStatus = 'completed' | 'failed' | 'cancelled'

export interface NormalizedUsage {
  source: UsageSource
  input: number | null
  output: number | null
  total: number | null
  cachedRead: number | null
  cachedWrite: number | null
  reasoning: number | null
  method: string
  note: string
}

export interface TokenCounter {
  id: string
  count(text: string): number
}

export interface UsageAttemptMeta {
  request_id: string
  session_id: string
  workspace_id: string
  task_id: string
  provider: string
  model: string
  started_ms: number
  ended_ms: number
  status: AttemptStatus
  revision: number
}

export interface ActivityEventInput {
  event_id: string
  session_id: string
  workspace_id: string
  task_id: string
  happened_ms: number
  kind: 'tool_completed' | 'file_changed'
  added?: number
  removed?: number
}

export interface UsageAggregate {
  requests: number
  sessions: number
  reported: number
  estimated: number
  unknown_requests: number
  known_requests: number
  reported_requests: number
  input_tokens: number
  output_tokens: number
  unsplit_tokens: number
  cached_read: number | null
  reasoning_tokens: number | null
}

export interface DailyUsageRow extends UsageAggregate {
  day: string
}

export interface ModelUsageRow extends UsageAggregate {
  provider: string
  model: string
}

export interface SessionUsageRow extends UsageAggregate {
  session_id: string
  title?: string
  workspace_id?: string
}

export interface DailyActivityRow {
  day: string
  tools: number
  file_events: number
  added: number
  removed: number
}

export interface AnalyticsOverview {
  demo: boolean
  timezone: string
  from: string
  to: string
  workspaces: string[]
  usage: UsageAggregate
  days: DailyUsageRow[]
  models: ModelUsageRow[]
  sessions: SessionUsageRow[]
  activity: DailyActivityRow[]
}

export interface AnalyticsRoundRow {
  request_id: string
  day: string
  provider: string
  model: string
  source: UsageSource
  status: AttemptStatus
  input_tokens: number | null
  output_tokens: number | null
  total_tokens: number | null
  cached_read: number | null
  cached_write: number | null
  reasoning_tokens: number | null
  method: string
  note: string
  started_ms: number
  ended_ms: number
}

export interface SessionDetailResult {
  sessionId: string
  title: string
  workspaceId: string
  usage: UsageAggregate
  tools: number
  added: number
  removed: number
  rounds: AnalyticsRoundRow[]
}

export interface ContextWindowMetrics {
  usedTokens: number | null
  capacityTokens: number | null
  percent: number | null
  source: UsageSource
  model: string
  note: string
}
