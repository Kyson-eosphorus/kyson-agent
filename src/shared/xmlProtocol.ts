import type {
  ParsedToolCall,
  SearchReplaceBlock,
  SkillInfo,
  ToolExecutionResult,
  ToolSchema
} from './types'

export interface ParsedModelResult {
  plainText: string
  toolCalls: ParsedToolCall[]
  doneSummary?: string
}

export const BUILTIN_TOOL_SCHEMAS: ToolSchema[] = [
  {
    name: 'workspace.list',
    description: '列出工作区目录内容',
    parametersHint: '<path>.</path>',
    risk: 'read'
  },
  {
    name: 'workspace.read',
    description: '按行读取工作区文件内容，返回带行号内容与 sha256',
    parametersHint: '<path>src/index.ts</path><offset>0</offset><limit>200</limit>',
    risk: 'read'
  },
  {
    name: 'workspace.search',
    description: '在工作区中搜索文本或代码关键词',
    parametersHint: '<query>keyword</query><path>.</path><ext>.ts</ext>',
    risk: 'read'
  },
  {
    name: 'workspace.edit',
    description: '使用 SEARCH/REPLACE 块对已有文件做局部精确修改（本地自动生成 Diff 待审查）',
    parametersHint:
      '<path>src/index.ts</path>\n<patch>\n<<<<<<< SEARCH\n旧代码片段\n=======\n新代码片段\n>>>>>>> REPLACE\n</patch>',
    risk: 'write'
  },
  {
    name: 'workspace.write',
    description: '新建文件或全量覆盖小文件',
    parametersHint: '<path>src/newFile.ts</path>\n<content>完整文件内容</content>',
    risk: 'write'
  },
  {
    name: 'workspace.read_image',
    description: '读取工作区内的图片（PNG/JPG/WEBP/GIF），自动作为图片附件传给你的视觉能力查看',
    parametersHint: '<path>source_pages/page_0013.png</path>',
    risk: 'read'
  },
  {
    name: 'skill.read',
    description: '按需读取已启用 Skill 目录内的 SKILL.md 或配套模板/脚本文档',
    parametersHint: '<name>scan2latex</name><file>SKILL.md</file>',
    risk: 'read'
  },
  {
    name: 'command.run',
    description: '在工作区指定目录下执行终端命令（如测试、构建、类型检查）',
    parametersHint: '<command>npm test</command><cwd>.</cwd>',
    risk: 'command'
  }
]

function extractTag(body: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i')
  const match = re.exec(body)
  return match ? match[1] : undefined
}

export function extractSearchReplaceBlocks(raw: string): SearchReplaceBlock[] {
  const normalized = raw.replace(/\r\n/g, '\n')
  const blocks: SearchReplaceBlock[] = []
  const blockRe = /<<<<<<< SEARCH\n([\s\S]*?)\n=======\n([\s\S]*?)\n>>>>>>> REPLACE/g
  let match: RegExpExecArray | null
  while ((match = blockRe.exec(normalized)) !== null) {
    blocks.push({
      search: match[1],
      replace: match[2]
    })
  }
  return blocks
}

export function applySearchReplaceBlocks(originalContent: string, blocks: SearchReplaceBlock[]): string {
  if (!blocks.length) {
    throw new Error('workspace.edit 缺少有效的 <<<<<<< SEARCH / ======= / >>>>>>> REPLACE 块')
  }

  const usesCRLF = originalContent.includes('\r\n')
  let working = originalContent

  for (let i = 0; i < blocks.length; i++) {
    const { search, replace } = blocks[i]
    if (!search) {
      throw new Error(`第 ${i + 1} 个 SEARCH 块不能为空`)
    }

    // 1. Exact match against working content
    const exactIdx = working.indexOf(search)
    if (exactIdx !== -1) {
      const secondIdx = working.indexOf(search, exactIdx + search.length)
      if (secondIdx !== -1) {
        throw new Error(`第 ${i + 1} 个 SEARCH 块在文件中匹配到多处，请补充更多上下文行使其唯一`)
      }
      const adaptedReplace = usesCRLF ? replace.replace(/\r?\n/g, '\r\n') : replace
      working = working.slice(0, exactIdx) + adaptedReplace + working.slice(exactIdx + search.length)
      continue
    }

    // 2. Fallback: LF-normalized exact match while preserving file EOL
    const workingLf = working.replace(/\r\n/g, '\n')
    const searchLf = search.replace(/\r\n/g, '\n')
    const replaceLf = replace.replace(/\r\n/g, '\n')
    const lfIdx = workingLf.indexOf(searchLf)
    if (lfIdx === -1) {
      throw new Error(
        `第 ${i + 1} 个 SEARCH 块未能在目标文件中找到精确匹配：\n${search.slice(0, 180)}`
      )
    }
    const secondLfIdx = workingLf.indexOf(searchLf, lfIdx + searchLf.length)
    if (secondLfIdx !== -1) {
      throw new Error(`第 ${i + 1} 个 SEARCH 块在文件中匹配到多处，请补充更多上下文行使其唯一`)
    }
    const updatedLf =
      workingLf.slice(0, lfIdx) + replaceLf + workingLf.slice(lfIdx + searchLf.length)
    working = usesCRLF ? updatedLf.replace(/\n/g, '\r\n') : updatedLf
  }

  return working
}

