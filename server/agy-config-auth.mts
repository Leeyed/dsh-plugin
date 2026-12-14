import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from 'node:fs'
import { isAbsolute, join } from 'node:path'

type AuthEnvironment = Record<string, unknown>

interface FixedOAuthOptions {
  accountHome?: string
  geminiDirectory?: string
  appDataDirectory?: string
  env?: AuthEnvironment
  hostEnv?: AuthEnvironment
  sourceEnv?: AuthEnvironment
}

const privateBus = 'unix:path=/dev/null/dsh-agy-private-bus'
const authStateLimit = 4096
const settingsLimit = 1024 * 1024
const authOverrides = [
  'AGY_ACCOUNT', 'AGY_ADC_AUTH', 'ANTIGRAVITY_CREDENTIAL_SCOPE',
  'ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_APP_DATA_DIR', 'ANTIGRAVITY_CONFIG_REL_DIR',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_ACCESS_TOKEN',
  'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_GCA',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT_ID', 'GCLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'CLOUDSDK_CONFIG',
  'CLOUDSDK_AUTH_ACCESS_TOKEN', 'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
  'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_VERTEX_BASE_URL', 'CODE_ASSIST_ENDPOINT', 'CLOUD_CODE_ENDPOINT',
]
const settingsOverrides = new Set([
  'account', 'auth', 'authconfig', 'authmethod', 'authtype', 'selectedauthtype', 'credentials',
  'accesstoken', 'refreshtoken', 'oauthtoken', 'apikey', 'geminiapikey', 'googleapikey',
  'baseurl', 'endpoint', 'apiendpoint', 'customendpoint', 'cloudcodeendpoint', 'codeassistendpoint',
  'providers', 'modelprovider', 'custommodels', 'custommodelsconfig', 'orchestrator',
  'vertexai', 'usevertexai', 'adcauth',
])

function unavailable(reason: string) {
  return Object.assign(new Error(`Fixed AGY OAuth unavailable: ${reason}`), {
    status: 409, code: 'agy_config_auth_unavailable',
  })
}

const ownedRegular = (info: Stats, uid: number) => info.isFile() && info.uid === uid && info.nlink === 1

export function readOwnedAgyJson(path: string, uid: number, limit: number, optional = false): unknown {
  const info = lstatSync(path, { throwIfNoEntry: !optional })!
  if (!info && optional) return {}
  if (!ownedRegular(info, uid) || (info.mode & 0o022)) throw new Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const opened = fstatSync(fd)
    if (opened.dev !== info.dev || opened.ino !== info.ino || !ownedRegular(opened, uid) ||
        (opened.mode & 0o022) || opened.size > limit) throw new Error()
    const data = Buffer.alloc(Math.min(opened.size, limit) + 1)
    let size = 0
    while (size < data.length) {
      const count = readSync(fd, data, size, data.length - size, null)
      if (!count) return JSON.parse(data.toString('utf8', 0, size).replace(/^\uFEFF/, ''))
      size += count
    }
    throw new Error()
  } finally {
    closeSync(fd)
  }
}

function hasSettingsOverride(settings: unknown) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return true
  const pending: object[] = [settings]
  while (pending.length) {
    for (const [key, value] of Object.entries(pending.pop() as Record<string, unknown>)) {
      if (settingsOverrides.has(key.toLowerCase().replace(/[-_]/g, ''))) return true
      if (value && typeof value === 'object') pending.push(value)
    }
  }
  return false
}

// accountHome must come from the registered, plugin-managed isolated profile, not a request or env.
// env is the final environment; hostEnv and sourceEnv are the separate, unfiltered inputs.
export function assertAgyFixedOAuthAvailable({ accountHome, geminiDirectory, appDataDirectory, env, hostEnv, sourceEnv }: FixedOAuthOptions = {}) {
  if (process.platform !== 'linux') throw unavailable('requires Linux')
  if (![env, hostEnv, sourceEnv].every(input => input && typeof input === 'object' && !Array.isArray(input))) {
    throw unavailable('requires explicit launch, host and source environments')
  }
  if ([env, hostEnv, sourceEnv].some(input => authOverrides.some(key => input![key] !== undefined))) {
    throw unavailable('conflicting authentication or routing override')
  }
  if (typeof accountHome !== 'string' || !isAbsolute(accountHome) || accountHome === '/' ||
      env!.HOME !== accountHome || geminiDirectory !== join(accountHome, '.gemini') ||
      appDataDirectory !== join(geminiDirectory, 'antigravity-cli')) {
    throw unavailable('requires the isolated account HOME and native data directories')
  }
  if (env!.DBUS_SESSION_BUS_ADDRESS !== privateBus) throw unavailable('requires the Linux keyring to be disabled')

  const uid = process.geteuid!()
  const cache = join(appDataDirectory, 'cache')
  try {
    for (const path of [accountHome, geminiDirectory, appDataDirectory, cache]) {
      const info = lstatSync(path)
      if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022)) throw unavailable('invalid account directory')
    }
    if (realpathSync(accountHome) !== accountHome) throw unavailable('invalid account HOME')
  } catch {
    throw unavailable('requires real, owner-controlled account directories')
  }

  try {
    const token = lstatSync(join(appDataDirectory, 'antigravity-oauth-token'))
    if (!ownedRegular(token, uid) || (token.mode & 0o7777) !== 0o600 || !token.size) {
      throw unavailable('invalid token metadata')
    }
  } catch {
    throw unavailable('requires a nonempty, owner-only 0600 regular token file')
  }

  let method: unknown
  try {
    method = (readOwnedAgyJson(join(cache, 'acp-auth-state.json'), uid, authStateLimit) as { methodId?: unknown } | null | undefined)?.methodId
  } catch {
    // Do not expose parse errors, state contents, or filesystem paths.
  }
  if (method !== 'oauth-personal') throw unavailable('requires native ACP oauth-personal state')

  try {
    if (hasSettingsOverride(readOwnedAgyJson(join(appDataDirectory, 'settings.json'), uid, settingsLimit, true))) {
      throw new Error()
    }
  } catch {
    throw unavailable('requires readable native account settings without authentication or routing overrides')
  }
}
