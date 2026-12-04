import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { McpServerConfig, McpServerStatus, ToolSchema } from '../../shared/types'

interface ConnectedEntry {
  config: McpServerConfig
  client: Client
  transport: StdioClientTransport
  tools: Array<{ name: string; fullName: string; description: string; inputSchema?: unknown }>
}

export class McpHost {
  private servers = new Map<string, McpServerConfig>()
  private connected = new Map<string, ConnectedEntry>()
  private errors = new Map<string, string>()

  setConfigs(configs: McpServerConfig[]): void {
    this.servers.clear()
    for (const cfg of configs) {
      this.servers.set(cfg.id, cfg)
    }
  }

  getConfigs(): McpServerConfig[] {
    return Array.from(this.servers.values())
  }

  async syncConnections(): Promise<McpServerStatus[]> {
    // Disconnect removed, disabled, or untrusted servers
    for (const id of Array.from(this.connected.keys())) {
      const cfg = this.servers.get(id)
      if (!cfg || !cfg.enabled || !cfg.trusted) {
        await this.disconnectServer(id)
      }
    }

    for (const cfg of this.servers.values()) {
      if (cfg.enabled && cfg.trusted && !this.connected.has(cfg.id)) {
        try {
          await this.connectServer(cfg)
        } catch {
          // error captured in this.errors
        }
      }
    }

    return this.getStatuses()
  }

  async connectServer(cfg: McpServerConfig): Promise<McpServerStatus> {
    if (!cfg.trusted) {
      throw new Error(`MCP 服务 "${cfg.id}" 尚未获得用户显式信任，禁止自动启动`)
    }
    this.servers.set(cfg.id, cfg)
    if (this.connected.has(cfg.id)) {
      await this.disconnectServer(cfg.id)
    }

    const transport = new StdioClientTransport({
      command: cfg.command,
      args: cfg.args ?? [],
      env: cfg.env ? ({ ...process.env, ...cfg.env } as Record<string, string>) : undefined,
      stderr: 'pipe'
    })

    const client = new Client(
      { name: 'kyson-agent', version: '0.1.0' },
      { capabilities: {} }
    )

    try {
      await client.connect(transport)
      const listed = await client.listTools()
      const tools = (listed.tools ?? []).map((t) => ({
        name: t.name,
        fullName: `mcp__${cfg.id}__${t.name}`,
        description: t.description || '',
        inputSchema: t.inputSchema
      }))
      this.connected.set(cfg.id, { config: cfg, client, transport, tools })
      this.errors.delete(cfg.id)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.errors.set(cfg.id, msg)
      try {
        await transport.close()
      } catch {
        // ignore
      }
      throw err
    }

    return this.getStatuses().find((s) => s.id === cfg.id)!
  }

  async disconnectServer(serverId: string): Promise<void> {
    const entry = this.connected.get(serverId)
    if (!entry) return
    this.connected.delete(serverId)
    try {
      await entry.client.close()
    } catch {
      try {
        await entry.transport.close()
      } catch {
        // ignore
      }
    }
  }

  listToolSchemas(): ToolSchema[] {
    const schemas: ToolSchema[] = []
    for (const entry of this.connected.values()) {
      for (const t of entry.tools) {
        schemas.push({
          name: t.fullName,
          description: `[MCP:${entry.config.id}] ${t.description || t.name}`,
          parametersHint: '<args>{}</args>',
          risk: 'mcp'
        })
      }
    }
    return schemas
  }

  async callTool(fullName: string, args: Record<string, unknown>): Promise<string> {
    const parts = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(fullName)
    if (!parts) {
      throw new Error(`非法的 MCP 工具名: ${fullName}`)
    }
    const serverId = parts[1]
    const rawToolName = parts[2]
    const entry = this.connected.get(serverId)
    if (!entry) {
      throw new Error(`MCP 服务未连接: ${serverId}`)
    }

    const res = await entry.client.callTool({
      name: rawToolName,
      arguments: args
    })

    const contentArr = Array.isArray(res.content) ? res.content : []
    const textParts = contentArr.map((item) => {
      if (typeof item === 'object' && item !== null && 'text' in item) {
        return String((item as { text: unknown }).text)
      }
      return JSON.stringify(item)
    })
    if (res.isError) {
      throw new Error(textParts.join('\n') || 'MCP 工具返回错误')
    }
    return textParts.join('\n') || JSON.stringify(res)
  }

  getStatuses(): McpServerStatus[] {
    return Array.from(this.servers.values()).map((cfg) => {
      const entry = this.connected.get(cfg.id)
      return {
        id: cfg.id,
        connected: Boolean(entry),
        toolCount: entry ? entry.tools.length : 0,
        tools: entry
          ? entry.tools.map((t) => ({ name: t.name, fullName: t.fullName, description: t.description }))
          : [],
        error: this.errors.get(cfg.id)
      }
    })
  }

  async disposeAll(): Promise<void> {
    for (const id of Array.from(this.connected.keys())) {
      await this.disconnectServer(id)
    }
  }
}
