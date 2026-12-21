import type { ModelEvent, ModelRequest, ProviderCapabilities } from '../../shared/types'
import { parseModelOutput } from '../../shared/xmlProtocol'
import { mergeSnapshot } from '../analytics/usage'
import type { ProviderAdapter } from './provider'

export interface OpenAIApiConfig {
  baseUrl: string
  apiKey: string
  model: string
}

export class OpenAIApiProvider implements ProviderAdapter {
  readonly id = 'openai-api'
  private getConfig: () => OpenAIApiConfig

  constructor(getConfig: () => OpenAIApiConfig) {
    this.getConfig = getConfig
  }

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
    const cfg = this.getConfig()
    if (!cfg.baseUrl || !cfg.apiKey) {
      yield {
        type: 'error',
        message: 'OpenAI 兼容 API 未配置 Base URL 或 API Key，请先在「设置」中填写。',
        retryable: false
      }
      return
    }

    const endpoint = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`
    const modelName = cfg.model || 'gpt-4o'
    const formattedMessages = request.messages.map((m) => {
      if (m.images && m.images.length > 0) {
        return {
          role: m.role,
          content: [
            { type: 'text', text: m.content },
            ...m.images.map((img) => ({
              type: 'image_url',
              image_url: { url: img.dataUrl }
            }))
          ]
        }
      }
      return { role: m.role, content: m.content }
    })
    const basePayload = {
      model: modelName,
      stream: true,
      messages: formattedMessages
    }

    let response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`
      },
      body: JSON.stringify({
        ...basePayload,
        stream_options: { include_usage: true }
      }),
      signal
    })

    if (response.status === 400) {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`
        },
        body: JSON.stringify(basePayload),
        signal
      })
    }

    if (!response.ok || !response.body) {
      const errBody = await response.text().catch(() => '')
      yield {
        type: 'error',
        message: `API 请求失败 (${response.status}): ${errBody.slice(0, 300)}`,
        retryable: response.status === 429 || response.status >= 500
      }
      return
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let fullText = ''
    let mergedUsage: Record<string, unknown> = {}
    let responseModel = modelName

    while (true) {
      if (signal.aborted) return
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''

      for (const rawLine of lines) {
        const line = rawLine.trim()
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') continue
        try {
          const json = JSON.parse(data) as {
            model?: string
            usage?: Record<string, unknown>
            choices?: Array<{ delta?: { content?: string } }>
          }
          if (typeof json.model === 'string' && json.model) {
            responseModel = json.model
          }
          if (json.usage && typeof json.usage === 'object') {
            mergedUsage = mergeSnapshot(mergedUsage, json.usage)
          }
          const delta = json.choices?.[0]?.delta?.content
          if (delta) {
            fullText += delta
            yield { type: 'text.delta', delta }
          }
        } catch {
          // ignore partial/non-JSON SSE comments
        }
      }
    }

    const parsed = parseModelOutput(fullText, request.turn)
    for (const call of parsed.toolCalls) {
      yield { type: 'tool.complete', call }
    }
    if (Object.keys(mergedUsage).length > 0) {
      yield {
        type: 'usage',
        format: 'openai-chat',
        rawUsage: mergedUsage,
        model: responseModel
      }
    }
    yield { type: 'done', summary: parsed.doneSummary, rawText: fullText }
  }
}
