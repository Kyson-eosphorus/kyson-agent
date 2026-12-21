import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import type { ModelEvent, ModelRequest, ProviderCapabilities } from '../../shared/types'
import { parseModelOutput } from '../../shared/xmlProtocol'
import type { ProviderAdapter } from './provider'

async function* emitStreamedXml(
  xmlText: string,
  request: ModelRequest,
  signal: AbortSignal
): AsyncGenerator<ModelEvent> {
  const chunkSize = 24
  for (let i = 0; i < xmlText.length; i += chunkSize) {
    if (signal.aborted) return
    const delta = xmlText.slice(i, i + chunkSize)
    yield { type: 'text.delta', delta }
    await new Promise((r) => setTimeout(r, 8))
  }
  const parsed = parseModelOutput(xmlText, request.turn)
  for (const call of parsed.toolCalls) {
    yield { type: 'tool.complete', call }
  }
  const inputChars = request.messages.reduce((acc, m) => acc + m.content.length, 0)
  const inputTokens = Math.max(240, Math.round(inputChars / 2.6))
  const outputTokens = Math.max(60, Math.round(xmlText.length / 2.6))
  yield {
    type: 'usage',
    format: 'openai-responses',
    model: 'mock-agent-v1',
    rawUsage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
      input_tokens_details: { cached_tokens: Math.floor(inputTokens * 0.3) },
      output_tokens_details: { reasoning_tokens: Math.floor(outputTokens * 0.15) }
    }
  }
  yield { type: 'done', summary: parsed.doneSummary, rawText: xmlText }
}

/**
 * Deterministic Mock Provider for offline end-to-end verification & demos.
 * Inspects workspace files and simulates realistic Read -> Edit -> Test -> Done loops.
 */
export class MockProvider implements ProviderAdapter {
  readonly id = 'mock'

  capabilities(): ProviderCapabilities {
    return {
      streaming: true,
      nativeTools: false,
      cancel: true,
      resume: true,
      maxContext: 128000
    }
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent> {
    if (request.turn === 1) {
      const text = [
        '我先查看当前 Workspace 的目录结构，确认需要检查和修复的文件。',
        '<kyson_tool_call name="workspace.list">',
        '<path>.</path>',
        '</kyson_tool_call>'
      ].join('\n')
      yield* emitStreamedXml(text, request, signal)
      return
    }

    if (request.turn === 2) {
      const files = this.safeListFiles(request.workspaceRoot)
      const target =
        files.find((f) => f === 'math.js' || f === 'src/math.js' || f === 'index.js' || f === 'src/index.ts') ||
        files.find((f) => f.endsWith('.js') || f.endsWith('.ts') || f.endsWith('.py')) ||
        files[0]

      if (!target) {
        const text = [
          '当前 Workspace 为空，我先创建一个示例脚本并随后验证。',
          '<kyson_tool_call name="workspace.write">',
          '<path>hello_kyson.js</path>',
          '<content>',
          'console.log("Kyson Agent Mock OK")',
          '</content>',
          '</kyson_tool_call>'
        ].join('\n')
        yield* emitStreamedXml(text, request, signal)
        return
      }

      const text = [
        `我发现了目标文件 \`${target}\`，先读取它的内容。`,
        '<kyson_tool_call name="workspace.read">',
        `<path>${target}</path>`,
        '<offset>0</offset>',
        '<limit>120</limit>',
        '</kyson_tool_call>'
      ].join('\n')
      yield* emitStreamedXml(text, request, signal)
      return
    }

    if (request.turn === 3) {
      const files = this.safeListFiles(request.workspaceRoot)
      const buggy = files.find((f) => {
        if (!f.endsWith('.js') && !f.endsWith('.ts')) return false
        try {
          const content = readFileSync(join(request.workspaceRoot, f), 'utf8')
          return content.includes('return a - b')
        } catch {
          return false
        }
      })

      if (buggy) {
        const text = [
          `我在 \`${buggy}\` 中定位到加法函数错误地写成了 \`return a - b\`，现在提交局部 SEARCH/REPLACE 补丁等待你的审批：`,
          '<kyson_tool_call name="workspace.edit">',
          `<path>${buggy}</path>`,
          '<patch>',
          '<<<<<<< SEARCH',
          '  return a - b',
          '=======',
          '  return a + b',
          '>>>>>>> REPLACE',
          '</patch>',
          '</kyson_tool_call>'
        ].join('\n')
        yield* emitStreamedXml(text, request, signal)
        return
      }

      if (existsSync(join(request.workspaceRoot, 'hello_kyson.js'))) {
        const text = [
          '文件已就绪，现在运行 Node 验证脚本输出。',
          '<kyson_tool_call name="command.run">',
          '<command>node hello_kyson.js</command>',
          '<cwd>.</cwd>',
          '</kyson_tool_call>'
        ].join('\n')
        yield* emitStreamedXml(text, request, signal)
        return
      }

      const text = '<kyson_done>Mock 闭环演练完成：已完成工作区检查，未发现待修复的演示缺陷。</kyson_done>'
      yield* emitStreamedXml(text, request, signal)
      return
    }

    if (request.turn === 4 && existsSync(join(request.workspaceRoot, 'package.json'))) {
      const text = [
        '补丁已落盘，现在运行测试命令验证修复结果：',
        '<kyson_tool_call name="command.run">',
        '<command>node --test</command>',
        '<cwd>.</cwd>',
        '</kyson_tool_call>'
      ].join('\n')
      yield* emitStreamedXml(text, request, signal)
      return
    }

    const doneText = '<kyson_done>Kyson Agent Mock 闭环验证完成：已完成读取、局部补丁 Diff 审批落盘、命令验证与日志记录。</kyson_done>'
    yield* emitStreamedXml(doneText, request, signal)
  }

  private safeListFiles(root: string): string[] {
    const out: string[] = []
    try {
      for (const d of readdirSync(root, { withFileTypes: true })) {
        if (d.name.startsWith('.') || d.name === 'node_modules') continue
        if (d.isFile()) out.push(d.name)
        else if (d.isDirectory()) {
          for (const child of readdirSync(join(root, d.name), { withFileTypes: true })) {
            if (child.isFile()) out.push(`${d.name}/${child.name}`)
          }
        }
      }
    } catch {
      // ignore
    }
    return out
  }
}
