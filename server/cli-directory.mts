import { statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'

type Overlay = Readonly<NodeJS.ProcessEnv> | null | undefined

function directory(env: Overlay, key: string, folder: string): string {
  // Match the CLI environment overlay: an own undefined value unsets an inherited variable.
  const value = (key: string) =>
    env && Object.hasOwn(env, key) ? env[key] : process.env[key]
  return value(key) || join(value('HOME') ||
    (process.platform === 'win32' && value('USERPROFILE')) || userInfo().homedir, folder)
}

export const codexDirectory = (env?: Overlay) => directory(env, 'CODEX_HOME', '.codex')
export const claudeDirectory = (env?: Overlay) => directory(env, 'CLAUDE_CONFIG_DIR', '.claude')

// Windows SQLite derives WAL/SHM filenames from the spelling used to open the
// database, even for file links. Only share a path after verifying file identity.
export function codexSqliteDirectory(home: string) {
  if (process.platform !== 'win32') return home
  const native = codexDirectory()
  if (home === native) return home
  const local = statSync(join(home, 'state_5.sqlite'), { bigint: true, throwIfNoEntry: false })
  if (!local?.isFile() || !local.ino) return home
  const target = statSync(join(native, 'state_5.sqlite'), { bigint: true, throwIfNoEntry: false })
  return local.dev === target?.dev && local.ino === target.ino ? native : home
}
