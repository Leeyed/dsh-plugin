import { join } from 'node:path'
import type { AuthStatus, Provider } from './engine-admin.mjs'
import { profileLoginCommand } from './engine-login.mjs'
import type { createProfileDirectories } from './profile-directories.mjs'
import { profileEnvironment } from './profile-environment.mjs'
import type { createProfileStore, StoredProfile } from './profile-store.mjs'
import { availableDefaultProfileId, isDshSource, nativeProfileEntry, type createSessionProfiles, type Profile, type ProfileProvider } from './session-profiles.mjs'

export type ProfileStatusProvider = Provider & ProfileProvider & { readOAuthAccount?(home?: string): string | undefined }
type Services = Pick<ReturnType<typeof createProfileStore>, 'engineProfiles'> &
  Pick<ReturnType<typeof createProfileDirectories>, 'resolveProfileEnv'> &
  Pick<ReturnType<typeof createSessionProfiles>, 'sessionProfiles'> & {
    store: string; signal: AbortSignal
    refreshSources(engine: string): Promise<void>
    adminStatus(engine: string): { authProfileId?: string; authenticated?: boolean; authIdentity?: string } | undefined
  }

export function createProfileStatus({ store, signal, engineProfiles, resolveProfileEnv, sessionProfiles, refreshSources, adminStatus }: Services) {
  function agyAutomaticName(item: StoredProfile) {
    return item.kind === 'isolated' && (item.autoNamed ?? /^Antigravity #\d+$/.test(item.name ?? ''))
  }
  let defaultAgyAuth: AuthStatus | undefined
  let defaultAgyAuthPending: Promise<AuthStatus | undefined> | undefined
  function replaceDefaultAgyAuth(auth: AuthStatus) {
    defaultAgyAuthPending = undefined
    defaultAgyAuth = auth
  }

  async function profileAuthStatus(provider: Provider, profileId: string, env?: NodeJS.ProcessEnv, fresh = false) {
    const options = { signal, env }
    if (provider.id !== 'agy' || profileId !== 'default') return provider.authStatus?.(options)
    // A keyring lookup started before a settings request may already have sampled the old identity.
    if (fresh && defaultAgyAuthPending) await defaultAgyAuthPending.catch(() => {})
    if (!defaultAgyAuthPending) {
      const pending = Promise.resolve().then(() => provider.authStatus?.(options)).then(auth => {
        if (defaultAgyAuthPending === pending) defaultAgyAuth = auth
        return auth
      }, error => {
        if (defaultAgyAuthPending === pending) defaultAgyAuth = undefined
        throw error
      }).finally(() => {
        if (defaultAgyAuthPending === pending) defaultAgyAuthPending = undefined
      })
      defaultAgyAuthPending = pending
    }
    return defaultAgyAuthPending
  }
  function sessionProfileIdentity(provider: ProfileStatusProvider, item: StoredProfile) {
    if (item.kind !== 'default' && item.kind !== 'isolated') return
    if (provider.id === 'agy') {
      if (item.id === 'default' && provider.authStatus) {
        const account = defaultAgyAuth?.authenticated ? defaultAgyAuth.account : undefined
        return account !== 'Google OAuth' ? account : undefined
      }
      const home = item.id === 'default' ? undefined : join(store, 'profiles', 'agy', item.id)
      return provider.readOAuthAccount?.(home)
    }
    const status = adminStatus(provider.id)
    if (status?.authProfileId === item.id && status.authenticated) return status.authIdentity
  }
  function sessionProfileName(provider: ProfileProvider, item: StoredProfile, account?: string | null) {
    if (provider.id === 'agy' && (item.id === 'default' || agyAutomaticName(item))) return account || item.name
    return item.name
  }

  async function listEngineProfilesWithStatus(provider: ProfileStatusProvider) {
    await refreshSources(provider.id)
    const settings = engineProfiles(provider.id)
    const { list, overrides } = settings
    const available = sessionProfiles(provider, settings)
    const defaultProfileId = availableDefaultProfileId(settings.defaultProfileId, available)
    const configList = typeof provider.configProfiles === 'function' ? provider.configProfiles() : []
    const entries: (Profile & { isDefault: boolean })[] = [
      { id: 'default', name: 'Default', kind: 'default', isDefault: defaultProfileId === 'default' },
      ...configList.map(item => ({ ...item, isDefault: defaultProfileId === item.id })),
      ...list.map(item => ({ ...item, isDefault: defaultProfileId === item.id })),
    ]
    const native = await Promise.all(entries.filter(nativeProfileEntry).map(async item => {
      const override = overrides[item.id]
      const env = item.kind === 'config'
        ? profileEnvironment(override?.env)
        : resolveProfileEnv(provider.id, item.id)
      let auth: AuthStatus | undefined
      if (item.kind === 'config') {
        const providerOverride = item.modelProvider ? overrides[`provider:${item.modelProvider}`] : undefined
        if (item.envKey) {
          const hasKey = Boolean(env?.[item.envKey] || providerOverride?.env?.[item.envKey] || process.env[item.envKey] || item.hasInlineKey)
          const effectiveUrl = override?.baseUrl || providerOverride?.baseUrl || item.defaultBaseUrl || ''
          auth = {
            authenticated: hasKey,
            account: hasKey
              ? (effectiveUrl ? `${item.name} · ${effectiveUrl}` : item.name)
              : `Missing ${item.envKey}`,
          }
        } else if (item.hasInlineKey) {
          auth = { authenticated: true, account: item.defaultBaseUrl ? `${item.name} · ${item.defaultBaseUrl}` : item.name }
        } else {
          try { auth = await provider.authStatus?.({ signal }) } catch { /* Unavailable CLI. */ }
        }
      } else if (item.kind === 'snapshot' && provider.id === 'agy') {
        auth = { authenticated: false, account: item.name }
      } else {
        auth = typeof provider.authStatus === 'function'
          ? await profileAuthStatus(provider, item.id, env, true).catch(() => ({}))
          : {}
      }
      return {
        id: item.id,
        name: provider.id === 'agy' && agyAutomaticName(item) && auth?.account && auth.account !== 'Google OAuth'
          ? auth.account : item.name,
        kind: item.kind,
        isDefault: item.isDefault,
        disabled: Boolean(override?.disabled),
        authenticated: auth?.authenticated,
        account: auth?.account,
        authLabel: auth?.label,
        envKey: item.envKey || '',
        defaultBaseUrl: item.defaultBaseUrl || '',
        baseUrl: override?.baseUrl || item.defaultBaseUrl || '',
        hasEnvKeyOverride: Boolean(item.envKey && env?.[item.envKey]),
        envKeys: item.kind === 'env' ? Object.keys(item.env || {}) : Object.keys(env || {}).filter(key => env?.[key] !== undefined),
        loginCommand: ['env', 'config', 'snapshot'].includes(item.kind) ? '' : profileLoginCommand(provider, env),
      }
    }))
    return [...native, ...available.filter(isDshSource).map(item => {
      const override = overrides[item.id]
      return {
        id: item.id, name: item.name, kind: item.kind, isDefault: item.id === defaultProfileId, disabled: item.disabled,
        ...(item.routeBlocked ? {routeBlocked:true} : {}),
        ...(override?.routePolicy ? { routePolicy: override.routePolicy } : {}),
        ...(override?.baseUrl ? { baseUrl: override.baseUrl } : {}),
        ...(override?.authStyle ? { authStyle: override.authStyle } : {}),
      }
    })]
  }

  return { profileAuthStatus, replaceDefaultAgyAuth, sessionProfileIdentity, sessionProfileName, listEngineProfilesWithStatus }
}
