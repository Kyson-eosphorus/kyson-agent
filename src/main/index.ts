import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { app, BrowserWindow, dialog, ipcMain, session, WebContentsView } from 'electron'
import type { AppConfig, ChatAttachment, McpServerConfig, ThemePalette } from '../shared/types'
import { getDemoRepository } from './analytics/demoData'
import { UsageRepository } from './analytics/repository'
import { localDay } from './analytics/usage'
import { McpHost } from './mcp/mcpHost'
import { MockProvider } from './providers/mockProvider'
import { OpenAIApiProvider } from './providers/openaiApiProvider'
import { WebRelayBridge, type CapturedReplyPayload } from './providers/webRelayBridge'
import { AgentRuntime } from './runtime/agentRuntime'
import { SkillManager } from './skills/skillManager'
import { SqliteStore } from './store/sqliteStore'
import { CommandRunner } from './terminal/commandRunner'
import { PtyManager } from './terminal/ptyManager'
import { WorkspaceManager } from './workspace/workspaceManager'

const isSmokeTest = process.argv.includes('--smoke-test')

function createDefaultWorkspace(): string {
  const candidate = 'd:\\AntigravityChat\\workspace'
  if (existsSync(candidate)) return candidate
  const fallback = join(app.getPath('userData'), 'default-workspace')
  mkdirSync(fallback, { recursive: true })
  return fallback
}

function defaultConfig(): AppConfig {
  return {
    workspaceRoot: createDefaultWorkspace(),
    uiMode: 'split-web',
    provider: 'web-relay',
    relayUrl: 'https://new.bpjgpt.top/',
    relayAutoBridge: true,
    relayApiPatterns: ['/backend-api/', '/v1/chat/completions', '/api/chat', '/conversation'],
    apiBaseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    apiModel: 'gpt-4o',
    autoApproveRead: true,
    autoApproveEdits: false,
    safeCommandPrefixes: ['git status', 'git diff', 'npm test', 'npx vitest', 'node --test'],
    maxTurns: 30,
    maxConsecutiveErrors: 3,
    commandTimeoutSec: 120,
    mcpServers: [],
    analyticsEstimateFallback: true,
    themePalette: 'obsidian-dark',
    customSkillDirs: [],
    disabledSkillIds: []
  }
}

function getTitleBarOverlayOptions(palette: ThemePalette): {
  color: string
  symbolColor: string
  height: number
} {
  if (palette === 'crystal-light') {
    return { color: '#e8eef6', symbolColor: '#1e293b', height: 48 }
  }
  if (palette === 'folio-light') {
    return { color: '#efeae1', symbolColor: '#2c2723', height: 48 }
  }
  if (palette === 'basalt-dark') {
    return { color: '#10100f', symbolColor: '#ded9ce', height: 48 }
  }
  return { color: '#09090b', symbolColor: '#d4d4dc', height: 48 }
}

function getBackgroundForPalette(palette: ThemePalette): string {
  if (palette === 'crystal-light') return '#f4f7fb'
  if (palette === 'folio-light') return '#f7f4ee'
  if (palette === 'basalt-dark') return '#141413'
  return '#0e0e11'
}

let mainWindow: BrowserWindow | null = null
let relayView: WebContentsView | null = null
let store: SqliteStore
let analyticsRepo: UsageRepository
let config: AppConfig
let workspace: WorkspaceManager
let mcpHost: McpHost
let commandRunner: CommandRunner
let ptyManager: PtyManager
let relayBridge: WebRelayBridge
let skillManager: SkillManager
let runtime: AgentRuntime

function assertTrustedSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void {
  if (!mainWindow || event.sender !== mainWindow.webContents) {
    throw new Error('未经授权的 IPC 调用来源')
  }
}

