import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppConfig } from '../src/shared/types'
import { collectTerminal } from '../src/main/analytics/collector'
import { buildDemoRepository } from '../src/main/analytics/demoData'
import { UsageRepository } from '../src/main/analytics/repository'
import {
  contextPercent,
  estimateVisible,
  localDay,
  mergeSnapshot,
  normalize,
  unknown
} from '../src/main/analytics/usage'
import { McpHost } from '../src/main/mcp/mcpHost'
import { MockProvider } from '../src/main/providers/mockProvider'
import { WebRelayBridge } from '../src/main/providers/webRelayBridge'
import { AgentRuntime } from '../src/main/runtime/agentRuntime'
import { SqliteStore } from '../src/main/store/sqliteStore'
import { CommandRunner } from '../src/main/terminal/commandRunner'
import { WorkspaceManager } from '../src/main/workspace/workspaceManager'

const responseUsage = (i = 100, o = 20) =>
  normalize('openai-responses', {
    input_tokens: i,
    output_tokens: o,
    total_tokens: i + o,
    input_tokens_details: { cached_tokens: 40 },
    output_tokens_details: { reasoning_tokens: 5 }
  })

const meta = (id = 'r1', rev = 0, session = 's1') => ({
  request_id: id,
  session_id: session,
  workspace_id: 'w',
  task_id: 't',
  provider: 'p',
  model: 'm',
  started_ms: Date.parse('2026-12-05T07:55:00Z'),
  ended_ms: Date.parse('2026-12-05T08:00:00Z'),
  status: 'completed' as const,
  revision: rev
})

