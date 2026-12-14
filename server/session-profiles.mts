import { join } from 'node:path'
import { hasCliSearchOverride } from '../engines/cli-process.mjs'
import type { createDshGateway } from './dsh-gateway.mjs'
import { reject } from './http.mjs'
import type { createProfileDirectories } from './profile-directories.mjs'
import { profileEnvironment } from './profile-environment.mjs'
import { dshDefaults, savedTitleModel, type createProfileStore, type ProfileSettings, type StoredProfile } from './profile-store.mjs'
import { sharesNativeLayout } from './session-history-layout.mjs'
import { sourceHistoryAccess } from './session-resume-policy.mjs'
import { messageCount, type SessionRecord } from './session-storage.mjs'

type Overrides = NonNullable<ProfileSettings['overrides']>
export type Profile = StoredProfile & {
  configProfile?: string; modelProvider?: string; envKey?: string; defaultBaseUrl?: string; hasInlineKey?: boolean
}
export type ProfileProvider = {
  id: string
  configProfiles?(): readonly Profile[]
  defaultModelProvider?(env?: NodeJS.ProcessEnv, profileName?: string): string | undefined
}
type GatewayProfiles = ReturnType<typeof createDshGateway>['profiles']
type DshSource = ReturnType<GatewayProfiles>[number] & { defaults?: Parameters<typeof dshDefaults>[0]['defaults'] }
export type ConnectionSource = (Profile | DshSource) & { disabled: boolean }
type Binding = Pick<SessionRecord, 'engine' | 'profileId' | 'imported' | 'agyHistoryProfileId'>
type LaunchRecord = Binding & Partial<Pick<SessionRecord, 'configId' | 'modelProvider' | 'dshModel' | 'dshReasoningEffort' |
  'options' | 'forkedFrom' | 'hasWebTurns' | 'messages'>>
export type AccountLaunch = {
  env?: NodeJS.ProcessEnv; geminiDirectory?: string; extraArgs?: string[]; modelProvider?: string
  isolatedProfile?: { engine: string; profileId: string }
  engine?: string; dshProfile?: string; dshModel?: string; dshReasoningEffort?: string; dshTitleModel?: string
}

type Services = Pick<ReturnType<typeof createProfileStore>, 'engineProfiles'> &
  Pick<ReturnType<typeof createProfileDirectories>, 'resolveProfileEnv'> & {
    store: string
    supportsDsh(engine: string): boolean
    dshProfiles: GatewayProfiles
    sharedHistoryEnv(engine: string): readonly string[] | undefined
  }

export const dshProfileId = (id: unknown): id is `dsh:${string}` => typeof id === 'string' && id.startsWith('dsh:')
export const nativeProfileEntry = (item: Profile) => !dshProfileId(item.id) && item.kind !== 'dsh'
export const isDshSource = (item: ConnectionSource): item is DshSource & { disabled: boolean } => item.kind === 'dsh'

export function hasSessionHistory(record: LaunchRecord) {
  return Boolean(record.imported || record.forkedFrom || record.hasWebTurns || messageCount(record))
}

export function profileSettings(profile: Profile, overrides: Overrides) {
  const provider = profile.modelProvider ? overrides[`provider:${profile.modelProvider}`] : undefined
  const own = overrides[profile.id]
  return {
    env: { ...profileEnvironment(profile.env), ...profileEnvironment(provider?.env), ...profileEnvironment(own?.env) },
    baseUrl: own?.baseUrl || provider?.baseUrl,
  }
}

export function availableDefaultProfileId(profileId: string, available: readonly ConnectionSource[]) {
  if (!dshProfileId(profileId) || available.some(item => item.id === profileId && !item.disabled)) return profileId
  return available.find(item => !item.disabled)?.id ?? profileId
}

