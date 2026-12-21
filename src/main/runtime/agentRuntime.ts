import { randomUUID } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import { EventEmitter } from 'events'
import { basename } from 'path'
import type {
  AttemptStatus,
  ContextWindowMetrics,
  UsageProtocolFormat
} from '../../shared/analyticsTypes'
import type {
  AppConfig,
  ApprovalRequest,
  ChatAttachment,
  ChatMessage,
  ModelImagePart,
  ModelMessage,
  ParsedToolCall,
  RollbackReport,
  RunStatus,
  RuntimeSnapshot,
  TaskCheckpoint,
  TimelineEntry,
  ToolExecutionResult,
  ToolSchema
} from '../../shared/types'
import {
  BUILTIN_TOOL_SCHEMAS,
  compileBootstrapPrompt,
  formatToolFeedback,
  parseModelOutput
} from '../../shared/xmlProtocol'
import { collectTerminal } from '../analytics/collector'
import type { UsageRepository } from '../analytics/repository'
import {
  contextPercent,
  countUnifiedDiffLines,
  createHeuristicVisibleCounter
} from '../analytics/usage'
import type { McpHost } from '../mcp/mcpHost'
import { PermissionGate } from '../security/permissionGate'
import type { SkillManager } from '../skills/skillManager'
import type { SqliteStore } from '../store/sqliteStore'
import type { CommandRunner } from '../terminal/commandRunner'
import type { StagedFileChange, WorkspaceManager } from '../workspace/workspaceManager'
import type { ProviderAdapter } from '../providers/provider'

interface PendingImage {
  absPath: string
  mimeType: string
  dataUrl: string
  label: string
}

interface PendingBundle {
  runId: string
  turn: number
  calls: ParsedToolCall[]
  stagedByCallId: Map<string, StagedFileChange>
  approvals: Map<string, ApprovalRequest>
  decisions: Map<string, 'approved' | 'rejected'>
  executedResults: ToolExecutionResult[]
  pendingImages: PendingImage[]
}

export class AgentRuntime extends EventEmitter {
  private store: SqliteStore
  private workspace: WorkspaceManager
  private mcpHost: McpHost
  private commandRunner: CommandRunner
  private gate = new PermissionGate()
  private providers = new Map<string, ProviderAdapter>()
  private getConfig: () => AppConfig
  private analytics?: UsageRepository
  private skillManager?: SkillManager

  private status: RunStatus = 'IDLE'
  private runId: string | null = null
  private turn = 0
  private goal = ''
  private streamingText = ''
  private seq = 0
  private consecutiveErrors = 0
  private timeline: TimelineEntry[] = []
  private messages: ChatMessage[] = []
  private conversationHistory: ModelMessage[] = []
  private abortController: AbortController | null = null
  private pendingBundle: PendingBundle | null = null
  private lastBootstrapPrompt = ''
  private lastFeedbackPrompt = ''
  private errorMessage: string | undefined
  private lastContextWindow: ContextWindowMetrics = {
    usedTokens: null,
    capacityTokens: null,
    percent: null,
    source: 'unknown',
    model: '',
    note: '尚无模型请求'
  }
  private onSendWebMessage?: (
    text: string,
    attachmentPaths?: string[]
  ) => Promise<{ sent: boolean; attachedCount?: number; reason?: string }>

  constructor(params: {
    store: SqliteStore
    workspace: WorkspaceManager
    mcpHost: McpHost
    commandRunner: CommandRunner
    getConfig: () => AppConfig
    analytics?: UsageRepository
    skillManager?: SkillManager
    onSendWebMessage?: (
      text: string,
      attachmentPaths?: string[]
    ) => Promise<{ sent: boolean; attachedCount?: number; reason?: string }>
  }) {
    super()
    this.store = params.store
    this.workspace = params.workspace
    this.mcpHost = params.mcpHost
    this.commandRunner = params.commandRunner
    this.getConfig = params.getConfig
    this.analytics = params.analytics
    this.skillManager = params.skillManager
    this.onSendWebMessage = params.onSendWebMessage
  }

  private workspaceId(): string {
    return basename(this.workspace.getRoot()) || this.workspace.getRoot()
  }

  registerProvider(adapter: ProviderAdapter): void {
    this.providers.set(adapter.id, adapter)
  }

  getAllToolSchemas(): ToolSchema[] {
    return [...BUILTIN_TOOL_SCHEMAS, ...this.mcpHost.listToolSchemas()]
  }

