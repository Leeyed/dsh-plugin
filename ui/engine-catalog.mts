import { isMcpEngine, mcpName as validMcpName } from '../shared/session-config-mcp.mjs'
import type { Session } from './session-events.mts'
import type { DshProtocol } from '../engines/types.mjs'

type Model = { id: string; name: string; routeMode?: string }
type ConfigChoice = { id: string; name: string; unavailable?: boolean; available?: boolean; mcpName?: string; origin?: string }
export type EngineProfile = {
  id: string; name?: string; kind?: string; disabled?: boolean; account?: string; defaultModelId?: string
  models?: readonly Model[]; sessionConfigs?: readonly ConfigChoice[]; provider?: string; routePolicy?: string
  baseUrl?: string; authStyle?: string; routeBlocked?: boolean
}
// The per-engine management endpoint adds these fields; the catalog only supplies the summary.
export type EngineManagementProfile = EngineProfile & {
  isDefault?: boolean; authenticated?: boolean; authLabel?: string; envKey?: string; defaultBaseUrl?: string
  hasEnvKeyOverride?: boolean; envKeys?: readonly string[]; loginCommand?: string
}
export type EngineProfileChange =
  | { action: 'create'; name: string; kind: 'env' | 'isolated' | 'snapshot'; env?: Record<string, string> }
  | { action: 'setDefault' | 'delete'; profileId: string }
  | { action: 'setDisabled'; profileId: string; disabled: boolean }
  | { action: 'update'; profileId: string; name?: string; env?: Record<string, string>; baseUrl?: string
      routePolicy?: string; authStyle?: string }
export type EngineAdminStatus = {
  installed?: boolean; version?: string; latestVersion?: string; updateAvailable?: boolean; restartRequired?: boolean
  authenticated?: boolean; account?: string; authLabel?: string; error?: string; loginCommand?: string
  updating?: boolean; checkedAt?: number; busySessions?: number; lastOutput?: string
}
export type CatalogEngine = {
  dshProtocol?: DshProtocol
  capabilities?: { commandDialogs?: readonly string[]; structuredUserReply?: boolean; cacheWriteOptional?: boolean; sideQuestion?: boolean }
  id: string; label: string; defaultProfileId?: string; profiles?: readonly EngineProfile[]
  meta?: { icon?: string; accentColor?: string }; status?: EngineAdminStatus
  canCheckUpdate?: boolean; canUpdate?: boolean; canLogin?: boolean; canLogout?: boolean; canMultiOAuth?: boolean
  loginMode?: 'terminal' | 'browser'
}
type ProfileCatalog = Partial<Pick<CatalogEngine, 'id' | 'defaultProfileId' | 'profiles'>>
type AccountChoice = { id: string; label?: string; account?: string; kind?: string; isDefault?: boolean; routeMode?: string }
export type Account = AccountChoice & { choices?: readonly AccountChoice[]; canSwitch?: boolean }
type CatalogState = {
  engines: CatalogEngine[]; status: 'idle' | 'loading' | 'ready' | 'error'; operations?: ReadonlyMap<string, string>
}

export function engineLabel(catalog: readonly { id: string; label?: string }[], id: string) {
  return catalog.find(engine => engine.id === id)?.label ?? id
}

// The built-in CLI profile and the engine's selected default can be different accounts.
export function composerAccount(bound: Account | undefined, engine: ProfileCatalog | undefined, draft: boolean, requestedId?: string): Account | undefined {
  if (!engine?.profiles?.length) return bound
  const profiles = engine.profiles
  if (!draft) {
    if (!bound) return bound
    const withProfile = (choice: AccountChoice) => {
      const profile = profiles.find(item => item.id === choice.id)
      const account = choice.account || (engine.id !== 'agy' ? profile?.account : undefined)
      return { ...choice, ...(account ? { account } : {}),
        ...(profile?.kind ? { kind: profile.kind } : {}),
        isDefault: choice.isDefault ?? (choice.id === (engine.defaultProfileId ?? 'default')) }
    }
    return { ...withProfile(bound), choices: bound.choices?.map(withProfile) }
  }
  const defaultId = engine.defaultProfileId ?? 'default'
  const choices = profiles.filter(profile => !profile.disabled).map(profile => {
    const known = bound?.choices?.find(choice => choice.id === profile.id) ?? (bound?.id === profile.id ? bound : undefined)
    const account = engine.id === 'agy' && known ? known.account : (known?.account || profile.account)
    const modes = profile.models?.map(model => model.routeMode)
    const routeMode = known?.routeMode ?? (modes?.length && modes.every(Boolean)
      ? (modes.every(mode => mode === modes[0]) ? modes[0] : 'mixed') : undefined)
    return { id: profile.id, label: known?.label || profile.name, account, kind: profile.kind,
      isDefault: profile.id === defaultId, ...(routeMode ? { routeMode } : {}) }
  })
  const preferred = requestedId ?? bound?.id ?? defaultId
  const selected = choices.find(choice => choice.id === preferred) ?? choices.find(choice => choice.id === defaultId) ?? choices[0]
  if (!selected) return undefined
  const id = selected.id
  return { ...(id && bound?.id === id ? bound : {}), ...selected, id, choices,
    canSwitch: choices.some(choice => choice.id !== id) }
}