function initServices(): void {
  const userDataDir = app.getPath('userData')
  mkdirSync(userDataDir, { recursive: true })
  const dbPath = isSmokeTest
    ? join(app.getPath('temp'), `kyson-smoke-${Date.now()}.sqlite`)
    : join(userDataDir, 'kyson-agent.sqlite')
  const analyticsPath = isSmokeTest
    ? join(app.getPath('temp'), `kyson-analytics-smoke-${Date.now()}.sqlite`)
    : join(userDataDir, 'kyson-analytics.sqlite')

  store = new SqliteStore(dbPath)
  analyticsRepo = new UsageRepository(analyticsPath, 'Asia/Shanghai')
  const saved = store.getConfig<Partial<AppConfig>>('app_config')
  config = { ...defaultConfig(), ...(saved || {}) }
  if (!existsSync(config.workspaceRoot)) {
    config.workspaceRoot = createDefaultWorkspace()
  }

  workspace = new WorkspaceManager(config.workspaceRoot)
  mcpHost = new McpHost()
  mcpHost.setConfigs(config.mcpServers)
  commandRunner = new CommandRunner()
  ptyManager = new PtyManager(config.workspaceRoot)
  relayBridge = new WebRelayBridge()
  relayBridge.setApiPatterns(config.relayApiPatterns)
  skillManager = new SkillManager()

  runtime = new AgentRuntime({
    store,
    workspace,
    mcpHost,
    commandRunner,
    getConfig: () => config,
    analytics: analyticsRepo,
    skillManager,
    onSendWebMessage: (text, attachmentPaths) =>
      relayBridge.sendMessageToPage(text, attachmentPaths)
  })

  runtime.registerProvider(new MockProvider())
  runtime.registerProvider(
    new OpenAIApiProvider(() => ({
      baseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      model: config.apiModel
    }))
  )

  relayBridge.on('captured-reply', (payload: CapturedReplyPayload | string) => {
    if (config.provider === 'web-relay' && config.relayAutoBridge) {
      if (typeof payload === 'string') {
        void runtime.submitManualModelReply(payload)
      } else {
        void runtime.submitManualModelReply(payload.text, {
          rawUsage: payload.rawUsage,
          usageFormat: payload.usageFormat,
          model: payload.model
        })
      }
    }
  })

  runtime.on('snapshot', (snap) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('kyson:event:snapshot', snap)
    }
  })

  relayBridge.on('status', (st) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('kyson:event:relayStatus', st)
    }
  })

  ptyManager.on('data', (data: string) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('kyson:event:ptyData', data)
    }
  })
}

