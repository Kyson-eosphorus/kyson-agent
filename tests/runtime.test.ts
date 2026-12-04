import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppConfig, ModelEvent, ModelRequest, ProviderCapabilities } from '../src/shared/types'
import { McpHost } from '../src/main/mcp/mcpHost'
import { MockProvider } from '../src/main/providers/mockProvider'
import type { ProviderAdapter } from '../src/main/providers/provider'
import { AgentRuntime } from '../src/main/runtime/agentRuntime'
import { SqliteStore } from '../src/main/store/sqliteStore'
import { CommandRunner } from '../src/main/terminal/commandRunner'
import { WorkspaceManager } from '../src/main/workspace/workspaceManager'

describe('AgentRuntime end-to-end loop', () => {
  let root: string
  let store: SqliteStore
  let workspace: WorkspaceManager
  let mcpHost: McpHost
  let runner: CommandRunner
  let config: AppConfig

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kyson-rt-'))
    store = new SqliteStore(join(root, '.kyson-agent', 'state.sqlite'))
    workspace = new WorkspaceManager(root)
    mcpHost = new McpHost()
    runner = new CommandRunner()

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'sample-buggy', type: 'module', scripts: { test: 'node --test' } }),
      'utf8'
    )
    writeFileSync(
      join(root, 'math.js'),
      'export function add(a, b) {\n  return a - b\n}\n',
      'utf8'
    )
    writeFileSync(
      join(root, 'math.test.js'),
      "import test from 'node:test'\nimport assert from 'node:assert'\nimport { add } from './math.js'\ntest('adds numbers', () => { assert.equal(add(2, 3), 5) })\n",
      'utf8'
    )

    config = {
      workspaceRoot: root,
      uiMode: 'native-chat',
      provider: 'mock',
      relayUrl: 'https://new.bpjgpt.top/',
      relayAutoBridge: false,
      relayApiPatterns: [],
      apiBaseUrl: '',
      apiKey: '',
      apiModel: '',
      autoApproveRead: true,
      autoApproveEdits: false,
      safeCommandPrefixes: [],
      maxTurns: 15,
      maxConsecutiveErrors: 3,
      commandTimeoutSec: 30,
      mcpServers: []
    }
  })

  afterEach(async () => {
    runner.cancelAll()
    await mcpHost.disposeAll()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('runs MockProvider through READ -> STAGE DIFF -> APPROVAL -> COMMAND -> COMPLETED & handover', async () => {
    const runtime = new AgentRuntime({
      store,
      workspace,
      mcpHost,
      commandRunner: runner,
      getConfig: () => config
    })
    runtime.registerProvider(new MockProvider())

    let snap = await runtime.startTask('修复 math.js 中的加法 bug 并运行测试')
    // Turns 1 & 2 (list + read) are auto-approved; Turn 3 proposes workspace.edit -> WAIT_APPROVAL
    expect(snap.status).toBe('WAIT_APPROVAL')
    expect(snap.pendingApprovals).toHaveLength(1)
    expect(snap.pendingApprovals[0].toolName).toBe('workspace.edit')
    expect(snap.pendingApprovals[0].unifiedDiff).toContain('+  return a + b')
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toContain('return a - b')

    // Approve file edit -> Turn 4 requests command.run -> WAIT_APPROVAL
    snap = await runtime.approveProposal(snap.pendingApprovals[0].id)
    expect(snap.status).toBe('WAIT_APPROVAL')
    expect(snap.pendingApprovals[0].toolName).toBe('command.run')
    expect(readFileSync(join(root, 'math.js'), 'utf8')).toContain('return a + b')

    // Approve test execution -> Turn 5 finishes with COMPLETED
    snap = await runtime.approveProposal(snap.pendingApprovals[0].id)
    expect(snap.status).toBe('COMPLETED')
    expect(snap.canRollback).toBe(true)

    const cp = runtime.generateHandoverCheckpoint()
    expect(cp.modifiedFiles).toContain('math.js')
    expect(cp.handoverPrompt).toContain('接力上下文')
  })

  it('triggers 3-error circuit breaker and respects (runId, callId) deduplication', async () => {
    const failingAdapter: ProviderAdapter = {
      id: 'failing',
      capabilities(): ProviderCapabilities {
        return { streaming: false, nativeTools: false, cancel: true, resume: false, maxContext: 8000 }
      },
      async *stream(_req: ModelRequest): AsyncGenerator<ModelEvent> {
        yield {
          type: 'done',
          rawText: '<kyson_tool_call name="workspace.read" id="dup_id"><path>missing.ts</path></kyson_tool_call>'
        }
      }
    }

    config.provider = 'failing' as AppConfig['provider']
    const runtime = new AgentRuntime({
      store,
      workspace,
      mcpHost,
      commandRunner: runner,
      getConfig: () => config
    })
    runtime.registerProvider(failingAdapter)

    const snap = await runtime.startTask('trigger circuit breaker')
    expect(snap.status).toBe('PAUSED')
    expect(snap.turn).toBe(3)
    expect(snap.errorMessage).toContain('熔断暂停')
  })
})
