import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { engine as agy } from './engines/agy.mjs'
import { engine as codex } from './engines/codex.mjs'
import { engine as claude } from './engines/claude.mjs'
import type { EngineRegistry, EngineRegistryConfig, RegisteredEngine } from './engines/registry-types.mjs'
import type { LoginProvider } from './server/engine-login.mjs'
import type { ProfileStatusProvider } from './server/profile-status.mjs'
import type { LaunchCapabilities } from './server/session-launch.mjs'
import type { PromptInput } from './server/session-turns.mjs'
import type { SessionView } from './server/live-session.mjs'
import type { AccountLaunch } from './server/session-profiles.mjs'
import type { SessionRecord } from './server/session-storage.mjs'
import type { NativeSessionEntry } from './server/session-identity.mjs'
import type { listAgyReviewArtifacts, lastAgyUserInputAt } from './server/agy-artifacts.mjs'
import type { EngineDefinition, EngineEmit, EngineOption } from './engines/types.mjs'
import { builtInDshClient, protocolWire, type DshClient } from './server/dsh-native-protocols.mjs'

// Internal CLI launches can explicitly unset inherited variables. Do not remove
// undefined entries: the spawned process would inherit those credentials again.
type Operation = 'start' | 'fork' | 'deleteSession' | 'rename' | 'setArchived' | 'accountUsage'
type OperationInput<K extends Operation> = Omit<Parameters<NonNullable<EngineDefinition[K]>>[0], 'env' | 'emit'> &
  { env?: NodeJS.ProcessEnv } & (K extends 'start' | 'fork' ? { emit: EngineEmit; historyDirectory?: string } : object) &
  (K extends 'fork' ? { sourceRecipe?: unknown } : object)
type RuntimeOperations = {
  [K in keyof Pick<EngineDefinition, Operation>]: (input: OperationInput<K>) => ReturnType<NonNullable<EngineDefinition[K]>>
}

