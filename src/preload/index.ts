import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppConfig,
  McpServerConfig,
  McpServerStatus,
  RollbackReport,
  RuntimeSnapshot,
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

  getSnapshot: (): Promise<RuntimeSnapshot> => ipcRenderer.invoke('kyson:runtime:snapshot'),
  startTask: (goal: string, checkpointSummary?: string): Promise<RuntimeSnapshot> =>
    ipcRenderer.invoke('kyson:runtime:start', goal, checkpointSummary),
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