export function dshDraftSelection(engine: ProfileCatalog | undefined, requestedId?: string) {
  if (!Array.isArray(engine?.profiles)) return { profileId: requestedId }
  const profiles: EngineProfile[] = engine.profiles.filter((item: EngineProfile) => !item.disabled)
  const defaultProfile = profiles.find(item => item.id === (engine.defaultProfileId ?? 'default')) ?? profiles[0]
  let profileId = requestedId
  let profile = profileId ? profiles.find(item => item.id === profileId) : defaultProfile
  let legacyModelId
  if (!profile) {
    // Older draft preferences stored the provider and model in a single profile ID.
    const parts = profileId?.split(':')
    const previous = parts?.[0] === 'dsh' && parts.length === 3
      ? profiles.find(item => item.kind === 'dsh' && item.id === parts.slice(0, 2).join(':'))
      : undefined
    legacyModelId = previous?.models?.find(item => encodeURIComponent(item.id) === parts?.[2])?.id
    profileId = previous?.id
    profile = previous ?? defaultProfile
  }
  if (profile?.kind !== 'dsh' || !profile.models?.length) return { profileId }
  const options = profile.models.map(({ id, name, routeMode }) => ({ value: id, name, ...(routeMode ? { routeMode } : {}) }))
  const currentValue = legacyModelId ?? options.find(option => option.value === profile.defaultModelId)?.value ?? options[0].value
  return { profileId, legacyModelId, model: { id: 'model', type: 'select', category: 'model', currentValue, options } }
}

export function sessionConfigAvailability(choice: ConfigChoice, targetEngine?: string) {
  const unavailable = choice.unavailable === true || choice.available === false
  const { id, mcpName, origin } = choice
  const repairable = unavailable && isMcpEngine(targetEngine) && isMcpEngine(origin) &&
    origin !== targetEngine && validMcpName(mcpName)
  return { unavailable, selectable: !unavailable || Boolean(repairable), ...(repairable ? { conflict: { id, mcpName, origin } } : {}) }
}

type DraftConfig = {
  choices: readonly ConfigChoice[]; blocked: boolean; unavailableChoice?: ConfigChoice
  conflict?: ReturnType<typeof sessionConfigAvailability>['conflict']
}
export function draftSessionConfig(engine: ProfileCatalog | undefined, profileId: string | undefined, configId: string): DraftConfig {
  const id = profileId ?? engine?.defaultProfileId ?? 'default'
  const profile = engine?.profiles?.find(item => item.id === id && !item.disabled)
  const choices = profile?.sessionConfigs ?? []
  if (configId === 'default') return { choices, blocked: false }
  const selected = choices.find(choice => choice.id === configId)
  if (!selected) return { choices, blocked: true }
  const { unavailable, conflict } = sessionConfigAvailability(selected, engine?.id)
  if (!unavailable) return { choices, blocked: false }
  return { choices, blocked: true, unavailableChoice: selected, ...(conflict ? { conflict } : {}) }
}

export function liveSessionConfig(engines: readonly CatalogEngine[], session: Session | null) {
  const profile = engines.find(engine => engine.id === session?.engine)?.profiles
    ?.find(item => item.id === session?.account?.id && !item.disabled)
  const choices = (profile?.sessionConfigs ?? []).map(choice => {
    const { unavailable } = sessionConfigAvailability(choice)
    return { ...choice, unavailable, selectable: !unavailable }
  })
  const canSwitch = Boolean(profile && session?.canSwitchConfig === true && !session.busy &&
    !session.capabilities?.readOnly && !session.archived &&
    (session.configId !== 'default' || choices.some(choice => choice.selectable)))
  return { choices, canSwitch }
}

export function draftSessionKey(engine: string | undefined, cwd: string, profileId?: string, dshModel?: string, configId?: string) {
  return JSON.stringify([engine, cwd, profileId, dshModel, configId])
}

export function accountChoiceLabel(item: AccountChoice & { name?: string }, defaultLabel: string) {
  const name = (item.label || item.name || '').trim()
  const identity = typeof item.account === 'string' ? item.account.trim() : ''
  const generic = !name || (item.id === 'default' && ['Default', 'Default configuration'].includes(name)) ||
    name === 'Google OAuth' || /^Antigravity #\d+$/.test(name)
  if (identity && identity !== 'Google OAuth') {
    return generic || identity === name ? identity : name + ' · ' + identity
  }
  return generic && item.id === 'default' ? defaultLabel : name || item.id
}

export function createEngineCatalog(load: () => CatalogEngine[] | Promise<CatalogEngine[]>) {
  const listeners = new Set<() => void>()
  let snapshot: CatalogState = { engines: [], status: 'idle' }
  let pending: Promise<void> | undefined
  let invalidated = false
  const publish = (next: CatalogState) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  let operations = new Map<string, string>()
  const runOperation = async <T,>(id: string, kind: string, action: () => Promise<T>) => {
    if (operations.has('all') || operations.has(id) || (id === 'all' && operations.size)) return
    operations = new Map(operations).set(id, kind)
    publish({ ...snapshot, operations })
    try {
      const result = await action()
      await refreshAfterChange()
      return result
    } finally {
      operations = new Map(operations)
      operations.delete(id)
      publish({ ...snapshot, operations })
    }
  }
  const refresh = () => {
    if (pending) return pending
    pending = Promise.resolve().then(load).then(engines => {
      publish({ ...snapshot, engines, status: 'ready' })
    }, () => {
      publish({ ...snapshot, status: 'error' })
    }).finally(() => { pending = undefined })
    if (snapshot.status !== 'ready') publish({ ...snapshot, status: 'loading' })
    return pending
  }
  const refreshAfterChange = async () => {
    // An in-flight catalog read may predate the change.
    if (pending) await pending
    return refresh()
  }
  return {
    getSnapshot: () => snapshot,
    refresh,
    refreshAfterChange,
    async invalidate() {
      if (snapshot.status === 'idle' || invalidated) return
      invalidated = true
      await pending
      invalidated = false
      return refresh()
    },
    runOperation,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (snapshot.status === 'idle') void refresh()
      return () => listeners.delete(listener)
    },
  }
}
