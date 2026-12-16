import { lstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { accountEmail, execCli, execSystemTool, parseSemver, type AdminOptions } from './cli-admin-common.mjs'

type AgyStoredAuth = { authenticated: true; account: string }
type AgyAuthStatus = AgyStoredAuth | { authenticated: false; account?: never }
type AgyKeyringItem = { unique: true; path: string; marker: string } | { unique: false; marker?: never }
type FinishDefaultOAuthOptions = AdminOptions & { output?: unknown; previousMarker?: string }

function field(value: unknown, key: string): unknown {
  if (value !== null && typeof value === 'object') return Reflect.get(value, key)
}

function parseJson(text: string): unknown {
  return JSON.parse(text)
}

function agyStoredAuth(data: unknown, token: unknown): AgyStoredAuth | undefined {
  const expires = field(token, 'expiry_date') ?? Date.parse(String(field(token, 'expiry')))
  if (agyTokenField(field(token, 'refresh_token')) ||
      (agyTokenField(field(token, 'access_token')) && (typeof expires !== 'number' || !Number.isFinite(expires) || expires > Date.now()))) {
    return { authenticated: true, account: accountEmail(field(data, 'id_token_email')) || 'Google OAuth' }
  }
}

const agyTokenField = (value: unknown) => typeof value === 'string' && value.length > 0
const agyTokenFile = 'antigravity-oauth-token'
const agyLegacyCredentialFiles = ['oauth_creds.json', 'credentials.json']

function agyOAuthDirectory(env?: NodeJS.ProcessEnv) {
  const effective = { ...process.env, ...env }
  if (effective.ANTIGRAVITY_APP_DATA_DIR && isAbsolute(effective.ANTIGRAVITY_APP_DATA_DIR)) {
    return effective.ANTIGRAVITY_APP_DATA_DIR
  }
  return join(effective.ANTIGRAVITY_GEMINI_DIR || join(effective.HOME || homedir(), '.gemini'),
    effective.ANTIGRAVITY_APP_DATA_DIR || 'antigravity-cli')
}

function readAgyFileAuth(directory: string, legacy = false) {
  const files = [agyTokenFile, ...(legacy ? agyLegacyCredentialFiles : [])]
  for (const name of files) {
    try {
      const data = parseJson(readFileSync(join(directory, name), 'utf8'))
      const token = field(data, 'token')
      const auth = agyStoredAuth(data, name === agyTokenFile ? token : (token || data))
      if (auth) return auth
    } catch {}
  }
}

function readAgyOAuthEmail(home?: string) {
  const directory = home ? join(home, '.gemini', 'antigravity-cli') : agyOAuthDirectory()
  const account = readAgyFileAuth(directory)?.account
  return accountEmail(account)
}

const agyAuthStateFile = (directory: string) => join(directory, 'cache', 'acp-auth-state.json')

function agyNativeOAuthMarker(env?: NodeJS.ProcessEnv) {
  const file = agyAuthStateFile(agyOAuthDirectory(env))
  try {
    if (field(parseJson(readFileSync(file, 'utf8')), 'methodId') === 'oauth-personal') {
      const info = statSync(file, { bigint: true })
      return `${info.ino}:${info.mtimeNs}`
    }
  } catch {}
}

function agyReceiptFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'direct-chat', 'agy-default-oauth.json')
}

function readAgyReceipt(marker: string | undefined) {
  if (!marker) return
  try {
    const receipt = parseJson(readFileSync(agyReceiptFile(), 'utf8'))
    if (field(receipt, 'marker') !== marker) return
    const account = accountEmail(field(receipt, 'account'))
    if (account) return { account, item: field(receipt, 'item') }
  } catch {}
}

const agyKeyringAttributes = ['service', 'gemini', 'username', 'antigravity']
const agyKeyringOptions = ['--user', '--auto-start=no', '--json=short']
const agyKeyringDestination = 'org.freedesktop.secrets'
const agyKeyringPath = /^\/org\/freedesktop\/secrets\/collection\/(?:\w+\/)+\w+$/

function agyUsesNativeKeyring(env?: NodeJS.ProcessEnv) {
  const effective = { ...process.env, ...env }
  return process.platform === 'linux' && !effective.ANTIGRAVITY_CREDENTIAL_SCOPE && !effective.AGY_ACCOUNT && !effective.AGY_ADC_AUTH
}

const windowsAgyTarget = 'gemini:antigravity'
const windowsAgyMarker = 'win32-cmdkey'

async function windowsAgyCredential({ signal, env }: AdminOptions) {
  if (process.platform !== 'win32') return
  const effective = { ...process.env, ...env }
  // AGY uses file storage over SSH, including the isolated Windows profile.
  // Never let the machine's default credential authenticate a different home.
  if (effective.SSH_CONNECTION || effective.AGY_ACCOUNT || effective.AGY_ADC_AUTH) return
  const scope = effective.ANTIGRAVITY_CREDENTIAL_SCOPE
  if (env && !scope) return
  try {
    if (scope) {
      const { stdout } = await execCli('cmdkey', ['/list'], { signal, env, timeout: 1_500 })
      return stdout.includes(scope) ? scope : undefined
    }
    const { stdout } = await execCli('cmdkey', ['/list:' + windowsAgyTarget], { signal, env, timeout: 1_500 })
    // Locale-independent: the target name appears in the header AND on the target line when present.
    if (stdout.split(windowsAgyTarget).length > 2) return windowsAgyTarget
  } catch {}
}

