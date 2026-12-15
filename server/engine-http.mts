import { randomUUID } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { RuntimeEngine } from '../registry.mjs'
import { preserveCodexResumePaths } from './codex-account-history.mjs'
import { directOriginError, type createDshGateway } from './dsh-gateway.mjs'
import { nativeDshEndpoint } from './dsh-native-endpoint.mjs'
import type { createEngineAdmin } from './engine-admin.mjs'
import type { createEngineLogins } from './engine-login.mjs'
import { body, json, reject, requestError, textField } from './http.mjs'
import type { LiveSession } from './live-session.mjs'
import type { createProfileDirectories } from './profile-directories.mjs'
import { profileEnvironment } from './profile-environment.mjs'
import type { createProfileStatus } from './profile-status.mjs'
import { dshDefaults, type createProfileStore, type ProfileOverride, type ProfileSettings, type StoredProfile } from './profile-store.mjs'
import { sessionConfigId } from './session-config.mjs'
import type { createSessionLaunch } from './session-launch.mjs'
import {
  availableDefaultProfileId, dshProfileId, hasSessionHistory, isDshSource, type ConnectionSource, type createSessionProfiles,
} from './session-profiles.mjs'
import { inspectIsolatedHistoryState } from './shared-assets.mjs'

type Admin = ReturnType<typeof createEngineAdmin>
type Launch = ReturnType<typeof createSessionLaunch>
type Services = Pick<ReturnType<typeof createProfileStore>, 'readProfiles' | 'writeProfiles' | 'engineProfiles'> &
  Pick<ReturnType<typeof createProfileDirectories>, 'resolveProfileEnv'> &
  Pick<ReturnType<typeof createSessionProfiles>, 'sessionProfiles' | 'remainingAccounts' | 'nativeDefaultProfileId' |
    'sessionProfileId' | 'agyHistoryProfileId' | 'profileModelProvider' | 'sharesSessionHistory'> &
  ReturnType<typeof createProfileStatus> & Pick<Admin, 'inspectEngineAdmin' | 'updateEngineAdmin'> &
  Pick<ReturnType<typeof createEngineLogins>, 'activeLogin' | 'handleLogin'> &
  Pick<Launch, 'supportsNamedSource' | 'profileConfigChoices'> & {
    store: string
    signal: AbortSignal
    engines: { list(): readonly RuntimeEngine[]; get(id: string): RuntimeEngine | undefined }
    engineAdmin: Pick<Admin['engineAdmin'], 'get'>
    namedConfigs: Pick<Launch['namedConfigs'], 'list'>
    dshGateway: Pick<ReturnType<typeof createDshGateway>, 'refresh' | 'profiles' | 'warm' | 'invalidateRoutes' | 'allowsDirectBaseUrl' | 'protocol'>
    supportsDsh(engineId: string): boolean
    sessions: Pick<ReadonlyMap<string, LiveSession>, 'values'>
    agySigningOut: Pick<Set<string>, 'has' | 'add' | 'delete'>
    adapterInUse(session: LiveSession): boolean
    closeIdleAdapters(engineId: string, profileId?: string): Promise<unknown>[]
    requireClosed(engineId: string, profileId: string): void
    invalidateAccountUsage(): void
    saveSnapshot(session: LiveSession): void
    broadcastEngineAccountSnapshots(engineId: string): void
  }

function setOverride(overrides: Record<string, ProfileOverride>, id: string, next: ProfileOverride) {
  if (Object.keys(next).length) overrides[id] = next
  else delete overrides[id]
}

