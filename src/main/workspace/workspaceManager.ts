import { createHash, randomUUID } from 'crypto'
import { spawn } from 'child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { createTwoFilesPatch } from 'diff'
import type { RollbackReport, SearchReplaceBlock, WorkspaceEntry } from '../../shared/types'
import { applySearchReplaceBlocks } from '../../shared/xmlProtocol'
import { getImageMimeType } from '../skills/skillManager'
import type { SqliteStore } from '../store/sqliteStore'

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.kyson-agent',
  '.toolchain',
  'dist',
  'out',
  '__pycache__',
  '.venv',
  'venv'
])

const SENSITIVE_BASENAME_PATTERNS = [
  /^\.env(\..+)?$/i,
  /^id_rsa(\.pub)?$/i,
  /^id_ed25519(\.pub)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.pfx$/i,
  /credentials.*\.json$/i
]

export interface StagedFileChange {
  relPath: string
  absPath: string
  existedBefore: boolean
  beforeSha256: string | null
  beforeContent: string | null
  afterContent: string
  afterSha256: string
  unifiedDiff: string
}

export function sha256Text(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex')
}

export function isSensitivePath(relPath: string): boolean {
  const name = basename(relPath)
  if (SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(name))) return true
  const normalized = relPath.replace(/\\/g, '/').toLowerCase()
  return normalized.includes('/.ssh/') || normalized.startsWith('.ssh/')
}

export class WorkspaceManager {
  private workspaceRoot: string

  constructor(workspaceRoot: string) {
    this.workspaceRoot = resolve(workspaceRoot)
  }

  getRoot(): string {
    return this.workspaceRoot
  }

  setRoot(nextRoot: string): void {
    this.workspaceRoot = resolve(nextRoot)
  }

  private getRealRoot(): string {
    if (!existsSync(this.workspaceRoot)) {
      throw new Error(`Workspace 不存在: ${this.workspaceRoot}`)
    }
    return realpathSync(this.workspaceRoot)
  }

  private isInsideRoot(realRoot: string, candidateReal: string): boolean {
    const rootNorm = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
    const candNorm = process.platform === 'win32' ? candidateReal.toLowerCase() : candidateReal
    return candNorm === rootNorm || candNorm.startsWith(rootNorm.endsWith(sep) ? rootNorm : rootNorm + sep)
  }

  resolveSafePath(inputPath = '.', options: { allowRoot?: boolean } = {}): {
    absPath: string
    relPath: string
  } {
    const realRoot = this.getRealRoot()
    const raw = (inputPath || '.').trim()
    if (raw.startsWith('\\\\') || raw.startsWith('//')) {
      throw new Error(`禁止访问 UNC 网络路径: ${inputPath}`)
    }

    const candidate = isAbsolute(raw) ? resolve(raw) : resolve(realRoot, raw)
    const allowRoot = options.allowRoot ?? true

    // Walk up until we find an existing ancestor so symlinks/junctions are checked via realpath
    let cursor = candidate
    const missingSegments: string[] = []
    while (!existsSync(cursor)) {
      const parent = dirname(cursor)
      if (parent === cursor) break
      missingSegments.unshift(basename(cursor))
      cursor = parent
    }

    if (!existsSync(cursor)) {
      throw new Error(`路径无法解析: ${inputPath}`)
    }

    // Also inspect lstat on existing path itself if it's a symlink
    if (existsSync(candidate)) {
      const lst = lstatSync(candidate)
      if (lst.isSymbolicLink()) {
        const realLink = realpathSync(candidate)
        if (!this.isInsideRoot(realRoot, realLink)) {
          throw new Error(`符号链接指向 Workspace 外部，已拒绝: ${inputPath}`)
        }
      }
    }

    const realAncestor = realpathSync(cursor)
    const reconstructed = join(realAncestor, ...missingSegments)
    if (!this.isInsideRoot(realRoot, reconstructed)) {
      throw new Error(`路径越界，禁止访问 Workspace 外文件: ${inputPath}`)
    }

    const rel = relative(realRoot, reconstructed).replace(/\\/g, '/') || '.'
    if (!allowRoot && rel === '.') {
      throw new Error('该操作不能直接作用于 Workspace 根目录')
    }
    return { absPath: reconstructed, relPath: rel }
  }

