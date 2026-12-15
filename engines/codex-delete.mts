import { createCliDelete } from './cli-delete.mjs'
import { codexEnvironment } from './codex-environment.mjs'
import { nativeUuid } from '../server/native-history.mjs'

const deletion = createCliDelete('codex', 'Codex', ['delete', '--help'],
  help => /\bdelete\b/i.test(help) && /--force\b/.test(help), /^(?:error:\s*)?(?:thread not found|session not found|no rollout found)\b[^\n]*$/i)
export const supportsCodexDelete = deletion.supportsDelete

export async function deleteCodexSession({ remoteId, signal, env }: { remoteId: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }) {
  if (typeof remoteId !== 'string' || !nativeUuid.test(remoteId)) throw new Error('A native Codex session ID is required')
  // A configuration override selects a dedicated app-server and preserves cross-process writer locks.
  await deletion.remove(['-c', 'analytics.enabled=false', 'delete', '--force', remoteId], codexEnvironment(env), signal)
}
