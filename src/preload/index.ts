import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type {
  AnalyticsOverview,
  SessionDetailResult
} from '../shared/analyticsTypes'
import type {
  AppConfig,
  ChatAttachment,
  McpServerConfig,
  McpServerStatus,
  RollbackReport,
  RuntimeSnapshot,
  SkillInfo,
  TaskCheckpoint,
  WebRelayStatus,
  WorkspaceEntry
} from '../shared/types'

const kysonApi = {
  getConfig: (): Promise<AppConfig> => ipcRenderer.invoke('kyson:config:get'),
  updateConfig: (patch: Partial<AppConfig>): Promise<AppConfig> =>
    ipcRenderer.invoke('kyson:config:update', patch),
  pickWorkspace: (): Promise<string | null> => ipcRenderer.invoke('kyson:workspace:pick'),
  listWorkspace: (relPath?: string): Promise<WorkspaceEntry[]> =>
    ipcRenderer.invoke('kyson:workspace:list', relPath),
  readWorkspaceFile: (
    relPath: string
  ): Promise<{ relPath: string; totalLines: number; content: string; sha256: string }> =>
    ipcRenderer.invoke('kyson:workspace:read', relPath),

  getPathForFile: (file: File): string => webUtils.getPathForFile(file),

  getSnapshot: (): Promise<RuntimeSnapshot> => ipcRenderer.invoke('kyson:runtime:snapshot'),
  startTask: (
    goal: string,
    checkpointSummary?: string,
    attachments?: ChatAttachment[]
  ): Promise<RuntimeSnapshot> =>
    ipcRenderer.invoke('kyson:runtime:start', goal, checkpointSummary, attachments),
  pickAttachments: (): Promise<ChatAttachment[]> => ipcRenderer.invoke('kyson:attachments:pick'),
  inspectAttachments: (absPaths: string[]): Promise<ChatAttachment[]> =>
    ipcRenderer.invoke('kyson:attachments:inspect', absPaths),
  relayUploadFiles: (
    absPaths: string[]
  ): Promise<{ attached: boolean; count: number; reason?: string }> =>
    ipcRenderer.invoke('kyson:relay:uploadFiles', absPaths),

  listSkills: (): Promise<SkillInfo[]> => ipcRenderer.invoke('kyson:skills:list'),
  toggleSkill: (skillId: string): Promise<SkillInfo[]> =>
    ipcRenderer.invoke('kyson:skills:toggle', skillId),
  importSkill: (): Promise<SkillInfo[]> => ipcRenderer.invoke('kyson:skills:import'),
  readSkill: (
    skillName: string,
    relFile?: string
  ): Promise<{ skill: SkillInfo; relFile: string; content: string; absPath: string }> =>
    ipcRenderer.invoke('kyson:skills:read', skillName, relFile),
  submitManualReply: (rawReply: string): Promise<RuntimeSnapshot> =>
    ipcRenderer.invoke('kyson:runtime:manualReply', rawReply),
  approveProposal: (approvalId: string): Promise<RuntimeSnapshot> =>
    ipcRenderer.invoke('kyson:runtime:approve', approvalId),
  rejectProposal: (approvalId: string, reason?: string): Promise<RuntimeSnapshot> =>
    ipcRenderer.invoke('kyson:runtime:reject', approvalId, reason),
  cancelRun: (): Promise<RuntimeSnapshot> => ipcRenderer.invoke('kyson:runtime:cancel'),
  rollbackRun: (): Promise<RollbackReport> => ipcRenderer.invoke('kyson:runtime:rollback'),
  getBootstrapPrompt: (): Promise<string> => ipcRenderer.invoke('kyson:runtime:bootstrapPrompt'),
  generateHandover: (): Promise<TaskCheckpoint> => ipcRenderer.invoke('kyson:runtime:handover'),

  syncMcpServers: (servers: McpServerConfig[]): Promise<McpServerStatus[]> =>
    ipcRenderer.invoke('kyson:mcp:sync', servers),
  getMcpStatuses: (): Promise<McpServerStatus[]> => ipcRenderer.invoke('kyson:mcp:statuses'),

  ptyStart: (): Promise<{ isRealPty: boolean }> => ipcRenderer.invoke('kyson:pty:start'),
  ptyWrite: (data: string): void => ipcRenderer.send('kyson:pty:write', data),
  ptyResize: (cols: number, rows: number): void => ipcRenderer.send('kyson:pty:resize', cols, rows),

  relayGetStatus: (): Promise<WebRelayStatus> => ipcRenderer.invoke('kyson:relay:status'),
  relayNavigate: (url: string): Promise<void> => ipcRenderer.invoke('kyson:relay:navigate', url),
  relayReload: (): Promise<void> => ipcRenderer.invoke('kyson:relay:reload'),
  relaySetBounds: (bounds: { x: number; y: number; width: number; height: number; visible: boolean }): void =>
    ipcRenderer.send('kyson:relay:bounds', bounds),

  analyticsOverview: (params: {
    days?: number
    workspace?: string | null
    demo?: boolean
  }): Promise<AnalyticsOverview> => ipcRenderer.invoke('kyson:analytics:overview', params),
  analyticsSessionDetail: (params: {
    sessionId: string
    demo?: boolean
  }): Promise<SessionDetailResult> => ipcRenderer.invoke('kyson:analytics:sessionDetail', params),
  analyticsExport: (params: {
    days?: number
    workspace?: string | null
    format: 'json' | 'csv'
    demo?: boolean
  }): Promise<{ savedPath: string | null; content: string }> =>
    ipcRenderer.invoke('kyson:analytics:export', params),
  analyticsClear: (): Promise<boolean> => ipcRenderer.invoke('kyson:analytics:clear'),

  onSnapshot: (cb: (snap: RuntimeSnapshot) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, snap: RuntimeSnapshot): void => cb(snap)
    ipcRenderer.on('kyson:event:snapshot', listener)
    return () => ipcRenderer.removeListener('kyson:event:snapshot', listener)
  },
  onRelayStatus: (cb: (status: WebRelayStatus) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, st: WebRelayStatus): void => cb(st)
    ipcRenderer.on('kyson:event:relayStatus', listener)
    return () => ipcRenderer.removeListener('kyson:event:relayStatus', listener)
  },
  onPtyData: (cb: (data: string) => void): (() => void) => {
    const listener = (_e: Electron.IpcRendererEvent, data: string): void => cb(data)
    ipcRenderer.on('kyson:event:ptyData', listener)
    return () => ipcRenderer.removeListener('kyson:event:ptyData', listener)
  }
}

export type KysonBridgeApi = typeof kysonApi

contextBridge.exposeInMainWorld('kyson', kysonApi)
