import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { spawnCli } from '../engines/cli-process.mjs'
import { body, json, reject, textField } from './http.mjs'
import type { createProfileStore, StoredProfile } from './profile-store.mjs'
import { nativeProfileEntry } from './session-profiles.mjs'
import { createLoginTerminal } from './login-terminal.mjs'

type Auth = { authenticated?: boolean; account?: string }
type AuthOptions = { signal: AbortSignal; env?: NodeJS.ProcessEnv }
export type LoginProvider = {
  id: string; label: string
  loginSpec?: { bin: string; args?: readonly string[]; multiOAuth?: boolean } & (
    {mode: 'terminal'; needsCode?: never} | {mode?: 'browser'; needsCode?: boolean})
  nativeOAuthMarker?(env?: NodeJS.ProcessEnv): string | undefined
  finishDefaultOAuth?(input: AuthOptions & { output: string; previousMarker?: string }): Promise<Auth>
  authStatus?(input: AuthOptions): Auth | undefined | Promise<Auth | undefined>
}
type Status = 'waiting_url' | 'waiting_auth' | 'finishing' | 'done' | 'error' | 'cancelled'
type Job = {
  id: string; engineId: string; profileId: string; creating: boolean; pendingProfile?: StoredProfile
  child?: ChildProcessWithoutNullStreams; terminal?: ReturnType<typeof createLoginTerminal>; stopping?: Promise<void>
  needsCode: boolean; status: Status; timer: NodeJS.Timeout
  authUrl?: string; account?: string; error?: string; errorCode?: string
}
type Services = Pick<ReturnType<typeof createProfileStore>, 'engineProfiles' | 'readProfiles' | 'writeProfiles'> & {
  store: string; signal: AbortSignal
  nativeDefaultProfileId(engineId: string, profileId: string): string
  prepareProfileHome(engineId: string, profileId: string): string
  resolveProfileEnv(engineId: string, profileId: string, profile?: StoredProfile): NodeJS.ProcessEnv | undefined
  agyAccountChanging(profileId: string): boolean
  signedIn(provider: LoginProvider, profileId: string, defaultAgy?: Auth): Promise<void>
}

export function profileLoginCommand(provider: { id: string; loginCommand?: string }, env?: NodeJS.ProcessEnv) {
  const base = provider?.loginCommand || provider?.id || ''
  if (!base) return ''
  if (!env) return base
  const unset = Object.entries(env).filter(([key, value]) => value === undefined && /^[A-Z_][A-Z0-9_]*$/i.test(key)).map(([key]) => key)
  const allowed = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'ANTIGRAVITY_CREDENTIAL_SCOPE']
  if (process.platform === 'win32') allowed.push('SSH_CONNECTION')
  const entries = Object.entries(env).filter(([k, v]) => v && allowed.includes(k))
  if (process.platform === 'win32') {
    if (!unset.length && !entries.length) return base
    // A child PowerShell keeps profile overrides out of the user's next login.
    const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
    const script = [...unset.map(key => `$env:${key}=$null`),
      ...entries.map(([key, value]) => `$env:${key}=${quote(value!)}`), base].join('; ')
    return 'powershell.exe -NoProfile -Command ' + quote(script)
  }
  const prefix = entries
    .map(([k, v]) => `${k}='${(v ?? '').replaceAll("'", "'\\''")}'`)
    .join(' ')
  return [unset.length ? 'env -u ' + unset.join(' -u ') : '', prefix, base].filter(Boolean).join(' ')
}