  getBootstrapPrompt(checkpointSummary?: string): string {
    const cfg = this.getConfig()
    const enabledSkills = this.skillManager
      ? this.skillManager.getEnabledSkills(
          this.workspace.getRoot(),
          cfg.customSkillDirs || [],
          cfg.disabledSkillIds || []
        )
      : []
    const prompt = compileBootstrapPrompt(
      this.getAllToolSchemas(),
      this.workspace.getRoot(),
      checkpointSummary,
      enabledSkills
    )
    this.lastBootstrapPrompt = prompt
    return prompt
  }

  getSnapshot(): RuntimeSnapshot {
    const canRollback = Boolean(
      this.runId && this.store.getCheckpointsForRun(this.runId).length > 0
    )
    return {
      runId: this.runId,
      status: this.status,
      turn: this.turn,
      goal: this.goal,
      streamingText: this.streamingText,
      pendingApprovals: this.pendingBundle
        ? Array.from(this.pendingBundle.approvals.values()).filter(
            (a) => !this.pendingBundle?.decisions.has(a.id)
          )
        : [],
      timeline: [...this.timeline],
      messages: [...this.messages],
      lastBootstrapPrompt: this.lastBootstrapPrompt,
      lastFeedbackPrompt: this.lastFeedbackPrompt,
      canRollback,
      contextWindow: { ...this.lastContextWindow },
      errorMessage: this.errorMessage
    }
  }

  private emitSnapshot(): void {
    this.emit('snapshot', this.getSnapshot())
  }

  private pushTimeline(
    kind: TimelineEntry['kind'],
    title: string,
    detail: string
  ): void {
    if (!this.runId) return
    this.seq += 1
    const entry: TimelineEntry = {
      id: randomUUID(),
      seq: this.seq,
      runId: this.runId,
      kind,
      title,
      detail,
      timestamp: new Date().toISOString()
    }
    this.timeline.push(entry)
    this.store.appendEvent(entry)
    this.emitSnapshot()
  }

  private setStatus(next: RunStatus, err?: string): void {
    this.status = next
    this.errorMessage = err
    if (this.runId) {
      this.store.upsertRun(this.runId, this.goal, this.getConfig().provider, next, this.turn)
    }
    this.emitSnapshot()
  }

  async startTask(
    goal: string,
    checkpointSummary?: string,
    attachments: ChatAttachment[] = []
  ): Promise<RuntimeSnapshot> {
    const trimmedGoal = goal.trim()
    if (!trimmedGoal && attachments.length === 0) {
      throw new Error('请输入任务目标或添加附件')
    }
    const effectiveGoal = trimmedGoal || `请查看我附加的 ${attachments.length} 个文件并开始处理`
    this.cancelRun()

    this.runId = `run_${Date.now()}_${randomUUID().slice(0, 6)}`
    this.turn = 0
    this.seq = 0
    this.consecutiveErrors = 0
    this.goal = effectiveGoal
    this.streamingText = ''
    this.timeline = []
    this.messages = []
    this.pendingBundle = null
    this.errorMessage = undefined
    this.lastContextWindow = {
      usedTokens: null,
      capacityTokens: null,
      percent: null,
      source: 'unknown',
      model: '',
      note: '等待本轮模型请求'
    }
    this.analytics?.upsertSessionMeta(this.runId, effectiveGoal, this.workspaceId())

    // Build attachment payload for both API multimodal messages and Web Relay upload
    const attachmentBlocks: string[] = []
    const modelImages: ModelImagePart[] = []
    const webAttachmentPaths: string[] = []
    for (const att of attachments) {
      if (att.kind === 'image') {
        let dataUrl = att.previewDataUrl
        if (!dataUrl && existsSync(att.absPath)) {
          const b64 = readFileSync(att.absPath).toString('base64')
          dataUrl = `data:${att.mimeType};base64,${b64}`
        }
        if (dataUrl) {
          modelImages.push({ mimeType: att.mimeType, dataUrl, label: att.relPath || att.name })
        }
        webAttachmentPaths.push(att.absPath)
        attachmentBlocks.push(
          `- [IMAGE] ${att.name} (${att.size}B, path: ${att.relPath || att.absPath}) — 已作为图片附件附上，请直接查看。`
        )
      } else if (att.kind === 'skill' || att.kind === 'text') {
        let snippet = ''
        if (existsSync(att.absPath)) {
          try {
            const raw = readFileSync(att.absPath, 'utf8')
            snippet =
              raw.length > 40000
                ? `${raw.slice(0, 40000)}\n... [附件已截断，共 ${raw.length} 字符]`
                : raw
          } catch {
            snippet = ''
          }
        }
        const skillHint = att.skillDir ? ` skill_dir="${att.skillDir}"` : ''
        attachmentBlocks.push(
          `<kyson_attachment kind="${att.kind}" name="${att.name}" path="${att.relPath || att.absPath}"${skillHint}>\n${snippet}\n</kyson_attachment>`
        )
        webAttachmentPaths.push(att.absPath)
      } else {
        webAttachmentPaths.push(att.absPath)
        attachmentBlocks.push(
          `- [FILE] ${att.name} (${att.size}B, mime: ${att.mimeType}, path: ${att.relPath || att.absPath})`
        )
      }
    }

    const userContent =
      attachmentBlocks.length > 0
        ? `${effectiveGoal}\n\n【用户附加文件 (${attachments.length})】\n${attachmentBlocks.join('\n\n')}`
        : effectiveGoal

    const systemPrompt = this.getBootstrapPrompt(checkpointSummary)
    this.conversationHistory = [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: userContent,
        images: modelImages.length > 0 ? modelImages : undefined
      }
    ]

