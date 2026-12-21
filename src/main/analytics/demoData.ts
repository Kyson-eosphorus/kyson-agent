import type { NormalizedUsage } from '../../shared/analyticsTypes'
import { UsageRepository } from './repository'
import { normalize, unknown } from './usage'

let cachedDemoRepo: UsageRepository | null = null

export function buildDemoRepository(timezone = 'Asia/Shanghai', nowMs = Date.now()): UsageRepository {
  const repo = new UsageRepository(':memory:', timezone)
  let seed = 41276
  const rand = (): number => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296)
  const integer = (a: number, b: number): number => a + Math.floor(rand() * (b - a + 1))

  const dayMs = 86400000
  const start = nowMs - 364 * dayMs
  const projects = ['Agent Core', 'Workspace UI', 'MCP Toolkit']
  const models = ['Claude', 'GPT', 'Gemini'] as const
  const titles = ['Review code', 'Refactor module', 'Debug tests', 'Build feature', 'Inspect project']

  let n = 0
  let activity = 0

  function emit(
    sessionId: string,
    workspaceId: string,
    startedMs: number,
    model: (typeof models)[number],
    i: number,
    o: number,
    source: 'reported' | 'estimated' | 'unknown',
    status: 'completed' | 'failed' = 'completed'
  ): string {
    const id = `demo-req-${++n}`
    const format =
      model === 'Claude'
        ? 'anthropic-messages'
        : model === 'GPT'
          ? 'openai-responses'
          : 'gemini-generate'

    let usage: NormalizedUsage
    if (source === 'unknown') {
      usage = unknown('demo-missing')
    } else if (source === 'estimated') {
      usage = {
        source: 'estimated',
        input: i,
        output: o,
        total: i + o,
        cachedRead: null,
        cachedWrite: null,
        reasoning: null,
        method: 'visible:synthetic-demo',
        note: 'Illustrative synthetic estimate'
      }
    } else if (model === 'Claude') {
      const read = Math.floor(i * 0.3)
      const write = Math.floor(i * 0.06)
      usage = normalize(format, {
        input_tokens: i - read - write,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: write,
        output_tokens: o
      })
    } else if (model === 'GPT') {
      usage = normalize(format, {
        input_tokens: i,
        output_tokens: o,
        total_tokens: i + o,
        input_tokens_details: { cached_tokens: Math.floor(i * 0.35) },
        output_tokens_details: { reasoning_tokens: Math.floor(o * 0.15) }
      })
    } else {
      usage = normalize(format, {
        promptTokenCount: i,
        candidatesTokenCount: o - Math.floor(o * 0.2),
        thoughtsTokenCount: Math.floor(o * 0.2),
        totalTokenCount: i + o,
        cachedContentTokenCount: Math.floor(i * 0.25)
      })
    }

    repo.record(
      {
        request_id: id,
        session_id: sessionId,
        workspace_id: workspaceId,
        task_id: sessionId,
        provider: `Demo ${model}`,
        model,
        started_ms: startedMs,
        ended_ms: startedMs + integer(1500, 18000),
        status,
        revision: 0
      },
      usage
    )
    return id
  }

  function evt(
    sessionId: string,
    workspaceId: string,
    happenedMs: number,
    kind: 'tool_completed' | 'file_changed',
    added = 0,
    removed = 0
  ): void {
    repo.recordActivity({
      event_id: `demo-act-${++activity}`,
      session_id: sessionId,
      workspace_id: workspaceId,
      task_id: sessionId,
      happened_ms: happenedMs,
      kind,
      added,
      removed
    })
  }

  for (let d = 0; d < 365; d++) {
    const base = start + d * dayMs
    if (rand() < 0.29) continue
    const count = integer(1, 3)
    for (let s = 0; s < count; s++) {
      const sid = `demo-session-${d}-${s}`
      const w = projects[integer(0, 2)]
      const model = models[integer(0, 2)]
      const title = `${titles[integer(0, 4)]} · ${w}`
      repo.upsertSessionMeta(sid, title, w, base)
      const rounds = integer(1, 7)
      for (let k = 0; k < rounds; k++) {
        const t = base + integer(0, 3) * 3600000 + s * 600000 + k * 60000
        const i = integer(700, 18000) + k * integer(500, 2500)
        const o = integer(150, 3600)
        const q = rand()
        const source = q < 0.07 ? 'unknown' : q < 0.27 ? 'estimated' : 'reported'
        emit(sid, w, t, model, i, o, source, rand() < 0.05 ? 'failed' : 'completed')
        const toolCount = integer(1, 4)
        for (let j = 0; j < toolCount; j++) {
          evt(sid, w, t + 1000 + j * 100, 'tool_completed')
        }
        if (rand() < 0.5) {
          evt(sid, w, t + 20000, 'file_changed', integer(2, 150), integer(0, 60))
        }
      }
    }
  }

  const featuredId = 'featured-session'
  const featuredWs = 'Agent Core'
  const featuredBase = nowMs - 1800 * 1000
  repo.upsertSessionMeta(featuredId, 'Refactor Agent Runtime', featuredWs, featuredBase)
  const featuredRounds: Array<[number, number]> = [
    [2480, 820],
    [6820, 1420],
    [12640, 2860],
    [18240, 3120]
  ]
  const featuredTools = [3, 5, 8, 6]
  const featuredLines: Array<[number, number]> = [
    [56, 14],
    [118, 32],
    [182, 40],
    [96, 18]
  ]
  featuredRounds.forEach(([i, o], k) => {
    const t = featuredBase + k * 120000
    emit(featuredId, featuredWs, t, 'GPT', i, o, k === 1 ? 'estimated' : 'reported')
    for (let j = 0; j < featuredTools[k]; j++) {
      evt(featuredId, featuredWs, t + 1000 + j * 100, 'tool_completed')
    }
    evt(featuredId, featuredWs, t + 20000, 'file_changed', featuredLines[k][0], featuredLines[k][1])
  })

  return repo
}

export function getDemoRepository(timezone = 'Asia/Shanghai'): UsageRepository {
  if (!cachedDemoRepo || cachedDemoRepo.timezone !== timezone) {
    cachedDemoRepo?.close()
    cachedDemoRepo = buildDemoRepository(timezone)
  }
  return cachedDemoRepo
}
