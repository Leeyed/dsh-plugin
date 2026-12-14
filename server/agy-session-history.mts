import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { migrateHistoryDirectories, type MigrationOptions } from './profile-files.mjs'
import { ensureSharedSqliteLink } from './profile-sqlite.mjs'

export const agyDataDirectory = (home = homedir()) => join(home, '.gemini', 'antigravity-cli')
export const agyIdeDataDirectory = (home = homedir()) => join(home, '.gemini', 'antigravity')
const historyDirectories = ['conversations', 'brain', 'annotations'] as const
const dshManagedSettings = new Set([
  'account', 'auth', 'authConfig', 'authMethod', 'authType', 'selectedAuthType', 'credentials',
  'accessToken', 'refreshToken', 'oauthToken', 'apiKey', 'geminiApiKey', 'baseUrl', 'endpoint',
  'providers', 'modelProvider', 'model', 'modelFeatures', 'customModels', 'customModelsConfig', 'orchestrator',
])

function linkItem(directory: string, name: string, source: string) {
  const path = join(directory, name)
  const target = join(source, name)
  const isDir = (() => { try { return statSync(target).isDirectory() } catch { return false } })()
  try {
    symlinkSync(target, path, process.platform === 'win32' && isDir ? 'junction' : undefined)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      if (!lstatSync(path).isSymbolicLink() || readlinkSync(path) !== target) {
        throw new Error('The Antigravity session directory has an unexpected entry')
      }
      return
    }
    if (process.platform === 'win32' && !isDir) {
      try { linkSync(target, path); return } catch {}
    }
    throw error
  }
}

interface AgySessionDirectoryOptions {
  home?: string
  historyDirectory?: string
}

export function prepareAgyDshSessionDirectory({ home = homedir(), historyDirectory = agyDataDirectory(home) }: AgySessionDirectoryOptions) {
  const gemini = join(home, '.gemini')
  let settings: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(agyDataDirectory(home), 'settings.json'), 'utf8').replace(/^\uFEFF/, ''))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new SyntaxError()
    settings = parsed as Record<string, unknown>
  } catch (error) {
    if (error instanceof SyntaxError) throw Object.assign(new Error('Antigravity settings.json does not contain a valid settings object'), { status: 409 })
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  for (const key of dshManagedSettings) delete settings[key]
  settings.modelProvider = 'gemini'
  mkdirSync(gemini, { recursive: true, mode: 0o700 })
  const appDataDirectory = mkdtempSync(join(gemini, 'dsh-'))
  const cleanup = () => rmSync(appDataDirectory, { recursive: true, force: true })
  try {
    mkdirSync(historyDirectory, { recursive: true, mode: 0o700 })
    const history = realpathSync(historyDirectory)
    for (const name of historyDirectories) {
      mkdirSync(join(history, name), { recursive: true, mode: 0o700 })
      linkItem(appDataDirectory, name, history)
    }
    // Give both AGY processes the same SQLite path before either opens the index.
    closeSync(openSync(join(history, 'conversation_summaries.db'), 'a', 0o600))
    linkItem(appDataDirectory, 'conversation_summaries.db', history)
    // MCP uses the existing ~/.gemini/config directory. The app-data MCP directory contains its generated tool cache.
    writeFileSync(join(appDataDirectory, 'settings.json'), JSON.stringify(settings), { mode: 0o600 })
    return { appDataDirectory, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}

export const AGY_SUMMARY_TABLES = [
  { name: 'conversation_summaries', primaryKey: 'conversation_id', updatedAtCols: ['last_modified_time', 'step_count'], required: true },
  { name: 'conversation_parents', primaryKey: null, required: false },
]

export function migrateAgySharedHistory(
  nativeAgy: string,
  isolatedAgy: string,
  options: MigrationOptions = {},
) {
  const dirs = migrateHistoryDirectories('AGY', historyDirectories, nativeAgy, isolatedAgy, options)
  const db = ensureSharedSqliteLink(
    join(nativeAgy, 'conversation_summaries.db'),
    join(isolatedAgy, 'conversation_summaries.db'),
    { ...options, tables: AGY_SUMMARY_TABLES },
  )
  return { dirs, db }
}
