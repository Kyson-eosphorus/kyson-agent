import { existsSync } from 'fs'
import { EventEmitter } from 'events'
import type { WebContentsView } from 'electron'
import type { UsageProtocolFormat } from '../../shared/analyticsTypes'
import type { WebRelayStatus } from '../../shared/types'
import { mergeSnapshot } from '../analytics/usage'

export interface CapturedReplyPayload {
  text: string
  rawUsage?: Record<string, unknown>
  usageFormat?: UsageProtocolFormat
  model?: string
}

export class WebRelayBridge extends EventEmitter {
  private view: WebContentsView | null = null
  private status: WebRelayStatus = {
    url: 'https://new.bpjgpt.top/',
    title: 'Web Relay',
    loading: false,
    debuggerAttached: false,
    streamState: 'idle',
    lastCapturedLength: 0
  }
  private apiPatterns: string[] = ['/backend-api/', '/v1/chat/completions', '/api/chat', '/conversation']
  private trackedRequests = new Map<string, string>()

  setApiPatterns(patterns: string[]): void {
    if (patterns.length > 0) {
      this.apiPatterns = patterns
    }
  }

  getStatus(): WebRelayStatus {
    return { ...this.status }
  }

  attachView(view: WebContentsView): void {
    this.view = view
    const wc = view.webContents

    wc.on('did-start-loading', () => {
      this.status.loading = true
      this.emitStatus()
    })
    wc.on('did-stop-loading', () => {
      this.status.loading = false
      this.status.url = wc.getURL() || this.status.url
      this.status.title = wc.getTitle() || this.status.title
      this.emitStatus()
    })
    wc.on('did-navigate', (_e, url) => {
      this.status.url = url
      this.emitStatus()
    })
    wc.on('did-fail-load', (_e, code, desc) => {
      this.status.loading = false
      this.status.lastError = `加载失败 (${code}): ${desc}`
      this.emitStatus()
    })

    // Restrict popups to same view or deny unknown popup permissions
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        void wc.loadURL(url)
      }
      return { action: 'deny' }
    })

    this.attachDebugger()
  }

  private attachDebugger(): void {
    if (!this.view) return
    const dbg = this.view.webContents.debugger
    if (dbg.isAttached()) {
      this.status.debuggerAttached = true
      return
    }
    try {
      dbg.attach('1.3')
      this.status.debuggerAttached = true
      dbg.sendCommand('Network.enable').catch(() => {})

      dbg.on('message', (_event, method, params: Record<string, unknown>) => {
        if (method === 'Network.responseReceived') {
          const requestId = String(params.requestId || '')
          const resp = params.response as { url?: string; mimeType?: string } | undefined
          const url = resp?.url || ''
          const mime = (resp?.mimeType || '').toLowerCase()
          const matchesUrl = this.apiPatterns.some((p) => url.includes(p))
          const isStreamOrJson =
            mime.includes('event-stream') || mime.includes('json') || mime.includes('text/plain')
          if (requestId && matchesUrl && isStreamOrJson) {
            this.trackedRequests.set(requestId, url)
            this.status.streamState = 'streaming'
            this.emitStatus()
          }
        } else if (method === 'Network.loadingFinished') {
          const requestId = String(params.requestId || '')
          if (!this.trackedRequests.has(requestId)) return
          this.trackedRequests.delete(requestId)
          void this.readResponseBody(requestId)
        } else if (method === 'Network.loadingFailed') {
          const requestId = String(params.requestId || '')
          this.trackedRequests.delete(requestId)
        }
      })

      dbg.on('detach', () => {
        this.status.debuggerAttached = false
        this.emitStatus()
      })
    } catch (err) {
      this.status.debuggerAttached = false
      this.status.lastError = err instanceof Error ? err.message : String(err)
    }
    this.emitStatus()
  }

  private async readResponseBody(requestId: string): Promise<void> {
    if (!this.view) return
    const dbg = this.view.webContents.debugger
    if (!dbg.isAttached()) return
    try {
      const res = (await dbg.sendCommand('Network.getResponseBody', { requestId })) as {
        body?: string
        base64Encoded?: boolean
      }
      const raw = res.base64Encoded
        ? Buffer.from(res.body || '', 'base64').toString('utf8')
        : res.body || ''
      const payload = this.extractAssistantPayload(raw)
      if (payload) {
        this.status.streamState = 'captured'
        this.status.lastCapturedLength = payload.text.length
        this.status.lastError = undefined
        this.emitStatus()
        this.emit('captured-reply', payload)
      }
    } catch {
      // Response body may be evicted if stream was aborted
    }
  }

  extractAssistantText(rawBody: string): string | null {
    return this.extractAssistantPayload(rawBody)?.text ?? null
  }

  extractAssistantPayload(rawBody: string): CapturedReplyPayload | null {
    const trimmed = rawBody.trim()
    if (!trimmed) return null

    // If raw text directly contains our XML tags and isn't SSE-wrapped
    if (!trimmed.startsWith('data:') && !trimmed.startsWith('{')) {
      return trimmed.includes('<kyson_tool_call') || trimmed.includes('<kyson_done')
        ? { text: trimmed }
        : null
    }

    let mergedUsage: Record<string, unknown> = {}
    let usageFormat: UsageProtocolFormat | undefined
    let model: string | undefined

    const captureUsageObj = (obj: Record<string, unknown>): void => {
      if (typeof obj.model === 'string' && obj.model) {
        model = obj.model
      }
      const usageObj = obj.usage as Record<string, unknown> | undefined
      if (usageObj && typeof usageObj === 'object') {
        mergedUsage = mergeSnapshot(mergedUsage, usageObj)
        if ('prompt_tokens' in mergedUsage || 'completion_tokens' in mergedUsage) {
          usageFormat = 'openai-chat'
        } else if ('cache_read_input_tokens' in mergedUsage || 'cache_creation_input_tokens' in mergedUsage) {
          usageFormat = 'anthropic-messages'
        } else if ('input_tokens' in mergedUsage || 'output_tokens' in mergedUsage) {
          usageFormat = 'openai-responses'
        }
      }
      const geminiUsage = obj.usageMetadata as Record<string, unknown> | undefined
      if (geminiUsage && typeof geminiUsage === 'object') {
        mergedUsage = mergeSnapshot(mergedUsage, geminiUsage)
        usageFormat = 'gemini-generate'
      }
    }

    // Parse SSE lines (OpenAI chat/completions & ChatGPT web backend formats)
    if (trimmed.includes('data:')) {
      let deltaAcc = ''
      let latestSnapshot = ''
      for (const line of trimmed.split(/\r?\n/)) {
        const clean = line.trim()
        if (!clean.startsWith('data:')) continue
        const payload = clean.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        try {
          const obj = JSON.parse(payload) as Record<string, unknown>
          captureUsageObj(obj)
          // OpenAI delta format
          const choices = obj.choices as Array<{ delta?: { content?: string }; message?: { content?: string } }> | undefined
          if (choices?.[0]?.delta?.content) {
            deltaAcc += choices[0].delta.content
          } else if (choices?.[0]?.message?.content) {
            latestSnapshot = choices[0].message.content
          }
          // ChatGPT backend-api message.content.parts format
          const msg = obj.message as {
            author?: { role?: string }
            content?: { parts?: unknown[] }
          } | undefined
          if (msg?.author?.role === 'assistant' && Array.isArray(msg.content?.parts)) {
            const joined = msg.content.parts.filter((p) => typeof p === 'string').join('\n')
            if (joined) latestSnapshot = joined
          }
        } catch {
          // ignore non-json SSE line
        }
      }
      const result = (deltaAcc || latestSnapshot).trim()
      if (!result) return null
      return {
        text: result,
        rawUsage: Object.keys(mergedUsage).length > 0 ? mergedUsage : undefined,
        usageFormat,
        model
      }
    }

    // Single JSON payload
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown> & {
        choices?: Array<{ message?: { content?: string } }>
        message?: { content?: { parts?: unknown[] } }
      }
      captureUsageObj(obj)
      const c = obj.choices?.[0]?.message?.content
      if (c) {
        return {
          text: c,
          rawUsage: Object.keys(mergedUsage).length > 0 ? mergedUsage : undefined,
          usageFormat,
          model
        }
      }
      const parts = obj.message?.content?.parts
      if (Array.isArray(parts)) {
        const joined = parts.filter((p) => typeof p === 'string').join('\n')
        if (joined) {
          return {
            text: joined,
            rawUsage: Object.keys(mergedUsage).length > 0 ? mergedUsage : undefined,
            usageFormat,
            model
          }
        }
      }
    } catch {
      // ignore
    }
    return null
  }

  async loadUrl(url: string): Promise<void> {
    if (!this.view) return
    const normalized = /^https?:\/\//i.test(url) ? url : `https://${url}`
    this.status.url = normalized
    this.status.lastError = undefined
    this.emitStatus()
    await this.view.webContents.loadURL(normalized)
  }

  reload(): void {
    this.view?.webContents.reload()
  }

  async attachFilesToPage(
    filePaths: string[]
  ): Promise<{ attached: boolean; count: number; reason?: string }> {
    if (!this.view) return { attached: false, count: 0, reason: 'WebContentsView 未初始化' }
    const validPaths = filePaths.filter((p) => p && existsSync(p))
    if (validPaths.length === 0) return { attached: true, count: 0 }

    const dbg = this.view.webContents.debugger
    if (!dbg.isAttached()) {
      this.attachDebugger()
    }
    if (!dbg.isAttached()) {
      return { attached: false, count: 0, reason: 'CDP 调试器未附加，请手动拖入附件到网页' }
    }

    try {
      await dbg.sendCommand('DOM.enable')
      const doc = (await dbg.sendCommand('DOM.getDocument', {
        depth: -1,
        pierce: true
      })) as { root: { nodeId: number } }

      let found = (await dbg.sendCommand('DOM.querySelectorAll', {
        nodeId: doc.root.nodeId,
        selector: 'input[type="file"]'
      })) as { nodeIds?: number[] }

      // Some web UIs only mount <input type="file"> lazily after clicking the attach button
      if (!found.nodeIds || found.nodeIds.length === 0) {
        await this.view.webContents
          .executeJavaScript(
            `(() => {
              const btn = Array.from(document.querySelectorAll('button[aria-label*="Attach"], button[aria-label*="Upload"], button[aria-label*="上传"], button[aria-label*="附件"], button[data-testid*="attach"]')).find(b => b.offsetParent !== null);
              if (btn) btn.click();
            })()`,
            true
          )
          .catch(() => {})
        await new Promise((r) => setTimeout(r, 250))
        const doc2 = (await dbg.sendCommand('DOM.getDocument', {
          depth: -1,
          pierce: true
        })) as { root: { nodeId: number } }
        found = (await dbg.sendCommand('DOM.querySelectorAll', {
          nodeId: doc2.root.nodeId,
          selector: 'input[type="file"]'
        })) as { nodeIds?: number[] }
      }

      const nodeIds = found.nodeIds || []
      if (nodeIds.length === 0) {
        return {
          attached: false,
          count: 0,
          reason: '网页中未检测到文件上传控件 (<input type="file">)，请手动拖入附件'
        }
      }

      // Prefer the last file input (often the composer input if there are avatar/settings inputs earlier)
      const targetNodeId = nodeIds[nodeIds.length - 1]
      await dbg.sendCommand('DOM.setFileInputFiles', {
        nodeId: targetNodeId,
        files: validPaths
      })
      await new Promise((r) => setTimeout(r, 650))
      return { attached: true, count: validPaths.length }
    } catch (err) {
      return {
        attached: false,
        count: 0,
        reason: err instanceof Error ? err.message : String(err)
      }
    }
  }

  async sendMessageToPage(
    text: string,
    attachmentPaths?: string[]
  ): Promise<{ sent: boolean; attachedCount?: number; reason?: string }> {
    if (!this.view) return { sent: false, reason: 'WebContentsView 未初始化' }
    let attachedCount = 0
    if (attachmentPaths && attachmentPaths.length > 0) {
      const attRes = await this.attachFilesToPage(attachmentPaths)
      if (attRes.attached) {
        attachedCount = attRes.count
      } else {
        this.status.lastError = attRes.reason
        this.emitStatus()
      }
    }
    const serialized = JSON.stringify(text)
    const script = `(() => {
      const text = ${serialized};
      const selectors = [
        '#prompt-textarea',
        'textarea[data-id="root"]',
        'div[contenteditable="true"][data-placeholder]',
        'div[contenteditable="true"]',
        'textarea'
      ];
      let input = null;
      for (const s of selectors) {
        const el = Array.from(document.querySelectorAll(s)).find(n => n.offsetParent !== null);
        if (el) { input = el; break; }
      }
      if (!input) return { sent: false, reason: '未在网页中找到输入框，请使用手动复制粘贴' };
      input.focus();
      if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        if (setter) setter.call(input, text); else input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        input.textContent = text;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      setTimeout(() => {
        const btnSelectors = [
          'button[data-testid="send-button"]',
          'button[aria-label*="Send"]',
          'button[aria-label*="发送"]',
          'button[type="submit"]'
        ];
        for (const s of btnSelectors) {
          const btn = Array.from(document.querySelectorAll(s)).find(b => b.offsetParent !== null && !b.disabled);
          if (btn) { btn.click(); return; }
        }
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }));
      }, 150);
      return { sent: true };
    })()`

    try {
      const res = (await this.view.webContents.executeJavaScript(script, true)) as {
        sent: boolean
        reason?: string
      }
      return { ...res, attachedCount }
    } catch (err) {
      return {
        sent: false,
        reason: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private emitStatus(): void {
    this.emit('status', this.getStatus())
  }
}
