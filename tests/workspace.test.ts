import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SqliteStore } from '../src/main/store/sqliteStore'
import { WorkspaceManager } from '../src/main/workspace/workspaceManager'

describe('WorkspaceManager & safe rollback', () => {
  let root: string
  let store: SqliteStore
  let ws: WorkspaceManager

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kyson-ws-'))
    store = new SqliteStore(join(root, '.kyson-agent', 'state.sqlite'))
    ws = new WorkspaceManager(root)
    writeFileSync(join(root, 'app.ts'), 'export const val = 1\n', 'utf8')
    writeFileSync(join(root, '.env'), 'SECRET=12345\n', 'utf8')
  })

  afterEach(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('blocks path traversal, UNC paths, and sensitive .env reads', () => {
    expect(() => ws.resolveSafePath('../outside.txt')).toThrow(/越界/)
    expect(() => ws.resolveSafePath('\\\\server\\share\\file.txt')).toThrow(/UNC/)
    expect(() => ws.readFile('.env')).toThrow(/敏感凭据/)
  })

  it('stages unified diff without writing disk until applied, and guards against concurrent edits', () => {
    const staged = ws.stageEdit('app.ts', [
      { search: 'export const val = 1', replace: 'export const val = 2' }
    ])
    expect(staged.unifiedDiff).toContain('-export const val = 1')
    expect(staged.unifiedDiff).toContain('+export const val = 2')
    // Disk untouched before approval
    expect(readFileSync(join(root, 'app.ts'), 'utf8')).toBe('export const val = 1\n')

    // Simulate external edit before apply
    writeFileSync(join(root, 'app.ts'), 'export const val = 999\n', 'utf8')
    expect(() => ws.applyStagedChange('run_1', staged, store)).toThrow(/哈希不匹配/)
  })

  it('rolls back unmodified task changes and preserves subsequent user edits', () => {
    const stagedApp = ws.stageEdit('app.ts', [
      { search: 'export const val = 1', replace: 'export const val = 2' }
    ])
    ws.applyStagedChange('run_rb', stagedApp, store)

    const stagedNew = ws.stageWrite('created.txt', 'hello\n')
    ws.applyStagedChange('run_rb', stagedNew, store)

    // User edits app.ts AFTER the task wrote it
    writeFileSync(join(root, 'app.ts'), 'export const val = 777 // user edit\n', 'utf8')

    const report = ws.rollbackRun('run_rb', store)
    expect(report.removedNewFiles).toEqual(['created.txt'])
    expect(report.skippedDueToUserEdit).toHaveLength(1)
    expect(report.skippedDueToUserEdit[0].path).toBe('app.ts')
    expect(readFileSync(join(root, 'app.ts'), 'utf8')).toContain('user edit')
  })
})