export function createEngineLogins({ store, signal, engineProfiles, readProfiles, writeProfiles, nativeDefaultProfileId,
  prepareProfileHome, resolveProfileEnv, agyAccountChanging, signedIn }: Services) {
  const loginJobs = new Map<string, Job>()
  const loginInProgress = (job: Job) => job.status === 'waiting_url' || job.status === 'waiting_auth' || job.status === 'finishing'
  const activeLogin = (engineId?: string) => [...loginJobs.values()].reverse().find(job =>
    (engineId ? job.engineId === engineId : !job.terminal) && loginInProgress(job))
  const loginDetails = (job: Job) => ({
    engineId: job.engineId,
    loginId: job.id,
    profileId: job.profileId,
    authUrl: job.authUrl,
    needsCode: job.needsCode,
    terminal: job.terminal ? true : undefined,
    status: job.status,
    account: job.account,
    error: job.error,
    errorCode: job.errorCode,
  })
  function retainFinishedLogin(job: Job, status: 'done' | 'error' | 'cancelled', error?: string) {
    clearTimeout(job.timer)
    job.status = status
    job.error = error
    job.authUrl = undefined
    job.terminal = undefined
    job.child = undefined
    if (signal.aborted) return
    job.timer = setTimeout(() => loginJobs.delete(job.id), 5 * 60_000)
    job.timer.unref?.()
  }
  function removePendingProfile(job: Job) {
    if (!job.pendingProfile) return
    try { rmSync(join(store, 'profiles', job.engineId, job.profileId), { recursive: true, force: true }) } catch {}
  }
  function stopLogin(job: Job, status: 'cancelled' | 'error', error?: string) {
    if (!loginInProgress(job)) return
    if (job.terminal) {
      if (job.stopping) return job.stopping
      clearTimeout(job.timer)
      job.status = 'finishing'
      job.stopping = job.terminal.close().then(() => {
        removePendingProfile(job)
        retainFinishedLogin(job,status,error)
      })
      return job.stopping
    }
    try { job.child?.kill() } catch {}
    retainFinishedLogin(job, status, error)
  }
  function startEngineLogin(provider: LoginProvider, { profileId, createProfile }: Record<string, unknown>) {
    if (!provider?.loginSpec?.bin) throw reject(400, 'This engine does not support interactive web login')
    if (createProfile !== undefined && typeof createProfile !== 'boolean') throw reject(400, 'createProfile must be a boolean')
    const profiles = engineProfiles(provider.id)
    let targetProfileId = profileId === undefined ? nativeDefaultProfileId(provider.id, profiles.defaultProfileId) : textField(profileId, 'profileId')
    const existing = activeLogin(provider.id)
    if (existing) {
      if (existing.terminal) throw reject(409,'A sign-in terminal is already open')
      if (existing.creating === Boolean(createProfile) && (createProfile || existing.profileId === targetProfileId)) return loginDetails(existing)
      throw reject(409, 'Finish or cancel the current sign-in before starting another')
    }
    const isAgy = provider.id === 'agy'
    let pendingProfile
    if (createProfile) {
      if (!provider.loginSpec.multiOAuth || !['agy', 'claude', 'codex'].includes(provider.id)) {
        throw reject(409, 'This engine does not support isolated OAuth accounts')
      }
      targetProfileId = randomUUID()
      pendingProfile = { id: targetProfileId, kind: 'isolated' }
    } else if (targetProfileId !== 'default' && !profiles.list.some(item => item.id === targetProfileId && item.kind === 'isolated' && nativeProfileEntry(item))) {
      throw reject(409, 'Choose a default or isolated OAuth account to sign in')
    }
    if (isAgy && agyAccountChanging(targetProfileId)) {
      throw reject(409, 'The account is changing in a session')
    }
    if (targetProfileId !== 'default') prepareProfileHome(provider.id, targetProfileId)
    const env = resolveProfileEnv(provider.id, targetProfileId, pendingProfile)
    const finishDefaultAgyOAuth = isAgy && targetProfileId === 'default' && provider.finishDefaultOAuth
    const previousOAuthMarker = finishDefaultAgyOAuth ? provider.nativeOAuthMarker?.(env) : undefined
    const terminal = provider.loginSpec.mode === 'terminal'
    const timeout = () => stopLogin(job, 'error', 'Sign-in timed out')
    const job: Job = {
      id: randomUUID(),
      engineId: provider.id,
      profileId: targetProfileId,
      creating: Boolean(createProfile),
      pendingProfile,
      needsCode: Boolean(provider.loginSpec.needsCode),
      status: terminal ? 'waiting_auth' : 'waiting_url',
      timer: setTimeout(timeout, terminal ? 30_000 : 5 * 60_000),
    }
    job.timer.unref?.()
    loginJobs.set(job.id, job)
    let output = ''
    let diagnosticTail = ''
    let nativeLoginOutput = ''
    if (terminal) {
      job.terminal = createLoginTerminal(provider.loginSpec,env,finish,() => { void stopLogin(job,'cancelled') })
      return {...loginDetails(job),terminalKey:job.terminal.key}
    }
    try {
      job.child = spawnCli(provider.loginSpec.bin, provider.loginSpec.args || [], {
        cwd: isAgy && env?.HOME ? env.HOME : homedir(),
        env: { ...process.env, ...env, BROWSER: 'true', DISPLAY: undefined, WAYLAND_DISPLAY: undefined },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      clearTimeout(job.timer)
      loginJobs.delete(job.id)
      removePendingProfile(job)
      throw error
    }
    const child = job.child
    const onChunk = (chunk: Buffer) => {
      if (isAgy && loginInProgress(job)) {
        const recent = diagnosticTail + stripVTControlCharacters(chunk.toString())
        if (/invalid_grant|access_denied/i.test(recent)) job.errorCode = 'engineSettings.oauthRejected'
        else if (!job.errorCode && /failed to exchange|token exchange failed/i.test(recent)) job.errorCode = 'engineSettings.oauthExchange'
        else if (!job.errorCode && /failed to (?:save|store|write) (?:oauth |the )?(?:token|credentials)/i.test(recent)) job.errorCode = 'engineSettings.oauthStore'
        diagnosticTail = recent.slice(-48)
      }
      if (job.status !== 'waiting_url') return
      output = (output + chunk.toString()).slice(-16000)
      const text = stripVTControlCharacters(output)
      const pattern = isAgy
        ? /https:\/\/accounts\.google\.com\/[^\s"'<>]+(?=[\s"'<>])/
        : /https:\/\/[^\s"'<>]+(?=[\s"'<>])/
      const match = pattern.exec(text)
      if (match) {
        job.authUrl = match[0]
        job.status = 'waiting_auth'
      }
    }
    child.stdout?.on('data', chunk => {
      if (finishDefaultAgyOAuth) nativeLoginOutput = (nativeLoginOutput + chunk.toString()).slice(-2048)
      onChunk(chunk)
    })
    child.stderr?.on('data', onChunk)
    child.stdin?.on('error', () => {})
    child.once('error', err => {
      if (loginInProgress(job)) retainFinishedLogin(job, 'error', err.message)
      removePendingProfile(job)
    })
    child.once('close', finish)
    return loginDetails(job)

    async function finish(code: number | null) {
      if (!loginInProgress(job)) {
        removePendingProfile(job)
        return
      }
      diagnosticTail = ''
      if (code !== 0) {
        retainFinishedLogin(job, 'error', `Sign-in exited (${code ?? 'signal'})`)
        removePendingProfile(job)
        return
      }
      job.status = 'finishing'
      clearTimeout(job.timer)
      try {
        const auth = finishDefaultAgyOAuth
          ? await finishDefaultAgyOAuth({ output: stripVTControlCharacters(nativeLoginOutput), previousMarker: previousOAuthMarker,
            signal, env })
          : await provider.authStatus?.({ signal, env })
        if (!loginInProgress(job) || job.stopping || signal.aborted) return
        if (typeof provider.authStatus === 'function' && auth?.authenticated !== true) {
          if (isAgy) job.errorCode ??= 'engineSettings.oauthMissing'
          if (isAgy) throw new Error('Antigravity finished without saving OAuth credentials for this account. Start a new sign-in and submit the code or final callback URL from that attempt.')
          throw new Error(`${provider.label} exited without storing OAuth credentials`)
        }
        job.account = auth?.account
        const all = readProfiles()
        const cur = all[provider.id] || { defaultProfileId: 'default', list: [] }
        if (job.pendingProfile) {
          const list = Array.isArray(cur.list) ? cur.list : []
          let number = list.length + 1
          while (list.some(item => item.name === `${provider.label} #${number}`)) number++
          const fallbackName = `${provider.label} #${number}`
          const name = !isAgy && job.account && job.account !== 'Google OAuth' ? job.account : fallbackName
          cur.list = [...list, { ...job.pendingProfile, name, ...(isAgy ? { autoNamed: true } : {}) }]
          all[provider.id] = cur
          writeProfiles(all)
          job.pendingProfile = undefined
        } else if (!isAgy && job.account && job.account !== 'Google OAuth') {
          const item = cur.list?.find(profile => profile.id === targetProfileId)
          if (item?.autoNamed) {
            item.name = job.account
            delete item.autoNamed
            writeProfiles(all)
          }
        }
        await signedIn(provider, targetProfileId, finishDefaultAgyOAuth ? auth : undefined)
        if (loginInProgress(job) && !job.stopping) retainFinishedLogin(job, 'done')
      } catch (error) {
        if (loginInProgress(job) && !job.stopping) retainFinishedLogin(job, 'error', error instanceof Error ? error.message : 'Sign-in failed')
      } finally {
        removePendingProfile(job)
      }
    }
  }

  async function handleLogin(req: IncomingMessage, res: ServerResponse, provider: LoginProvider | undefined,
    engineId: string, arg1?: string, arg2?: string) {
    if (engineId === 'all' && arg1 === 'active' && !arg2 && req.method === 'GET') {
      const job = activeLogin()
      return json(res, 200, { login: job ? loginDetails(job) : null })
    }
    if (!provider) throw reject(404, 'Unknown engine')
    if (arg1 === 'start' && !arg2 && req.method === 'POST') {
      const data = await body(req)
      if (signal.aborted || res.destroyed) throw reject(409, 'Sign-in is unavailable')
      return json(res, 200, startEngineLogin(provider, data))
    }
    if (arg1 && !arg2 && req.method === 'GET') {
      const job = loginJobs.get(arg1)
      if (!job || job.engineId !== engineId) throw reject(404, 'Unknown login session')
      return json(res, 200, loginDetails(job))
    }
    if (arg1 && (arg2 === 'terminal' || arg2 === 'input') && req.method === 'POST') {
      const data = await body(req, 96 * 1024)
      const job = loginJobs.get(arg1)
      if (!job || job.engineId !== engineId) throw reject(404,'Unknown login session')
      if (signal.aborted || job.status !== 'waiting_auth' || !job.terminal) throw reject(409,'No active login terminal')
      job.terminal.handle(arg2,data,res)
      if (arg2 === 'terminal') {
        clearTimeout(job.timer)
        job.timer = setTimeout(() => stopLogin(job,'error','Sign-in timed out'),5 * 60_000).unref()
      }
      return
    }
    if (arg1 && arg2 === 'code' && req.method === 'POST' && provider.loginSpec?.needsCode) {
      const job = loginJobs.get(arg1)
      if (!job || job.engineId !== engineId) throw reject(404, 'Unknown login session')
      const data = await body(req)
      const code = textField(data?.code, 'code').trim()
      if (/[\r\n]/.test(code) || code.length > 8192) throw reject(400, 'Invalid authorization code')
      const awaitingCode = job.status === 'waiting_auth' || (engineId !== 'agy' && job.status === 'waiting_url')
      const stdin = job.child?.stdin
      if (!awaitingCode || !job.needsCode || !stdin?.writable) {
        throw reject(409, 'This sign-in is no longer waiting for an authorization code')
      }
      if (engineId === 'agy' && /^https?:/i.test(code)) {
        const callback = URL.parse(code)
        const expected = new URL(textField(job.authUrl, 'authUrl'))
        const redirect = URL.parse(expected.searchParams.get('redirect_uri') || '')
        if (!callback?.searchParams.get('code') ||
            (redirect && (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname)) ||
            (callback.searchParams.has('state') && expected.searchParams.has('state') &&
              callback.searchParams.get('state') !== expected.searchParams.get('state'))) {
          throw Object.assign(reject(400, 'Paste the final callback URL or code from this sign-in'), { code: 'oauth_callback_invalid' })
        }
      }
      await new Promise<void>((resolve, rejectWrite) => stdin.write(code + '\n', error => {
        if (error) rejectWrite(reject(409, 'This sign-in is no longer accepting authorization codes'))
        else resolve()
      }))
      return json(res, 200, { ok: true })
    }
    if (arg1 && arg2 === 'cancel' && req.method === 'POST') {
      const job = loginJobs.get(arg1)
      if (job && job.engineId === engineId) {
        if (job.status === 'finishing' && !job.stopping) throw reject(409, 'Sign-in is already being finalized')
        await stopLogin(job, 'cancelled')
      }
      return json(res, 200, { ok: true })
    }
    throw reject(404, 'Unknown endpoint')
  }

  function disposeLogins() {
    const closing = []
    for (const job of loginJobs.values()) {
      closing.push(stopLogin(job, 'cancelled'))
      clearTimeout(job.timer)
    }
    loginJobs.clear()
    return Promise.all(closing)
  }
  return { activeLogin, handleLogin, disposeLogins }
}
