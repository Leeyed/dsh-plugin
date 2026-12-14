import { closeSync, lstatSync, mkdirSync, openSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { homedir } from 'node:os'
import { claudeExternalAuthEnvKeys } from '../engines/claude-cli-admin.mjs'
import { createSymlink } from './profile-files.mjs'
import { profileHistoryLayout, sharesNativeLayout } from './session-history-layout.mjs'
import { sessionHistoryEntries } from './history-layout.mjs'
import { portableLayout } from './profile-migration.mjs'
import type { StoredProfile } from './profile-store.mjs'

export function agyPrivateEnv(dir: string) {
  const winDirs = process.platform === 'win32' ? {
    USERPROFILE: dir,
    APPDATA: join(dir, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(dir, 'AppData', 'Local'),
  } : {}
  return {
    HOME: dir,
    XDG_CONFIG_HOME: join(dir,'.config'),
    ...winDirs,
    // AGY's Linux keyring uses one entry for all homes; disable D-Bus so it
    // falls back to file storage. On Windows, SSH_CONNECTION forces file-based
    // credential fallback instead of sharing Windows Credential Manager.
    ...(process.platform === 'linux'
      ? { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null/dsh-agy-private-bus', ANTIGRAVITY_CREDENTIAL_SCOPE: undefined }
      : process.platform === 'win32'
        ? { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22', ANTIGRAVITY_CREDENTIAL_SCOPE: undefined }
        : { ANTIGRAVITY_CREDENTIAL_SCOPE: `dsh-agy-${basename(dir)}` }),
    ANTIGRAVITY_GEMINI_DIR: undefined,
    ANTIGRAVITY_APP_DATA_DIR: undefined,
    ANTIGRAVITY_CONFIG_REL_DIR: undefined,
    AGY_ACCOUNT: undefined,
    AGY_ADC_AUTH: undefined,
  }
}

// Launch can fill missing links, but only the migration service may replace existing entries.
function linkMissing(source: string, destination: string, directory: boolean) {
  if (lstatSync(destination, {throwIfNoEntry:false})) return
  const target = statSync(source, {throwIfNoEntry:false})
  if (target && (directory ? target.isDirectory() : target.isFile())) createSymlink(source, destination, directory)
}

export function createProfileDirectories(store: string, engineProfiles: (id: string) => { list: StoredProfile[] }) {
  function allEngineProfileLists() {
    return {
      agy: engineProfiles('agy').list,
      codex: engineProfiles('codex').list,
      claude: engineProfiles('claude').list,
    }
  }
  function prepareProfileHome(engineId: string, profileId: string) {
    const dir = join(store, 'profiles', engineId, profileId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (engineId === 'agy') {
      const env = agyPrivateEnv(dir)
      for (const path of [env.XDG_CONFIG_HOME, env.APPDATA, env.LOCALAPPDATA]) {
        if (path) mkdirSync(path, { recursive: true, mode: 0o700 })
      }
    }
    return dir
  }
  function prepareProfileLinks(engineId: string, profileId: string) {
    const dir = prepareProfileHome(engineId, profileId)
    const { nativeRoot, isoRoot, specs } = profileHistoryLayout(engineId, dir, homedir())
    const history = sessionHistoryEntries(engineId)
    if (history && sharesNativeLayout(engineId, dir, history)) {
      mkdirSync(isoRoot, { recursive: true, mode: 0o700 })
      for (const { name, kind } of specs) {
        const target = join(nativeRoot, name), path = join(isoRoot, name)
        if (lstatSync(path, { throwIfNoEntry: false })) continue
        if (kind === 'directory') mkdirSync(target, { recursive: true, mode: 0o700 })
        else if (!lstatSync(target, { throwIfNoEntry: false })) {
          // Reserve an empty native index before the CLI can create a private one.
          try { closeSync(openSync(target, 'wx', 0o600)) }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        }
        if (kind !== 'directory' && !statSync(target).isFile()) throw new Error('Invalid native history file')
        createSymlink(target, path, kind === 'directory')
      }
    }
    const agy = engineId === 'agy'
    const layout = portableLayout(engineId, agy ? join(homedir(), '.gemini') : nativeRoot, agy ? join(dir, '.gemini') : isoRoot)
    if (!layout) return
    mkdirSync(layout.local, {recursive:true,mode:0o700})
    linkMissing(join(layout.config, 'skills'), join(layout.local, 'skills'), true)
    linkMissing(join(layout.config, layout.rules), join(layout.local, layout.rules), false)
  }

  function resolveProfileEnv(engineId: string, profileId: string, pendingProfile?: StoredProfile): NodeJS.ProcessEnv | undefined {
    if (!profileId || profileId === 'default') return undefined
    const profile = pendingProfile || engineProfiles(engineId).list.find(item => item.id === profileId)
    if (!profile) return undefined
    if (profile.kind === 'env') {
      const env: Record<string, string> = {}
      for (const [k, v] of Object.entries(profile.env || {})) {
        if (typeof k === 'string' && /^[A-Z_][A-Z0-9_]*$/i.test(k) && typeof v === 'string' && v) env[k] = v
      }
      return Object.keys(env).length ? env : undefined
    }
    if (profile.kind !== 'isolated') return undefined
    const dir = join(store, 'profiles', engineId, profile.id)
    if (engineId === 'agy') return agyPrivateEnv(dir)
    if (engineId === 'codex') {
      return {
        CODEX_HOME: dir,
        OPENAI_API_KEY: undefined, OPENAI_BASE_URL: undefined, CODEX_API_KEY: undefined, CODEX_ACCESS_TOKEN: undefined,
        OPENAI_FEDERATION_RULE_ID: undefined, OPENAI_IDENTITY_TOKEN_FILE: undefined, OPENAI_WORKLOAD_IDENTITY_CONTEXT: undefined,
      }
    }
    if (engineId === 'claude') {
      return {
        CLAUDE_CONFIG_DIR: dir,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: dir,
        ...Object.fromEntries(claudeExternalAuthEnvKeys.map(key => [key, undefined])),
      }
    }
    return undefined
  }
  return { allEngineProfileLists, prepareProfileHome, prepareProfileLinks, resolveProfileEnv }
}
