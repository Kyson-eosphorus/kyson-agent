import { randomUUID } from 'crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'path'
import type { AttachmentKind, ChatAttachment, SkillInfo } from '../../shared/types'

const IMAGE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
}

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.txt',
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.py',
  '.tex',
  '.sty',
  '.cls',
  '.yaml',
  '.yml',
  '.css',
  '.html',
  '.xml',
  '.csv',
  '.sh',
  '.bat',
  '.ps1',
  '.sql',
  '.toml',
  '.ini'
])

export function getImageMimeType(filePath: string): string | null {
  return IMAGE_MIME_MAP[extname(filePath).toLowerCase()] ?? null
}

function guessMimeType(filePath: string): string {
  const imgMime = getImageMimeType(filePath)
  if (imgMime) return imgMime
  const ext = extname(filePath).toLowerCase()
  if (ext === '.pdf') return 'application/pdf'
  if (ext === '.json') return 'application/json'
  if (ext === '.md') return 'text/markdown'
  if (TEXT_EXTENSIONS.has(ext)) return 'text/plain'
  return 'application/octet-stream'
}

function parseSkillFrontmatter(raw: string, fallbackName: string): {
  name: string
  description: string
} {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { name: fallbackName, description: '' }
  }
  const endIdx = normalized.indexOf('\n---', 4)
  if (endIdx === -1) {
    return { name: fallbackName, description: '' }
  }
  const header = normalized.slice(4, endIdx)
  let name = fallbackName
  let description = ''
  for (const line of header.split('\n')) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim())
    if (!m) continue
    const key = m[1].toLowerCase()
    const val = m[2].trim().replace(/^["']|["']$/g, '')
    if (key === 'name' && val) name = val
    else if (key === 'description' && val) description = val
  }
  return { name, description }
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  const b = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir
  const t = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath
  return t === b || t.startsWith(b.endsWith(sep) ? b : b + sep)
}

export class SkillManager {
  private lastDiscovered: SkillInfo[] = []

  discover(
    workspaceRoot: string,
    customDirs: string[] = [],
    disabledIds: string[] = []
  ): SkillInfo[] {
    const disabled = new Set(disabledIds)
    const seenDirs = new Set<string>()
    const results: SkillInfo[] = []

    const addSkillDir = (skillDirCandidate: string, source: SkillInfo['source']): void => {
      const skillFileCandidate = join(skillDirCandidate, 'SKILL.md')
      if (!existsSync(skillFileCandidate)) return
      let realSkillDir: string
      let realSkillFile: string
      try {
        realSkillDir = realpathSync(skillDirCandidate)
        realSkillFile = realpathSync(skillFileCandidate)
      } catch {
        return
      }
      const key = process.platform === 'win32' ? realSkillDir.toLowerCase() : realSkillDir
      if (seenDirs.has(key)) return
      seenDirs.add(key)

      let raw = ''
      try {
        raw = readFileSync(realSkillFile, 'utf8')
      } catch {
        return
      }
      const folderName = basename(realSkillDir)
      const meta = parseSkillFrontmatter(raw, folderName)
      const id = meta.name
      results.push({
        id,
        name: meta.name,
        description: meta.description,
        skillDir: realSkillDir,
        skillFile: realSkillFile,
        source,
        enabled: !disabled.has(id)
      })
    }

    const scanContainer = (containerDir: string, source: SkillInfo['source']): void => {
      if (!existsSync(containerDir)) return
      let entries: string[] = []
      try {
        entries = readdirSync(containerDir)
      } catch {
        return
      }
      for (const entry of entries) {
        const sub = join(containerDir, entry)
        try {
          if (statSync(sub).isDirectory()) {
            addSkillDir(sub, source)
          }
        } catch {
          // skip unreadable entry
        }
      }
    }

    // 1. Workspace local .agents/skills
    scanContainer(join(workspaceRoot, '.agents', 'skills'), 'workspace')

    // 2. Parent .agents/skills (e.g., d:\AntigravityChat\.agents\skills when workspace is d:\AntigravityChat\workspace)
    const parent = dirname(resolve(workspaceRoot))
    if (parent && parent !== resolve(workspaceRoot)) {
      scanContainer(join(parent, '.agents', 'skills'), 'parent')
    }

    // 3. User-imported custom paths (either a skill dir or direct SKILL.md path)
    for (const custom of customDirs) {
      if (!custom || !existsSync(custom)) continue
      try {
        const st = statSync(custom)
        if (st.isFile() && basename(custom).toLowerCase() === 'skill.md') {
          addSkillDir(dirname(custom), 'custom')
        } else if (st.isDirectory()) {
          if (existsSync(join(custom, 'SKILL.md'))) {
            addSkillDir(custom, 'custom')
          } else {
            scanContainer(custom, 'custom')
          }
        }
      } catch {
        // skip
      }
    }

    this.lastDiscovered = results
    return results
  }

