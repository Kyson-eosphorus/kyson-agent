import { mkdirSync } from 'fs'
import { dirname } from 'path'
import { DatabaseSync } from 'node:sqlite'
import type { RunStatus, TimelineEntry } from '../../shared/types'

export interface FileCheckpointRecord {
  id: number
  runId: string
  relPath: string
  existedBefore: boolean
  beforeSha256: string | null
  beforeContent: string | null
  afterSha256: string
  rolledBack: boolean
  createdAt: string
}

export interface StoredToolCall {
  runId: string
  callId: string
  toolName: string
  status: 'reserved' | 'done' | 'failed'
  resultJson: string | null
}

export class SqliteStore {
  private db: DatabaseSync

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL,
        turn INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tool_calls (
        run_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, call_id)
      );
      CREATE TABLE IF NOT EXISTS file_checkpoints (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        existed_before INTEGER NOT NULL,
        before_sha256 TEXT,
        before_content TEXT,
        after_sha256 TEXT NOT NULL,
        rolled_back INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv_config (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL
      );
    `)
  }

  upsertRun(id: string, goal: string, provider: string, status: RunStatus, turn: number): void {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO runs (id, goal, provider, status, turn, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           turn = excluded.turn,
           provider = excluded.provider,
           updated_at = excluded.updated_at`
      )
      .run(id, goal, provider, status, turn, now, now)
  }

  appendEvent(entry: TimelineEntry): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO events (id, run_id, seq, kind, title, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(entry.id, entry.runId, entry.seq, entry.kind, entry.title, entry.detail, entry.timestamp)
  }

  reserveToolCall(
    runId: string,
    callId: string,
    toolName: string
  ): { reserved: boolean; existing?: StoredToolCall } {
    const existingRow = this.db
      .prepare(
        `SELECT run_id, call_id, tool_name, status, result_json
         FROM tool_calls WHERE run_id = ? AND call_id = ?`
      )
      .get(runId, callId) as
      | {
          run_id: string
          call_id: string
          tool_name: string
          status: 'reserved' | 'done' | 'failed'
          result_json: string | null
        }
      | undefined

    if (existingRow) {
      return {
        reserved: false,
        existing: {
          runId: existingRow.run_id,
          callId: existingRow.call_id,
          toolName: existingRow.tool_name,
          status: existingRow.status,
          resultJson: existingRow.result_json
        }
      }
    }

    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO tool_calls (run_id, call_id, tool_name, status, result_json, updated_at)
         VALUES (?, ?, ?, 'reserved', NULL, ?)`
      )
      .run(runId, callId, toolName, now)

    return { reserved: true }
  }

  completeToolCall(runId: string, callId: string, success: boolean, resultJson: string): void {
    const now = new Date().toISOString()
    this.db
      .prepare(
        `UPDATE tool_calls SET status = ?, result_json = ?, updated_at = ?
         WHERE run_id = ? AND call_id = ?`
      )
      .run(success ? 'done' : 'failed', resultJson, now, runId, callId)
  }

  recordFileCheckpoint(params: {
    runId: string
    relPath: string
    existedBefore: boolean
    beforeSha256: string | null
    beforeContent: string | null
    afterSha256: string
  }): void {
    const existing = this.db
      .prepare(
        `SELECT id FROM file_checkpoints WHERE run_id = ? AND rel_path = ? AND rolled_back = 0 LIMIT 1`
      )
      .get(params.runId, params.relPath) as { id: number } | undefined

    if (existing) {
      this.db
        .prepare(`UPDATE file_checkpoints SET after_sha256 = ? WHERE id = ?`)
        .run(params.afterSha256, existing.id)
      return
    }

    this.db
      .prepare(
        `INSERT INTO file_checkpoints (run_id, rel_path, existed_before, before_sha256, before_content, after_sha256, rolled_back, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        params.runId,
        params.relPath,
        params.existedBefore ? 1 : 0,
        params.beforeSha256,
        params.beforeContent,
        params.afterSha256,
        new Date().toISOString()
      )
  }

  getCheckpointsForRun(runId: string): FileCheckpointRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, run_id, rel_path, existed_before, before_sha256, before_content, after_sha256, rolled_back, created_at
         FROM file_checkpoints WHERE run_id = ? AND rolled_back = 0 ORDER BY id DESC`
      )
      .all(runId) as Array<{
      id: number
      run_id: string
      rel_path: string
      existed_before: number
      before_sha256: string | null
      before_content: string | null
      after_sha256: string
      rolled_back: number
      created_at: string
    }>

    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      relPath: r.rel_path,
      existedBefore: r.existed_before === 1,
      beforeSha256: r.before_sha256,
      beforeContent: r.before_content,
      afterSha256: r.after_sha256,
      rolledBack: r.rolled_back === 1,
      createdAt: r.created_at
    }))
  }

  markCheckpointRolledBack(id: number): void {
    this.db.prepare(`UPDATE file_checkpoints SET rolled_back = 1 WHERE id = ?`).run(id)
  }

  getConfig<T>(key: string): T | null {
    const row = this.db
      .prepare(`SELECT value_json FROM kv_config WHERE key = ?`)
      .get(key) as { value_json: string } | undefined
    if (!row) return null
    try {
      return JSON.parse(row.value_json) as T
    } catch {
      return null
    }
  }

  setConfig(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO kv_config (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`
      )
      .run(key, JSON.stringify(value))
  }

  close(): void {
    this.db.close()
  }
}