describe('Analytics core & Kyson Agent integration', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length) {
      const fn = cleanups.pop()
      try {
        fn?.()
      } catch {
        // ignore
      }
    }
  })

  it('01 OpenAI cached/reasoning are subsets, not additive', () => {
    const u = responseUsage()
    expect(u.total).toBe(120)
    expect(u.cachedRead).toBe(40)
    expect(u.reasoning).toBe(5)
    expect(
      normalize('openai-chat', { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 }).total
    ).toBe(10)
  })

  it('02 Claude adds uncached, creation and read; missing cache fields stay unknown', () => {
    expect(
      normalize('anthropic-messages', {
        input_tokens: 100,
        cache_creation_input_tokens: 30,
        cache_read_input_tokens: 50,
        output_tokens: 20
      }).total
    ).toBe(200)
    expect(normalize('anthropic-messages', { input_tokens: 100, output_tokens: 20 }).source).toBe(
      'unknown'
    )
  })

  it('03 Gemini counts tool prompt and thoughts; reported total wins on mismatch', () => {
    const u = normalize('gemini-generate', {
      promptTokenCount: 100,
      toolUsePromptTokenCount: 20,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 10,
      totalTokenCount: 160,
      cachedContentTokenCount: 40
    })
    expect([u.input, u.output, u.total]).toEqual([120, 40, 160])

    const mismatch = normalize('gemini-generate', {
      promptTokenCount: 10,
      candidatesTokenCount: 10,
      totalTokenCount: 40
    })
    expect(mismatch.total).toBe(40)
    expect(mismatch.input).toBeNull()
  })

  it('04 mergeSnapshot does not sum cumulative frames and handles zero/malformed counts', () => {
    const merged = mergeSnapshot({ input_tokens: 100, output_tokens: 1 }, { input_tokens: null, output_tokens: 20 })
    expect(merged).toEqual({ input_tokens: 100, output_tokens: 20 })
    expect(
      normalize('openai-chat', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }).total
    ).toBe(0)
    expect(
      normalize('openai-chat', { prompt_tokens: -1, completion_tokens: 3 }).source
    ).toBe('unknown')
  })

  it('05 estimateVisible uses caller tokenizer and missing data stays unknown', () => {
    const fake = { id: 'test-only', count: (s: string) => s.length }
    expect(estimateVisible('abc', 'de', fake).total).toBe(5)
    expect(estimateVisible('abc', null, fake).source).toBe('unknown')
    expect(estimateVisible('abc', 'de', null).total).toBeNull()
  })

  it('06 localDay respects DST & midnight; contextPercent is non-cumulative and null-safe', () => {
    expect(localDay(Date.parse('2026-12-05T07:59:00Z'), 'America/Los_Angeles')).toBe('2026-12-04')
    expect(localDay(Date.parse('2026-03-09T06:59:00Z'), 'America/Los_Angeles')).toBe('2026-03-08')
    expect(localDay(Date.parse('2026-03-09T07:00:00Z'), 'America/Los_Angeles')).toBe('2026-03-09')
    expect(contextPercent(128400, 200000)).toBeCloseTo(64.2)
    expect(contextPercent(20, null)).toBeNull()
  })

  it('07 SQLite repository enforces idempotence, upgrades, retries, distinct sessions & date validation', () => {
    const r = new UsageRepository(':memory:', 'America/Los_Angeles')
    cleanups.push(() => r.close())

    expect(r.record(meta(), unknown())).toBe(1)
    expect(r.record(meta(), unknown())).toBe(0)
    expect(
      r.record(
        meta('r1', 1),
        estimateVisible('abc', 'd', { id: 'fixture', count: (s) => s.length })
      )
    ).toBe(1)
    expect(r.record(meta('r1', 2), responseUsage())).toBe(1)
    expect(r.record(meta('r1', 3), unknown())).toBe(0)
    expect(r.record(meta('r1', 1), responseUsage(200, 30))).toBe(0)
    expect(r.record(meta('r1', 3), responseUsage(120, 30))).toBe(1)
    expect(() => r.record(meta('r1', 4, 's2'), responseUsage())).toThrow()

    r.record({ ...meta('r2', 0), status: 'failed' }, responseUsage())
    r.record({ ...meta('r3', 0, 's2'), status: 'cancelled' }, unknown())

    const e = {
      event_id: 'e',
      session_id: 's1',
      workspace_id: 'w',
      task_id: 't',
      happened_ms: meta().started_ms,
      kind: 'tool_completed' as const
    }
    expect(r.recordActivity(e)).toBe(1)
    expect(r.recordActivity(e)).toBe(0)

    const ov = r.overview('2026-12-04', '2026-12-05')
    expect([ov.usage.requests, ov.usage.sessions, ov.usage.reported, ov.usage.unknown_requests]).toEqual([
      3, 2, 270, 1
    ])
    expect(ov.activity[0].tools).toBe(1)
    expect(r.overview('2026-12-04', '2026-12-05', null, 's1').usage.requests).toBe(2)
    expect(r.overview('2026-12-05', '2026-12-06').usage.requests).toBe(0)
    expect(r.rounds('s1').length).toBe(2)
    expect(() => r.overview('2026-02-30', '2026-03-02')).toThrow()
  })

  it('08 collectTerminal accepts final usage, falls back safely, and upgrades without double counting', () => {
    const r = new UsageRepository(':memory:', 'America/Los_Angeles')
    cleanups.push(() => r.close())
    const tokenizer = { id: 'fixture-only', count: (s: string) => s.length }

    const first = collectTerminal(r, meta(), {
      format: 'openai-responses',
      visibleInput: 'abc',
      visibleOutput: 'de',
      tokenizer
    })
    expect(first.usage.source).toBe('estimated')
    expect(first.usage.total).toBe(5)

    const final = { input_tokens: 100, output_tokens: 20, total_tokens: 120 }
    expect(
      collectTerminal(r, meta('r1', 1), { format: 'openai-responses', finalUsage: final }).changed
    ).toBe(1)
    expect(
      collectTerminal(r, meta('r1', 1), { format: 'openai-responses', finalUsage: final }).changed
    ).toBe(0)

    const ov = r.overview('2026-12-04', '2026-12-05').usage
    expect(ov.requests).toBe(1)
    expect(ov.reported).toBe(120)
    expect(ov.estimated).toBe(0)

    const bad = collectTerminal(r, meta('r2'), {
      visibleInput: 'a',
      visibleOutput: 'b',
      tokenizer: {
        id: 'bad',
        count: () => {
          throw new Error('boom')
        }
      }
    })
    expect(bad.usage.source).toBe('unknown')
  })

  it('09 AgentRuntime + MockProvider persists usage, diff line activity, context window & CSV/JSON exports', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kyson-analytics-rt-'))
    const store = new SqliteStore(join(root, '.kyson-agent', 'state.sqlite'))
    const analytics = new UsageRepository(join(root, '.kyson-agent', 'analytics.sqlite'), 'Asia/Shanghai')
    const workspace = new WorkspaceManager(root)
    const mcpHost = new McpHost()
    const runner = new CommandRunner()
    cleanups.push(() => {
      runner.cancelAll()
      analytics.close()
      store.close()
      rmSync(root, { recursive: true, force: true })
    })

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'sample', type: 'module', scripts: { test: 'node --test' } }),
      'utf8'
    )
    writeFileSync(join(root, 'math.js'), 'export function add(a, b) {\n  return a - b\n}\n', 'utf8')
    writeFileSync(
      join(root, 'math.test.js'),
      "import test from 'node:test'\nimport assert from 'node:assert'\nimport { add } from './math.js'\ntest('adds', () => { assert.equal(add(2, 3), 5) })\n",
      'utf8'
    )

    const cfg: AppConfig = {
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
      mcpServers: [],
      analyticsEstimateFallback: true
    }

    const runtime = new AgentRuntime({
      store,
      workspace,
      mcpHost,
      commandRunner: runner,
      getConfig: () => cfg,
      analytics
    })
    runtime.registerProvider(new MockProvider())

    let snap = await runtime.startTask('修复 math.js 并运行测试')
    snap = await runtime.approveProposal(snap.pendingApprovals[0].id) // approve edit
    snap = await runtime.approveProposal(snap.pendingApprovals[0].id) // approve command.run

    expect(snap.status).toBe('COMPLETED')
    expect(snap.contextWindow.source).toBe('reported')
    expect(snap.contextWindow.usedTokens).toBeGreaterThan(0)
    expect(snap.contextWindow.percent).toBeGreaterThan(0)

    const nowMs = Date.now()
    const from = localDay(nowMs - 86400000, 'Asia/Shanghai')
    const to = localDay(nowMs + 86400000, 'Asia/Shanghai')
    const ov = analytics.overview(from, to)
    expect(ov.usage.requests).toBe(5)
    expect(ov.usage.reported).toBeGreaterThan(0)
    expect(ov.usage.sessions).toBe(1)

    const detail = analytics.sessionDetail(snap.runId!)
    expect(detail.tools).toBe(4)
    expect(detail.added).toBeGreaterThanOrEqual(1)
    expect(detail.removed).toBeGreaterThanOrEqual(1)
    expect(detail.rounds).toHaveLength(5)

    const csv = analytics.exportData(from, to, null, 'csv')
    expect(csv.split(/\r?\n/).length).toBe(6)
    const json = JSON.parse(analytics.exportData(from, to, null, 'json')) as { requests: unknown[] }
    expect(json.requests).toHaveLength(5)
  })

  it('10 WebRelayBridge.extractAssistantPayload extracts text and merged SSE usage', () => {
    const bridge = new WebRelayBridge()
    const sse = [
      'data: {"model":"gpt-4o","choices":[{"delta":{"content":"你好 "}}]}',
      'data: {"model":"gpt-4o","choices":[{"delta":{"content":"<kyson_done>ok</kyson_done>"}}],"usage":{"prompt_tokens":120,"completion_tokens":null}}',
      'data: {"model":"gpt-4o","choices":[],"usage":{"prompt_tokens":120,"completion_tokens":18,"total_tokens":138}}',
      'data: [DONE]'
    ].join('\n')

    const payload = bridge.extractAssistantPayload(sse)
    expect(payload).not.toBeNull()
    expect(payload?.text).toContain('<kyson_done>ok</kyson_done>')
    expect(payload?.usageFormat).toBe('openai-chat')
    expect(payload?.model).toBe('gpt-4o')
    expect(payload?.rawUsage).toMatchObject({
      prompt_tokens: 120,
      completion_tokens: 18,
      total_tokens: 138
    })
  })

  it('11 buildDemoRepository generates 365-day dataset with featured-session', () => {
    const nowMs = Date.UTC(2026, 11, 5, 9, 0, 0)
    const demo = buildDemoRepository('Asia/Shanghai', nowMs)
    cleanups.push(() => demo.close())

    const from = localDay(nowMs - 364 * 86400000, 'Asia/Shanghai')
    const to = localDay(nowMs + 86400000, 'Asia/Shanghai')
    const ov = demo.overview(from, to, null, null, true)
    expect(ov.demo).toBe(true)
    expect(ov.usage.requests).toBeGreaterThan(500)
    expect(ov.usage.reported).toBeGreaterThan(0)
    expect(ov.usage.estimated).toBeGreaterThan(0)
    expect(ov.usage.unknown_requests).toBeGreaterThan(0)

    const featured = demo.sessionDetail('featured-session')
    expect(featured.title).toBe('Refactor Agent Runtime')
    expect(featured.rounds).toHaveLength(4)
  })
})