export function parseModelOutput(text: string, turn = 1): ParsedModelResult {
  const toolCalls: ParsedToolCall[] = []
  const callRe = /<kyson_tool_call\s+([^>]+)>([\s\S]*?)<\/kyson_tool_call>/gi
  let match: RegExpExecArray | null
  let index = 0

  while ((match = callRe.exec(text)) !== null) {
    index += 1
    const attrText = match[1]
    const body = match[2]
    const nameMatch = /name\s*=\s*["']([^"']+)["']/i.exec(attrText)
    const idMatch = /id\s*=\s*["']([^"']+)["']/i.exec(attrText)
    const name = (nameMatch?.[1] || '').trim()
    if (!name) continue

    const callId = idMatch?.[1]?.trim() || `t${turn}_c${index}`
    const args: Record<string, unknown> = {}
    let blocks: SearchReplaceBlock[] | undefined

    if (name === 'workspace.list') {
      args.path = (extractTag(body, 'path') ?? '.').trim()
    } else if (name === 'workspace.read') {
      args.path = (extractTag(body, 'path') ?? '').trim()
      const offsetRaw = extractTag(body, 'offset')
      const limitRaw = extractTag(body, 'limit')
      if (offsetRaw !== undefined) args.offset = Number(offsetRaw.trim()) || 0
      if (limitRaw !== undefined) args.limit = Number(limitRaw.trim()) || 200
    } else if (name === 'workspace.search') {
      args.query = (extractTag(body, 'query') ?? '').trim()
      args.path = (extractTag(body, 'path') ?? '.').trim()
      const ext = extractTag(body, 'ext')
      if (ext !== undefined) args.ext = ext.trim()
    } else if (name === 'workspace.write') {
      args.path = (extractTag(body, 'path') ?? '').trim()
      let content = extractTag(body, 'content') ?? ''
      if (content.startsWith('\r\n')) content = content.slice(2)
      else if (content.startsWith('\n')) content = content.slice(1)
      if (content.endsWith('\r\n')) content = content.slice(0, -2)
      else if (content.endsWith('\n')) content = content.slice(0, -1)
      args.content = content
    } else if (name === 'workspace.edit') {
      args.path = (extractTag(body, 'path') ?? '').trim()
      const patchRaw = extractTag(body, 'patch') ?? body
      blocks = extractSearchReplaceBlocks(patchRaw)
      args.blocks = blocks
    } else if (name === 'workspace.read_image') {
      args.path = (extractTag(body, 'path') ?? '').trim()
    } else if (name === 'skill.read') {
      args.name = (extractTag(body, 'name') ?? '').trim()
      args.file = (extractTag(body, 'file') ?? 'SKILL.md').trim() || 'SKILL.md'
    } else if (name === 'command.run') {
      args.command = (extractTag(body, 'command') ?? '').trim()
      args.cwd = (extractTag(body, 'cwd') ?? '.').trim()
    } else {
      const argsRaw = extractTag(body, 'args') ?? body.trim()
      if (argsRaw) {
        try {
          const parsed = JSON.parse(argsRaw)
          if (parsed && typeof parsed === 'object') {
            Object.assign(args, parsed)
          }
        } catch {
          args.raw = argsRaw
        }
      }
    }

    toolCalls.push({
      id: callId,
      name,
      args,
      blocks,
      rawXml: match[0]
    })
  }

  const doneMatch = /<kyson_done>([\s\S]*?)<\/kyson_done>/i.exec(text)
  const doneSummary = doneMatch ? doneMatch[1].trim() : undefined

  const plainText = text
    .replace(callRe, '')
    .replace(/<kyson_done>[\s\S]*?<\/kyson_done>/gi, '')
    .trim()

  return {
    plainText,
    toolCalls,
    doneSummary
  }
}

