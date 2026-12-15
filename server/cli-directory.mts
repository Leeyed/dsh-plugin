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