  getEnabledSkills(
    workspaceRoot: string,
    customDirs: string[] = [],
    disabledIds: string[] = []
  ): SkillInfo[] {
    return this.discover(workspaceRoot, customDirs, disabledIds).filter((s) => s.enabled)
  }

  readSkillFile(
    skillNameOrId: string,
    relFile = 'SKILL.md',
    options?: { allowDisabled?: boolean }
  ): { skill: SkillInfo; relFile: string; content: string; absPath: string } {
    const needle = skillNameOrId.trim().toLowerCase()
    const skill = this.lastDiscovered.find(
      (s) => s.id.toLowerCase() === needle || s.name.toLowerCase() === needle
    )
    if (!skill) {
      throw new Error(`未找到已发现的 Skill: ${skillNameOrId}`)
    }
    if (!options?.allowDisabled && !skill.enabled) {
      throw new Error(`Skill "${skill.name}" 当前处于禁用状态，请先在 Skills 面板启用`)
    }

    const safeRel = (relFile || 'SKILL.md').replace(/\\/g, '/').trim()
    const candidate = resolve(skill.skillDir, safeRel)
    if (!existsSync(candidate)) {
      throw new Error(`Skill "${skill.name}" 内不存在文件: ${safeRel}`)
    }
    const realTarget = realpathSync(candidate)
    if (!isInsideDir(skill.skillDir, realTarget)) {
      throw new Error(`禁止越出 Skill 目录访问文件: ${safeRel}`)
    }
    const st = statSync(realTarget)
    if (!st.isFile()) {
      throw new Error(`目标不是文件: ${safeRel}`)
    }
    const buf = readFileSync(realTarget)
    if (buf.includes(0)) {
      throw new Error(`Skill 文件为二进制格式，无法作为文本读取: ${safeRel}`)
    }
    return {
      skill,
      relFile: relative(skill.skillDir, realTarget).replace(/\\/g, '/'),
      content: buf.toString('utf8'),
      absPath: realTarget
    }
  }

  inspectAttachment(absPath: string, workspaceRoot: string): ChatAttachment {
    const resolved = resolve(absPath)
    if (!existsSync(resolved)) {
      throw new Error(`附件文件不存在: ${absPath}`)
    }
    const st = statSync(resolved)
    if (!st.isFile()) {
      throw new Error(`只能附加文件，不能附加目录: ${absPath}`)
    }

    const name = basename(resolved)
    const ext = extname(resolved).toLowerCase()
    const mimeType = guessMimeType(resolved)
    const imgMime = getImageMimeType(resolved)

    let kind: AttachmentKind = 'file'
    let previewDataUrl: string | undefined
    let skillDir: string | undefined

    if (imgMime) {
      kind = 'image'
      if (st.size <= 10 * 1024 * 1024) {
        const b64 = readFileSync(resolved).toString('base64')
        previewDataUrl = `data:${imgMime};base64,${b64}`
      }
    } else if (name.toLowerCase() === 'skill.md') {
      kind = 'skill'
      skillDir = dirname(resolved)
    } else if (TEXT_EXTENSIONS.has(ext)) {
      kind = 'text'
    }

    let relPath: string | undefined
    try {
      const realRoot = realpathSync(workspaceRoot)
      const realFile = realpathSync(resolved)
      if (isInsideDir(realRoot, realFile)) {
        relPath = relative(realRoot, realFile).replace(/\\/g, '/')
      }
    } catch {
      // ignore if workspace doesn't exist yet
    }

    return {
      id: `att_${randomUUID().slice(0, 10)}`,
      name,
      absPath: resolved,
      relPath,
      kind,
      mimeType,
      size: st.size,
      previewDataUrl,
      skillDir
    }
  }
}
