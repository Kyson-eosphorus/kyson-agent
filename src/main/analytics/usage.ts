import type { NormalizedUsage, TokenCounter, UsageProtocolFormat } from '../../shared/analyticsTypes'

type Obj = Record<string, unknown>

const asObj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {}

const count = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null

const sum = (...vals: Array<number | null>): number | null =>
  vals.every((x) => x !== null)
    ? count(vals.reduce<number>((acc, x) => acc + (x ?? 0), 0))
    : null

export function unknown(method = 'unavailable', note = 'No usable total'): NormalizedUsage {
  return {
    source: 'unknown',
    input: null,
    output: null,
    total: null,
    cachedRead: null,
    cachedWrite: null,
    reasoning: null,
    method,
    note
  }
}

function reported(
  input: number | null,
  output: number | null,
  total: number | null,
  cachedRead: number | null,
  cachedWrite: number | null,
  reasoning: number | null,
  method: string,
  allowDerived: boolean
): NormalizedUsage {
  const combined = sum(input, output)
  const t = total ?? (allowDerived ? combined : null)
  if (t === null) return unknown(method)
  const splitOK = combined === t
  return {
    source: 'reported',
    total: t,
    input: splitOK ? input : null,
    output: splitOK ? output : null,
    cachedRead:
      splitOK && cachedRead !== null && input !== null && cachedRead <= input ? cachedRead : null,
    cachedWrite:
      splitOK &&
      cachedWrite !== null &&
      input !== null &&
      cachedWrite <= input - (cachedRead ?? 0)
        ? cachedWrite
        : null,
    reasoning:
      splitOK && reasoning !== null && output !== null && reasoning <= output ? reasoning : null,
    method,
    note: splitOK ? '' : 'Provider total retained; split unavailable or does not reconcile'
  }
}

export function normalize(format: UsageProtocolFormat, raw: unknown): NormalizedUsage {
  const u = asObj(raw)
  if (format === 'openai-responses' || format === 'openai-chat') {
    const chat = format === 'openai-chat'
    return reported(
      count(u[chat ? 'prompt_tokens' : 'input_tokens']),
      count(u[chat ? 'completion_tokens' : 'output_tokens']),
      count(u.total_tokens),
      count(asObj(u[chat ? 'prompt_tokens_details' : 'input_tokens_details']).cached_tokens),
      null,
      count(asObj(u[chat ? 'completion_tokens_details' : 'output_tokens_details']).reasoning_tokens),
      format,
      true
    )
  }

  if (format === 'anthropic-messages') {
    const read = count(u.cache_read_input_tokens)
    const write = count(u.cache_creation_input_tokens)
    return reported(
      sum(count(u.input_tokens), read, write),
      count(u.output_tokens),
      null,
      read,
      write,
      null,
      format,
      true
    )
  }

  // Gemini GenerateContent
  const optional = (k: string): number | null => (u[k] === undefined ? 0 : count(u[k]))
  return reported(
    sum(count(u.promptTokenCount), optional('toolUsePromptTokenCount')),
    sum(count(u.candidatesTokenCount), optional('thoughtsTokenCount')),
    count(u.totalTokenCount),
    count(u.cachedContentTokenCount),
    null,
    count(u.thoughtsTokenCount),
    format,
    false
  )
}

export function mergeSnapshot(previous: Obj, patch: unknown): Obj {
  const out: Obj = { ...previous }
  for (const [k, v] of Object.entries(asObj(patch))) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype' || v == null) continue
    out[k] = typeof v === 'object' && !Array.isArray(v) ? mergeSnapshot(asObj(out[k]), v) : v
  }
  return out
}

export function estimateVisible(
  inputText: string | null,
  outputText: string | null,
  tokenizer: TokenCounter | null
): NormalizedUsage {
  if (!tokenizer || inputText === null || outputText === null) return unknown()
  const input = count(tokenizer.count(inputText))
  const output = count(tokenizer.count(outputText))
  const total = sum(input, output)
  if (total === null) return unknown('invalid-tokenizer-result')
  return {
    source: 'estimated',
    input,
    output,
    total,
    cachedRead: null,
    cachedWrite: null,
    reasoning: null,
    method: `visible:${tokenizer.id}`,
    note: 'Visible payload only; hidden context excluded'
  }
}

/**
 * Lightweight opt-in visible-text fallback estimator when provider omits usage.
 * Uses ~1.4 chars/token for CJK and ~3.8 chars/token for ASCII/Latin text.
 */
export function createHeuristicVisibleCounter(): TokenCounter {
  return {
    id: 'heuristic-cjk-v1',
    count(text: string): number {
      if (!text) return 0
      let cjk = 0
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) > 0x2e7f) cjk += 1
      }
      const other = text.length - cjk
      return Math.max(1, Math.ceil(cjk / 1.4 + other / 3.8))
    }
  }
}

export function contextPercent(used: number | null, capacity: number | null): number | null {
  if (
    used === null ||
    capacity === null ||
    count(used) === null ||
    count(capacity) === null ||
    capacity === 0
  ) {
    return null
  }
  return (used / capacity) * 100
}

export function localDay(ms: number, zone: string): string {
  if (!Number.isSafeInteger(ms)) throw new Error('Invalid timestamp')
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date(ms))
  const get = (k: string): string => parts.find((p) => p.type === k)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}`
}

export function countUnifiedDiffLines(unifiedDiff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of unifiedDiff.split(/\r?\n/)) {
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return { added, removed }
}
