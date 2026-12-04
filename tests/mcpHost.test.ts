import { resolve } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { McpHost } from '../src/main/mcp/mcpHost'

describe('McpHost stdio integration', () => {
  const host = new McpHost()

  afterEach(async () => {
    await host.disposeAll()
  })

  it('refuses untrusted MCP server, connects trusted server, discovers & calls tool, and cleans up', async () => {
    const serverScript = resolve(__dirname, 'fixtures/echo-mcp-server.mjs')

    await expect(
      host.connectServer({
        id: 'echo',
        command: process.execPath,
        args: [serverScript],
        enabled: true,
        trusted: false
      })
    ).rejects.toThrow(/尚未获得用户显式信任/)

    host.setConfigs([
      {
        id: 'echo',
        command: process.execPath,
        args: [serverScript],
        enabled: true,
        trusted: true,
        autoApproveRead: true
      }
    ])

    const statuses = await host.syncConnections()
    expect(statuses).toHaveLength(1)
    expect(statuses[0].connected).toBe(true)
    expect(statuses[0].tools.map((t) => t.fullName)).toContain('mcp__echo__ping')

    const schemas = host.listToolSchemas()
    expect(schemas.some((s) => s.name === 'mcp__echo__ping')).toBe(true)

    const result = await host.callTool('mcp__echo__ping', { message: 'kyson' })
    expect(result).toBe('pong:kyson')

    await host.disposeAll()
    expect(host.getStatuses()[0].connected).toBe(false)
  })
})
