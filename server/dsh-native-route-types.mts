import type { nativeDshProtocols } from './dsh-native-protocols.mjs'

export type NativeEngine = keyof typeof nativeDshProtocols
export type NativeProtocol = (typeof nativeDshProtocols)[NativeEngine]
export type AuthStyle = 'bearer' | 'x-api-key'
export type ExplicitEndpoint = { protocol: NativeProtocol; baseURL: string; models?: Set<string>; authStyle?: AuthStyle }

export type NativeRoute = {
  kind: 'official' | 'account' | 'pi'
  baseURL?: string; protocol?: string; ref?: string; headers?: Headers; authStyle?: AuthStyle
  reasoning?: string; efforts?: Map<string, Record<string, string | null>>; thinkingBudgets?: Record<string, number>
  models?: Set<string>; overrides?: Set<string>; modelRoutes?: Map<string, NativeRoute>
  explicitRoutes?: Map<string, ExplicitEndpoint[]>; protocolEndpoints?: Map<string, string>
  sessionHeader?: string; fallbackOnForbidden?: boolean; lazyFallback?: boolean
  requiresVertexApiKey?: boolean; authFingerprint?: string
}
export type ResolvedNativeRoute = NativeRoute & { baseURL: string }
