import React, { useEffect, useRef, useState } from 'react'
import {
  BarChart3,
  Check,
  Copy,
  FileCode2,
  FolderOpen,
  History,
  Paperclip,
  Play,
  Plug,
  RefreshCw,
  RotateCcw,
  Send,
  Settings as SettingsIcon,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal as TerminalIcon,
  Upload,
  X
} from 'lucide-react'
import type {
  AppConfig,
  ChatAttachment,
  McpServerConfig,
  McpServerStatus,
  ProviderKind,
  RuntimeSnapshot,
  SkillInfo,
  TaskCheckpoint,
  ThemePalette,
  UIMode,
  WebRelayStatus,
  WorkspaceEntry
} from '../../shared/types'
import { AnalyticsPane } from './components/AnalyticsPane'
import { ContextVial } from './components/ContextVial'
import { DiffViewer } from './components/DiffViewer'
import { KysonLogo } from './components/KysonLogo'
import { TerminalPane } from './components/TerminalPane'

const PALETTE_OPTIONS: Array<{
  id: ThemePalette
  name: string
  desc: string
  bg: string
  accent: string
  isLight: boolean
}> = [
  { id: 'obsidian-dark', name: '深空黑曜', desc: 'Obsidian Neutral · 旗舰深色', bg: '#0e0e11', accent: '#5b89d6', isLight: false },
  { id: 'basalt-dark', name: '暖炭玄岩', desc: 'Basalt Editorial · 暖调深色', bg: '#141413', accent: '#d97757', isLight: false },
  { id: 'crystal-light', name: '白昼冷晶', desc: 'Daylight Crystal · 冷晶浅色', bg: '#f4f7fb', accent: '#2563eb', isLight: true },
  { id: 'folio-light', name: '暖白画册', desc: 'Warm Folio · 纸质暖白', bg: '#f7f4ee', accent: '#c86443', isLight: true }
]