export function compileBootstrapPrompt(
  tools: ToolSchema[],
  workspaceRoot: string,
  checkpointSummary?: string,
  enabledSkills?: SkillInfo[]
): string {
  const toolLines = tools
    .map((t) => `- ${t.name} [${t.risk}]: ${t.description}\n  示例参数: ${t.parametersHint}`)
    .join('\n')

  const handoverSection = checkpointSummary
    ? `\n【上一会话接力上下文】\n${checkpointSummary}\n`
    : ''

  const skillsSection =
    enabledSkills && enabledSkills.length > 0
      ? [
          '',
          '【已启用 Skills 技能清单（命中相关任务时，请先调用 skill.read 读取完整 SKILL.md 步骤）】',
          ...enabledSkills.map(
            (s) => `- ${s.name}: ${s.description || '无描述'} (skill_dir: ${s.skillDir})`
          )
        ].join('\n')
      : ''

  return [
    '你是 Kyson Agent 的远端推理大脑。本地工作台负责在用户授权的 Workspace 内安全执行工具，并将真实结果通过 <kyson_tool_result> 返回给你。',
    `当前 Workspace 名称: ${workspaceRoot.replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'workspace'}`,
    handoverSection,
    '【工具调用协议（必须严格遵守 XML 格式，不要把代码塞进 JSON）】',
    '1. 需要调用工具时，输出一个或多个 <kyson_tool_call name="工具名">...</kyson_tool_call> 块，然后立即结束本轮回复等待 <kyson_tool_result>。',
    '2. 可把互不依赖的只读工具（list / read / search / read_image / skill.read）放在同一轮批量输出，以节省对话轮次。',
    '3. 修改已有文件请优先使用 workspace.edit 的 SEARCH/REPLACE 块，不要全量重写大文件；SEARCH 内容必须与你刚 read 到的原文完全一致。',
    '4. 如需视觉查看工作区内的图片（如渲染页面、网格裁图、编译结果），调用 workspace.read_image，本地会自动将图片作为附件传给你。',
    '5. 严禁编造执行结果或未读文件内容。任务全部完成且已验证后，输出 <kyson_done>完成摘要与验证结果</kyson_done>。',
    skillsSection,
    '',
    '【当前可用工具】',
    toolLines
  ]
    .filter(Boolean)
    .join('\n')
}

export function formatToolFeedback(
  runId: string,
  turn: number,
  results: ToolExecutionResult[],
  maxChars = 12000
): string {
  const parts = results.map((r) => {
    const header = `[call=${r.callId} tool=${r.toolName} success=${r.success} duration=${r.durationMs}ms]`
    let body = r.success ? r.output : `ERROR: ${r.error || r.output}`
    const perItemBudget = Math.max(1200, Math.floor(maxChars / Math.max(1, results.length)))
    if (body.length > perItemBudget) {
      const head = Math.floor(perItemBudget * 0.7)
      const tail = perItemBudget - head - 80
      body =
        body.slice(0, head) +
        `\n... [已截断 ${body.length - head - tail} 字符${r.logPath ? `，完整日志见 ${r.logPath}` : ''}] ...\n` +
        body.slice(body.length - tail)
    }
    return `${header}\n${body}`
  })

  return [
    `<kyson_tool_result run_id="${runId}" turn="${turn}">`,
    parts.join('\n\n---\n\n'),
    '</kyson_tool_result>',
    '请根据以上真实工具结果继续。如需继续操作请输出 <kyson_tool_call>；若任务已完成请输出 <kyson_done>摘要</kyson_done>。'
  ].join('\n')
}
