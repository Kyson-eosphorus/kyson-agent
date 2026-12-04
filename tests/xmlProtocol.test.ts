import { describe, expect, it } from 'vitest'
import {
  applySearchReplaceBlocks,
  compileBootstrapPrompt,
  formatToolFeedback,
  parseModelOutput,
  BUILTIN_TOOL_SCHEMAS
} from '../src/shared/xmlProtocol'

describe('xmlProtocol', () => {
  it('parses batched tool calls with multibyte Chinese text and SEARCH/REPLACE blocks', () => {
    const raw = `
我先查看目录，同时修改中文注释。
<kyson_tool_call name="workspace.list" id="c1">
<path>src</path>
</kyson_tool_call>
<kyson_tool_call name="workspace.edit" id="c2">
<path>src/demo.ts</path>
<patch>
<<<<<<< SEARCH
export function add(a: number, b: number) {
  return a - b // 故意写错
}
=======
export function add(a: number, b: number) {
  return a + b // 已修复中文注释
}
>>>>>>> REPLACE
</patch>
</kyson_tool_call>
`
    const parsed = parseModelOutput(raw, 1)
    expect(parsed.toolCalls).toHaveLength(2)
    expect(parsed.toolCalls[0]).toMatchObject({
      id: 'c1',
      name: 'workspace.list',
      args: { path: 'src' }
    })
    expect(parsed.toolCalls[1].name).toBe('workspace.edit')
    expect(parsed.toolCalls[1].blocks).toHaveLength(1)
    expect(parsed.toolCalls[1].blocks?.[0].replace).toContain('已修复中文注释')
  })

  it('normalizes CRLF while preserving file line endings', () => {
    const crlfFile = 'line1\r\nfunction foo() {\r\n  return 1\r\n}\r\n'
    const updated = applySearchReplaceBlocks(crlfFile, [
      {
        search: 'function foo() {\n  return 1\n}',
        replace: 'function foo() {\n  return 42\n}'
      }
    ])
    expect(updated).toBe('line1\r\nfunction foo() {\r\n  return 42\r\n}\r\n')
  })

  it('throws descriptive error when SEARCH block does not match', () => {
    expect(() =>
      applySearchReplaceBlocks('const a = 1\n', [{ search: 'const b = 2', replace: 'const b = 3' }])
    ).toThrow(/未能在目标文件中找到精确匹配/)
  })

  it('parses <kyson_done> and formats bounded tool feedback', () => {
    const parsed = parseModelOutput('<kyson_done>全部测试通过</kyson_done>', 2)
    expect(parsed.toolCalls).toHaveLength(0)
    expect(parsed.doneSummary).toBe('全部测试通过')

    const longOutput = 'A'.repeat(5000)
    const fb = formatToolFeedback(
      'run_1',
      2,
      [
        {
          callId: 'c1',
          toolName: 'command.run',
          success: true,
          summary: 'ok',
          output: longOutput,
          logPath: '.kyson-agent/logs/c1.log',
          durationMs: 120
        }
      ],
      1600
    )
    expect(fb).toContain('已截断')
    expect(fb).toContain('.kyson-agent/logs/c1.log')
    const prompt = compileBootstrapPrompt(BUILTIN_TOOL_SCHEMAS, 'd:\\work\\demo')
    expect(prompt).toContain('workspace.edit')
  })
})