// These optional capabilities are consumed inside the plugin. The published registry
// only promises the engine-types contract to third-party adapters.
export type RuntimeEngine = RegisteredEngine & RuntimeOperations & ProfileStatusProvider & LoginProvider & LaunchCapabilities & {
  chatTool?: boolean
  meta?: object; capabilities?: object; composerVersion?: number; localRename?: boolean
  checksDeleteOnLaunch?: boolean
  logoutCli?(options: { signal: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<unknown>
  cachedAccountUsage?: RuntimeOperations['accountUsage']
  readableRoots?(location: { home: string; cwd: string; env?: NodeJS.ProcessEnv }): readonly string[]
  prepareTerminalResume?(): Promise<Pick<RegisteredEngine, 'terminalResumeArgs'> | undefined>
  resolvePrompt?(input: PromptInput): unknown
  inspect?(options: AccountLaunch & { cwd: string; signal: AbortSignal; remoteId: string; savedOptions?: SessionRecord['options'] }): Promise<SessionView | undefined>
  inspectModels?(options: AccountLaunch & { cwd: string; signal: AbortSignal; remoteId: string }): Promise<EngineOption['options']>
  reviewArtifacts?: typeof listAgyReviewArtifacts
  lastUserInputAt?: typeof lastAgyUserInputAt
  history?: { terminalMessages?(entry: NativeSessionEntry, since: number): Promise<SessionRecord['messages']> }
}
type RuntimeRegistry = Omit<EngineRegistry, 'get' | 'list'> & {
  dshClient(id: string): DshClient | undefined
  get(id: string): RuntimeEngine | undefined
  list(): RuntimeEngine[]
}

const builtIns = new Map<string, unknown>([agy, codex, claude].map(engine => [engine.id, engine]))

function hasProperties(value: unknown): value is Record<string, unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

function validate(input: unknown): RuntimeEngine {
  const definition = hasProperties(input) ? input : {}
  const { id, label, start, history } = definition
  if (id === 'native') throw new Error('The engine ID native is reserved for DSH host sessions')
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(id) ||
      typeof label !== 'string' || !label.trim() || typeof start !== 'function') {
    throw new Error('A direct-chat engine requires an id, label and start function')
  }
  const entry: Record<string, unknown> = { ...definition, id, label: label.trim() }
  for (const key of ['start', 'fork', 'setArchived', 'supportsDelete', 'deleteSession', 'rename', 'accountUsage',
    'excludesSubscriptionQuota', 'readableRoots', 'resolvePrompt', 'inspectModels', 'terminalResumeArgs', 'dshLaunchOptions', 'cliInfo',
    'checkUpdate', 'updateCli', 'authStatus', 'logoutCli', 'configProfiles']) {
    const method = key === 'start' ? start : definition[key]
    if (method !== undefined && typeof method !== 'function') {
      throw new Error(`Direct-chat engine ${key} must be a function`)
    }
    // Object spread omits prototype methods. Preserve the receiver for private fields.
    if (method) entry[key] = Object.hasOwn(entry, key) ? method : method.bind(definition)
  }
  for (const key of ['localArchive', 'resumeEmpty', 'replayHistory', 'checksDeleteOnLaunch']) {
    const value = definition[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') throw new Error(`Direct-chat engine ${key} must be a boolean`)
    entry[key] = value
  }
  if (definition.forkCapability !== undefined) {
    if (definition.forkCapability !== 'negotiated') throw new Error('Direct-chat engine forkCapability must be negotiated')
    entry.forkCapability = definition.forkCapability
  }
  if (definition.loginCommand !== undefined && typeof definition.loginCommand !== 'string') {
    throw new Error('Direct-chat engine loginCommand must be a string')
  }
  if (definition.composerVersion !== undefined && (typeof definition.composerVersion !== 'number' || !Number.isSafeInteger(definition.composerVersion) || definition.composerVersion < 1)) {
    throw new Error('Direct-chat engine composerVersion must be a positive integer')
  }
  for (const key of ['meta', 'capabilities', 'loginSpec']) {
    if (definition[key] !== undefined && (!definition[key] || typeof definition[key] !== 'object' || Array.isArray(definition[key]))) {
      throw new Error(`Direct-chat engine ${key} must be an object`)
    }
  }
  if (history !== undefined) {
    if (!hasProperties(history) || typeof history.list !== 'function' || typeof history.messages !== 'function') {
      throw new Error('Direct-chat engine history requires list and messages functions')
    }
    if (history.metrics !== undefined && typeof history.metrics !== 'function') {
      throw new Error('Direct-chat engine history.metrics must be a function')
    }
    entry.history = history
  }
  const keys = definition.sharedHistoryEnv
  if (keys !== undefined && (!Array.isArray(keys) || !Array.from(keys).every(key =>
    typeof key === 'string' && /^[A-Z_][A-Z0-9_]*$/i.test(key)))) {
    throw new Error('Direct-chat engine sharedHistoryEnv must be an array of environment variable names')
  }
  // Function signatures belong to the adapter contract; registration checks shape without starting a CLI.
  if (keys !== undefined) entry.sharedHistoryEnv = Object.freeze([...keys])
  return Object.freeze(entry) as RuntimeEngine
}

async function loadModule(spec: unknown) {
  const file = hasProperties(spec) ? spec.path : spec
  const grant = hasProperties(spec) && Object.hasOwn(spec, 'dsh') ? spec.dsh : undefined
  const id = hasProperties(grant) && Object.hasOwn(grant, 'engineId') ? grant.engineId : undefined
  const protocol = hasProperties(grant) && Object.hasOwn(grant, 'protocol') ? grant.protocol : undefined
  if (typeof file !== 'string' || !(isAbsolute(file) || file.startsWith('file:'))) {
    throw new Error('Direct-chat engineModules must contain absolute paths or file URLs')
  }
  const module: { engine?: unknown; default?: unknown } = await import(isAbsolute(file) ? pathToFileURL(file).href : new URL(file).href)
  const entry = validate(module.engine ?? module.default)
  const wire = protocolWire(protocol)
  const client = wire && id === entry.id && entry.dshProtocol === protocol
    ? Object.freeze({ id, wire, external: true }) : undefined
  return { entry, client }
}

// Cordis can configure a subset of built-ins and load additional local ESM providers.
export function createEngineRegistry(config: EngineRegistryConfig | null = {}): RuntimeRegistry {
  const { engines = [...builtIns.keys()], engineModules = [] } = config ?? {}
  if (!Array.isArray(engines) || !Array.isArray(engineModules)) {
    throw new Error('Direct-chat engines and engineModules must be arrays')
  }
  const definitions = new Map<string, RuntimeEngine>()
  // Only the configured loader can grant access. Exported fields and register() cannot.
  const clients = new Map<string, DshClient>()

  function add(entry: RuntimeEngine, client?: DshClient) {
    if (definitions.has(entry.id)) throw new Error('Direct-chat engine already registered: ' + entry.id)
    definitions.set(entry.id, entry)
    if (client) clients.set(entry.id, client)
    return () => {
      if (definitions.get(entry.id) !== entry) return
      definitions.delete(entry.id)
      clients.delete(entry.id)
    }
  }

  for (const id of engines) {
    if (!builtIns.has(id)) throw new Error('Unknown built-in direct-chat engine: ' + id)
    add(validate(builtIns.get(id)), builtInDshClient(id))
  }

  const ready = Promise.all(engineModules.map(loadModule)).then(entries => {
    const seen = new Set(definitions.keys())
    for (const {entry} of entries) {
      if (seen.has(entry.id)) throw new Error('Direct-chat engine already registered: ' + entry.id)
      seen.add(entry.id)
    }
    for (const {entry, client} of entries) add(entry, client)
  })
  void ready.catch(() => {})

  return {
    ready,
    dshClient: id => clients.get(id),
    has: id => definitions.has(id),
    get: id => definitions.get(id),
    list: () => [...definitions.values()],
    register: definition => add(validate(definition)),
  }
}
