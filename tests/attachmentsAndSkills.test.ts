import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppConfig, ModelEvent, ModelRequest, ProviderCapabilities } from '../src/shared/types'
import { BUILTIN_TOOL_SCHEMAS, compileBootstrapPrompt, parseModelOutput } from '../src/shared/xmlProtocol'
import { McpHost } from '../src/main/mcp/mcpHost'
import type { ProviderAdapter } from '../src/main/providers/provider'
import { AgentRuntime } from '../src/main/runtime/agentRuntime'
import { SkillManager } from '../src/main/skills/skillManager'
import { SqliteStore } from '../src/main/store/sqliteStore'
import { CommandRunner } from '../src/main/terminal/commandRunner'
import { WorkspaceManager } from '../src/main/workspace/workspaceManager'

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex'
)

describe('Attachments, Skills & workspace.read_image', () => {
  const dirs: string[] = []
  const makeTemp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'kyson-skill-'))
    dirs.push(d)
    return d
  }

  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('discovers workspace + parent skills, parses frontmatter, blocks path traversal, and inspects attachments', () => {
    const parent = makeTemp()
    const wsRoot = join(parent, 'workspace')
    const parentSkillDir = join(parent, '.agents', 'skills', 'scan2latex')
    const wsSkillDir = join(wsRoot, '.agents', 'skills', 'demo-skill')
    mkdirSync(parentSkillDir, { recursive: true })
    mkdirSync(wsSkillDir, { recursive: true })

    writeFileSync(
      join(parentSkillDir, 'SKILL.md'),
      '---\nname: scan2latex\ndescription: "扫描PDF转XeLaTeX"\n---\n# scan2latex\nSTEP_BODY\n',
      'utf8'
    )
    writeFileSync(join(parentSkillDir, 'template.tex'), '\\documentclass{ctexbook}\n', 'utf8')
    writeFileSync(
      join(wsSkillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: "工作区技能"\n---\n# demo\n',
      'utf8'
    )
    writeFileSync(join(wsRoot, 'page.png'), TINY_PNG)
    writeFileSync(join(wsRoot, 'book.pdf'), Buffer.from('%PDF-1.4\n'))

    const sm = new SkillManager()
    const discovered = sm.discover(wsRoot, [], ['demo-skill'])
    expect(discovered.map((s) => s.name)).toContain('scan2latex')
    expect(discovered.map((s) => s.name)).toContain('demo-skill')
    expect(discovered.find((s) => s.name === 'scan2latex')?.enabled).toBe(true)
    expect(discovered.find((s) => s.name === 'demo-skill')?.enabled).toBe(false)

    const tpl = sm.readSkillFile('scan2latex', 'template.tex')
    expect(tpl.content).toContain('ctexbook')
    expect(() => sm.readSkillFile('scan2latex', '../outside.txt')).toThrow()
    expect(() => sm.readSkillFile('demo-skill', 'SKILL.md')).toThrow(/禁用/)

    const imgAtt = sm.inspectAttachment(join(wsRoot, 'page.png'), wsRoot)
    expect(imgAtt.kind).toBe('image')
    expect(imgAtt.mimeType).toBe('image/png')
    expect(imgAtt.previewDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(imgAtt.relPath).toBe('page.png')

    const skillAtt = sm.inspectAttachment(join(parentSkillDir, 'SKILL.md'), wsRoot)
    expect(skillAtt.kind).toBe('skill')
    expect(skillAtt.skillDir).toContain('scan2latex')

    const pdfAtt = sm.inspectAttachment(join(wsRoot, 'book.pdf'), wsRoot)
    expect(pdfAtt.kind).toBe('file')
  })

  it('WorkspaceManager.readImage validates image extension and workspace sandbox', () => {
    const root = makeTemp()
    writeFileSync(join(root, 'shot.png'), TINY_PNG)
    writeFileSync(join(root, 'notes.txt'), 'not an image', 'utf8')
    const ws = new WorkspaceManager(root)

    const img = ws.readImage('shot.png')
    expect(img.mimeType).toBe('image/png')
    expect(img.dataUrl).toMatch(/^data:image\/png;base64,/)
    expect(() => ws.readImage('notes.txt')).toThrow(/不支持的图片格式/)
    expect(() => ws.readImage('../escape.png')).toThrow(/越界/)
  })

  it('xmlProtocol parses workspace.read_image, skill.read, and injects enabled skills in bootstrap', () => {
    const parsed = parseModelOutput(
      [
        '<kyson_tool_call name="skill.read"><name>scan2latex</name><file>template.tex</file></kyson_tool_call>',
        '<kyson_tool_call name="workspace.read_image"><path>source_pages/page_0013.png</path></kyson_tool_call>'
      ].join('\n'),
      1
    )
    expect(parsed.toolCalls).toHaveLength(2)
    expect(parsed.toolCalls[0]).toMatchObject({
      name: 'skill.read',
      args: { name: 'scan2latex', file: 'template.tex' }
    })
    expect(parsed.toolCalls[1]).toMatchObject({
      name: 'workspace.read_image',
      args: { path: 'source_pages/page_0013.png' }
    })

    const prompt = compileBootstrapPrompt(BUILTIN_TOOL_SCHEMAS, 'd:\\work\\book', undefined, [
      {
        id: 'scan2latex',
        name: 'scan2latex',
        description: '扫描PDF转XeLaTeX',
        skillDir: 'd:\\skills\\scan2latex',
        skillFile: 'd:\\skills\\scan2latex\\SKILL.md',
        source: 'parent',
        enabled: true
      }
    ])
    expect(prompt).toContain('scan2latex')
    expect(prompt).toContain('skill.read')
    expect(prompt).toContain('workspace.read_image')
  })

  it('AgentRuntime forwards user attachments & tool read_image images to next model turn and web relay callback', async () => {
    const parent = makeTemp()
    const wsRoot = join(parent, 'ws')
    const skillDir = join(wsRoot, '.agents', 'skills', 'scan2latex')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: scan2latex\ndescription: "demo"\n---\nFOLLOW_ME\n',
      'utf8'
    )
    writeFileSync(join(wsRoot, 'p1.png'), TINY_PNG)

    const store = new SqliteStore(join(wsRoot, '.kyson-agent', 'state.sqlite'))
    const ws = new WorkspaceManager(wsRoot)
    const sm = new SkillManager()
    const mcp = new McpHost()
    const runner = new CommandRunner()

    const capturedRequests: ModelRequest[] = []
    const scripted: ProviderAdapter = {
      id: 'scripted',
      capabilities(): ProviderCapabilities {
        return { streaming: false, nativeTools: false, cancel: true, resume: false, maxContext: 64000 }
      },
      async *stream(req: ModelRequest): AsyncGenerator<ModelEvent> {
        capturedRequests.push({
          ...req,
          messages: req.messages.map((m) => ({
            ...m,
            images: m.images ? [...m.images] : undefined
          }))
        })
        if (req.turn === 1) {
          yield {
            type: 'done',
            rawText: [
              '<kyson_tool_call name="skill.read"><name>scan2latex</name></kyson_tool_call>',
              '<kyson_tool_call name="workspace.read_image"><path>p1.png</path></kyson_tool_call>'
            ].join('\n')
          }
        } else {
          yield { type: 'done', rawText: '<kyson_done>已看到附件图片和 Skill</kyson_done>' }
        }
      }
    }

    const cfg: AppConfig = {
      workspaceRoot: wsRoot,
      uiMode: 'native-chat',
      provider: 'scripted' as AppConfig['provider'],
      relayUrl: '',
      relayAutoBridge: false,
      relayApiPatterns: [],
      apiBaseUrl: '',
      apiKey: '',
      apiModel: '',
      autoApproveRead: true,
      autoApproveEdits: false,
      safeCommandPrefixes: [],
      maxTurns: 10,
      maxConsecutiveErrors: 3,
      commandTimeoutSec: 20,
      mcpServers: []
    }

    const runtime = new AgentRuntime({
      store,
      workspace: ws,
      mcpHost: mcp,
      commandRunner: runner,
      getConfig: () => cfg,
      skillManager: sm
    })
    runtime.registerProvider(scripted)

    try {
      const imgAtt = sm.inspectAttachment(join(wsRoot, 'p1.png'), wsRoot)
      const skillAtt = sm.inspectAttachment(join(skillDir, 'SKILL.md'), wsRoot)

      const snap = await runtime.startTask('处理这本书', undefined, [imgAtt, skillAtt])
      expect(snap.status).toBe('COMPLETED')
      expect(capturedRequests).toHaveLength(2)
      // Turn 1 received user's attached image and inlined SKILL.md
      expect(capturedRequests[0].messages[1].images?.[0]?.mimeType).toBe('image/png')
      expect(capturedRequests[0].messages[1].content).toContain('FOLLOW_ME')
      // Turn 2 received tool-loaded image from workspace.read_image + skill.read output
      const turn2Feedback = capturedRequests[1].messages[capturedRequests[1].messages.length - 1]
      expect(turn2Feedback.content).toContain('FOLLOW_ME')
      expect(turn2Feedback.images?.[0]?.mimeType).toBe('image/png')

      // Also verify web-relay callback receives attachment file paths
      const webCalls: Array<{ text: string; paths?: string[] }> = []
      cfg.provider = 'web-relay'
      cfg.relayAutoBridge = true
      const webRuntime = new AgentRuntime({
        store,
        workspace: ws,
        mcpHost: mcp,
        commandRunner: runner,
        getConfig: () => cfg,
        skillManager: sm,
        onSendWebMessage: async (text, attachmentPaths) => {
          webCalls.push({ text, paths: attachmentPaths })
          return { sent: true, attachedCount: attachmentPaths?.length ?? 0 }
        }
      })
      await webRuntime.startTask('发给网页端', undefined, [imgAtt, skillAtt])
      expect(webCalls).toHaveLength(1)
      expect(webCalls[0].paths).toEqual([imgAtt.absPath, skillAtt.absPath])
    } finally {
      store.close()
    }
  })
})
