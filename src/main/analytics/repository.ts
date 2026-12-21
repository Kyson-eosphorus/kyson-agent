import { mkdirSync } from 'fs'
import { dirname } from 'path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ActivityEventInput,
  AnalyticsOverview,
  AnalyticsRoundRow,
  DailyActivityRow,
  DailyUsageRow,
  ModelUsageRow,
  NormalizedUsage,
  SessionDetailResult,
  SessionUsageRow,
  UsageAggregate,
  UsageAttemptMeta
} from '../../shared/analyticsTypes'
import { localDay } from './usage'

const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS usage_events (
  request_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  started_ms INTEGER NOT NULL CHECK(started_ms>=0),
  ended_ms INTEGER NOT NULL CHECK(ended_ms>=started_ms),
  day TEXT NOT NULL,
  timezone TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled')),
  revision INTEGER NOT NULL CHECK(revision>=0),
  source TEXT NOT NULL CHECK(source IN ('reported','estimated','unknown')),
  input_tokens INTEGER CHECK(input_tokens>=0),
  output_tokens INTEGER CHECK(output_tokens>=0),
  total_tokens INTEGER CHECK(total_tokens>=0),
  cached_read INTEGER CHECK(cached_read>=0),
  cached_write INTEGER CHECK(cached_write>=0),
  reasoning_tokens INTEGER CHECK(reasoning_tokens>=0),
  method TEXT NOT NULL,
  note TEXT NOT NULL,
  CHECK ((source='unknown' AND total_tokens IS NULL) OR
         (source<>'unknown' AND total_tokens IS NOT NULL)),
  CHECK (input_tokens IS NULL OR output_tokens IS NULL OR
         total_tokens = input_tokens + output_tokens)
) STRICT;
CREATE INDEX IF NOT EXISTS usage_day ON usage_events(timezone,day);
CREATE INDEX IF NOT EXISTS usage_session ON usage_events(session_id,started_ms);
CREATE INDEX IF NOT EXISTS usage_workspace_day ON usage_events(workspace_id,timezone,day);

CREATE TABLE IF NOT EXISTS activity_events (
  event_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  happened_ms INTEGER NOT NULL CHECK(happened_ms>=0),
  day TEXT NOT NULL,
  timezone TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('tool_completed','file_changed')),
  added INTEGER NOT NULL DEFAULT 0 CHECK(added>=0),
  removed INTEGER NOT NULL DEFAULT 0 CHECK(removed>=0),
  CHECK(kind='file_changed' OR (added=0 AND removed=0))
) STRICT;
CREATE INDEX IF NOT EXISTS activity_day ON activity_events(timezone,day);
CREATE INDEX IF NOT EXISTS activity_session ON activity_events(session_id);

CREATE TABLE IF NOT EXISTS session_meta (
  session_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  updated_ms INTEGER NOT NULL CHECK(updated_ms>=0)
) STRICT;

CREATE TABLE IF NOT EXISTS analytics_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
`

const safeCount = (x: unknown): x is number =>
  typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
const nullableCount = (x: unknown): x is number | null => x === null || safeCount(x)

const QUALITY_RANK: Record<string, number> = { unknown: 0, estimated: 1, reported: 2 }
const META_IDS = ['request_id', 'session_id', 'workspace_id', 'task_id', 'provider', 'model'] as const
const RANK_SQL = `CASE source WHEN 'reported' THEN 2 WHEN 'estimated' THEN 1 ELSE 0 END`

const AGGREGATE_SQL = `
  COUNT(*) AS requests,
  COUNT(DISTINCT session_id) AS sessions,
  COALESCE(SUM(CASE WHEN source='reported' THEN total_tokens ELSE 0 END), 0) AS reported,
  COALESCE(SUM(CASE WHEN source='estimated' THEN total_tokens ELSE 0 END), 0) AS estimated,
  COALESCE(SUM(CASE WHEN source='unknown' THEN 1 ELSE 0 END), 0) AS unknown_requests,
  COALESCE(SUM(CASE WHEN source<>'unknown' THEN 1 ELSE 0 END), 0) AS known_requests,
  COALESCE(SUM(CASE WHEN source='reported' THEN 1 ELSE 0 END), 0) AS reported_requests,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(CASE WHEN total_tokens IS NOT NULL AND input_tokens IS NULL THEN total_tokens ELSE 0 END), 0) AS unsplit_tokens,
  SUM(CASE WHEN source='reported' THEN cached_read ELSE NULL END) AS cached_read,
  SUM(CASE WHEN source='reported' THEN reasoning_tokens ELSE NULL END) AS reasoning_tokens
