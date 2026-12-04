import type { ModelEvent, ModelRequest, ProviderCapabilities } from '../../shared/types'

export interface ProviderAdapter {
  readonly id: string
  capabilities(): ProviderCapabilities
  stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent>
}