function registerIpc(): void {
  ipcMain.handle('kyson:config:get', (e) => {
    assertTrustedSender(e)
    return config
  })

  ipcMain.handle('kyson:config:update', (e, patch: Partial<AppConfig>) => {
    assertTrustedSender(e)
    config = { ...config, ...patch }
    if (patch.workspaceRoot && existsSync(patch.workspaceRoot)) {
      workspace.setRoot(patch.workspaceRoot)
    }
    if (patch.relayApiPatterns) {
      relayBridge.setApiPatterns(patch.relayApiPatterns)
    }
    if (patch.uiMode === 'native-chat' && relayView) {
      relayView.setVisible(false)
    }
    if (patch.themePalette && mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.setTitleBarOverlay(getTitleBarOverlayOptions(patch.themePalette))
        mainWindow.setBackgroundColor(getBackgroundForPalette(patch.themePalette))
      } catch {
        // ignore on non-overlay platforms
      }
    }
    store.setConfig('app_config', config)
    return config
  })

  ipcMain.handle('kyson:workspace:pick', async (e) => {
    assertTrustedSender(e)
    if (!mainWindow) return null
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Kyson Agent 工作区目录',
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || !res.filePaths[0]) return null
    const chosen = res.filePaths[0]
    config = { ...config, workspaceRoot: chosen }
    workspace.setRoot(chosen)
    store.setConfig('app_config', config)
    return chosen
  })

  ipcMain.handle('kyson:workspace:list', (e, relPath = '.') => {
    assertTrustedSender(e)
    return workspace.listDir(relPath, 2)
  })

  ipcMain.handle('kyson:workspace:read', (e, relPath: string) => {
    assertTrustedSender(e)
    const r = workspace.readFile(relPath, 0, 500)
    return {
      relPath: r.relPath,
      totalLines: r.totalLines,
      content: r.content,
      sha256: r.sha256
    }
  })

  ipcMain.handle('kyson:runtime:snapshot', (e) => {
    assertTrustedSender(e)
    return runtime.getSnapshot()
  })

  ipcMain.handle(
    'kyson:runtime:start',
    async (e, goal: string, checkpointSummary?: string, attachments?: ChatAttachment[]) => {
      assertTrustedSender(e)
      return runtime.startTask(goal, checkpointSummary, attachments || [])
    }
  )

  ipcMain.handle('kyson:attachments:pick', async (e) => {
    assertTrustedSender(e)
    if (!mainWindow) return []
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择要附加到对话的文件（图片 / PDF / SKILL.md / 代码）',
      properties: ['openFile', 'multiSelections']
    })
    if (res.canceled || res.filePaths.length === 0) return []
    const list: ChatAttachment[] = []
    for (const fp of res.filePaths) {
      try {
        list.push(skillManager.inspectAttachment(fp, config.workspaceRoot))
      } catch {
        // skip unreadable item
      }
    }
    return list
  })

  ipcMain.handle('kyson:attachments:inspect', (e, absPaths: string[]) => {
    assertTrustedSender(e)
    const list: ChatAttachment[] = []
    for (const fp of absPaths || []) {
      if (typeof fp !== 'string' || !fp.trim()) continue
      try {
        list.push(skillManager.inspectAttachment(fp, config.workspaceRoot))
      } catch {
        // skip invalid path
      }
    }
    return list
  })

  ipcMain.handle('kyson:relay:uploadFiles', async (e, absPaths: string[]) => {
    assertTrustedSender(e)
    return relayBridge.attachFilesToPage(absPaths || [])
  })

  ipcMain.handle('kyson:skills:list', (e) => {
    assertTrustedSender(e)
    return skillManager.discover(
      config.workspaceRoot,
      config.customSkillDirs || [],
      config.disabledSkillIds || []
    )
  })

  ipcMain.handle('kyson:skills:toggle', (e, skillId: string) => {
    assertTrustedSender(e)
    const disabled = new Set(config.disabledSkillIds || [])
    if (disabled.has(skillId)) disabled.delete(skillId)
    else disabled.add(skillId)
    config = { ...config, disabledSkillIds: Array.from(disabled) }
    store.setConfig('app_config', config)
    return skillManager.discover(
      config.workspaceRoot,
      config.customSkillDirs || [],
      config.disabledSkillIds || []
    )
  })

  ipcMain.handle('kyson:skills:import', async (e) => {
    assertTrustedSender(e)
    if (!mainWindow) return []
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '导入 Skill（选择包含 SKILL.md 的目录或 SKILL.md 文件）',
      properties: ['openFile', 'openDirectory'],
      filters: [{ name: 'Skill Markdown', extensions: ['md'] }]
    })
    if (res.canceled || !res.filePaths[0]) {
      return skillManager.discover(
        config.workspaceRoot,
        config.customSkillDirs || [],
        config.disabledSkillIds || []
      )
    }
    const chosen = res.filePaths[0]
    const nextDirs = Array.from(new Set([...(config.customSkillDirs || []), chosen]))
    config = { ...config, customSkillDirs: nextDirs }
    store.setConfig('app_config', config)
    return skillManager.discover(
      config.workspaceRoot,
      config.customSkillDirs || [],
      config.disabledSkillIds || []
    )
  })

  ipcMain.handle('kyson:skills:read', (e, skillName: string, relFile = 'SKILL.md') => {
    assertTrustedSender(e)
    skillManager.discover(
      config.workspaceRoot,
      config.customSkillDirs || [],
      config.disabledSkillIds || []
    )
    return skillManager.readSkillFile(skillName, relFile, { allowDisabled: true })
  })

  ipcMain.handle('kyson:runtime:manualReply', async (e, rawReply: string) => {
    assertTrustedSender(e)
    return runtime.submitManualModelReply(rawReply)
  })

  ipcMain.handle('kyson:runtime:approve', async (e, approvalId: string) => {
    assertTrustedSender(e)
    return runtime.approveProposal(approvalId)
  })

  ipcMain.handle('kyson:runtime:reject', async (e, approvalId: string, reason?: string) => {
    assertTrustedSender(e)
    return runtime.rejectProposal(approvalId, reason)
  })

  ipcMain.handle('kyson:runtime:cancel', (e) => {
    assertTrustedSender(e)
    runtime.cancelRun()
    return runtime.getSnapshot()
  })

  ipcMain.handle('kyson:runtime:rollback', (e) => {
    assertTrustedSender(e)
    return runtime.rollbackCurrentRun()
  })

  ipcMain.handle('kyson:runtime:bootstrapPrompt', (e) => {
    assertTrustedSender(e)
    return runtime.getBootstrapPrompt()
  })

  ipcMain.handle('kyson:runtime:handover', (e) => {
    assertTrustedSender(e)
    return runtime.generateHandoverCheckpoint()
  })

  ipcMain.handle('kyson:mcp:sync', async (e, servers: McpServerConfig[]) => {
    assertTrustedSender(e)
    config = { ...config, mcpServers: servers }
    store.setConfig('app_config', config)
    mcpHost.setConfigs(servers)
    return mcpHost.syncConnections()
  })

  ipcMain.handle('kyson:mcp:statuses', (e) => {
    assertTrustedSender(e)
    return mcpHost.getStatuses()
  })

  ipcMain.handle('kyson:pty:start', (e) => {
    assertTrustedSender(e)
    return ptyManager.start(config.workspaceRoot)
  })

  ipcMain.on('kyson:pty:write', (e, data: string) => {
    assertTrustedSender(e)
    ptyManager.write(data)
  })

  ipcMain.on('kyson:pty:resize', (e, cols: number, rows: number) => {
    assertTrustedSender(e)
    ptyManager.resize(cols, rows)
  })

  ipcMain.handle('kyson:relay:status', (e) => {
    assertTrustedSender(e)
    return relayBridge.getStatus()
  })

  ipcMain.handle('kyson:relay:navigate', async (e, url: string) => {
    assertTrustedSender(e)
    config = { ...config, relayUrl: url }
    store.setConfig('app_config', config)
    await relayBridge.loadUrl(url)
  })

  ipcMain.handle('kyson:relay:reload', (e) => {
    assertTrustedSender(e)
    relayBridge.reload()
  })

  ipcMain.handle(
    'kyson:analytics:overview',
    (
      e,
      params: { days?: number; workspace?: string | null; demo?: boolean } = {}
    ) => {
      assertTrustedSender(e)
      const isDemo = Boolean(params.demo)
      const repo = isDemo ? getDemoRepository(analyticsRepo.timezone) : analyticsRepo
      const spanDays = Math.min(365, Math.max(1, Math.floor(Number(params.days) || 30)))
      const nowMs = Date.now()
      const from = localDay(nowMs - (spanDays - 1) * 86400000, repo.timezone)
      const to = localDay(nowMs + 86400000, repo.timezone)
      const ws = params.workspace ? String(params.workspace) : null
      return repo.overview(from, to, ws, null, isDemo)
    }
  )

  ipcMain.handle(
    'kyson:analytics:sessionDetail',
    (e, params: { sessionId: string; demo?: boolean }) => {
      assertTrustedSender(e)
      const repo = params.demo ? getDemoRepository(analyticsRepo.timezone) : analyticsRepo
      return repo.sessionDetail(String(params.sessionId || ''))
    }
  )

  ipcMain.handle(
    'kyson:analytics:export',
    async (
      e,
      params: { days?: number; workspace?: string | null; format: 'json' | 'csv'; demo?: boolean }
    ) => {
      assertTrustedSender(e)
      const isDemo = Boolean(params.demo)
      const repo = isDemo ? getDemoRepository(analyticsRepo.timezone) : analyticsRepo
      const spanDays = Math.min(365, Math.max(1, Math.floor(Number(params.days) || 30)))
      const nowMs = Date.now()
      const from = localDay(nowMs - (spanDays - 1) * 86400000, repo.timezone)
      const to = localDay(nowMs + 86400000, repo.timezone)
      const ws = params.workspace ? String(params.workspace) : null
      const fmt = params.format === 'csv' ? 'csv' : 'json'
      const content = repo.exportData(from, to, ws, fmt)
      if (!mainWindow) return { savedPath: null, content }
      const res = await dialog.showSaveDialog(mainWindow, {
        title: '导出 Kyson Agent 统计报告',
        defaultPath: `kyson-analytics-${from}-to-${localDay(nowMs, repo.timezone)}.${fmt}`,
        filters: [{ name: fmt.toUpperCase(), extensions: [fmt] }]
      })
      if (res.canceled || !res.filePath) return { savedPath: null, content }
      writeFileSync(res.filePath, content, 'utf8')
      return { savedPath: res.filePath, content }
    }
  )

  ipcMain.handle('kyson:analytics:clear', (e) => {
    assertTrustedSender(e)
    analyticsRepo.clearAll()
    return true
  })

  ipcMain.on(
    'kyson:relay:bounds',
    (e, bounds: { x: number; y: number; width: number; height: number; visible: boolean }) => {
      assertTrustedSender(e)
      if (!relayView) return
      const shouldShow = bounds.visible && config.uiMode === 'split-web' && bounds.width > 40 && bounds.height > 40
      relayView.setVisible(shouldShow)
      if (shouldShow) {
        relayView.setBounds({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height)
        })
      }
    }
  )
}