`

function csvEscape(val: unknown): string {
  const s = val == null ? '' : String(val)
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

export class UsageRepository {
  readonly db: DatabaseSync
  readonly timezone: string

  constructor(dbPath: string, timezone = 'Asia/Shanghai') {
    localDay(0, timezone) // validate IANA timezone before opening
    this.timezone = timezone
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    }
    this.db.exec(SCHEMA_SQL)
    this.db.prepare("INSERT OR IGNORE INTO analytics_settings VALUES ('timezone', ?)").run(timezone)
    const row = this.db
      .prepare("SELECT value FROM analytics_settings WHERE key='timezone'")
      .get() as { value: string }
    if (row.value !== timezone) {
      this.db.close()
      throw new Error('Reporting timezone change requires explicit rebucketing migration')
    }
  }

  upsertSessionMeta(sessionId: string, title: string, workspaceId: string, updatedMs = Date.now()): void {
    if (!sessionId || sessionId.length > 200) return
    const safeTitle = (title || sessionId).trim().slice(0, 120)
    const safeWs = (workspaceId || 'workspace').trim().slice(0, 200)
    this.db
      .prepare(
        `INSERT INTO session_meta (session_id, title, workspace_id, updated_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           title = excluded.title,
           workspace_id = excluded.workspace_id,
           updated_ms = excluded.updated_ms`
      )
      .run(sessionId, safeTitle, safeWs, Math.max(0, Math.floor(updatedMs)))
  }

  record(meta: UsageAttemptMeta, u: NormalizedUsage): number {
    if (
      META_IDS.some(
        (k) => typeof meta[k] !== 'string' || !meta[k].trim() || meta[k].length > 200
      ) ||
      !safeCount(meta.started_ms) ||
      !safeCount(meta.ended_ms) ||
      meta.ended_ms < meta.started_ms ||
      !safeCount(meta.revision) ||
      !['completed', 'failed', 'cancelled'].includes(meta.status) ||
      !Object.hasOwn(QUALITY_RANK, u.source) ||
      ![u.input, u.output, u.total, u.cachedRead, u.cachedWrite, u.reasoning].every(nullableCount) ||
      (u.source === 'unknown') !== (u.total === null) ||
      (u.input === null) !== (u.output === null) ||
      (u.input !== null && (!safeCount(u.input + u.output!) || u.input + u.output! !== u.total)) ||
      typeof u.method !== 'string' ||
      u.method.length > 200 ||
      typeof u.note !== 'string' ||
      u.note.length > 400
    ) {
      throw new Error('Invalid usage event')
    }

    if (
      (u.cachedRead !== null && (u.input === null || u.cachedRead > u.input)) ||
      (u.cachedWrite !== null &&
        (u.input === null || u.cachedWrite > u.input - (u.cachedRead ?? 0))) ||
      (u.reasoning !== null && (u.output === null || u.reasoning > u.output))
    ) {
      throw new Error('Invalid subset')
    }

    if (u.source !== 'reported' && [u.cachedRead, u.cachedWrite, u.reasoning].some((x) => x !== null)) {
      throw new Error('Unknown/estimated subsets cannot be asserted')
    }

    const day = localDay(meta.started_ms, this.timezone)
    const old = this.db
      .prepare('SELECT * FROM usage_events WHERE request_id = ?')
      .get(meta.request_id) as Record<string, unknown> | undefined

    if (old) {
      const immutableCols = [...META_IDS, 'started_ms', 'ended_ms', 'status'] as const
      if (immutableCols.some((k) => old[k] !== meta[k])) {
        throw new Error('Immutable attempt metadata conflict')
      }
    }

    const fields = [
      ...META_IDS,
      'started_ms',
      'ended_ms',
      'day',
      'timezone',
      'status',
      'revision',
      'source',
      'input_tokens',
      'output_tokens',
      'total_tokens',
      'cached_read',
      'cached_write',
      'reasoning_tokens',
      'method',
      'note'
    ]
    const values = [
      ...META_IDS.map((k) => meta[k]),
      meta.started_ms,
      meta.ended_ms,
      day,
      this.timezone,
      meta.status,
      meta.revision,
      u.source,
      u.input,
      u.output,
      u.total,
      u.cachedRead,
      u.cachedWrite,
      u.reasoning,
      u.method,
      u.note
    ]

    const excludedRank = RANK_SQL.replaceAll('source', 'excluded.source')
    const currentRank = RANK_SQL.replaceAll('source', 'usage_events.source')
    const updateCols = fields.slice(11).map((k) => `${k} = excluded.${k}`).join(', ')
    const immutableWhere = [...META_IDS.slice(1), 'started_ms', 'ended_ms', 'status']
      .map((k) => `usage_events.${k} = excluded.${k}`)
      .join(' AND ')

    const res = this.db
      .prepare(
        `INSERT INTO usage_events (${fields.join(', ')})
         VALUES (${fields.map(() => '?').join(', ')})
         ON CONFLICT(request_id) DO UPDATE SET ${updateCols}
         WHERE ${immutableWhere}
           AND ((${excludedRank}) > (${currentRank})
             OR (excluded.source = usage_events.source AND excluded.revision > usage_events.revision))`
      )
      .run(...values)

    return Number(res.changes)
  }

  recordActivity(e: ActivityEventInput): number {
    const reqKeys = ['event_id', 'session_id', 'workspace_id', 'task_id'] as const
    if (
      reqKeys.some((k) => typeof e[k] !== 'string' || !e[k] || e[k].length > 200) ||
      !safeCount(e.happened_ms) ||
      !['tool_completed', 'file_changed'].includes(e.kind) ||
      !safeCount(e.added ?? 0) ||
      !safeCount(e.removed ?? 0) ||
      (e.kind === 'tool_completed' && ((e.added ?? 0) !== 0 || (e.removed ?? 0) !== 0))
    ) {
      throw new Error('Invalid activity event')
    }

    const res = this.db
      .prepare(
        `INSERT INTO activity_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO NOTHING`
      )
      .run(
        e.event_id,
        e.session_id,
        e.workspace_id,
        e.task_id,
        e.happened_ms,
        localDay(e.happened_ms, this.timezone),
        this.timezone,
        e.kind,
        e.added ?? 0,
        e.removed ?? 0
      )
    return Number(res.changes)
  }

  private buildFilterArgs(
    from: string,
    to: string,
    workspace: string | null = null,
    session: string | null = null
  ): [string, string, string, string | null, string | null, string | null, string | null] {
    const valid = (d: string): boolean =>
      typeof d === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(d) &&
      Number.isFinite(Date.parse(`${d}T00:00:00Z`)) &&
      new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d

    if (
      !valid(from) ||
      !valid(to) ||
      from >= to ||
      (Date.parse(to) - Date.parse(from)) / 86400000 > 366 ||
      [workspace, session].some((v) => v !== null && (typeof v !== 'string' || v.length > 200))
    ) {
      throw new Error('Invalid report range/filter')
    }

    return [this.timezone, from, to, workspace, workspace, session, session]
  }

  overview(
    from: string,
    to: string,
    workspace: string | null = null,
    session: string | null = null,
    demo = false
  ): AnalyticsOverview {
    const args = this.buildFilterArgs(from, to, workspace, session)
    const where =
      'timezone = ? AND day >= ? AND day < ? AND (? IS NULL OR workspace_id = ?) AND (? IS NULL OR session_id = ?)'

    const usage = this.db
      .prepare(`SELECT ${AGGREGATE_SQL} FROM usage_events WHERE ${where}`)
      .get(...args) as unknown as UsageAggregate

    const days = this.db
      .prepare(`SELECT day, ${AGGREGATE_SQL} FROM usage_events WHERE ${where} GROUP BY day ORDER BY day`)
      .all(...args) as unknown as DailyUsageRow[]

    const models = this.db
      .prepare(
        `SELECT provider, model, ${AGGREGATE_SQL} FROM usage_events WHERE ${where}
         GROUP BY provider, model ORDER BY reported + estimated DESC`
      )
      .all(...args) as unknown as ModelUsageRow[]

    const rawSessions = this.db
      .prepare(
        `SELECT agg.session_id, agg.workspace_id, m.title,
                agg.requests, agg.sessions, agg.reported, agg.estimated,
                agg.unknown_requests, agg.known_requests, agg.reported_requests,
                agg.input_tokens, agg.output_tokens, agg.unsplit_tokens,
                agg.cached_read, agg.reasoning_tokens
         FROM (
           SELECT session_id, MAX(workspace_id) AS workspace_id, MAX(started_ms) AS last_started_ms, ${AGGREGATE_SQL}
           FROM usage_events
           WHERE ${where}
           GROUP BY session_id
         ) agg
         LEFT JOIN session_meta m ON m.session_id = agg.session_id
         ORDER BY agg.reported + agg.estimated DESC, agg.last_started_ms DESC`
      )
      .all(...args) as unknown as SessionUsageRow[]

    const activity = this.db
      .prepare(
        `SELECT day,
                COUNT(*) FILTER(WHERE kind = 'tool_completed') AS tools,
                COUNT(*) FILTER(WHERE kind = 'file_changed') AS file_events,
                COALESCE(SUM(added), 0) AS added,
                COALESCE(SUM(removed), 0) AS removed
         FROM activity_events WHERE ${where}
         GROUP BY day ORDER BY day`
      )
      .all(...args) as unknown as DailyActivityRow[]

    const wsRows = this.db
      .prepare(
        `SELECT DISTINCT workspace_id FROM usage_events WHERE timezone = ?
         UNION
         SELECT DISTINCT workspace_id FROM activity_events WHERE timezone = ?
         ORDER BY workspace_id`
      )
      .all(this.timezone, this.timezone) as Array<{ workspace_id: string }>

    return {
      demo,
      timezone: this.timezone,
      from,
      to,
      workspaces: wsRows.map((r) => r.workspace_id),
      usage,
      days,
      models,
      sessions: rawSessions,
      activity
    }
  }

  rounds(sessionId: string): AnalyticsRoundRow[] {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) {
      throw new Error('Invalid session')
    }
    return this.db
      .prepare(
        `SELECT request_id, day, provider, model, source, status,
                input_tokens, output_tokens, total_tokens,
                cached_read, cached_write, reasoning_tokens,
                method, note, started_ms, ended_ms
         FROM usage_events WHERE session_id = ?
         ORDER BY started_ms ASC, request_id ASC`
      )
      .all(sessionId) as unknown as AnalyticsRoundRow[]
  }

  sessionDetail(sessionId: string): SessionDetailResult {
    const rounds = this.rounds(sessionId)
    const usage = this.db
      .prepare(`SELECT ${AGGREGATE_SQL} FROM usage_events WHERE session_id = ?`)
      .get(sessionId) as unknown as UsageAggregate

    const act = this.db
      .prepare(
        `SELECT COUNT(*) FILTER(WHERE kind = 'tool_completed') AS tools,
                COALESCE(SUM(added), 0) AS added,
                COALESCE(SUM(removed), 0) AS removed,
                MAX(workspace_id) AS workspace_id
         FROM activity_events WHERE session_id = ?`
      )
      .get(sessionId) as { tools: number; added: number; removed: number; workspace_id: string | null }

    const meta = this.db
      .prepare(`SELECT title, workspace_id FROM session_meta WHERE session_id = ?`)
      .get(sessionId) as { title: string; workspace_id: string } | undefined

    const wsFallback = this.db
      .prepare(`SELECT workspace_id FROM usage_events WHERE session_id = ? LIMIT 1`)
      .get(sessionId) as { workspace_id: string } | undefined

    return {
      sessionId,
      title: meta?.title || sessionId,
      workspaceId: meta?.workspace_id || wsFallback?.workspace_id || act.workspace_id || '',
      usage,
      tools: Number(act.tools || 0),
      added: Number(act.added || 0),
      removed: Number(act.removed || 0),
      rounds
    }
  }

  exportData(
    from: string,
    to: string,
    workspace: string | null,
    format: 'json' | 'csv'
  ): string {
    const args = this.buildFilterArgs(from, to, workspace, null)
    const where =
      'timezone = ? AND day >= ? AND day < ? AND (? IS NULL OR workspace_id = ?) AND (? IS NULL OR session_id = ?)'

    const rows = this.db
      .prepare(
        `SELECT request_id, session_id, workspace_id, task_id, provider, model,
                day, timezone, status, source, input_tokens, output_tokens,
                total_tokens, cached_read, cached_write, reasoning_tokens,
                method, started_ms, ended_ms
         FROM usage_events WHERE ${where}
         ORDER BY started_ms ASC`
      )
      .all(...args) as Array<Record<string, unknown>>

    if (format === 'json') {
      return JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          timezone: this.timezone,
          from,
          to,
          workspace,
          overview: this.overview(from, to, workspace),
          requests: rows
        },
        null,
        2
      )
    }

    const headers = [
      'request_id',
      'session_id',
      'workspace_id',
      'provider',
      'model',
      'day',
      'status',
      'source',
      'input_tokens',
      'output_tokens',
      'total_tokens',
      'cached_read',
      'cached_write',
      'reasoning_tokens',
      'method',
      'started_ms',
      'ended_ms'
    ]
    const lines = [headers.join(',')]
    for (const r of rows) {
      lines.push(headers.map((h) => csvEscape(r[h])).join(','))
    }
    return lines.join('\n')
  }

  clearAll(): void {
    this.db.exec('DELETE FROM usage_events; DELETE FROM activity_events; DELETE FROM session_meta;')
  }

  close(): void {
    this.db.close()
  }
}
