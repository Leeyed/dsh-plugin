import { createCliDelete } from './cli-delete.mjs'
import { nativeUuid } from '../server/native-history.mjs'

type AgyDeleteOptions = {
  remoteId: string
  directory?: string
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
}

const deletion = createCliDelete('agy', 'Antigravity', ['conversations', 'clean', '--help'],
  help => /\bclean\b/i.test(help) && /--yes\b/.test(help), /^(?:error:\s*)?conversation (?:was )?not found\b[^\n]*$/i)
export const supportsAgyDelete = deletion.supportsDelete

export async function deleteAgySession({ remoteId, directory, signal, env }: AgyDeleteOptions) {
  if (typeof remoteId !== 'string' || !nativeUuid.test(remoteId)) throw new Error('A native AGY session ID is required')
  await deletion.remove(['conversations', 'clean', '--yes', remoteId],
    directory ? { ...env, ANTIGRAVITY_APP_DATA_DIR: directory } : env, signal)
}