    this.messages.push({
      id: randomUUID(),
      role: 'user',
      content: effectiveGoal,
      attachments: attachments.length > 0 ? attachments : undefined,
      timestamp: new Date().toISOString()
    })

    this.setStatus('MODEL_STREAM')
    this.pushTimeline(
      'user',
      attachments.length > 0 ? `启动新任务（含 ${attachments.length} 个附件）` : '启动新任务',
      effectiveGoal
    )

    const cfg = this.getConfig()
    if (cfg.provider === 'web-relay') {
      const combined = `${systemPrompt}\n\n【用户任务】\n${userContent}`
      this.lastBootstrapPrompt = combined
      this.setStatus('PAUSED')
      this.pushTimeline(
        'info',
        '网页中转站模式已就绪',
        '已生成首轮协议与任务提示，请在左侧网页发送后等待自动捕获，或手动粘入模型回复。'
      )
      if (cfg.relayAutoBridge && this.onSendWebMessage) {
        const res = await this.onSendWebMessage(combined, webAttachmentPaths)
        if (res.sent) {
          this.setStatus('MODEL_STREAM')
          const attNote = res.attachedCount ? `（已自动上传 ${res.attachedCount} 个附件）` : ''
          this.pushTimeline('info', `已自动发送至网页中转站${attNote}`, '等待网页端模型流式回复...')
        } else {
          this.pushTimeline('info', '未能自动填入网页输入框', res.reason || '请手动复制发送')
        }
      }
      return this.getSnapshot()
    }

