import { randomUUID } from 'crypto'
import { EventEmitter } from 'events'
import type {
  AppConfig,
  ApprovalRequest,
  ChatMessage,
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
import type { McpHost } from '../mcp/mcpHost'
import { PermissionGate } from '../security/permissionGate'
import type { SqliteStore } from '../store/sqliteStore'
import type { CommandRunner } from '../terminal/commandRunner'
import type { StagedFileChange, WorkspaceManager } from '../workspace/workspaceManager'
import type { ProviderAdapter } from '../providers/provider'

interface PendingBundle {
  runId: string
  turn: number
  calls: ParsedToolCall[]
  stagedByCallId: Map<string, StagedFileChange>
  approvals: Map<string, ApprovalRequest>
  decisions: Map<string, 'approved' | 'rejected'>
  executedResults: ToolExecutionResult[]
}

export class AgentRuntime extends EventEmitter {
  private store: SqliteStore
  private workspace: WorkspaceManager
  private mcpHost: McpHost
  private commandRunner: CommandRunner
  private gate = new PermissionGate()
  private providers = new Map<string, ProviderAdapter>()
  private getConfig: () => AppConfig

  private status: RunStatus = 'IDLE'
  private runId: string | null = null
  private turn = 0
  private goal = ''
  private streamingText = ''
  private seq = 0
  private consecutiveErrors = 0
  private timeline: TimelineEntry[] = []
  private messages: ChatMessage[] = []
  private conversationHistory: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = []
  private abortController: AbortController | null = null
  private pendingBundle: PendingBundle | null = null
  private lastBootstrapPrompt = ''
  private lastFeedbackPrompt = ''
  private errorMessage: string | undefined
  private onSendWebMessage?: (text: string) => Promise<{ sent: boolean; reason?: string }>

  constructor(params: {
    store: SqliteStore
    workspace: WorkspaceManager
    mcpHost: McpHost
    commandRunner: CommandRunner
    getConfig: () => AppConfig
    onSendWebMessage?: (text: string) => Promise<{ sent: boolean; reason?: string }>
  }) {
    super()
    this.store = params.store
    this.workspace = params.workspace
    this.mcpHost = params.mcpHost
    this.commandRunner = params.commandRunner
    this.getConfig = params.getConfig
    this.onSendWebMessage = params.onSendWebMessage
  }

  registerProvider(adapter: ProviderAdapter): void {
    this.providers.set(adapter.id, adapter)
  }

  getAllToolSchemas(): ToolSchema[] {
    return [...BUILTIN_TOOL_SCHEMAS, ...this.mcpHost.listToolSchemas()]
  }

  getBootstrapPrompt(checkpointSummary?: string): string {
    const prompt = compileBootstrapPrompt(
      this.getAllToolSchemas(),
      this.workspace.getRoot(),
      checkpointSummary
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

  async startTask(goal: string, checkpointSummary?: string): Promise<RuntimeSnapshot> {
    const trimmedGoal = goal.trim()
    if (!trimmedGoal) {
      throw new Error('请输入任务目标')
    }
    this.cancelRun()

    this.runId = `run_${Date.now()}_${randomUUID().slice(0, 6)}`
    this.turn = 0
    this.seq = 0
    this.consecutiveErrors = 0
    this.goal = trimmedGoal
    this.streamingText = ''
    this.timeline = []
    this.messages = []
    this.pendingBundle = null
    this.errorMessage = undefined

    const systemPrompt = this.getBootstrapPrompt(checkpointSummary)
    this.conversationHistory = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: trimmedGoal }
    ]

    this.messages.push({
      id: randomUUID(),
      role: 'user',
      content: trimmedGoal,
      timestamp: new Date().toISOString()
    })

    this.setStatus('MODEL_STREAM')
    this.pushTimeline('user', '启动新任务', trimmedGoal)

    const cfg = this.getConfig()
    if (cfg.provider === 'web-relay') {
      const combined = `${systemPrompt}\n\n【用户任务】\n${trimmedGoal}`
      this.lastBootstrapPrompt = combined
      this.setStatus('PAUSED')
      this.pushTimeline(
        'info',
        '网页中转站模式已就绪',
        '已生成首轮协议与任务提示，请在左侧网页发送后等待自动捕获，或手动粘入模型回复。'
      )
      if (cfg.relayAutoBridge && this.onSendWebMessage) {
        const res = await this.onSendWebMessage(combined)
        if (res.sent) {
          this.setStatus('MODEL_STREAM')
          this.pushTimeline('info', '已自动发送至网页中转站', '等待网页端模型流式回复...')
        } else {
          this.pushTimeline('info', '未能自动填入网页输入框', res.reason || '请手动复制发送')
        }
      }
      return this.getSnapshot()
    }

    await this.runNextModelTurn()
    return this.getSnapshot()
  }

  async submitManualModelReply(rawReply: string): Promise<RuntimeSnapshot> {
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
        if (this.status === 'CANCELLED') return
        if (ev.type === 'text.delta') {
          assembled += ev.delta
          this.streamingText = assembled
          this.emitSnapshot()
        } else if (ev.type === 'error') {
          this.setStatus('FAILED', ev.message)
          this.pushTimeline('error', '模型请求出错', ev.message)
          return
        } else if (ev.type === 'done' && ev.rawText && !assembled) {
          assembled = ev.rawText
        }
      }
    } catch (err) {
      if (this.status === 'CANCELLED') return
      const msg = err instanceof Error ? err.message : String(err)
      this.setStatus('FAILED', msg)
      this.pushTimeline('error', '模型流中断', msg)
      return
    }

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
      executedResults: []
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
    this.conversationHistory.push({ role: 'user', content: feedback })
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
        const res = await this.onSendWebMessage(feedback)
        if (res.sent) {
          this.setStatus('MODEL_STREAM')
          this.pushTimeline('info', '已将工具结果回传网页端', '等待网页模型下一轮回复...')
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
