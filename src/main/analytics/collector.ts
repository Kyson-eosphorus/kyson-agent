import type {
  NormalizedUsage,
  TokenCounter,
  UsageAttemptMeta,
  UsageProtocolFormat
} from '../../shared/analyticsTypes'
import type { UsageRepository } from './repository'
import { estimateVisible, normalize, unknown } from './usage'

export interface CollectTerminalOptions {
  format?: UsageProtocolFormat | null
  finalUsage?: unknown
  visibleInput?: string | null
  visibleOutput?: string | null
  tokenizer?: TokenCounter | null
}

const ALLOWED_FORMATS: UsageProtocolFormat[] = [
  'openai-responses',
  'openai-chat',
  'anthropic-messages',
  'gemini-generate'
]

export function collectTerminal(
  repository: UsageRepository,
  meta: UsageAttemptMeta,
  opts: CollectTerminalOptions = {}
): { changed: number; usage: NormalizedUsage } {
  const { format, finalUsage, visibleInput = null, visibleOutput = null, tokenizer = null } = opts

  let usage: NormalizedUsage =
    format && ALLOWED_FORMATS.includes(format) && finalUsage != null
      ? normalize(format, finalUsage)
      : unknown('provider-usage-missing')

  if (usage.source === 'unknown' && tokenizer) {
    try {
      usage = estimateVisible(visibleInput, visibleOutput, tokenizer)
    } catch {
      usage = unknown('tokenizer-error')
    }
  }

  const changed = repository.record(meta, usage)
  return { changed, usage }
}