function dshOverride(data: Record<string, unknown>, prev: ProfileOverride): ProfileOverride {
  let routePolicy = prev.routePolicy
  if (data.routePolicy !== undefined) {
    if (data.routePolicy === '' || data.routePolicy === 'auto') routePolicy = undefined
    else if (data.routePolicy === 'converted' || data.routePolicy === 'direct') routePolicy = data.routePolicy
    else throw reject(400, 'Invalid DSH route policy')
  }
  let baseUrl = prev.baseUrl
  if (data.baseUrl !== undefined) {
    const raw = typeof data.baseUrl === 'string' ? data.baseUrl.trim() : ''
    if (!raw) baseUrl = undefined
    else {
      const normalized = nativeDshEndpoint(raw)
      if (!normalized) throw reject(400, 'Enter a valid HTTPS or localhost base URL')
      baseUrl = normalized
    }
  }
  let authStyle = prev.authStyle
  if (data.authStyle !== undefined) {
    if (data.authStyle === '' || data.authStyle === 'default') authStyle = undefined
    else if (data.authStyle === 'bearer' || data.authStyle === 'x-api-key') authStyle = data.authStyle
    else throw reject(400, 'Invalid DSH authentication header style')
  }
  return {
    ...(prev.disabled ? { disabled: true } : {}),
    ...(routePolicy ? { routePolicy } : {}),
    ...(routePolicy === 'direct' && baseUrl ? { baseUrl } : {}),
    ...(routePolicy !== 'converted' && authStyle ? { authStyle } : {}),
  }
}

const enginesPath = '/api/direct-chat/engines'