  listDir(relOrAbsPath = '.', depth = 2): WorkspaceEntry[] {
    const { absPath, relPath } = this.resolveSafePath(relOrAbsPath, { allowRoot: true })
    if (!statSync(absPath).isDirectory()) {
      throw new Error(`目录不存在: ${relPath}`)
    }
    return this.readTree(absPath, depth)
  }

  private readTree(dirAbs: string, depth: number): WorkspaceEntry[] {
    const realRoot = this.getRealRoot()
    const dirents = readdirSync(dirAbs, { withFileTypes: true })
    const entries: WorkspaceEntry[] = []

    for (const d of dirents) {
      if (SKIP_DIRS.has(d.name)) continue
      const childAbs = join(dirAbs, d.name)
      const rel = relative(realRoot, childAbs).replace(/\\/g, '/')
      let isDir = d.isDirectory()
      let size = 0
      try {
        const st = statSync(childAbs)
        isDir = st.isDirectory()
        size = isDir ? 0 : st.size
      } catch {
        continue
      }
      const entry: WorkspaceEntry = {
        name: d.name,
        relPath: rel,
        isDir,
        size
      }
      if (isDir && depth > 1) {
        entry.children = this.readTree(childAbs, depth - 1)
      }
      entries.push(entry)
    }

    entries.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return entries.slice(0, 400)
  }