type RightTab = 'run' | 'files' | 'terminal' | 'mcp' | 'skills' | 'analytics' | 'settings'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`
}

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
  const [analyticsExpanded, setAnalyticsExpanded] = useState(false)
  const [analyticsTick, setAnalyticsTick] = useState(0)

  const [pendingAttachments, setPendingAttachments] = useState<ChatAttachment[]>([])
  const [dragActive, setDragActive] = useState(false)
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [previewSkill, setPreviewSkill] = useState<{ name: string; content: string } | null>(null)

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
      window.kyson.getMcpStatuses(),
      window.kyson.listSkills()
    ]).then(([cfg, snap, rStatus, tree, mcps, sks]) => {
      setConfig(cfg)
      setUrlInput(cfg.relayUrl)
      setSnapshot(snap)
      setRelayStatus(rStatus)
      setFiles(tree)
      setMcpStatuses(mcps)
      setSkills(sks)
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

    const unsubSnap = window.kyson.onSnapshot((snap) => {
      setSnapshot(snap)
      if (snap.status === 'COMPLETED' || snap.status === 'WAIT_APPROVAL' || snap.status === 'PAUSED') {
        setAnalyticsTick((t) => t + 1)
      }
    })
    const unsubRelay = window.kyson.onRelayStatus((st) => setRelayStatus(st))
    return () => {
      unsubSnap()
      unsubRelay()
    }
  }, [])

  // Keep WebContentsView bounds aligned with left viewport in split-web mode
  useEffect(() => {
    const isFullWidthAnalytics = rightTab === 'analytics' && analyticsExpanded
    const syncBounds = (): void => {
      if (!config || config.uiMode !== 'split-web' || manualOpen || handover || isFullWidthAnalytics) {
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
  }, [config?.uiMode, manualOpen, handover, rightTab, analyticsExpanded])

  const patchConfig = async (patch: Partial<AppConfig>): Promise<void> => {
    const updated = await window.kyson.updateConfig(patch)
    setConfig(updated)
  }

  const activePalette: ThemePalette = config?.themePalette || 'obsidian-dark'
  const activePaletteInfo = PALETTE_OPTIONS.find((p) => p.id === activePalette) || PALETTE_OPTIONS[0]

  useEffect(() => {
    document.documentElement.setAttribute('data-palette', activePalette)
  }, [activePalette])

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
      setSkills(await window.kyson.listSkills())
      notify(`Workspace 已切换为 ${chosen}`)
    }
  }

  const mergeAttachments = (incoming: ChatAttachment[]): void => {
    if (incoming.length === 0) return
    setPendingAttachments((prev) => {
      const seen = new Set(prev.map((p) => p.absPath.toLowerCase()))
      const next = [...prev]
      for (const item of incoming) {
        if (!seen.has(item.absPath.toLowerCase())) {
          seen.add(item.absPath.toLowerCase())
          next.push(item)
        }
      }
      return next
    })
  }

  const handlePickAttachments = async (): Promise<void> => {
    const picked = await window.kyson.pickAttachments()
    if (picked.length > 0) {
      mergeAttachments(picked)
      notify(`已添加 ${picked.length} 个附件`)
    }
  }

  const handleDropFiles = async (e: React.DragEvent): Promise<void> => {
    e.preventDefault()
    e.stopPropagation()
    setDragActive(false)
    const filesArr = Array.from(e.dataTransfer.files || [])
    if (filesArr.length === 0) return
    const paths: string[] = []
    for (const f of filesArr) {
      try {
        const p = window.kyson.getPathForFile(f)
        if (p) paths.push(p)
      } catch {
        // ignore non-disk drag item
      }
    }
    if (paths.length === 0) return
    const inspected = await window.kyson.inspectAttachments(paths)
    if (inspected.length > 0) {
      mergeAttachments(inspected)
      notify(`已拖入 ${inspected.length} 个附件`)
    }
  }

  const handleUploadAttachmentsToRelay = async (): Promise<void> => {
    if (pendingAttachments.length === 0) return
    const res = await window.kyson.relayUploadFiles(pendingAttachments.map((a) => a.absPath))
    if (res.attached) {
      notify(`已将 ${res.count} 个附件直接上传至左侧网页输入框`)
    } else {
      notify(res.reason || '未能自动上传附件至网页')
    }
  }

  const handleStartTask = async (): Promise<void> => {
    if (!goalInput.trim() && pendingAttachments.length === 0) return
    const text = goalInput
    const atts = pendingAttachments
    setGoalInput('')
    setPendingAttachments([])
    await window.kyson.startTask(text, undefined, atts)
    await refreshFiles()
  }

  const renderAttachmentStrip = (): React.ReactNode => {
    if (pendingAttachments.length === 0) return null
    return (
      <div className="attachment-strip">
        {pendingAttachments.map((att) => (
          <div key={att.id} className={`att-chip att-${att.kind}`} title={att.absPath}>
            {att.kind === 'image' && att.previewDataUrl ? (
              <img src={att.previewDataUrl} alt={att.name} className="att-thumb" />
            ) : (
              <span className="att-tag">{att.kind === 'skill' ? 'SKILL' : att.kind.toUpperCase()}</span>
            )}
            <span className="att-name">{att.name}</span>
            <span className="att-size">{formatBytes(att.size)}</span>
            <button
              type="button"
              className="att-remove"
              onClick={() =>
                setPendingAttachments((prev) => prev.filter((item) => item.id !== att.id))
              }
            >
              <X size={11} />
            </button>
          </div>
        ))}
      </div>
    )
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
          <span style={{ color: entry.isDir ? 'var(--primary)' : 'var(--muted)' }}>
            {entry.isDir ? '▸' : '•'}
          </span>
          <span>{entry.name}</span>
        </div>
        {entry.children ? renderTree(entry.children, depth + 1) : null}
      </div>
    ))

  return (
    <div className="app-shell" data-palette={activePalette}>
      {/* Frameless Optical Top Bar */}
      <header className="topbar">
        <div className="brand">
          <KysonLogo size={22} />
          <span>KYSON AGENT</span>
          <span className="brand-pill">PRISM</span>
          <button
            className="btn"
            style={{ padding: '4px 9px', fontSize: 11.5, marginLeft: 4 }}
            onClick={() => void handlePickWorkspace()}
            title={config.workspaceRoot}
          >
            <FolderOpen size={13} />
            {config.workspaceRoot.split(/[\\/]/).filter(Boolean).pop() || 'Workspace'}
          </button>
        </div>

        <div className="toolbar-group">
          <div className="seg-control">
            <button
              className={`seg-btn ${config.uiMode === 'split-web' ? 'active' : ''}`}
              onClick={() => void patchConfig({ uiMode: 'split-web' as UIMode })}
            >
              网页分栏 A
            </button>
            <button
              className={`seg-btn ${config.uiMode === 'native-chat' ? 'active' : ''}`}
              onClick={() => void patchConfig({ uiMode: 'native-chat' as UIMode })}
            >
              沉浸对话 B
            </button>
          </div>

          <select
            className="select"
            value={config.provider}
            onChange={(e) => void patchConfig({ provider: e.target.value as ProviderKind })}
          >
            <option value="web-relay">引擎：网页中转站</option>
            <option value="openai-api">引擎：OpenAI 兼容 API</option>
            <option value="mock">引擎：Mock 闭环演练</option>
          </select>
        </div>

        <div className="toolbar-group">
          <div className="palette-pill no-drag" title="切换四象限光学配色">
            {PALETTE_OPTIONS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`swatch-dot ${activePalette === p.id ? 'active' : ''}`}
                style={{
                  background: `linear-gradient(135deg, ${p.bg} 48%, ${p.accent} 52%)`
                }}
                title={`${p.name} (${p.desc})`}
                onClick={() => void patchConfig({ themePalette: p.id })}
              />
            ))}
          </div>

          <ContextVial
            compact
            contextWindow={snapshot.contextWindow}
            onClick={() => setRightTab('analytics')}
          />

          <span className={statusBadgeClass}>
            {snapshot.status} · T{snapshot.turn}
          </span>
          <button className="btn" onClick={() => void handleGenerateHandover()}>
            <History size={13} />
            接力
          </button>
          {(snapshot.status === 'MODEL_STREAM' || snapshot.status === 'EXECUTE') && (
            <button className="btn btn-danger" onClick={() => void window.kyson.cancelRun()}>
              <Square size={12} />
              停止
            </button>
          )}
        </div>
      </header>

      {toast && (
        <div
          style={{
            position: 'fixed',
            top: 58,
            right: 16,
            zIndex: 9999,
            background: 'var(--popover-bg)',
            backdropFilter: 'blur(14px)',
            border: '1px solid var(--primary-border)',
            color: 'var(--text)',
            padding: '9px 14px',
            borderRadius: 10,
            boxShadow: 'var(--elevation-2)'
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
      <div
        className="main-split"
        style={
          rightTab === 'analytics' && analyticsExpanded
            ? { gridTemplateColumns: '1fr' }
            : undefined
        }
      >
        {/* LEFT PANE */}
        {!(rightTab === 'analytics' && analyticsExpanded) && (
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

              <div
                className={`chat-composer ${dragActive ? 'drag-over' : ''}`}
                style={{ padding: 8 }}
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragActive(true)
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={(e) => void handleDropFiles(e)}
              >
                {renderAttachmentStrip()}
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn"
                    title="添加文件附件（支持图片 / PDF / SKILL.md / 代码）"
                    onClick={() => void handlePickAttachments()}
                  >
                    <Paperclip size={13} /> 附件
                  </button>
                  {pendingAttachments.length > 0 && (
                    <button
                      type="button"
                      className="btn"
                      title="直接通过 CDP 将当前附件上传到左侧网页中转站输入框"
                      onClick={() => void handleUploadAttachmentsToRelay()}
                    >
                      <Upload size={13} /> 传到网页
                    </button>
                  )}
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    value={goalInput}
                    onChange={(e) => setGoalInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void handleStartTask()
                    }}
                    placeholder="输入任务目标并启动 Agent（支持拖拽文件到此处作为附件）..."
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
                  <div className="studio-hero">
                    <div className="studio-aurora" />
                    <KysonLogo size={54} />
                    <h2 className="studio-title">Kyson Studio</h2>
                    <p className="studio-sub">
                      光学黑曜桌面工作台 · 本地 MCP 宿主、红绿 Diff 审查与网页中转协同共用同一套安全执行内核。
                    </p>
                    <div className="studio-quick-grid">
                      <button
                        type="button"
                        className="studio-quick-card"
                        onClick={async () => {
                          await patchConfig({ provider: 'mock' })
                          await window.kyson.startTask('运行 Mock 闭环演练：检查工作区并提出修复')
                        }}
                      >
                        <strong>◆ Mock 闭环演练</strong>
                        <span>离线跑通读文件、局部 Diff 审批、命令验证与统计入库</span>
                      </button>
                      <button
                        type="button"
                        className="studio-quick-card"
                        onClick={() => {
                          setRightTab('files')
                          void refreshFiles()
                        }}
                      >
                        <strong>◇ 浏览 Workspace</strong>
                        <span>查看当前受沙箱保护的项目文件树与内容哈希</span>
                      </button>
                      <button
                        type="button"
                        className="studio-quick-card"
                        onClick={() => {
                          setRightTab('analytics')
                          setAnalyticsExpanded(true)
                        }}
                      >
                        <strong>◈ 365 天统计中心</strong>
                        <span>查看活跃度热力图、Token 来源覆盖与上下文试管</span>
                      </button>
                    </div>
                  </div>
                )}

                {snapshot.messages.map((m) => (
                  <div key={m.id} className={`chat-bubble ${m.role}`}>
                    <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>
                      {m.role === 'user' ? '你' : m.role === 'assistant' ? 'Kyson Agent' : '工具执行结果'}
                    </div>
                    <div>{m.content}</div>
                    {m.attachments && m.attachments.length > 0 && (
                      <div className="attachment-strip" style={{ marginTop: 8 }}>
                        {m.attachments.map((att) => (
                          <div key={att.id} className={`att-chip att-${att.kind}`}>
                            {att.kind === 'image' && att.previewDataUrl ? (
                              <img src={att.previewDataUrl} alt={att.name} className="att-thumb" />
                            ) : (
                              <span className="att-tag">
                                {att.kind === 'skill' ? 'SKILL' : att.kind.toUpperCase()}
                              </span>
                            )}
                            <span className="att-name">{att.name}</span>
                            <span className="att-size">{formatBytes(att.size)}</span>
                          </div>
                        ))}
                      </div>
                    )}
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
                    <div style={{ fontSize: 11, color: 'var(--primary)', marginBottom: 4 }}>
                      正在生成...
                    </div>
                    <div>{snapshot.streamingText}</div>
                  </div>
                )}
              </div>

              <div className="chat-composer">
                <div
                  className={`composer-dock ${dragActive ? 'drag-over' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault()
                    setDragActive(true)
                  }}
                  onDragLeave={() => setDragActive(false)}
                  onDrop={(e) => void handleDropFiles(e)}
                >
                  {renderAttachmentStrip()}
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
                    placeholder="描述你的工程任务，或点击「添加附件」/直接拖拽图片、PDF、SKILL.md 到此处..."
                  />
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div className="toolbar-group">
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handlePickAttachments()}
                      >
                        <Paperclip size={13} /> 添加附件
                      </button>
                      <span style={{ color: 'var(--muted)', fontSize: 11.5 }}>
                        {config.provider} · T{config.maxTurns} · 已启用 {skills.filter((s) => s.enabled).length} Skill
                      </span>
                    </div>
                    <button className="btn btn-accent" onClick={() => void handleStartTask()}>
                      <Send size={13} /> 发送任务
                    </button>
                  </div>
                </div>
              </div>
            </>
          )}
        </section>
        )}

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
              <Plug size={14} /> MCP ({mcpStatuses.filter((m) => m.connected).length})
            </button>
            <button
              className={`tab-btn ${rightTab === 'skills' ? 'active' : ''}`}
              onClick={async () => {
                setRightTab('skills')
                setSkills(await window.kyson.listSkills())
              }}
            >
              <Sparkles size={14} /> Skills ({skills.filter((s) => s.enabled).length})
            </button>
            <button
              className={`tab-btn ${rightTab === 'analytics' ? 'active' : ''}`}
              onClick={() => setRightTab('analytics')}
            >
              <BarChart3 size={14} /> 统计中心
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
                  <div className="card" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
                    {snapshot.errorMessage}
                  </div>
                )}

                {snapshot.pendingApprovals.map((apr) => (
                  <div key={apr.id} className="card approval-card">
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

            {rightTab === 'terminal' && (
              <TerminalPane active={rightTab === 'terminal'} isLight={activePaletteInfo.isLight} />
            )}

            {rightTab === 'skills' && (
              <>
                <div className="card">
                  <div className="card-title">
                    <span>本地 Skills 技能库（自动扫描 .agents/skills）</span>
                    <div className="toolbar-group">
                      <button
                        className="btn"
                        onClick={async () => setSkills(await window.kyson.listSkills())}
                      >
                        <RefreshCw size={13} /> 刷新
                      </button>
                      <button
                        className="btn btn-accent"
                        onClick={async () => {
                          const next = await window.kyson.importSkill()
                          setSkills(next)
                          notify('已刷新自定义 Skill 列表')
                        }}
                      >
                        <FolderOpen size={13} /> 导入 Skill
                      </button>
                    </div>
                  </div>
                  <p style={{ margin: '0 0 10px', color: 'var(--muted)', fontSize: 12 }}>
                    启用的 Skill 会自动以精简清单注入首轮协议，模型命中任务时可按需调用{' '}
                    <code>skill.read</code> 读取完整 <code>SKILL.md</code> 与配套模板；也可一键「附加到对话」直接发送。
                  </p>
                  {skills.length === 0 ? (
                    <div style={{ color: 'var(--muted)' }}>
                      未发现 SKILL.md，可将技能目录放入 <code>.agents/skills/</code> 或点击「导入 Skill」。
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
                      {skills.map((s) => (
                        <div key={s.id} className="skill-card">
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <strong>{s.name}</strong>
                              <span className={`badge ${s.enabled ? 'badge-ok' : ''}`}>
                                {s.enabled ? '已启用' : '已禁用'}
                              </span>
                              <span className="badge">{s.source}</span>
                            </div>
                            <div className="toolbar-group">
                              <button
                                className="btn"
                                onClick={async () => {
                                  const res = await window.kyson.readSkill(s.name, 'SKILL.md')
                                  setPreviewSkill({ name: s.name, content: res.content })
                                }}
                              >
                                预览
                              </button>
                              <button
                                className="btn"
                                onClick={async () => {
                                  const [att] = await window.kyson.inspectAttachments([s.skillFile])
                                  if (att) {
                                    mergeAttachments([att])
                                    notify(`已将 ${s.name}/SKILL.md 附加到输入框`)
                                  }
                                }}
                              >
                                <Paperclip size={12} /> 附加到对话
                              </button>
                              <button
                                className="btn"
                                onClick={async () => setSkills(await window.kyson.toggleSkill(s.id))}
                              >
                                {s.enabled ? '禁用' : '启用'}
                              </button>
                            </div>
                          </div>
                          <div style={{ color: 'var(--text-secondary)', fontSize: 12, marginTop: 6 }}>
                            {s.description || '无描述'}
                          </div>
                          <div style={{ color: 'var(--muted)', fontSize: 11, marginTop: 4, fontFamily: 'var(--mono)' }}>
                            {s.skillDir}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {previewSkill && (
                  <div className="card">
                    <div className="card-title">
                      <span>预览 · {previewSkill.name}/SKILL.md</span>
                      <button className="btn" onClick={() => setPreviewSkill(null)}>
                        <X size={13} /> 关闭
                      </button>
                    </div>
                    <div className="code-view">{previewSkill.content}</div>
                  </div>
                )}
              </>
            )}

            {rightTab === 'analytics' && (
              <AnalyticsPane
                contextWindow={snapshot.contextWindow}
                expanded={analyticsExpanded}
                onToggleExpand={() => setAnalyticsExpanded((v) => !v)}
                onOpenHandover={() => void handleGenerateHandover()}
                onNotify={notify}
                refreshSignal={analyticsTick}
              />
            )}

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
              <>
                <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="card-title">
                    <span>外观与光学主题（四象限配色）</span>
                    <span className="badge">{activePaletteInfo.name}</span>
                  </div>
                  <div className="palette-grid">
                    {PALETTE_OPTIONS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        className={`palette-card ${activePalette === p.id ? 'active' : ''}`}
                        onClick={() => void patchConfig({ themePalette: p.id })}
                      >
                        <span
                          style={{
                            width: 26,
                            height: 26,
                            borderRadius: 8,
                            border: '1px solid var(--border-strong)',
                            background: `linear-gradient(135deg, ${p.bg} 50%, ${p.accent} 50%)`,
                            flexShrink: 0
                          }}
                        />
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 12.5 }}>{p.name}</div>
                          <div style={{ color: 'var(--muted)', fontSize: 11 }}>{p.desc}</div>
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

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
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 4 }}>
                  <input
                    type="checkbox"
                    checked={config.analyticsEstimateFallback !== false}
                    onChange={(e) =>
                      void patchConfig({ analyticsEstimateFallback: e.target.checked })
                    }
                  />
                  服务商未返回用量时启用可见文本启发式估算（标记为 estimated，不含隐藏上下文）
                </label>
                <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 6 }}>
                  <button
                    className="btn btn-danger"
                    onClick={async () => {
                      await window.kyson.analyticsClear()
                      setAnalyticsTick((t) => t + 1)
                      notify('已清空本地真实统计记录')
                    }}
                  >
                    清空本地统计记录
                  </button>
                </div>
              </div>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  )
}
