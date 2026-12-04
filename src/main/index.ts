import { existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { app, BrowserWindow, dialog, ipcMain, session, WebContentsView } from 'electron'
import type { AppConfig, McpServerConfig } from '../shared/types'
import { McpHost } from './mcp/mcpHost'
import { MockProvider } from './providers/mockProvider'
import { OpenAIApiProvider } from './providers/openaiApiProvider'
import { WebRelayBridge } from './providers/webRelayBridge'
import { AgentRuntime } from './runtime/agentRuntime'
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
    mcpServers: []
  }
}

let mainWindow: BrowserWindow | null = null
let relayView: WebContentsView | null = null
let store: SqliteStore
let config: AppConfig
let workspace: WorkspaceManager
let mcpHost: McpHost
let commandRunner: CommandRunner
let ptyManager: PtyManager
let relayBridge: WebRelayBridge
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

  store = new SqliteStore(dbPath)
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

  runtime = new AgentRuntime({
    store,
    workspace,
    mcpHost,
    commandRunner,
    getConfig: () => config,
    onSendWebMessage: (text) => relayBridge.sendMessageToPage(text)
  })

  runtime.registerProvider(new MockProvider())
  runtime.registerProvider(
    new OpenAIApiProvider(() => ({
      baseUrl: config.apiBaseUrl,
      apiKey: config.apiKey,
      model: config.apiModel
    }))
  )

  relayBridge.on('captured-reply', (replyText: string) => {
    if (config.provider === 'web-relay' && config.relayAutoBridge) {
      void runtime.submitManualModelReply(replyText)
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

  ipcMain.handle('kyson:runtime:start', async (e, goal: string, checkpointSummary?: string) => {
    assertTrustedSender(e)
    return runtime.startTask(goal, checkpointSummary)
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
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 720,
    show: !isSmokeTest,
    title: 'Kyson Agent',
    icon: existsSync(iconCandidate) ? iconCandidate : undefined,
    backgroundColor: '#0b0e14',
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
  store?.close()
})
