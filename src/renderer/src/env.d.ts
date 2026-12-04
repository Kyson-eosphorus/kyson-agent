/// <reference types="vite/client" />
import type { KysonBridgeApi } from '../../preload/index'

declare global {
  interface Window {
    kyson: KysonBridgeApi
  }
}

export {}
