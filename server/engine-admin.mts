import type { RegisteredEngine } from '../engines/registry-types.mjs'
import { reject } from './http.mjs'
import { profileEnvironment } from './profile-environment.mjs'
import type { ProfileOverride, StoredProfile } from './profile-store.mjs'
import { excludesSubscriptionQuota } from './subscription-quota.mjs'

type Result<T> = T | Promise<T>
type Options = { signal: AbortSignal; env?: NodeJS.ProcessEnv }
type CliInfo = { version?: string; latestVersion?: string }
type CliUpdate = { version?: string; output?: string; restartSuggested?: boolean }
export type AuthStatus = { authenticated?: boolean; account?: string; label?: string; identity?: string }
export type Provider = Pick<RegisteredEngine, 'id' | 'excludesSubscriptionQuota'> & {
  cliInfo?(options: Options): Result<CliInfo | undefined>
  checkUpdate?(options: Options & { remote: boolean }): Result<CliInfo | undefined>
  updateCli?(options: { signal: AbortSignal }): Result<CliUpdate | undefined>
  authStatus?(options: Options): Result<AuthStatus | undefined>
  defaultModelProvider?(env?: NodeJS.ProcessEnv): string | undefined
  loginCommand?: string
}
type Status = CliInfo & {
  installed?: boolean; updating?: boolean; updateAvailable?: boolean; error?: string; checkedAt?: number
  authProfileId?: string; authenticated?: boolean; account?: string; authLabel?: string; authIdentity?: string
  loginCommand?: string; restartRequired?: boolean; busySessions?: number; lastOutput?: string
}
type Dependencies = {
  signal: AbortSignal
  engineProfiles(engineId: string): {
    defaultProfileId: string
    list: readonly StoredProfile[]
    overrides: Readonly<Record<string, ProfileOverride | undefined>>
  }
  nativeDefaultProfileId(engineId: string, configuredProfileId: string): string
  resolveProfileEnv(engineId: string, profileId: string): NodeJS.ProcessEnv | undefined
  profileAuthStatus(provider: Provider, profileId: string, env?: NodeJS.ProcessEnv): Result<AuthStatus | undefined>
  profileLoginCommand(provider: Provider, env?: NodeJS.ProcessEnv): string
  closeIdleAfterUpdate(engineId: string): number
}

function compareSemver(a: string, b: string) {
  const parse = (value: string) => /(\d+\.\d+\.\d+)/.exec(value)?.[1].split('.').map(Number)
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}

export function createEngineAdmin({
  signal, engineProfiles, nativeDefaultProfileId, resolveProfileEnv, profileAuthStatus, profileLoginCommand, closeIdleAfterUpdate,
}: Dependencies) {
  const engineAdmin = new Map<string, Status & { pending?: Promise<Status> }>()

  async function inspect(provider: Provider, remote: boolean, prev: Status) {
    const next: Status = { ...prev, updating: prev.updating ?? false, error: undefined }
    const { defaultProfileId: configuredProfileId, list, overrides } = engineProfiles(provider.id)
    const defaultProfileId = nativeDefaultProfileId(provider.id, configuredProfileId)
    const env = resolveProfileEnv(provider.id, defaultProfileId)
    const unavailableAgy = provider.id === 'agy' && defaultProfileId !== 'default' &&
      !list.some(item => item.id === defaultProfileId && item.kind === 'isolated')
    try {
      let info: CliInfo | undefined
      if ((remote || typeof provider.cliInfo !== 'function') && typeof provider.checkUpdate === 'function') {
        info = await provider.checkUpdate({ signal, remote, env })
      } else if (typeof provider.cliInfo === 'function') {
        info = await provider.cliInfo({ signal, env })
      }
      if (info?.version) { next.version = info.version; next.installed = true }
      if (info?.latestVersion) next.latestVersion = info.latestVersion
      next.updateAvailable = Boolean(next.version && next.latestVersion && compareSemver(next.version, next.latestVersion) < 0)
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        next.installed = false
        delete next.version
        delete next.latestVersion
        delete next.authenticated
        delete next.account
        delete next.authIdentity
        next.updateAvailable = false
      }
    }
    if (next.installed !== false && typeof provider.authStatus === 'function') {
      try {
        const auth = unavailableAgy ? { authenticated: false } : await profileAuthStatus(provider, defaultProfileId, env)
        next.authProfileId = defaultProfileId
        if (auth?.authenticated !== undefined) next.authenticated = auth.authenticated
        next.account = auth?.account
        next.authLabel = auth?.label
        next.authIdentity = auth?.identity && !profileEnvironment(overrides[defaultProfileId]?.env) &&
          !excludesSubscriptionQuota(provider, provider.defaultModelProvider?.(env), env) ? auth.identity : undefined
      } catch {}
    }
    if (provider.loginCommand) next.loginCommand = unavailableAgy ? undefined : profileLoginCommand(provider, env)
    next.checkedAt = Date.now()
    return next
  }

  async function inspectEngineAdmin(provider: Provider | undefined, { remote = false } = {}) {
    if (!provider) return undefined
    const { id } = provider
    const prev = engineAdmin.get(id)
    if (prev?.pending) return prev.pending
    // Publish before calling provider hooks: a synchronous hook can itself start an update.
    const { promise: pending, resolve } = Promise.withResolvers<Status>()
    engineAdmin.set(id, { ...prev, pending })
    resolve(inspect(provider, remote, prev ?? {}).then(next => {
      const current = engineAdmin.get(id)
      if (current?.pending === pending) {
        engineAdmin.set(id, next)
        return next
      }
      const { pending: _, ...status } = current ?? {}
      return status
    }, (error: unknown) => {
      if (engineAdmin.get(id)?.pending === pending) {
        if (prev) engineAdmin.set(id, prev)
        else engineAdmin.delete(id)
      }
      throw error
    }))
    return pending
  }

  async function updateEngineAdmin(provider: Provider | undefined) {
    if (!provider || typeof provider.updateCli !== 'function') throw reject(400, 'This engine does not support CLI updates')
    const { id } = provider
    const { pending: _pending, error: _error, ...prev } = engineAdmin.get(id) ?? {}
    if (prev.updating) throw reject(409, 'Engine update already in progress')
    engineAdmin.set(id, { ...prev, updating: true, error: undefined })
    try {
      const res = await provider.updateCli({ signal })
      const busySessions = closeIdleAfterUpdate(id)
      const next: Status = {
        ...prev,
        updating: false,
        version: res?.version || prev.version,
        latestVersion: res?.version || prev.latestVersion,
        updateAvailable: false,
        restartRequired: busySessions > 0 || Boolean(res?.restartSuggested),
        busySessions,
        lastOutput: res?.output,
        checkedAt: Date.now(),
      }
      engineAdmin.set(id, next)
      return next
    } catch (error) {
      const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message : undefined
      engineAdmin.set(id, { ...prev, updating: false, error: message || 'Update failed' })
      throw error
    }
  }

  return { engineAdmin, inspectEngineAdmin, updateEngineAdmin }
}