function createWindow(): void {
  const iconCandidate = join(__dirname, '../../build/icon.png')
  const palette = config.themePalette || 'obsidian-dark'
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 720,
    show: !isSmokeTest,
    title: 'Kyson Agent',
    icon: existsSync(iconCandidate) ? iconCandidate : undefined,
    titleBarStyle: 'hidden',
    titleBarOverlay: getTitleBarOverlayOptions(palette),
    backgroundColor: getBackgroundForPalette(palette),
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true
    }
  })

  if (!isSmokeTest) {
    // Untrusted WebContentsView strictly isolated in its own persistent session partition
    const relaySession = session.fromPartition('persist:kyson-relay')
    relaySession.setPermissionRequestHandler((_wc, permission, callback) => {
      const allowed = permission === 'clipboard-read' || permission === 'clipboard-sanitized-write'
      callback(allowed)
    })

    relayView = new WebContentsView({
      webPreferences: {
        session: relaySession,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true
      }
    })
    mainWindow.contentView.addChildView(relayView)
    relayView.setVisible(false)
    relayBridge.attachView(relayView)
    void relayBridge.loadUrl(config.relayUrl)
  }

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  if (isSmokeTest) {
    mainWindow.webContents.once('did-finish-load', () => {
      console.log('KYSON_SMOKE_OK')
      setTimeout(() => {
        app.quit()
      }, 150)
    })
  }
}

app.whenReady().then(() => {
  initServices()
  registerIpc()
  createWindow()
})

app.on('window-all-closed', () => {
  app.quit()
})

app.on('before-quit', () => {
  commandRunner?.cancelAll()
  ptyManager?.dispose()
  void mcpHost?.disposeAll()
  analyticsRepo?.close()
  store?.close()
})
