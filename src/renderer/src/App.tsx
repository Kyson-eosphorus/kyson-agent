import React, { useEffect, useRef, useState } from 'react'
import {
  Check,
  Copy,
  FileCode2,
  FolderOpen,
  History,
  Play,
  Plug,
  RefreshCw,
  RotateCcw,
  Send,
  Settings as SettingsIcon,
  ShieldAlert,
  Square,
  Terminal as TerminalIcon,
  X
} from 'lucide-react'
import type {
  AppConfig,
  McpServerConfig,
  McpServerStatus,
  ProviderKind,
  RuntimeSnapshot,
  TaskCheckpoint,
  UIMode,
  WebRelayStatus,
  WorkspaceEntry
} from '../../shared/types'
import { DiffViewer } from './components/DiffViewer'
import { TerminalPane } from './components/TerminalPane'

type RightTab = 'run' | 'files' | 'terminal' | 'mcp' | 'settings'

export const App: React.FC = () => {
  const [config, setConfig] = useState<AppConfig | null>(null)
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null)
  const [relayStatus, setRelayStatus] = useState<WebRelayStatus | null>(null)
  const [rightTab, setRightTab] = useState<RightTab>('run')

  const [urlInput, setUrlInput] = useState('https://new.bpjgpt.top/')
  const [goalInput, setGoalInput] = useState('')
  const [manualOpen, setManualOpen] = useState(false)
  const [manualText, setManualText] = useState('')
  const [handover, setHandover] = useState<TaskCheckpoint | null>(null)
  const [toast, setToast] = useState<string>('')

  const [files, setFiles] = useState<WorkspaceEntry[]>([])
  const [selectedFile, setSelectedFile] = useState<{
    relPath: string
    totalLines: number
    content: string
    sha256: string
  } | null>(null)

  const [mcpStatuses, setMcpStatuses] = useState<McpServerStatus[]>([])
  const [mcpJsonText, setMcpJsonText] = useState('{\n  "mcpServers": {}\n}')
  const [mcpError, setMcpError] = useState('')

  const relayViewportRef = useRef<HTMLDivElement | null>(null)

  const notify = (msg: string): void => {
    setToast(msg)
    setTimeout(() => setToast((cur) => (cur === msg ? '' : cur)), 3200)
  }

  useEffect(() => {
    void Promise.all([
      window.kyson.getConfig(),
      window.kyson.getSnapshot(),
      window.kyson.relayGetStatus(),
      window.kyson.listWorkspace('.'),
      window.kyson.getMcpStatuses()
    ]).then(([cfg, snap, rStatus, tree, mcps]) => {
      setConfig(cfg)
      setUrlInput(cfg.relayUrl)
      setSnapshot(snap)
      setRelayStatus(rStatus)
      setFiles(tree)
      setMcpStatuses(mcps)
      const mcpObj: Record<string, unknown> = {}
      for (const s of cfg.mcpServers) {
        mcpObj[s.id] = {
          command: s.command,
          args: s.args,
          env: s.env,
          enabled: s.enabled,
          trusted: s.trusted,
          autoApproveRead: s.autoApproveRead
        }
      }
      setMcpJsonText(JSON.stringify({ mcpServers: mcpObj }, null, 2))
    })

    const unsubSnap = window.kyson.onSnapshot((snap) => setSnapshot(snap))
    const unsubRelay = window.kyson.onRelayStatus((st) => setRelayStatus(st))
    return () => {
      unsubSnap()
      unsubRelay()
    }
  }, [])

  // Keep WebContentsView bounds aligned with left viewport in split-web mode
  useEffect(() => {
    const syncBounds = (): void => {
      if (!config || config.uiMode !== 'split-web' || manualOpen || handover) {
        window.kyson.relaySetBounds({ x: 0, y: 0, width: 0, height: 0, visible: false })
        return
      }
      const el = relayViewportRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      window.kyson.relaySetBounds({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        visible: rect.width > 40 && rect.height > 40
      })
    }

    syncBounds()
    const el = relayViewportRef.current
    const ro = el ? new ResizeObserver(syncBounds) : null
    if (el && ro) ro.observe(el)
    window.addEventListener('resize', syncBounds)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', syncBounds)
    }
  }, [config?.uiMode, manualOpen, handover])

  const patchConfig = async (patch: Partial<AppConfig>): Promise<void> => {
    const updated = await window.kyson.updateConfig(patch)
    setConfig(updated)
  }

  const refreshFiles = async (): Promise<void> => {
    const tree = await window.kyson.listWorkspace('.')
    setFiles(tree)
  }

  const handlePickWorkspace = async (): Promise<void> => {
    const chosen = await window.kyson.pickWorkspace()
    if (chosen) {
      const cfg = await window.kyson.getConfig()
      setConfig(cfg)
      await refreshFiles()
      notify(`Workspace 已切换为 ${chosen}`)
    }
  }

  const handleStartTask = async (): Promise<void> => {
    if (!goalInput.trim()) return
    const text = goalInput
    setGoalInput('')
    await window.kyson.startTask(text)
    await refreshFiles()
  }

  const handleCopyBootstrap = async (): Promise<void> => {
    const prompt = await window.kyson.getBootstrapPrompt()
    await navigator.clipboard.writeText(prompt)
    notify('已复制首轮工具协议（XML + SEARCH/REPLACE）到剪贴板')
  }

  const handleCopyFeedback = async (): Promise<void> => {
    const fb = snapshot?.lastFeedbackPrompt
    if (!fb) {
      notify('当前还没有可复制的工具执行反馈')
      return
    }
    await navigator.clipboard.writeText(fb)
    notify('已复制工具执行结果，可直接粘贴发给网页端模型')
  }

  const handleSubmitManual = async (): Promise<void> => {
    if (!manualText.trim()) return
    const txt = manualText
    setManualText('')
    setManualOpen(false)
    await window.kyson.submitManualReply(txt)
    await refreshFiles()
  }

  const handleRollback = async (): Promise<void> => {
    const report = await window.kyson.rollbackRun()
    await refreshFiles()
    notify(
      `回滚完成：恢复 ${report.restored.length} 项，移除新建 ${report.removedNewFiles.length} 项，跳过用户后续编辑 ${report.skippedDueToUserEdit.length} 项`
    )
  }

  const handleGenerateHandover = async (): Promise<void> => {
    const cp = await window.kyson.generateHandover()
    setHandover(cp)
  }

  const handleSyncMcpJson = async (): Promise<void> => {
    setMcpError('')
    try {
      const parsed = JSON.parse(mcpJsonText) as {
        mcpServers?: Record<
          string,
          {
            command: string
            args?: string[]
            env?: Record<string, string>
            enabled?: boolean
            trusted?: boolean
            autoApproveRead?: boolean
          }
        >
      }
      const serversObj = parsed.mcpServers || {}
      const list: McpServerConfig[] = Object.entries(serversObj).map(([id, v]) => ({
        id,
        command: v.command,
        args: Array.isArray(v.args) ? v.args : [],
        env: v.env,
        enabled: v.enabled ?? true,
        trusted: v.trusted ?? false,
        autoApproveRead: v.autoApproveRead ?? false
      }))
      const statuses = await window.kyson.syncMcpServers(list)
      setMcpStatuses(statuses)
      const freshCfg = await window.kyson.getConfig()
      setConfig(freshCfg)
      notify('已保存并同步 MCP 服务配置')
    } catch (err) {
      setMcpError(err instanceof Error ? err.message : String(err))
    }
  }

  const toggleMcpTrust = async (serverId: string): Promise<void> => {
    if (!config) return
    const next = config.mcpServers.map((s) =>
      s.id === serverId ? { ...s, trusted: !s.trusted } : s
    )
    const statuses = await window.kyson.syncMcpServers(next)
    setMcpStatuses(statuses)
    const freshCfg = await window.kyson.getConfig()
    setConfig(freshCfg)
  }

  if (!config || !snapshot) {
    return (
      <div style={{ padding: 24, color: 'var(--muted)' }}>正在初始化 Kyson Agent 工作台...</div>
    )
  }

  const statusBadgeClass =
    snapshot.status === 'COMPLETED'
      ? 'badge badge-ok'
      : snapshot.status === 'WAIT_APPROVAL' || snapshot.status === 'PAUSED'
        ? 'badge badge-warn'
        : snapshot.status === 'FAILED'
          ? 'badge badge-err'
          : 'badge'

  const renderTree = (entries: WorkspaceEntry[], depth = 0): React.ReactNode =>
    entries.map((entry) => (
      <div key={entry.relPath}>
        <div
          className="tree-row"
          style={{ paddingLeft: 8 + depth * 14 }}
          onClick={async () => {
            if (!entry.isDir) {
              try {
                const file = await window.kyson.readWorkspaceFile(entry.relPath)
                setSelectedFile(file)
              } catch (err) {
                notify(err instanceof Error ? err.message : String(err))
              }
            }
          }}
        >
          <span style={{ color: entry.isDir ? 'var(--cyan)' : 'var(--muted)' }}>
            {entry.isDir ? '▸' : '•'}
          </span>
          <span>{entry.name}</span>
        </div>
        {entry.children ? renderTree(entry.children, depth + 1) : null}
      </div>
    ))

  return (
    <div className="app-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">◆</span>
          <span>KYSON AGENT</span>
          <span className="brand-sub">Local MCP &amp; Web-Relay Workbench</span>
        </div>

        <div className="toolbar-group">
          <button
            className={`btn ${config.uiMode === 'split-web' ? 'btn-active' : ''}`}
            onClick={() => void patchConfig({ uiMode: 'split-web' as UIMode })}
          >
            模式 A · 网页分栏
          </button>
          <button
            className={`btn ${config.uiMode === 'native-chat' ? 'btn-active' : ''}`}
            onClick={() => void patchConfig({ uiMode: 'native-chat' as UIMode })}
          >
            模式 B · 沉浸对话
          </button>

          <select
            className="select"
            value={config.provider}
            onChange={(e) => void patchConfig({ provider: e.target.value as ProviderKind })}
          >
            <option value="web-relay">引擎：网页中转站</option>
            <option value="openai-api">引擎：OpenAI 兼容 API</option>
            <option value="mock">引擎：Mock 闭环演练</option>
          </select>

          <button className="btn" onClick={() => void handlePickWorkspace()} title={config.workspaceRoot}>
            <FolderOpen size={14} />
            {config.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || 'Workspace'}
          </button>
        </div>

        <div className="toolbar-group">
          <span className={statusBadgeClass}>
            {snapshot.status} · Turn {snapshot.turn}
          </span>
          <button className="btn" onClick={() => void handleGenerateHandover()}>
            <History size={14} />
            接力检查点
          </button>
          {(snapshot.status === 'MODEL_STREAM' || snapshot.status === 'EXECUTE') && (
            <button className="btn btn-danger" onClick={() => void window.kyson.cancelRun()}>
              <Square size={13} />
              停止
            </button>
          )}
        </div>
      </header>

      {toast && (
        <div
          style={{
            position: 'fixed',
            top: 60,
            right: 16,
            zIndex: 9999,
            background: '#132a23',
            border: '1px solid var(--accent)',
            color: '#a7f3d0',
            padding: '8px 14px',
            borderRadius: 8,
            boxShadow: '0 8px 24px rgba(0,0,0,0.45)'
          }}
        >
          {toast}
        </div>
      )}

      {/* Handover Modal */}
      {handover && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(0,0,0,0.68)',
            zIndex: 999,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24
          }}
        >
          <div className="card" style={{ width: 680, maxWidth: '92vw', maxHeight: '85vh', overflow: 'auto' }}>
            <div className="card-title">
              <span>新会话接力检查点 (Handover Checkpoint)</span>
              <button className="btn" onClick={() => setHandover(null)}>
                <X size={14} />
              </button>
            </div>
            <p style={{ color: 'var(--muted)', marginTop: 0 }}>
              当网页端会话上下文快满时，复制下方接力提示词到新开网页会话，模型会在 1 轮内接管现状继续推进。
            </p>
            <textarea
              className="textarea"
              readOnly
              rows={12}
              style={{ width: '100%', fontFamily: 'var(--mono)' }}
              value={handover.handoverPrompt}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
              <button
                className="btn btn-accent"
                onClick={async () => {
                  await navigator.clipboard.writeText(handover.handoverPrompt)
                  notify('接力提示词已复制')
                  setHandover(null)
                }}
              >
                <Copy size={14} /> 复制接力提示词
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Split Area */}
      <div className="main-split">
        {/* LEFT PANE */}
        <section className="left-pane">
          {config.uiMode === 'split-web' ? (
            <>
              <div className="relay-bar">
                <input
                  className="input"
                  style={{ flex: 1 }}
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void window.kyson.relayNavigate(urlInput)
                  }}
                  placeholder="输入获准的中转站 URL，例如 https://new.bpjgpt.top/"
                />
                <button className="btn" onClick={() => void window.kyson.relayNavigate(urlInput)}>
                  前往
                </button>
                <button className="btn" onClick={() => void window.kyson.relayReload()}>
                  <RefreshCw size={13} />
                </button>
              </div>

              <div className="relay-actions">
                <div className="toolbar-group">
                  <button className="btn" onClick={() => void handleCopyBootstrap()}>
                    <Copy size={13} /> 复制首轮协议
                  </button>
                  <button
                    className="btn"
                    onClick={() => void handleCopyFeedback()}
                    disabled={!snapshot.lastFeedbackPrompt}
                  >
                    <Copy size={13} /> 复制工具反馈
                  </button>
                  <button
                    className={`btn ${manualOpen ? 'btn-active' : ''}`}
                    onClick={() => setManualOpen((v) => !v)}
                  >
                    手动粘入模型回复
                  </button>
                </div>

                <div className="toolbar-group">
                  <label style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--muted)' }}>
                    <input
                      type="checkbox"
                      checked={config.relayAutoBridge}
                      onChange={(e) => void patchConfig({ relayAutoBridge: e.target.checked })}
                    />
                    CDP 自动监听回传
                  </label>
                  <span className={`badge ${relayStatus?.debuggerAttached ? 'badge-ok' : ''}`}>
                    {relayStatus?.streamState === 'streaming'
                      ? '捕获流中...'
                      : relayStatus?.debuggerAttached
                        ? 'CDP 就绪'
                        : '未附加'}
                  </span>
                </div>
              </div>

              {manualOpen && (
                <div className="manual-drawer">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>手动粘贴网页模型回复（包含 &lt;kyson_tool_call&gt; 或 &lt;kyson_done&gt;）</strong>
                    <button className="btn" onClick={() => setManualOpen(false)}>
                      关闭
                    </button>
                  </div>
                  <textarea
                    className="textarea"
                    rows={8}
                    value={manualText}
                    onChange={(e) => setManualText(e.target.value)}
                    placeholder="如果中转站改版或你希望手动审查后再解析，把网页模型回复粘贴到这里..."
                    style={{ fontFamily: 'var(--mono)' }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <button className="btn btn-accent" onClick={() => void handleSubmitManual()}>
                      解析并执行工具
                    </button>
                  </div>
                </div>
              )}

              <div ref={relayViewportRef} className="relay-viewport">
                <span>{relayStatus?.loading ? '正在加载网页中转站...' : 'WebContentsView 网页区域'}</span>
              </div>

              <div className="chat-composer" style={{ padding: 8 }}>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    value={goalInput}
                    onChange={(e) => setGoalInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleStartTask()
                    }}
                    placeholder="输入任务目标并启动 Agent（将按当前引擎自动派发或生成首轮协议）..."
                  />
                  <button className="btn btn-accent" onClick={() => void handleStartTask()}>
                    <Play size={13} /> 启动任务
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="chat-stream">
                {snapshot.messages.length === 0 && (
                  <div className="card" style={{ color: 'var(--muted)' }}>
                    <strong>沉浸对话模式（模式 B）</strong>
                    <p style={{ marginBottom: 0 }}>
                      共用同一套本地 Agent Runtime。你可以切换顶部引擎为「Mock 闭环演练」立即测试「读文件 → 局部 Diff 审批 → 跑测试」完整链路，或配置「OpenAI 兼容 API」直接使用。
                    </p>
                  </div>
                )}

                {snapshot.messages.map((m) => (
                  <div key={m.id} className={`chat-bubble ${m.role}`}>
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
                      {m.role === 'user' ? '你' : m.role === 'assistant' ? 'Kyson Agent' : '工具执行结果'}
                    </div>
                    <div>{m.content}</div>
                    {m.toolCalls && m.toolCalls.length > 0 && (
                      <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {m.toolCalls.map((c) => (
                          <span key={c.id} className="badge badge-warn">
                            ⚙ {c.name} ({c.id})
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}

                {snapshot.streamingText && (
                  <div className="chat-bubble assistant">
                    <div style={{ fontSize: 11, color: 'var(--accent)', marginBottom: 4 }}>
                      正在生成...
                    </div>
                    <div>{snapshot.streamingText}</div>
                  </div>
                )}
              </div>

              <div className="chat-composer">
                <textarea
                  className="textarea"
                  rows={3}
                  value={goalInput}
                  onChange={(e) => setGoalInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void handleStartTask()
                    }
                  }}
                  placeholder="描述你的工程任务（Enter 发送，Shift+Enter 换行）..."
                />
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: 'var(--muted)', fontSize: 11.5 }}>
                    当前引擎：{config.provider} · 最大轮次 {config.maxTurns}
                  </span>
                  <button className="btn btn-accent" onClick={() => void handleStartTask()}>
                    <Send size={13} /> 发送任务
                  </button>
                </div>
              </div>
            </>
          )}
        </section>

        {/* RIGHT PANE */}
        <section className="right-pane">
          <div className="tabbar">
            <button
              className={`tab-btn ${rightTab === 'run' ? 'active' : ''}`}
              onClick={() => setRightTab('run')}
            >
              <ShieldAlert size={14} /> 执行与审批
              {snapshot.pendingApprovals.length > 0 && (
                <span className="badge badge-warn">{snapshot.pendingApprovals.length}</span>
              )}
            </button>
            <button
              className={`tab-btn ${rightTab === 'files' ? 'active' : ''}`}
              onClick={() => {
                setRightTab('files')
                void refreshFiles()
              }}
            >
              <FileCode2 size={14} /> 文件树
            </button>
            <button
              className={`tab-btn ${rightTab === 'terminal' ? 'active' : ''}`}
              onClick={() => setRightTab('terminal')}
            >
              <TerminalIcon size={14} /> 终端
            </button>
            <button
              className={`tab-btn ${rightTab === 'mcp' ? 'active' : ''}`}
              onClick={() => setRightTab('mcp')}
            >
              <Plug size={14} /> MCP 服务 ({mcpStatuses.filter((m) => m.connected).length})
            </button>
            <button
              className={`tab-btn ${rightTab === 'settings' ? 'active' : ''}`}
              onClick={() => setRightTab('settings')}
            >
              <SettingsIcon size={14} /> 设置
            </button>
          </div>

          <div className="tab-body">
            {rightTab === 'run' && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <div className="toolbar-group">
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={config.autoApproveRead}
                        onChange={(e) => void patchConfig({ autoApproveRead: e.target.checked })}
                      />
                      只读工具自动放行
                    </label>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={config.autoApproveEdits}
                        onChange={(e) => void patchConfig({ autoApproveEdits: e.target.checked })}
                      />
                      写文件自动落盘（仍保留快照）
                    </label>
                  </div>

                  <button
                    className="btn"
                    disabled={!snapshot.canRollback}
                    onClick={() => void handleRollback()}
                  >
                    <RotateCcw size={13} /> 一键回滚本轮修改
                  </button>
                </div>

                {snapshot.errorMessage && (
                  <div className="card" style={{ borderColor: 'var(--danger)', color: '#fca5a5' }}>
                    {snapshot.errorMessage}
                  </div>
                )}

                {snapshot.pendingApprovals.map((apr) => (
                  <div key={apr.id} className="card" style={{ borderColor: 'var(--warn)' }}>
                    <div className="card-title">
                      <span>待审批 · {apr.summary}</span>
                      <span className="badge badge-warn">{apr.risk}</span>
                    </div>
                    {apr.filePath && (
                      <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 6 }}>
                        目标：{apr.filePath} · 基线哈希：{(apr.baselineSha256 || '新文件').slice(0, 12)}
                      </div>
                    )}
                    {apr.unifiedDiff && <DiffViewer diff={apr.unifiedDiff} />}
                    {apr.command && (
                      <div className="code-view" style={{ marginBottom: 8 }}>
                        CWD: {apr.cwd || '.'}
                        {'\n'}
                        $ {apr.command}
                      </div>
                    )}
                    {apr.mcpArgs && (
                      <div className="code-view" style={{ marginBottom: 8 }}>
                        {JSON.stringify(apr.mcpArgs, null, 2)}
                      </div>
                    )}
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 10 }}>
                      <button
                        className="btn btn-danger"
                        onClick={() => void window.kyson.rejectProposal(apr.id)}
                      >
                        <X size={13} /> 拒绝
                      </button>
                      <button
                        className="btn btn-accent"
                        onClick={async () => {
                          await window.kyson.approveProposal(apr.id)
                          await refreshFiles()
                        }}
                      >
                        <Check size={13} /> 批准并执行
                      </button>
                    </div>
                  </div>
                ))}

                <div className="card">
                  <div className="card-title">
                    <span>执行时间线</span>
                    <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                      {snapshot.timeline.length} 条记录
                    </span>
                  </div>
                  {snapshot.timeline.length === 0 ? (
                    <div style={{ color: 'var(--muted)' }}>尚无执行记录。</div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {snapshot.timeline.map((t) => (
                        <div key={t.id} className={`timeline-item ${t.kind}`}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 600 }}>
                            <span>{t.title}</span>
                            <span style={{ fontSize: 11, color: 'var(--muted)', fontWeight: 400 }}>
                              {new Date(t.timestamp).toLocaleTimeString()}
                            </span>
                          </div>
                          <div style={{ color: 'var(--muted)', whiteSpace: 'pre-wrap', marginTop: 2 }}>
                            {t.detail}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}

            {rightTab === 'files' && (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ color: 'var(--muted)', fontSize: 12 }}>{config.workspaceRoot}</span>
                  <button className="btn" onClick={() => void refreshFiles()}>
                    <RefreshCw size={13} /> 刷新目录
                  </button>
                </div>
                <div className="card" style={{ maxHeight: 260, overflowY: 'auto' }}>
                  {renderTree(files)}
                </div>
                {selectedFile && (
                  <div className="card">
                    <div className="card-title">
                      <span>{selectedFile.relPath}</span>
                      <span style={{ fontSize: 11, color: 'var(--muted)' }}>
                        {selectedFile.totalLines} 行 · {selectedFile.sha256.slice(0, 10)}
                      </span>
                    </div>
                    <div className="code-view">{selectedFile.content}</div>
                  </div>
                )}
              </>
            )}

            {rightTab === 'terminal' && <TerminalPane active={rightTab === 'terminal'} />}

            {rightTab === 'mcp' && (
              <>
                <div className="card">
                  <div className="card-title">
                    <span>MCP Servers 状态（stdio）</span>
                  </div>
                  {mcpStatuses.length === 0 ? (
                    <div style={{ color: 'var(--muted)' }}>暂未配置第三方 MCP Server。</div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {mcpStatuses.map((st) => {
                        const cfgItem = config.mcpServers.find((c) => c.id === st.id)
                        return (
                          <div
                            key={st.id}
                            style={{
                              border: '1px solid var(--border)',
                              borderRadius: 7,
                              padding: 8,
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center'
                            }}
                          >
                            <div>
                              <strong>{st.id}</strong>{' '}
                              <span className={`badge ${st.connected ? 'badge-ok' : 'badge-err'}`}>
                                {st.connected ? `已连接 (${st.toolCount} 工具)` : '未连接'}
                              </span>
                              <div style={{ color: 'var(--muted)', fontSize: 11, marginTop: 3 }}>
                                {cfgItem?.command} {(cfgItem?.args || []).join(' ')}
                              </div>
                              {st.error && (
                                <div style={{ color: 'var(--danger)', fontSize: 11 }}>{st.error}</div>
                              )}
                            </div>
                            <button className="btn" onClick={() => void toggleMcpTrust(st.id)}>
                              {cfgItem?.trusted ? '已信任 (点击撤销)' : '点击信任并启动'}
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="card">
                  <div className="card-title">
                    <span>mcpServers JSON 配置（兼容 Claude Desktop 格式）</span>
                    <button className="btn btn-accent" onClick={() => void handleSyncMcpJson()}>
                      应用并重连
                    </button>
                  </div>
                  {mcpError && (
                    <div style={{ color: 'var(--danger)', marginBottom: 6 }}>{mcpError}</div>
                  )}
                  <textarea
                    className="textarea"
                    rows={12}
                    style={{ width: '100%', fontFamily: 'var(--mono)' }}
                    value={mcpJsonText}
                    onChange={(e) => setMcpJsonText(e.target.value)}
                  />
                </div>
              </>
            )}

            {rightTab === 'settings' && (
              <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="card-title">
                  <span>Kyson Agent 核心配置</span>
                </div>
                <label>
                  OpenAI 兼容 API Base URL
                  <input
                    className="input"
                    style={{ width: '100%', marginTop: 4 }}
                    value={config.apiBaseUrl}
                    onChange={(e) => void patchConfig({ apiBaseUrl: e.target.value })}
                  />
                </label>
                <label>
                  API Key
                  <input
                    className="input"
                    type="password"
                    style={{ width: '100%', marginTop: 4 }}
                    value={config.apiKey}
                    onChange={(e) => void patchConfig({ apiKey: e.target.value })}
                  />
                </label>
                <label>
                  模型名称
                  <input
                    className="input"
                    style={{ width: '100%', marginTop: 4 }}
                    value={config.apiModel}
                    onChange={(e) => void patchConfig({ apiModel: e.target.value })}
                  />
                </label>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                  <label>
                    单任务最大轮次
                    <input
                      className="input"
                      type="number"
                      style={{ width: '100%', marginTop: 4 }}
                      value={config.maxTurns}
                      onChange={(e) =>
                        void patchConfig({ maxTurns: Math.max(1, Number(e.target.value) || 30) })
                      }
                    />
                  </label>
                  <label>
                    命令超时（秒）
                    <input
                      className="input"
                      type="number"
                      style={{ width: '100%', marginTop: 4 }}
                      value={config.commandTimeoutSec}
                      onChange={(e) =>
                        void patchConfig({
                          commandTimeoutSec: Math.max(5, Number(e.target.value) || 120)
                        })
                      }
                    />
                  </label>
                </div>
                <label>
                  安全命令自动放行前缀（逗号分隔）
                  <input
                    className="input"
                    style={{ width: '100%', marginTop: 4 }}
                    value={config.safeCommandPrefixes.join(', ')}
                    onChange={(e) =>
                      void patchConfig({
                        safeCommandPrefixes: e.target.value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean)
                      })
                    }
                  />
                </label>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
