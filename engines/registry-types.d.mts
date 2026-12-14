import type { DshProtocol, EngineDefinition, PermissionEngineDefinition } from './types.mjs'

export type QuotaContext = {
  modelProvider?: string
  has(name: string): boolean
  enabled(name: string): boolean
}

export type RegisteredEngine = Readonly<(EngineDefinition | PermissionEngineDefinition) & {
  excludesSubscriptionQuota?(context: QuotaContext): boolean
}>

export interface EngineRegistryConfig {
  engines?: readonly string[]
  engineModules?: readonly (string | { path: string; dsh: { engineId: string; protocol: DshProtocol } })[]
}

export interface EngineRegistry {
  readonly ready: Promise<void>
  has(id: string): boolean
  get(id: string): RegisteredEngine | undefined
  list(): RegisteredEngine[]
  register<T extends RegisteredEngine>(definition: T): () => void
}

export declare function createEngineRegistry(config?: EngineRegistryConfig | null): EngineRegistry