    await this.runNextModelTurn()
    return this.getSnapshot()
  }

  async submitManualModelReply(
    rawReply: string,
    usageMeta?: {
      rawUsage?: Record<string, unknown>
      usageFormat?: UsageProtocolFormat
      model?: string
    }
  ): Promise<RuntimeSnapshot> {
    const text = rawReply.trim()
    if (!text) return this.getSnapshot()
    if (!this.runId) {
      this.runId = `run_${Date.now()}_${randomUUID().slice(0, 6)}`
      this.goal = '网页手动桥接会话'
      this.turn = 0
      this.seq = 0
      this.timeline = []
      this.messages = []
      this.conversationHistory = [{ role: 'system', content: this.getBootstrapPrompt() }]
    }
    this.turn += 1
    this.streamingText = ''

    const now = Date.now()
    const cfg = this.getConfig()
    this.analytics?.upsertSessionMeta(this.runId, this.goal, this.workspaceId(), now)
    if (this.analytics) {
      const lastInputMsg = this.lastFeedbackPrompt || this.lastBootstrapPrompt || null
      const { usage } = collectTerminal(
        this.analytics,
        {
          request_id: `web_${this.runId}_${this.turn}_${randomUUID().slice(0, 6)}`,
          session_id: this.runId,
          workspace_id: this.workspaceId(),
          task_id: this.runId,
          provider: 'web-relay',
          model: usageMeta?.model || 'web-relay',
          started_ms: now,
          ended_ms: now,
          status: 'completed',
          revision: 0
        },
        {
          format: usageMeta?.usageFormat ?? null,
          finalUsage: usageMeta?.rawUsage ?? null,
          visibleInput: lastInputMsg,
          visibleOutput: text,
          tokenizer: cfg.analyticsEstimateFallback !== false ? createHeuristicVisibleCounter() : null
        }
      )
      const used = usage.input ?? usage.total
      this.lastContextWindow = {
        usedTokens: used,
        capacityTokens: null,
        percent: null,
        source: usage.source,
        model: usageMeta?.model || 'web-relay',
        note:
          usage.source === 'unknown'
            ? '网页中转站未返回可用用量与容量元数据'
            : '网页中转站单次上下文占用（容量上限未知）'
      }
    }

    await this.handleModelReply(text)
    return this.getSnapshot()
  }

  private async runNextModelTurn(): Promise<void> {
    const cfg = this.getConfig()
    if (!this.runId) return
    if (this.turn >= cfg.maxTurns) {
      this.setStatus('PAUSED', `已达到最大轮次上限 (${cfg.maxTurns})，请确认后继续或生成接力检查点`)
      this.pushTimeline('error', '触发轮次预算上限', `已执行 ${this.turn} 轮，暂停等待人工确认`)
      return
    }

    const adapter = this.providers.get(cfg.provider)
    if (!adapter) {
      this.setStatus('FAILED', `未注册的模型适配器: ${cfg.provider}`)
      return
    }

    this.turn += 1
    this.streamingText = ''
    this.setStatus('MODEL_STREAM')
    this.abortController = new AbortController()
    let assembled = ''

    const requestId = `req_${this.runId}_${this.turn}_${randomUUID().slice(0, 6)}`
    const startedMs = Date.now()
    const visibleInput = this.conversationHistory.map((m) => `${m.role}: ${m.content}`).join('\n')
    const capabilities = adapter.capabilities()
    let attemptStatus: AttemptStatus = 'completed'
    let usageFormat: UsageProtocolFormat | null = null
    let finalUsage: Record<string, unknown> | null = null
    let modelName = cfg.provider === 'openai-api' ? cfg.apiModel || 'openai-api' : cfg.provider

    try {
      const stream = adapter.stream(
        {
          runId: this.runId,
          turn: this.turn,
          goal: this.goal,
          messages: this.conversationHistory,
          tools: this.getAllToolSchemas(),
          workspaceRoot: this.workspace.getRoot(),
          isInitialTurn: this.turn === 1
        },
        this.abortController.signal
      )

      for await (const ev of stream) {
        if (this.status === 'CANCELLED') {
          attemptStatus = 'cancelled'
          break
        }
        if (ev.type === 'text.delta') {
          assembled += ev.delta
          this.streamingText = assembled
          this.emitSnapshot()
        } else if (ev.type === 'usage') {
          usageFormat = ev.format
          finalUsage = ev.rawUsage
          if (ev.model) modelName = ev.model
        } else if (ev.type === 'error') {
          attemptStatus = 'failed'
          this.setStatus('FAILED', ev.message)
          this.pushTimeline('error', '模型请求出错', ev.message)
          return
        } else if (ev.type === 'done' && ev.rawText && !assembled) {
          assembled = ev.rawText
        }
      }
    } catch (err) {
      if (this.status === 'CANCELLED') {
        attemptStatus = 'cancelled'
      } else {
        attemptStatus = 'failed'
        const msg = err instanceof Error ? err.message : String(err)
        this.setStatus('FAILED', msg)
        this.pushTimeline('error', '模型流中断', msg)
        return
      }
    } finally {
      if (this.analytics && this.runId) {
        const endedMs = Math.max(startedMs, Date.now())
        this.analytics.upsertSessionMeta(this.runId, this.goal, this.workspaceId(), endedMs)
        const { usage } = collectTerminal(
          this.analytics,
          {
            request_id: requestId,
            session_id: this.runId,
            workspace_id: this.workspaceId(),
            task_id: this.runId,
            provider: cfg.provider,
            model: modelName,
            started_ms: startedMs,
            ended_ms: endedMs,
            status: attemptStatus,
            revision: 0
          },
          {
            format: usageFormat,
            finalUsage,
            visibleInput,
            visibleOutput: assembled,
            tokenizer:
              cfg.analyticsEstimateFallback !== false ? createHeuristicVisibleCounter() : null
          }
        )
        const used = usage.input ?? usage.total
        const capacity = capabilities.maxContext > 0 ? capabilities.maxContext : null
        this.lastContextWindow = {
          usedTokens: used,
          capacityTokens: capacity,
          percent: contextPercent(used, capacity),
          source: usage.source,
          model: modelName,
          note:
            usage.source === 'reported'
              ? '单次请求真实上下文占比（非历史累计）'
              : usage.source === 'estimated'
                ? '单次请求可见文本估算占比（不含隐藏系统提示）'
                : '当前模型未提供可用上下文用量'
        }
      }
    }

    if (this.status === 'CANCELLED') return
    this.streamingText = ''
    await this.handleModelReply(assembled)
  }

  private async handleModelReply(rawText: string): Promise<void> {
    if (!this.runId) return
    const parsed = parseModelOutput(rawText, this.turn)
    this.conversationHistory.push({ role: 'assistant', content: rawText })

    this.messages.push({
      id: randomUUID(),
      role: 'assistant',
      content: parsed.plainText || rawText,
      timestamp: new Date().toISOString(),
      toolCalls: parsed.toolCalls.length ? parsed.toolCalls : undefined
    })

    if (parsed.toolCalls.length === 0) {
      if (parsed.doneSummary !== undefined) {
        this.pushTimeline('assistant', '任务已完成', parsed.doneSummary)
        this.setStatus('COMPLETED')
      } else {
        this.pushTimeline('assistant', `第 ${this.turn} 轮模型回复`, parsed.plainText || rawText)
        this.setStatus('PAUSED')
      }
      return
    }

    this.setStatus('VALIDATE')
    this.pushTimeline(
      'assistant',
      `第 ${this.turn} 轮请求 ${parsed.toolCalls.length} 个工具`,
      parsed.toolCalls.map((c) => `${c.name} (${c.id})`).join(', ')
    )

    const bundle: PendingBundle = {
      runId: this.runId,
      turn: this.turn,
      calls: parsed.toolCalls,
      stagedByCallId: new Map(),
      approvals: new Map(),
      decisions: new Map(),
      executedResults: [],
      pendingImages: []
    }
    this.pendingBundle = bundle

    const cfg = this.getConfig()
    for (const call of parsed.toolCalls) {
      const { decision, risk, reason } = this.gate.evaluate(call, cfg)
      if (decision === 'deny') {
        bundle.executedResults.push({
          callId: call.id,
          toolName: call.name,
          success: false,
          summary: '权限策略拒绝执行',
          output: '',
          error: reason || '拒绝执行',
          durationMs: 0
        })
        continue
      }

      // Stage file edits/writes in memory BEFORE requesting approval so Diff is exact & safe
      if (call.name === 'workspace.edit' || call.name === 'workspace.write') {
        try {
          const staged =
            call.name === 'workspace.edit'
              ? this.workspace.stageEdit(String(call.args.path || ''), call.blocks || [])
              : this.workspace.stageWrite(
                  String(call.args.path || ''),
                  String(call.args.content || '')
                )
          bundle.stagedByCallId.set(call.id, staged)

          if (decision === 'ask') {
            const approvalId = `apr_${call.id}_${randomUUID().slice(0, 6)}`
            bundle.approvals.set(approvalId, {
              id: approvalId,
              runId: this.runId,
              callId: call.id,
              toolName: call.name,
              risk,
              summary: `${call.name}: ${staged.relPath}`,
              filePath: staged.relPath,
              baselineSha256: staged.beforeSha256 ?? undefined,
              afterSha256: staged.afterSha256,
              unifiedDiff: staged.unifiedDiff,
              stagedContent: staged.afterContent,
              createdAt: new Date().toISOString()
            })
            continue
          }
        } catch (err) {
          bundle.executedResults.push({
            callId: call.id,
            toolName: call.name,
            success: false,
            summary: '预生成补丁 Diff 失败',
            output: '',
            error: err instanceof Error ? err.message : String(err),
            durationMs: 0
          })
          continue
        }
      } else if (decision === 'ask') {
        const approvalId = `apr_${call.id}_${randomUUID().slice(0, 6)}`
        bundle.approvals.set(approvalId, {
          id: approvalId,
          runId: this.runId,
          callId: call.id,
          toolName: call.name,
          risk,
          summary:
            call.name === 'command.run'
              ? `执行命令: ${String(call.args.command || '')}`
              : `调用 ${call.name}`,
          command: call.name === 'command.run' ? String(call.args.command || '') : undefined,
          cwd: call.name === 'command.run' ? String(call.args.cwd || '.') : undefined,
          mcpArgs: risk === 'mcp' ? call.args : undefined,
          createdAt: new Date().toISOString()
        })
        continue
      }

      // Auto-approved call executes immediately
      const res = await this.executeSingleCall(call, bundle)
      bundle.executedResults.push(res)
    }

    if (bundle.approvals.size > 0) {
      this.setStatus('WAIT_APPROVAL')
      this.pushTimeline(
        'approval',
        `等待人工审批 (${bundle.approvals.size} 项)`,
        Array.from(bundle.approvals.values())
          .map((a) => a.summary)
          .join(' | ')
      )
      return
    }

    await this.finishBundleAndContinue()
  }

  async approveProposal(approvalId: string): Promise<RuntimeSnapshot> {
    if (!this.pendingBundle) return this.getSnapshot()
    const approval = this.pendingBundle.approvals.get(approvalId)
    if (!approval || this.pendingBundle.decisions.has(approvalId)) {
      return this.getSnapshot()
    }
    this.pendingBundle.decisions.set(approvalId, 'approved')
    this.setStatus('EXECUTE')

    const call = this.pendingBundle.calls.find((c) => c.id === approval.callId)
    if (call) {
      const res = await this.executeSingleCall(call, this.pendingBundle)
      this.pendingBundle.executedResults.push(res)
    }

    const remaining = Array.from(this.pendingBundle.approvals.keys()).some(
      (id) => !this.pendingBundle?.decisions.has(id)
    )
    if (remaining) {
      this.setStatus('WAIT_APPROVAL')
      return this.getSnapshot()
    }

    await this.finishBundleAndContinue()
    return this.getSnapshot()
  }

  async rejectProposal(approvalId: string, reason = '用户拒绝了该操作'): Promise<RuntimeSnapshot> {
    if (!this.pendingBundle) return this.getSnapshot()
    const approval = this.pendingBundle.approvals.get(approvalId)
    if (!approval || this.pendingBundle.decisions.has(approvalId)) {
      return this.getSnapshot()
    }
    this.pendingBundle.decisions.set(approvalId, 'rejected')
    this.pendingBundle.executedResults.push({
      callId: approval.callId,
      toolName: approval.toolName,
      success: false,
      summary: '用户拒绝执行',
      output: '',
      error: reason,
      durationMs: 0
    })
    this.pushTimeline('approval', `已拒绝: ${approval.summary}`, reason)

    const remaining = Array.from(this.pendingBundle.approvals.keys()).some(
      (id) => !this.pendingBundle?.decisions.has(id)
    )
    if (remaining) {
      this.setStatus('WAIT_APPROVAL')
      return this.getSnapshot()
    }

    await this.finishBundleAndContinue()
    return this.getSnapshot()
  }

  private async executeSingleCall(call: ParsedToolCall, bundle: PendingBundle): Promise<ToolExecutionResult> {
    const started = Date.now()
    const reservation = this.store.reserveToolCall(bundle.runId, call.id, call.name)
    if (!reservation.reserved && reservation.existing) {
      if (reservation.existing.resultJson) {
        try {
          const cached = JSON.parse(reservation.existing.resultJson) as ToolExecutionResult
          cached.replayed = true
          return cached
        } catch {
          // fall through to safe non-replay guard
        }
      }
      return {
        callId: call.id,
        toolName: call.name,
        success: false,
        summary: '幂等保护拦截重复执行',
        output: '',
        error: `调用 ${call.id} 已处于 ${reservation.existing.status} 状态，禁止重复执行`,
        replayed: true,
        durationMs: 0
      }
    }

    let result: ToolExecutionResult
    try {
      if (call.name === 'workspace.list') {
        const entries = this.workspace.listDir(String(call.args.path || '.'), 2)
        const lines = entries.map((e) => `${e.isDir ? '[DIR]' : '[FILE]'} ${e.relPath} (${e.size}B)`)
        result = {
          callId: call.id,
          toolName: call.name,
          success: true,
          summary: `列出 ${entries.length} 项`,
          output: lines.join('\n') || '(空目录)',
          durationMs: Date.now() - started
        }
      } else if (call.name === 'workspace.read') {
        const r = this.workspace.readFile(
          String(call.args.path || ''),
          Number(call.args.offset || 0),
          Number(call.args.limit || 240)
        )
        result = {
          callId: call.id,
          toolName: call.name,
          success: true,
          summary: `读取 ${r.relPath} (${r.returnedLines}/${r.totalLines} 行)`,
          output: `FILE: ${r.relPath} | sha256: ${r.sha256} | lines: ${r.offset + 1}-${r.offset + r.returnedLines}/${r.totalLines}\n${r.numberedContent}`,
          durationMs: Date.now() - started
        }
      } else if (call.name === 'workspace.read_image') {
        const img = this.workspace.readImage(String(call.args.path || ''))
        bundle.pendingImages.push({
          absPath: img.absPath,
          mimeType: img.mimeType,
          dataUrl: img.dataUrl,
          label: img.relPath
        })
        result = {
          callId: call.id,
          toolName: call.name,
          success: true,
          summary: `已加载图片附件 ${img.relPath} (${img.size}B)`,
          output: `图片 ${img.relPath} (${img.mimeType}, ${img.size} bytes) 已作为本轮消息附件传给你，请直接用视觉能力查看。`,
          durationMs: Date.now() - started
        }
      } else if (call.name === 'skill.read') {
        if (!this.skillManager) {
          throw new Error('SkillManager 未初始化')
        }
        const cfg = this.getConfig()
        // Refresh discovery so newly added skills are visible
        this.skillManager.discover(
          this.workspace.getRoot(),
          cfg.customSkillDirs || [],
          cfg.disabledSkillIds || []
        )
        const s = this.skillManager.readSkillFile(
          String(call.args.name || ''),
          String(call.args.file || 'SKILL.md')
        )
        result = {
          callId: call.id,
          toolName: call.name,
          success: true,
          summary: `读取 Skill ${s.skill.name}/${s.relFile}`,
          output: `SKILL: ${s.skill.name} | skill_dir: ${s.skill.skillDir} | file: ${s.relFile}\n\n${s.content}`,
          durationMs: Date.now() - started
        }
      } else if (call.name === 'workspace.search') {
        const s = await this.workspace.searchFiles(
          String(call.args.query || ''),
          String(call.args.path || '.'),
          String(call.args.ext || '')
        )
        const lines = s.matches.map((m) => `${m.path}:${m.line}: ${m.text}`)
        result = {
          callId: call.id,
          toolName: call.name,
          success: true,
          summary: `命中 ${s.matches.length} 处 (${s.usedRipgrep ? 'rg' : 'node'})`,
          output: lines.join('\n') || '(无匹配结果)',
          durationMs: Date.now() - started
        }
      } else if (call.name === 'workspace.edit' || call.name === 'workspace.write') {
        const staged = bundle.stagedByCallId.get(call.id)
        if (!staged) {
          throw new Error('内部错误：缺少待落盘的 staged 变更')
        }
        const applied = this.workspace.applyStagedChange(bundle.runId, staged, this.store)
        const diffLines = countUnifiedDiffLines(staged.unifiedDiff)
        this.analytics?.recordActivity({
          event_id: `${bundle.runId}:${call.id}:file`,
          session_id: bundle.runId,
          workspace_id: this.workspaceId(),
          task_id: bundle.runId,
          happened_ms: Date.now(),
          kind: 'file_changed',
          added: diffLines.added,
          removed: diffLines.removed
        })
        result = {
          callId: call.id,
          toolName: call.name,
          success: true,
          summary: `已写入 ${applied.relPath} (${applied.bytesWritten}B)`,
          output: `已安全原子写入 ${applied.relPath}，新 sha256=${applied.afterSha256}`,
          durationMs: Date.now() - started
        }
      } else if (call.name === 'command.run') {
        const cwdInput = String(call.args.cwd || '.')
        const { absPath: absCwd } = this.workspace.resolveSafePath(cwdInput, { allowRoot: true })
        const cmdRes = await this.commandRunner.run({
          callId: call.id,
          command: String(call.args.command || ''),
          absCwd,
          workspaceRoot: this.workspace.getRoot(),
          timeoutSec: this.getConfig().commandTimeoutSec
        })
        const ok = !cmdRes.timedOut && !cmdRes.cancelled && cmdRes.exitCode === 0
        const combined = [
          `exitCode=${cmdRes.exitCode} timedOut=${cmdRes.timedOut} cancelled=${cmdRes.cancelled}`,
          cmdRes.stdout ? `STDOUT:\n${cmdRes.stdout}` : '',
          cmdRes.stderr ? `STDERR:\n${cmdRes.stderr}` : ''
        ]
          .filter(Boolean)
          .join('\n')
        result = {
          callId: call.id,
          toolName: call.name,
          success: ok,
          summary: `命令退出码 ${cmdRes.exitCode}`,
          output: combined,
          error: ok ? undefined : combined,
          logPath: cmdRes.logPath,
          durationMs: cmdRes.durationMs
        }
      } else if (call.name.startsWith('mcp__')) {
        const out = await this.mcpHost.callTool(call.name, call.args)
        result = {
          callId: call.id,
          toolName: call.name,
          success: true,
          summary: `MCP ${call.name} 成功`,
          output: out,
          durationMs: Date.now() - started
        }
      } else {
        throw new Error(`未知工具: ${call.name}`)
      }
    } catch (err) {
      result = {
        callId: call.id,
        toolName: call.name,
        success: false,
        summary: `${call.name} 执行失败`,
        output: '',
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - started
      }
    }

    this.store.completeToolCall(bundle.runId, call.id, result.success, JSON.stringify(result))
    this.analytics?.recordActivity({
      event_id: `${bundle.runId}:${call.id}:tool`,
      session_id: bundle.runId,
      workspace_id: this.workspaceId(),
      task_id: bundle.runId,
      happened_ms: Date.now(),
      kind: 'tool_completed',
      added: 0,
      removed: 0
    })
    this.pushTimeline(
      result.success ? 'tool' : 'error',
      `${call.name} -> ${result.success ? '成功' : '失败'}`,
      result.summary + (result.error ? `\n${result.error}` : '')
    )
    return result
  }

  private async finishBundleAndContinue(): Promise<void> {
    if (!this.pendingBundle || !this.runId) return
    const bundle = this.pendingBundle
    this.pendingBundle = null

    const anyFailed = bundle.executedResults.some((r) => !r.success)
    if (anyFailed) {
      this.consecutiveErrors += 1
    } else {
      this.consecutiveErrors = 0
    }

    const feedback = formatToolFeedback(bundle.runId, bundle.turn, bundle.executedResults)
    this.lastFeedbackPrompt = feedback
    const imageParts: ModelImagePart[] = bundle.pendingImages.map((img) => ({
      mimeType: img.mimeType,
      dataUrl: img.dataUrl,
      label: img.label
    }))
    const imagePaths = bundle.pendingImages.map((img) => img.absPath)
    this.conversationHistory.push({
      role: 'user',
      content: feedback,
      images: imageParts.length > 0 ? imageParts : undefined
    })
    this.messages.push({
      id: randomUUID(),
      role: 'tool',
      content: feedback,
      timestamp: new Date().toISOString(),
      toolResults: bundle.executedResults
    })

    const cfg = this.getConfig()
    if (this.consecutiveErrors >= cfg.maxConsecutiveErrors) {
      this.setStatus(
        'PAUSED',
        `连续 ${this.consecutiveErrors} 轮发生工具执行错误，已自动熔断暂停，请人工检查后继续。`
      )
      this.pushTimeline('error', '连续错误熔断暂停', this.errorMessage || '')
      return
    }

    if (cfg.provider === 'web-relay') {
      this.setStatus('PAUSED')
      if (cfg.relayAutoBridge && this.onSendWebMessage) {
        const res = await this.onSendWebMessage(feedback, imagePaths)
        if (res.sent) {
          this.setStatus('MODEL_STREAM')
          const attNote = res.attachedCount ? `（已附带 ${res.attachedCount} 张图片）` : ''
          this.pushTimeline('info', `已将工具结果回传网页端${attNote}`, '等待网页模型下一轮回复...')
        } else {
          this.pushTimeline('info', '等待手动复制结果回网页', res.reason || '请点击复制反馈结果')
        }
      }
      return
    }

    await this.runNextModelTurn()
  }

  cancelRun(): void {
    this.abortController?.abort()
    this.abortController = null
    this.commandRunner.cancelAll()
    this.pendingBundle = null
    if (this.runId && this.status !== 'COMPLETED') {
      this.setStatus('CANCELLED')
      this.pushTimeline('info', '任务已取消', '已停止后续工具调度并终止活动命令')
    }
  }

  rollbackCurrentRun(): RollbackReport {
    if (!this.runId) {
      return { runId: '', restored: [], removedNewFiles: [], skippedDueToUserEdit: [] }
    }
    const report = this.workspace.rollbackRun(this.runId, this.store)
    this.pushTimeline(
      'info',
      '执行任务回滚',
      `恢复 ${report.restored.length} 个文件，删除新建 ${report.removedNewFiles.length} 个，跳过用户后续编辑 ${report.skippedDueToUserEdit.length} 个`
    )
    this.emitSnapshot()
    return report
  }

  generateHandoverCheckpoint(): TaskCheckpoint {
    const runId = this.runId || 'none'
    const cps = this.runId ? this.store.getCheckpointsForRun(this.runId) : []
    const modifiedFiles = cps.map((c) => c.relPath)
    const recentTimeline = this.timeline
      .slice(-8)
      .map((t) => `- [${t.kind}] ${t.title}: ${t.detail.slice(0, 140)}`)
      .join('\n')

    const summaryText = [
      `原目标: ${this.goal || '(无)'}`,
      `已完成轮次: ${this.turn} | 状态: ${this.status}`,
      `已修改文件: ${modifiedFiles.length ? modifiedFiles.join(', ') : '(无)'}`,
      `最近进展:\n${recentTimeline || '(无)'}`
    ].join('\n')

    const handoverPrompt = `${this.getBootstrapPrompt(summaryText)}\n\n请基于以上接力上下文，先用 workspace.read / command.run 快速核对现状，然后继续完成剩余目标：${this.goal}`

    return {
      runId,
      goal: this.goal,
      turn: this.turn,
      status: this.status,
      modifiedFiles,
      summaryText,
      handoverPrompt,
      createdAt: new Date().toISOString()
    }
  }
}