export function createEngineHttp({
  store, signal, engines, sessions, agySigningOut, supportsDsh, dshGateway,
  engineAdmin, inspectEngineAdmin, updateEngineAdmin, activeLogin, handleLogin,
  readProfiles, writeProfiles, engineProfiles, resolveProfileEnv,
  sessionProfiles, remainingAccounts, nativeDefaultProfileId, sessionProfileId, agyHistoryProfileId,
  profileModelProvider, sharesSessionHistory, profileAuthStatus, replaceDefaultAgyAuth,
  sessionProfileIdentity, sessionProfileName, listEngineProfilesWithStatus,
  namedConfigs, supportsNamedSource, profileConfigChoices, adapterInUse, closeIdleAdapters, requireClosed,
  invalidateAccountUsage, saveSnapshot, broadcastEngineAccountSnapshots,
}: Services) {
  async function listEngines(res: ServerResponse) {
    const checks: Promise<unknown>[] = engines.list()
      .filter(provider => provider.cliInfo && !engineAdmin.get(provider.id)?.checkedAt)
      .map(provider => inspectEngineAdmin(provider))
    if (engines.list().some(provider => supportsDsh(provider.id))) checks.push(dshGateway.refresh().catch(() => {}))
    await Promise.all(checks)
    const agy = engines.get('agy')
    if (agy?.authStatus && agy.readOAuthAccount) await profileAuthStatus(agy, 'default', undefined, true).catch(() => {})
    let configs: ReturnType<typeof namedConfigs.list> = []
    try { configs = namedConfigs.list() } catch (error) {
      if (requestError(error).status !== 409) throw error // The settings endpoint reports the catalog error.
    }
    return json(res, 200, {
      engines: engines.list().map(provider => {
        const { id, label, meta, capabilities, updateCli, checkUpdate, cliInfo, logoutCli, loginSpec, loginCommand } = provider
        const admin = engineAdmin.get(id)
        const profiles = engineProfiles(id)
        const available = sessionProfiles(provider, profiles)
        const defaultProfileId = availableDefaultProfileId(profiles.defaultProfileId, available)
        for (const item of available) {
          if (item.id !== defaultProfileId || !isDshSource(item) || item.disabled) continue
          dshGateway.warm(id, item.id, dshDefaults(item).dshModel)
          break
        }
        const { pending: _pending, authProfileId, authenticated, account, authLabel, authIdentity: _authIdentity,
          loginCommand: activeLoginCommand, ...status } = admin || {}
        if (authProfileId === defaultProfileId) {
          Object.assign(status, { authenticated, account, authLabel, loginCommand: activeLoginCommand })
        }
        return {
          id, label, dshProtocol: dshGateway.protocol(id),
          ...(meta ? { meta } : {}),
          ...(capabilities ? { capabilities } : {}),
          canCheckUpdate: Boolean(checkUpdate || cliInfo),
          canUpdate: Boolean(updateCli),
          canLogout: Boolean(logoutCli),
          canLogin: Boolean(loginSpec),
          loginMode: loginSpec ? loginSpec.mode ?? 'browser' : undefined,
          canMultiOAuth: Boolean(loginSpec?.multiOAuth),
          ...(loginCommand ? { loginCommand } : {}),
          defaultProfileId,
          profiles: available.map(item => {
            const account = sessionProfileIdentity(provider, item)
            const dsh = isDshSource(item)
            const defaultModelId = dsh && item.models.find(model => model.id === item.defaults?.model)?.id
            const override = dsh ? profiles.overrides[item.id] : undefined
            return {
              id: item.id, name: sessionProfileName(provider, item, account), kind: item.kind, ...(account ? { account } : {}),
              sessionConfigs: profileConfigChoices(id, item, profiles.overrides, configs),
              ...(item.disabled ? { disabled: true } : {}),
              ...(dsh ? { provider: item.provider, models: item.models,
                ...(item.routeBlocked ? {routeBlocked:true} : {}),
                ...(defaultModelId ? { defaultModelId } : {}),
                ...(override?.routePolicy ? { routePolicy: override.routePolicy } : {}),
                ...(override?.baseUrl ? { baseUrl: override.baseUrl } : {}),
                ...(override?.authStyle ? { authStyle: override.authStyle } : {}) } : {}),
            }
          }),
          ...(admin ? { status } : {}),
        }
      }),
    })
  }

  async function logout(req: IncomingMessage, res: ServerResponse, provider: RuntimeEngine) {
    const engineId = provider.id
    if (typeof provider.logoutCli !== 'function') throw reject(400, 'This engine does not support logout')
    const data = await body(req)
    const profileId = typeof data.profileId === 'string' && data.profileId ? data.profileId : nativeDefaultProfileId(engineId)
    const selected = sessionProfiles(provider).find(profile => profile.id === profileId)
    if (!selected) throw reject(404, 'Unknown account')
    if (!['default', 'isolated'].includes(selected.kind)) throw reject(409, 'This account uses configured credentials')
    const bound = [...sessions.values()].filter(s => s.record.engine === engineId &&
      (sessionProfileId(s.record) === profileId || s.bindingChange?.profileId === profileId))
    if (bound.some(s => adapterInUse(s) || s.record.queue.length)) throw reject(409, 'Account is in use by a session')
    const env = resolveProfileEnv(engineId, profileId)
    if (engineId === 'agy') {
      if (agySigningOut.has(profileId) || activeLogin('agy')?.profileId === profileId) {
        throw reject(409, 'The account is already changing')
      }
      agySigningOut.add(profileId)
    }
    try {
      if (engineId === 'agy') {
        requireClosed(engineId, profileId)
        const closing = await Promise.allSettled(closeIdleAdapters(engineId, profileId))
        if (closing.some(result => result.status === 'rejected')) {
          throw reject(409, 'AGY could not close the sessions using this account')
        }
      }
      await provider.logoutCli({ signal, env })
      if (engineId === 'agy' && profileId === 'default') replaceDefaultAgyAuth({ authenticated: false })
      if (engineId !== 'agy') closeIdleAdapters(engineId, profileId)
      invalidateAccountUsage()
      if (engineId === 'agy') await engineAdmin.get(engineId)?.pending
      const status = await inspectEngineAdmin(provider, { remote: false })
      broadcastEngineAccountSnapshots(engineId)
      return json(res, 200, { status })
    } finally {
      if (engineId === 'agy') agySigningOut.delete(profileId)
    }
  }

  function requireIdleAccount(engineId: string, profileId: string, afterClose: boolean) {
    requireClosed(engineId, profileId)
    if (activeLogin(engineId)?.profileId === profileId || (engineId === 'agy' && agySigningOut.has(profileId))) {
      throw reject(409, 'The account is already changing')
    }
    for (const s of sessions.values()) {
      if (s.record.engine !== engineId) continue
      const bound = sessionProfileId(s.record) === profileId || s.bindingChange?.profileId === profileId
      const usesHistory = engineId === 'agy' && agyHistoryProfileId(s.record) === profileId
      if (!bound && !usesHistory) continue
      if (adapterInUse(s) || s.record.queue.length || s.closing || s.terminalStarts?.size || s.terminals?.size || (s.adapter && (afterClose || !bound))) {
        throw reject(409, 'Account is in use by a session')
      }
    }
  }

  function prepareHistoryForRemoval(engineId: string, profile: StoredProfile, dir: string) {
    if (profile.kind !== 'isolated' || !['agy', 'codex', 'claude'].includes(engineId) || !existsSync(dir)) return
    const diskState = inspectIsolatedHistoryState(engineId, dir, homedir())
    if (diskState.needsMigration) throw reject(409, 'Merge the separate conversation history before deleting this account')
    if (engineId === 'codex') {
      try { preserveCodexResumePaths(diskState.nativeRoot, dir) }
      catch { throw reject(409, 'Could not verify Codex resume paths. Close the CLI and check native history before deleting this account.') }
    }
  }

  function rebindSessions(engineId: string, profileId: string, shared: ConnectionSource | undefined) {
    for (const s of sessions.values()) {
      if (s.record.engine !== engineId) continue
      const matchesProfile = s.record.profileId === profileId
      const matchesAgyHistory = engineId === 'agy' && s.record.agyHistoryProfileId === profileId
      if (!matchesProfile && !matchesAgyHistory) continue
      if (matchesProfile && shared) {
        s.adapterLaunch = undefined
        s.record.profileId = shared.id
        if (isDshSource(shared)) {
          const { dshModel, dshReasoningEffort } = dshDefaults(shared)
          Object.assign(s.record, { dshProfileName: shared.name, dshModel, dshReasoningEffort })
        }
      }
      if (matchesAgyHistory) delete s.record.agyHistoryProfileId
      saveSnapshot(s)
    }
  }

  async function changeProfile(req: IncomingMessage, res: ServerResponse, provider: RuntimeEngine) {
    const engineId = provider.id
    const data = await body(req)
    const action = data.action
    const dsh = dshProfileId(data.profileId) && supportsDsh(engineId)
    if (!dsh && dshProfileId(data.profileId)) throw reject(400, 'This engine cannot use a DSH connection source')
    if (dsh) {
      if (action !== 'setDefault' && action !== 'setDisabled' && action !== 'update') {
        throw reject(400, 'DSH accounts are managed in DSH settings')
      }
      await dshGateway.refresh()
    }
    const all = readProfiles()
    const cur: ProfileSettings = all[engineId] || { defaultProfileId: 'default', list: [] }
    cur.list = Array.isArray(cur.list) ? [...cur.list] : []
    function persist() {
      all[engineId] = cur
      writeProfiles(all)
    }

    if (action === 'create') {
      const name = textField(data.name, 'name').trim().slice(0, 60)
      const kind = data.kind === 'env' ? 'env' : data.kind === 'snapshot' ? 'snapshot' : 'isolated'
      if (kind === 'snapshot' && engineId === 'agy') throw reject(409, 'Add an isolated Google OAuth account')
      const profileId = randomUUID().slice(0, 8)
      const sanitizedEnv = kind === 'env' ? profileEnvironment(data.env) : undefined
      if (kind === 'env' && !sanitizedEnv) throw reject(400, 'An environment account needs at least one variable')
      cur.list.push({ id: profileId, name, kind, ...(sanitizedEnv ? { env: sanitizedEnv } : {}) })
      persist()
    } else if (action === 'setDefault' || action === 'setDisabled') {
      const profileId = textField(data.profileId, 'profileId')
      const isConfig = (profileId.startsWith('config:') || profileId.startsWith('provider:')) &&
        typeof provider.configProfiles === 'function' && provider.configProfiles().some(p => p.id === profileId)
      const availableDsh = dsh && dshGateway.profiles(engineId).some(p => p.id === profileId)
      if (profileId !== 'default' && !isConfig && !availableDsh && !cur.list.some(p => p.id === profileId)) {
        throw reject(404, 'Unknown profile')
      }
      if (action === 'setDefault') {
        if (engineId === 'agy' && profileId !== 'default' && !availableDsh && !cur.list.some(p => p.id === profileId && p.kind === 'isolated')) {
          throw reject(409, 'Choose an isolated AGY account or the native default account')
        }
        cur.defaultProfileId = profileId
        if (cur.overrides?.[profileId]?.disabled) {
          const nextOverride = { ...cur.overrides[profileId] }
          delete nextOverride.disabled
          setOverride(cur.overrides, profileId, nextOverride)
        }
      } else {
        const overrides = cur.overrides && typeof cur.overrides === 'object' ? { ...cur.overrides } : {}
        cur.overrides = overrides
        const nextOverride = { ...overrides[profileId] }
        if (data.disabled) nextOverride.disabled = true
        else delete nextOverride.disabled
        setOverride(overrides, profileId, nextOverride)
        if (data.disabled) {
          const candidates = remainingAccounts(provider, cur, profileId)
          if ((cur.defaultProfileId ?? 'default') === profileId) {
            const fallback = candidates.find(p => sharesSessionHistory(engineId, p, overrides)) || candidates[0]
            cur.defaultProfileId = fallback.id
          }
        }
      }
      persist()
      if (action === 'setDisabled') closeIdleAdapters(engineId, profileId)
      await inspectEngineAdmin(provider, { remote: false })
    } else if (action === 'update') {
      const profileId = textField(data.profileId, 'profileId')
      cur.overrides = cur.overrides && typeof cur.overrides === 'object' ? { ...cur.overrides } : {}
      if (dsh) {
        const source = dshGateway.profiles(engineId).find(p => p.id === profileId)
        if (!source) throw reject(404, 'Unknown profile')
        const previous = cur.overrides[profileId] ?? {}
        const next = dshOverride(data, previous)
        if (next.baseUrl && !dshGateway.allowsDirectBaseUrl(engineId, source.provider, next.baseUrl)) {
          throw Object.assign(reject(400, directOriginError), {code:'dsh_direct_origin'})
        }
        if (isDeepStrictEqual(previous, next)) {
          return json(res, 200, { profiles: await listEngineProfilesWithStatus(provider) })
        }
        setOverride(cur.overrides, profileId, next)
        persist()
        dshGateway.invalidateRoutes(engineId, source.provider)
        closeIdleAdapters(engineId, profileId)
      } else {
        const item = cur.list.find(p => p.id === profileId)
        if (item?.kind === 'env') {
          if (typeof data.name === 'string' && data.name.trim()) item.name = data.name.trim().slice(0, 60)
          if (data.env && typeof data.env === 'object') {
            const next = profileEnvironment(data.env, item.env)
            if (!next && !profileEnvironment(cur.overrides[profileId]?.env)) {
              throw reject(409, 'Keep at least one environment variable or delete the account')
            }
            item.env = next
          }
        } else if (item?.kind === 'isolated') {
          item.name = textField(data.name, 'name').trim().slice(0, 60)
          if (engineId === 'agy') item.autoNamed = false
          else delete item.autoNamed
        } else {
          const prev = cur.overrides[profileId] || {}
          const nextEnv = profileEnvironment(data.env, prev.env)
          setOverride(cur.overrides, profileId, {
            ...(prev.disabled ? { disabled: true } : {}),
            ...(nextEnv ? { env: nextEnv } : {}),
            ...(typeof data.baseUrl === 'string' && data.baseUrl.trim() ? { baseUrl: data.baseUrl.trim() } : {}),
          })
        }
        persist()
        if (item?.kind !== 'isolated') {
          closeIdleAdapters(engineId)
          await inspectEngineAdmin(provider, { remote: false })
        }
      }
    } else if (action === 'delete') {
      const profileId = textField(data.profileId, 'profileId')
      if (profileId === 'default') throw reject(400, 'Cannot delete default profile')
      const deletingProfile = cur.list.find(p => p.id === profileId)
      if (!deletingProfile) throw reject(404, 'Unknown profile')
      requireIdleAccount(engineId, profileId, false)
      const closing = closeIdleAdapters(engineId, profileId)
      if (closing.length) {
        const results = await Promise.allSettled(closing)
        if (results.some(result => result.status === 'rejected')) throw reject(409, 'Could not close sessions using this account')
        if (!isDeepStrictEqual(readProfiles(), all)) throw reject(409, 'Account settings changed during deletion')
        requireIdleAccount(engineId, profileId, true)
      }
      const overrides = cur.overrides ?? {}
      const candidates = remainingAccounts(provider, { ...cur, overrides }, profileId)
      const sharesHistory = (item: ConnectionSource) => sharesSessionHistory(engineId, item, overrides)
      const preferred = candidates.find(item => item.id === (cur.defaultProfileId ?? 'default'))
      const shared = preferred && sharesHistory(preferred) ? preferred : candidates.find(sharesHistory)
      for (const { record } of sessions.values()) {
        if (record.engine !== engineId || record.profileId !== profileId) continue
        if (!shared) throw reject(409, 'Keep an enabled account with shared history for existing sessions')
        if (sessionConfigId(record) !== 'default' && !supportsNamedSource(engineId, shared, overrides)) {
          throw reject(409, 'Switch the sessions using a named configuration to a compatible account before deletion')
        }
        const nextProvider = profileModelProvider(provider, shared, overrides)
        if (hasSessionHistory(record) && record.modelProvider && nextProvider && record.modelProvider !== nextProvider) {
          throw reject(409, 'Switch the sessions to the new model provider before deleting this account')
        }
      }
      const dir = join(store, 'profiles', engineId, profileId)
      prepareHistoryForRemoval(engineId, deletingProfile, dir)
      cur.list = cur.list.filter(p => p.id !== profileId)
      if (cur.overrides && Object.hasOwn(cur.overrides, profileId)) delete cur.overrides[profileId]
      if (cur.defaultProfileId === profileId) cur.defaultProfileId = (shared ?? candidates[0]).id
      persist()
      rebindSessions(engineId, profileId, shared)
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
      await inspectEngineAdmin(provider, { remote: false })
    } else {
      throw reject(400, 'Unknown profile action')
    }
    broadcastEngineAccountSnapshots(engineId)
    return json(res, 200, { profiles: await listEngineProfilesWithStatus(provider) })
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse, path: string) {
    const [engineId, op, arg1, arg2] = path.slice(enginesPath.length + 1).split('/')
    if (!engineId || !op) throw reject(404, 'Unknown endpoint')
    const provider = engineId === 'all' ? undefined : engines.get(engineId)
    if (op === 'login') return handleLogin(req, res, provider, engineId, arg1, arg2)
    if (arg1 !== undefined) throw reject(404, 'Unknown endpoint')
    if (op === 'check' && req.method === 'POST') {
      if (engineId === 'all') {
        await Promise.allSettled(engines.list().map(p => inspectEngineAdmin(p, { remote: true })))
        return json(res, 200, { ok: true })
      }
      if (!provider) throw reject(404, 'Unknown engine')
      return json(res, 200, { status: await inspectEngineAdmin(provider, { remote: true }) })
    }
    if (op === 'update' && req.method === 'POST') {
      if (!provider) throw reject(404, 'Unknown engine')
      return json(res, 200, { status: await updateEngineAdmin(provider) })
    }
    if (op === 'logout' && req.method === 'POST') {
      if (!provider) throw reject(404, 'Unknown engine')
      return logout(req, res, provider)
    }
    if (op === 'profiles' && (req.method === 'GET' || req.method === 'POST')) {
      if (!provider) throw reject(404, 'Unknown engine')
      if (req.method === 'POST') return changeProfile(req, res, provider)
      return json(res, 200, { profiles: await listEngineProfilesWithStatus(provider) })
    }
    throw reject(404, 'Unknown endpoint')
  }

  return function handleEngineHttp(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (url.pathname === enginesPath && req.method === 'GET') return listEngines(res)
    if (url.pathname.startsWith(enginesPath + '/')) return dispatch(req, res, url.pathname)
  }
}