  readFile(
    inputPath: string,
    offset = 0,
    limit = 240,
    options: { allowSensitive?: boolean } = {}
  ): {
    relPath: string
    sha256: string
    totalLines: number
    offset: number
    returnedLines: number
    content: string
    numberedContent: string
  } {
    const { absPath, relPath } = this.resolveSafePath(inputPath, { allowRoot: false })
    if (!options.allowSensitive && isSensitivePath(relPath)) {
      throw new Error(`拒绝自动读取敏感凭据文件: ${relPath}`)
    }
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`文件不存在: ${relPath}`)
    }
    const buf = readFileSync(absPath)
    if (buf.includes(0)) {
      throw new Error(`文件为二进制格式，无法按文本读取: ${relPath}`)
    }
    const fullText = buf.toString('utf8')
    const lines = fullText.split(/\r?\n/)
    const safeOffset = Math.max(0, offset)
    const safeLimit = limit > 0 ? limit : 240
    const slice = lines.slice(safeOffset, safeOffset + safeLimit)
    const numbered = slice.map((line, idx) => `${safeOffset + idx + 1}| ${line}`).join('\n')

    return {
      relPath,
      sha256: sha256Text(buf),
      totalLines: lines.length,
      offset: safeOffset,
      returnedLines: slice.length,
      content: slice.join('\n'),
      numberedContent: numbered
    }
  }

  readImage(inputPath: string): {
    relPath: string
    absPath: string
    mimeType: string
    size: number
    dataUrl: string
  } {
    const { absPath, relPath } = this.resolveSafePath(inputPath, { allowRoot: false })
    if (isSensitivePath(relPath)) {
      throw new Error(`拒绝读取敏感路径文件: ${relPath}`)
    }
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`图片文件不存在: ${relPath}`)
    }
    const mimeType = getImageMimeType(absPath)
    if (!mimeType) {
      throw new Error(`不支持的图片格式（支持 PNG/JPG/WEBP/GIF）: ${relPath}`)
    }
    const buf = readFileSync(absPath)
    if (buf.length > 15 * 1024 * 1024) {
      throw new Error(`图片超过 15MB 限制: ${relPath} (${buf.length} bytes)`)
    }
    return {
      relPath,
      absPath,
      mimeType,
      size: buf.length,
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`
    }
  }

  async searchFiles(
    query: string,
    inputPath = '.',
    ext = '',
    maxResults = 60
  ): Promise<{ matches: Array<{ path: string; line: number; text: string }>; usedRipgrep: boolean }> {
    if (!query.trim()) {
      throw new Error('搜索关键词不能为空')
    }
    const { absPath } = this.resolveSafePath(inputPath, { allowRoot: true })
    const rgExe = this.findRipgrep()
    if (rgExe) {
      try {
        const matches = await this.searchWithRipgrep(rgExe, absPath, query, ext, maxResults)
        return { matches, usedRipgrep: true }
      } catch {
        // fallback cleanly to pure Node walker
      }
    }
    const matches = this.searchWithNodeWalker(absPath, query, ext, maxResults)
    return { matches, usedRipgrep: false }
  }

  private findRipgrep(): string | null {
    const bundled = 'D:\\XiaochuanAgent\\xiaochuan-agent\\resources\\tools\\ripgrep\\rg.exe'
    if (existsSync(bundled)) return bundled
    return null
  }

  private searchWithRipgrep(
    rgExe: string,
    dirAbs: string,
    query: string,
    ext: string,
    maxResults: number
  ): Promise<Array<{ path: string; line: number; text: string }>> {
    return new Promise((resolvePromise, rejectPromise) => {
      const realRoot = this.getRealRoot()
      const args = ['--line-number', '--no-heading', '--fixed-strings', '--smart-case']
      if (ext) {
        const cleanExt = ext.startsWith('.') ? `*${ext}` : `*.${ext}`
        args.push('--glob', cleanExt)
      }
      for (const skip of SKIP_DIRS) {
        args.push('--glob', `!${skip}/**`)
      }
      args.push('--', query, dirAbs)

      const child = spawn(rgExe, args, { windowsHide: true })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => {
        out += d.toString('utf8')
      })
      child.stderr.on('data', (d) => {
        err += d.toString('utf8')
      })
      child.on('error', rejectPromise)
      child.on('close', (code) => {
        if (code !== 0 && code !== 1) {
          rejectPromise(new Error(err || `rg exited with ${code}`))
          return
        }
        const matches: Array<{ path: string; line: number; text: string }> = []
        for (const line of out.split(/\r?\n/)) {
          if (!line) continue
          // Windows paths contain C:\..., so match :<digits>:
          const m = /^(.*?):(\d+):(.*)$/.exec(line)
          if (!m) continue
          const rel = relative(realRoot, m[1]).replace(/\\/g, '/')
          if (isSensitivePath(rel)) continue
          matches.push({
            path: rel,
            line: Number(m[2]),
            text: m[3].trim().slice(0, 260)
          })
          if (matches.length >= maxResults) break
        }
        resolvePromise(matches)
      })
    })
  }

  private searchWithNodeWalker(
    dirAbs: string,
    query: string,
    ext: string,
    maxResults: number
  ): Array<{ path: string; line: number; text: string }> {
    const realRoot = this.getRealRoot()
    const needle = query.toLowerCase()
    const matches: Array<{ path: string; line: number; text: string }> = []

    const walk = (current: string): void => {
      if (matches.length >= maxResults) return
      let items: string[] = []
      try {
        items = readdirSync(current)
      } catch {
        return
      }
      for (const name of items) {
        if (matches.length >= maxResults) return
        if (SKIP_DIRS.has(name)) continue
        const full = join(current, name)
        let st
        try {
          st = statSync(full)
        } catch {
          continue
        }
        if (st.isDirectory()) {
          walk(full)
          continue
        }
        if (ext && !name.toLowerCase().endsWith(ext.toLowerCase())) continue
        if (st.size > 1_500_000) continue
        const rel = relative(realRoot, full).replace(/\\/g, '/')
        if (isSensitivePath(rel)) continue
        let buf: Buffer
        try {
          buf = readFileSync(full)
        } catch {
          continue
        }
        if (buf.includes(0)) continue
        const lines = buf.toString('utf8').split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].toLowerCase().includes(needle)) {
            matches.push({
              path: rel,
              line: i + 1,
              text: lines[i].trim().slice(0, 260)
            })
            if (matches.length >= maxResults) return
          }
        }
      }
    }

    walk(dirAbs)
    return matches
  }

  stageEdit(inputPath: string, blocks: SearchReplaceBlock[]): StagedFileChange {
    const { absPath, relPath } = this.resolveSafePath(inputPath, { allowRoot: false })
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`待修改文件不存在: ${relPath}`)
    }
    const beforeBuf = readFileSync(absPath)
    if (beforeBuf.includes(0)) {
      throw new Error(`二进制文件不允许文本编辑: ${relPath}`)
    }
    const beforeContent = beforeBuf.toString('utf8')
    const beforeSha256 = sha256Text(beforeBuf)
    const afterContent = applySearchReplaceBlocks(beforeContent, blocks)
    const afterSha256 = sha256Text(Buffer.from(afterContent, 'utf8'))
    const unifiedDiff = createTwoFilesPatch(
      `a/${relPath}`,
      `b/${relPath}`,
      beforeContent,
      afterContent,
      'before',
      'proposed'
    )

    return {
      relPath,
      absPath,
      existedBefore: true,
      beforeSha256,
      beforeContent,
      afterContent,
      afterSha256,
      unifiedDiff
    }
  }

  stageWrite(inputPath: string, content: string): StagedFileChange {
    const { absPath, relPath } = this.resolveSafePath(inputPath, { allowRoot: false })
    const existedBefore = existsSync(absPath)
    let beforeContent: string | null = null
    let beforeSha256: string | null = null
    if (existedBefore) {
      const buf = readFileSync(absPath)
      beforeContent = buf.toString('utf8')
      beforeSha256 = sha256Text(buf)
    }
    const afterSha256 = sha256Text(Buffer.from(content, 'utf8'))
    const unifiedDiff = createTwoFilesPatch(
      `a/${relPath}`,
      `b/${relPath}`,
      beforeContent ?? '',
      content,
      existedBefore ? 'before' : 'nonexistent',
      'proposed'
    )

    return {
      relPath,
      absPath,
      existedBefore,
      beforeSha256,
      beforeContent,
      afterContent: content,
      afterSha256,
      unifiedDiff
    }
  }

  applyStagedChange(runId: string, staged: StagedFileChange, store: SqliteStore): {
    relPath: string
    afterSha256: string
    bytesWritten: number
  } {
    // Re-validate path right before writing (TOCTOU guard)
    const { absPath, relPath } = this.resolveSafePath(staged.relPath, { allowRoot: false })
    const existsNow = existsSync(absPath)
    if (staged.existedBefore) {
      if (!existsNow) {
        throw new Error(`文件在审查期间被删除，已中止写入: ${relPath}`)
      }
      const currentSha = sha256Text(readFileSync(absPath))
      if (currentSha !== staged.beforeSha256) {
        throw new Error(`文件在审批期间发生外部变更（哈希不匹配），请重新读取后再修改: ${relPath}`)
      }
    } else if (existsNow) {
      throw new Error(`文件在审查期间已被其他操作创建，已中止覆盖: ${relPath}`)
    }

    store.recordFileCheckpoint({
      runId,
      relPath,
      existedBefore: staged.existedBefore,
      beforeSha256: staged.beforeSha256,
      beforeContent: staged.beforeContent,
      afterSha256: staged.afterSha256
    })

    mkdirSync(dirname(absPath), { recursive: true })
    const tmpPath = join(dirname(absPath), `.${basename(absPath)}.${randomUUID().slice(0, 8)}.tmp`)
    const outBuf = Buffer.from(staged.afterContent, 'utf8')
    writeFileSync(tmpPath, outBuf)
    renameSync(tmpPath, absPath)

    return {
      relPath,
      afterSha256: staged.afterSha256,
      bytesWritten: outBuf.length
    }
  }

  rollbackRun(runId: string, store: SqliteStore): RollbackReport {
    const checkpoints = store.getCheckpointsForRun(runId)
    const restored: string[] = []
    const removedNewFiles: string[] = []
    const skippedDueToUserEdit: Array<{ path: string; reason: string }> = []

    for (const cp of checkpoints) {
      try {
        const { absPath, relPath } = this.resolveSafePath(cp.relPath, { allowRoot: false })
        const existsNow = existsSync(absPath)
        if (!existsNow) {
          skippedDueToUserEdit.push({
            path: relPath,
            reason: '文件当前不存在，可能已被用户手动删除'
          })
          continue
        }
        const currentSha = sha256Text(readFileSync(absPath))
        if (currentSha !== cp.afterSha256) {
          skippedDueToUserEdit.push({
            path: relPath,
            reason: '检测到用户在该任务之后又编辑了此文件，已保留用户修改'
          })
          continue
        }

        if (cp.existedBefore) {
          const tmpPath = join(dirname(absPath), `.${basename(absPath)}.rb.${randomUUID().slice(0, 6)}.tmp`)
          writeFileSync(tmpPath, Buffer.from(cp.beforeContent ?? '', 'utf8'))
          renameSync(tmpPath, absPath)
          restored.push(relPath)
        } else {
          unlinkSync(absPath)
          removedNewFiles.push(relPath)
        }
        store.markCheckpointRolledBack(cp.id)
      } catch (err) {
        skippedDueToUserEdit.push({
          path: cp.relPath,
          reason: err instanceof Error ? err.message : String(err)
        })
      }
    }

    return {
      runId,
      restored,
      removedNewFiles,
      skippedDueToUserEdit
    }
  }
}