export function createSessionProfiles({ store, engineProfiles, resolveProfileEnv, supportsDsh, dshProfiles, sharedHistoryEnv }: Services) {
  function sessionProfiles(provider: ProfileProvider, { list = [], overrides = {}, defaultDshModels }: ProfileSettings = engineProfiles(provider.id)) {
    const defaults: Profile[] = [{ id: 'default', name: 'Default', kind: 'default' }]
    const raw = provider.id === 'agy'
      ? [...defaults, ...list.filter(item => item.kind === 'isolated')]
      : [...defaults, ...(provider.configProfiles?.() || []), ...list].filter(item => {
          if (item.kind === 'env') return Boolean(profileEnvironment(item.env) || profileEnvironment(overrides[item.id]?.env))
          return item.kind !== 'snapshot' && (item.kind !== 'isolated' || ['codex','claude'].includes(provider.id))
        })
    const sources: ConnectionSource[] = raw.filter(nativeProfileEntry).map(item => ({ ...item, disabled: Boolean(overrides[item.id]?.disabled) }))
    if (supportsDsh(provider.id)) sources.push(...dshProfiles(provider.id).map(item => ({
      ...item, disabled: Boolean(overrides[item.id]?.disabled), defaults: defaultDshModels?.[item.id],
    })))
    return sources
  }

  function customCliProfiles(provider: ProfileProvider, settings: ProfileSettings) {
    const { list = [], overrides = {} } = settings
    const ids = new Set<string>()
    if (![...list, ...Object.values(overrides)].some(item => hasCliSearchOverride(item.env))) return ids
    for (const profile of sessionProfiles(provider, settings)) {
      if (!isDshSource(profile) && hasCliSearchOverride(profileSettings(profile, overrides).env)) ids.add(profile.id)
    }
    return ids
  }

  function remainingAccounts(provider: ProfileProvider, settings: ProfileSettings, excludedId: string) {
    const candidates = sessionProfiles(provider, settings).filter(item => item.id !== excludedId && !item.disabled)
    if (!candidates.length) throw reject(409, 'Keep at least one enabled account')
    return candidates
  }

  function nativeDefaultProfileId(engine: string, profileId = engineProfiles(engine).defaultProfileId) {
    return dshProfileId(profileId) ? 'default' : profileId
  }

  function sessionProfileId(record: Binding) {
    return record.profileId ?? (record.imported || record.engine === 'agy' ? 'default' : nativeDefaultProfileId(record.engine))
  }

  function agyHistoryProfileId(record: Binding) {
    return record.agyHistoryProfileId ?? sessionProfileId(record)
  }

  function profileModelProvider(provider: ProfileProvider, profile: Profile | undefined, overrides: Overrides) {
    if (!profile || provider.id !== 'codex') return
    if (profile.kind === 'dsh') return 'dsh-direct-chat'
    const env = profile.kind === 'isolated' ? { CODEX_HOME: join(store, 'profiles', 'codex', profile.id) } : profileSettings(profile, overrides).env
    return profile.modelProvider || provider.defaultModelProvider?.(env, profile.configProfile)
  }

  function sharesSessionHistory(engine: string, profile: Profile | undefined, overrides: Overrides) {
    if (!profile) return false
    const settings = profileSettings(profile, overrides)
    const access = sourceHistoryAccess(engine, { kind: profile.kind,
      customProvider: Boolean(profile.modelProvider || profile.configProfile || settings.baseUrl), envKeys: Object.keys(settings.env) }, sharedHistoryEnv(engine))
    if (typeof access === 'boolean') return access
    return sharesNativeLayout(engine, join(store, 'profiles', engine, profile.id), access)
  }

  function accountLaunch(record: LaunchRecord, provider: ProfileProvider | undefined, profileId = sessionProfileId(record), switching = false): AccountLaunch {
    if (!provider) throw reject(409, 'The account bound to this session is unavailable')
    if (dshProfileId(profileId)) {
      if (!supportsDsh(record.engine)) throw reject(409, 'This engine cannot use a DSH connection source')
      if (switching) {
        const target = sessionProfiles(provider).find(item => item.id === profileId && !item.disabled)
        if (!target || !isDshSource(target)) throw reject(409, 'The selected account is unavailable')
        return {engine:record.engine,dshProfile:profileId,...dshDefaults(target)}
      }
      return {engine:record.engine,dshProfile:profileId,dshModel:record.dshModel,
        dshReasoningEffort:record.dshReasoningEffort,dshTitleModel:savedTitleModel(record.options)}
    }
    const profiles=engineProfiles(record.engine)
    const profile=sessionProfiles(provider,profiles).find(item=>item.id===profileId)
    if (!profile || isDshSource(profile)) throw reject(409,'The account bound to this session is unavailable')
    const {env:overrides,baseUrl}=profileSettings(profile,profiles.overrides)
    const baseEnv=profile.kind==='isolated' ? resolveProfileEnv(record.engine,profileId,profile) : undefined
    const env={...overrides,...baseEnv}
    const modelProvider=profile.modelProvider || (switching ?
      (hasSessionHistory(record) ? profileModelProvider(provider,profile,profiles.overrides) : undefined) : record.modelProvider)
    const extraArgs=record.engine==='codex' ? [
      ...(profileId.startsWith('config:') ? ['-c',`profile=${profileId.slice('config:'.length)}`] :
        profileId.startsWith('provider:') ? ['-c',`model_provider=${modelProvider}`] : []),
      ...(baseUrl && modelProvider ? ['-c',`model_providers.${modelProvider}.base_url=${JSON.stringify(baseUrl)}`] : []),
    ] : []
    const geminiDirectory = record.engine === 'agy' && profile.kind === 'isolated'
      ? join(store, 'profiles', 'agy', profileId, '.gemini')
      : undefined
    const isolatedProfile = profile.kind === 'isolated' && ['agy', 'codex', 'claude'].includes(record.engine)
      ? { engine: record.engine, profileId }
      : undefined
    return {
      ...(Object.keys(env).length ? {env} : {}),
      ...(geminiDirectory ? {geminiDirectory} : {}),
      ...(isolatedProfile ? {isolatedProfile} : {}),
      ...(extraArgs.length ? {extraArgs} : {}),
      ...(modelProvider ? {modelProvider} : {}),
    }
  }

  return { sessionProfiles, customCliProfiles, remainingAccounts, nativeDefaultProfileId, sessionProfileId, agyHistoryProfileId,
    profileModelProvider, sharesSessionHistory, accountLaunch }
}