function isAgyKeyringPathList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((path: unknown) => typeof path === 'string' && agyKeyringPath.test(path))
}

async function searchAgyKeyring({ signal, env }: AdminOptions) {
  const { stdout } = await execSystemTool('busctl', [...agyKeyringOptions, 'call', agyKeyringDestination, '/org/freedesktop/secrets',
    'org.freedesktop.Secret.Service', 'SearchItems', 'a{ss}', '2', ...agyKeyringAttributes], { signal, env, timeout: 1_500 })
  const data = field(parseJson(stdout), 'data')
  if (!Array.isArray(data)) throw new Error('Invalid AGY keyring search')
  const [unlocked, locked]: unknown[] = data
  if (!isAgyKeyringPathList(unlocked) || !isAgyKeyringPathList(locked)) throw new Error('Invalid AGY keyring search')
  return { unlocked, locked }
}

function agyKeyringValue(stdout: string): unknown {
  const data = field(parseJson(stdout), 'data')
  return Array.isArray(data) ? data[0] : data
}

async function agyKeyringItem({ signal, env }: AdminOptions): Promise<AgyKeyringItem | undefined> {
  if (!agyUsesNativeKeyring(env)) return
  const matches = await searchAgyKeyring({ signal, env }).catch(() => undefined)
  if (!matches?.unlocked.length) return
  const { unlocked, locked } = matches
  if (unlocked.length !== 1 || locked.length) return { unique: false }
  const [item] = unlocked
  try {
    const times = await Promise.all(['Created', 'Modified'].map(field => execSystemTool('busctl', [...agyKeyringOptions, 'get-property',
      agyKeyringDestination, item, 'org.freedesktop.Secret.Item', field], { signal, env, timeout: 1_500 })))
    const [created, modified] = times.map(({ stdout }) => agyKeyringValue(stdout))
    if (Number.isSafeInteger(created) && Number.isSafeInteger(modified)) {
      return { path: item, marker: `${item}:${created}:${modified}`, unique: true }
    }
  } catch {}
  return { unique: false }
}

async function readAgyKeyringAuth(item: AgyKeyringItem | undefined, signal?: AbortSignal) {
  if (!item?.unique) return
  try {
    const { stdout } = await execSystemTool('secret-tool', ['search', ...agyKeyringAttributes], { signal, timeout: 1_500 })
    const [header, ...lines] = stdout.split(/\r?\n/)
    const suffix = item.path.slice(item.path.lastIndexOf('/'))
    if (header !== `[${suffix}]` && header !== `[${item.path}]`) return
    const secret = 'secret = '
    const line = lines.find(line => line.startsWith(secret))
    if (!line) return
    const data = parseJson(line.slice(secret.length))
    return agyStoredAuth(data, field(data, 'token'))
  } catch {}
}

const agyLogoutError = (message: string, code: string) => Object.assign(new Error(message), { status: 409, code })
const agyNativeLogoutError = () => agyLogoutError(
  'Open AGY in a terminal and run /logout to sign out of the native login.', 'agy_native_logout_manual')

async function clearAgyNativeKeyring(signal?: AbortSignal) {
  if (!agyUsesNativeKeyring()) throw agyNativeLogoutError()
  let matches
  try {
    matches = await searchAgyKeyring({ signal })
  } catch (error) {
    signal?.throwIfAborted()
    if (/Failed to connect to bus: (?:No medium found|No such file or directory|Connection refused)|Call failed: (?:The name is not activatable|The name .+ was not provided by any .service files|Name has no owner)/i
      .test(String(field(error, 'stderr')))) return
    throw agyNativeLogoutError()
  }
  const { unlocked, locked } = matches
  if (locked.length || unlocked.length > 1) throw agyNativeLogoutError()
  if (!unlocked.length) return
  try {
    const { stdout } = await execSystemTool('busctl', [...agyKeyringOptions, 'call', agyKeyringDestination, unlocked[0],
      'org.freedesktop.Secret.Item', 'Delete'], { signal, timeout: 1_500 })
    if (agyKeyringValue(stdout) !== '/') throw agyNativeLogoutError()
  } catch {
    signal?.throwIfAborted()
    throw agyNativeLogoutError()
  }
}

