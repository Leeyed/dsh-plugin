import { statSync } from 'node:fs'
import { join } from 'node:path'
import { codexDirectory } from '../server/cli-directory.mjs'

// Windows SQLite names WAL/SHM files after the path used to open the database.
// Reuse the native path only when both directories point at the same file.
function sharedDatabaseDirectory(directory: string) {
  if (process.platform !== 'win32') return directory
  const native = codexDirectory()
  if (directory === native) return directory
  const state = (root: string) => statSync(join(root, 'state_5.sqlite'), { bigint: true, throwIfNoEntry: false })
  const local = state(directory)
  if (!local?.isFile() || !local.ino) return directory
  const target = state(native)
  return local.dev === target?.dev && local.ino === target.ino ? native : directory
}

export function codexPaths(env?: NodeJS.ProcessEnv | null, directory = codexDirectory(env)) {
  // An explicit unset masks the host override, just as in the CLI environment.
  const override = env && Object.hasOwn(env, 'CODEX_SQLITE_HOME') ? env.CODEX_SQLITE_HOME : process.env.CODEX_SQLITE_HOME
  return { directory, metadataDirectory: override || sharedDatabaseDirectory(directory) }
}

export function codexEnvironment(customEnv?: NodeJS.ProcessEnv) {
  if (!customEnv) return process.env
  const env = { ...process.env, ...customEnv }
  const { directory, metadataDirectory } = codexPaths(customEnv)
  if (metadataDirectory !== directory) env.CODEX_SQLITE_HOME = metadataDirectory
  return env
}
