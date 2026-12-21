import type { AppConfig, ParsedToolCall, RiskLevel } from '../../shared/types'
import { isSensitivePath } from '../workspace/workspaceManager'

export type PermissionDecision = 'auto' | 'ask' | 'deny'

export function classifyToolRisk(toolName: string): RiskLevel {
  if (
    toolName === 'workspace.list' ||
    toolName === 'workspace.read' ||
    toolName === 'workspace.read_image' ||
    toolName === 'workspace.search' ||
    toolName === 'skill.read'
  ) {
    return 'read'
  }
  if (toolName === 'workspace.edit' || toolName === 'workspace.write') {
    return 'write'
  }
  if (toolName === 'command.run') {
    return 'command'
  }
  return 'mcp'
}

export class PermissionGate {
  evaluate(call: ParsedToolCall, config: AppConfig): { decision: PermissionDecision; risk: RiskLevel; reason?: string } {
    const risk = classifyToolRisk(call.name)

    if (risk === 'read') {
      const targetPath = String(call.args.path || '.')
      if (isSensitivePath(targetPath)) {
        return {
          decision: 'deny',
          risk,
          reason: `默认拒绝读取敏感凭据文件: ${targetPath}`
        }
      }
      return {
        decision: config.autoApproveRead ? 'auto' : 'ask',
        risk
      }
    }

    if (risk === 'write') {
      return {
        decision: config.autoApproveEdits ? 'auto' : 'ask',
        risk
      }
    }

    if (risk === 'command') {
      const cmd = String(call.args.command || '').trim()
      const lower = cmd.toLowerCase()
      const hasShellChaining = /[;&|`$<>]/.test(cmd)
      const matchesSafePrefix =
        !hasShellChaining &&
        config.safeCommandPrefixes.some((prefix) => {
          const p = prefix.trim().toLowerCase()
          return p.length > 0 && (lower === p || lower.startsWith(`${p} `))
        })
      return {
        decision: matchesSafePrefix ? 'auto' : 'ask',
        risk
      }
    }

    // MCP tool call
    const m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(call.name)
    if (m) {
      const serverCfg = config.mcpServers.find((s) => s.id === m[1])
      if (!serverCfg || !serverCfg.trusted) {
        return { decision: 'deny', risk, reason: `MCP 服务 ${m[1]} 未被信任` }
      }
      if (serverCfg.autoApproveRead) {
        return { decision: 'auto', risk }
      }
    }
    return { decision: 'ask', risk }
  }
}