function clearAgyFileCredentials(directory: string, home?: string) {
  if (home) {
    for (const folder of [home, join(home, '.gemini'), directory, join(directory, 'cache')]) {
      const stat = lstatSync(folder, { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) throw new Error('Unexpected AGY profile directory')
    }
  }
  const files = [join(directory, agyTokenFile)]
  if (!home || process.platform === 'win32') {
    for (const name of agyLegacyCredentialFiles) {
      const file = join(directory, name)
      try {
        const data = parseJson(readFileSync(file, 'utf8'))
        const token = field(data, 'token') || data
        if (agyTokenField(field(token, 'access_token')) || agyTokenField(field(token, 'refresh_token'))) files.push(file)
      } catch (error) {
        if (field(error, 'code') !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
      }
    }
  }
  const state = agyAuthStateFile(directory)
  try {
    if (field(parseJson(readFileSync(state, 'utf8')), 'methodId') === 'oauth-personal') files.push(state)
  } catch (error) {
    if (field(error, 'code') !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
  }
  for (const file of files) rmSync(file, { force: true })
}

export const agyCliAdmin = {
  loginCommand: 'agy acp --login',
  loginSpec: { bin: 'agy', args: ['acp', '--login'], needsCode: true, multiOAuth: true },
  readOAuthAccount: readAgyOAuthEmail,
  nativeOAuthMarker: agyNativeOAuthMarker,
  async finishDefaultOAuth({ output, previousMarker, signal, env }: FinishDefaultOAuthOptions): Promise<AgyAuthStatus> {
    const lines = String(output || '').trimEnd().split(/\r?\n/).map(line => line.trim())
    const emailMatch = lines.map(line => accountEmail(/^Logged in as (.+)\.$/.exec(line)?.[1])).findLast(Boolean)
    const hasLoggedInLine = lines.some(line => /^Logged in\.?$/i.test(line))
    const marker = agyNativeOAuthMarker(env)
    if (marker && marker === previousMarker) return { authenticated: false }
    // cmdkey reports presence, not whether this attempt refreshed the credential.
    if (!emailMatch && !hasLoggedInLine) return { authenticated: false }
    const winItem = await windowsAgyCredential({ signal, env })
    if (!marker && !winItem) return { authenticated: false }
    const account = emailMatch || 'Google OAuth'
    const fileAuth = readAgyFileAuth(agyOAuthDirectory(env))
    const item = fileAuth?.account !== account ? await agyKeyringItem({ signal, env }) : undefined
    const credential = item?.marker || winItem
    if (credential && accountEmail(account)) {
      const file = agyReceiptFile()
      writeFileSync(file + '.tmp', JSON.stringify({ marker: marker || windowsAgyMarker, item: credential, account }), { mode: 0o600 })
      renameSync(file + '.tmp', file)
    }
    return { authenticated: true, account }
  },
  async cliInfo({ signal, env }: AdminOptions = {}) {
    const { stdout } = await execCli('agy', ['--version'], { signal, env })
    return { version: parseSemver(stdout) }
  },
  async checkUpdate({ signal, env }: AdminOptions = {}) {
    const { stdout } = await execCli('agy', ['--version'], { signal, env })
    return { version: parseSemver(stdout) }
  },
  async updateCli({ signal, env }: AdminOptions = {}) {
    const { stdout, stderr } = await execCli('agy', ['update'], { signal, timeout: 120_000, env })
    const { stdout: verOut } = await execCli('agy', ['--version'], { signal, env }).catch(() => ({ stdout: '' }))
    const text = [stdout, stderr].filter(Boolean).join('\n').trim()
    return {
      version: parseSemver(verOut),
      output: text.slice(0, 1000),
      restartSuggested: /restart|\u91cd\u542f/i.test(text),
    }
  },
  async logoutCli({ signal, env }: AdminOptions = {}): Promise<{ authenticated: false }> {
    // AGY only exposes its /logout command in the interactive CLI.
    signal?.throwIfAborted()
    if (!env) await clearAgyNativeKeyring(signal)
    try {
      const home = env?.HOME
      if (env && !home) throw new Error('Missing AGY profile directory')
      const directory = home ? join(home, '.gemini', 'antigravity-cli') : agyOAuthDirectory()
      clearAgyFileCredentials(directory, home)
      if (!env) rmSync(agyReceiptFile(), { force: true })
    } catch {
      throw agyLogoutError('AGY could not clear the selected profile\u2019s local credentials.', 'agy_logout_storage')
    }
    if ((await agyCliAdmin.authStatus({ signal, env })).authenticated) {
      throw agyLogoutError('AGY still reports this account as signed in.', 'agy_logout_storage')
    }
    return { authenticated: false }
  },
  async authStatus({ signal, env }: AdminOptions = {}): Promise<AgyAuthStatus> {
    if (!env) {
      const receipt = readAgyReceipt(agyNativeOAuthMarker())
      const item = await agyKeyringItem({ signal })
      if (item) {
        if (item.unique && receipt?.item === item.marker) return { authenticated: true, account: receipt.account }
        return await readAgyKeyringAuth(item, signal) || { authenticated: true, account: 'Google OAuth' }
      }
    }
    const fileAuth = readAgyFileAuth(agyOAuthDirectory(env), !env || Boolean(env?.SSH_CONNECTION))
    if (fileAuth) return fileAuth
    const winItem = await windowsAgyCredential({ signal, env })
    if (winItem) {
      const receipt = !env ? readAgyReceipt(agyNativeOAuthMarker() || windowsAgyMarker) : undefined
      return { authenticated: true, account: receipt?.item === winItem ? receipt.account : 'Google OAuth' }
    }
    return { authenticated: false }
  },
}
