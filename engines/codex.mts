import { homedir } from 'node:os'
import { inspectCodexModels, inspectCodexThread, readCodexAccountUsage, renameCodexThread, setCodexArchived } from '../server/codex-catalog.mjs'
import { startCodex } from '../server/codex-driver.mjs'
import { parseCodexCommand } from '../server/codex-commands.mjs'
import { nativeUuid } from '../server/native-history.mjs'
import { codexPaths } from './codex-environment.mjs'
import { list, persistedOptions, workspaceExists } from '../server/codex-index.mjs'
import { messages } from '../server/codex-transcript.mjs'
import { readCodexContinuation } from '../server/codex-continuation.mjs'
import { context, metrics } from '../server/codex-history-usage.mjs'
import { deleteCodexSession, supportsCodexDelete } from './codex-delete.mjs'
import { codexCliAdmin } from './codex-cli-admin.mjs'
import { execCliFile } from './cli-process.mjs'
import { codexTerminalResume, prepareCodexTerminalResume } from '../server/codex-terminal-resume.mjs'

type Launch = Omit<Parameters<typeof startCodex>[0], 'forkFrom'>
type Remote = { remoteId: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal }

export const engine = {
  chatTool: true,
  dshLaunchOptions: (binding: NonNullable<Launch['codexDsh']>) => ({ codexDsh: binding }),
  id: 'codex',
  label: 'Codex',
  terminalResumeArgs: codexTerminalResume(false),
  prepareTerminalResume: prepareCodexTerminalResume(async () => (await execCliFile('codex',['resume','--help'],{timeout:1500})).stdout),
  composerVersion: 3,
  meta: { accentColor: '#8a74f4' },
  ...codexCliAdmin,
  capabilities: {
    sideQuestion: true,
    cacheWriteOptional: true,
    structuredUserReply: true,
    commandDialogs: ['review', 'compact'],
  },
  resolvePrompt({ text, attachmentCount, adapter }: { text: string; attachmentCount: number; adapter?: { capabilities?: { goal?: boolean } } }) {
    let command
    try { command = parseCodexCommand(text, attachmentCount) }
    catch (error) { throw Object.assign(new Error(error instanceof Error ? error.message : undefined), { status: 400 }) }
    if (command?.name === 'goal' && adapter && !adapter.capabilities?.goal) {
      throw Object.assign(new Error('Codex goals are disabled for this conversation'), { status: 409 })
    }
    return command
  },
  supportsDelete: supportsCodexDelete,
  checksDeleteOnLaunch: true,
  deleteSession: deleteCodexSession,
  async rename({ remoteId, title, signal, env }: Remote & { title: string }) {
    if (typeof remoteId !== 'string' || !nativeUuid.test(remoteId)) throw new Error('A native Codex session ID is required')
    if (typeof title !== 'string' || !title.trim()) throw new Error('A Codex session title is required')
    await renameCodexThread({ remoteId, title: title.trim(), cwd: homedir(), signal, env })
  },
  accountUsage: ({ signal, env, extraArgs }: Omit<Parameters<typeof readCodexAccountUsage>[0], 'cwd'>) => readCodexAccountUsage({ cwd: homedir(), signal, env, extraArgs }),
  inspectModels({ remoteId, cwd, ...launch }: Parameters<typeof inspectCodexModels>[0]) {
    if (!nativeUuid.test(remoteId)) throw new Error('A native Codex session ID is required')
    return inspectCodexModels({ remoteId, cwd: workspaceExists(cwd) ? cwd : homedir(), ...launch })
  },
  async inspect({ remoteId, cwd, savedOptions, signal, env, extraArgs }: Parameters<typeof inspectCodexThread>[0]) {
    if (typeof remoteId !== 'string' || !nativeUuid.test(remoteId)) throw new Error('A native Codex session ID is required')
    return inspectCodexThread({ remoteId, cwd: workspaceExists(cwd) ? cwd : homedir(), savedOptions, signal, env, extraArgs, ...persistedOptions(remoteId, env) })
  },
  async start(options: Launch) {
    if (options.resumeId && (typeof options.resumeId !== 'string' || !nativeUuid.test(options.resumeId))) {
      throw Object.assign(new Error('The Codex conversation ID is invalid.'), { code: 'codex_session_invalid', status: 400 })
    }
    if (options.resumeId && !workspaceExists(options.cwd)) {
      throw Object.assign(new Error('The workspace for this Codex conversation no longer exists.'), { code: 'codex_workspace_missing', status: 409 })
    }
    return startCodex(options)
  },
  async fork({ sourceId, ...options }: Launch & { sourceId: string }) {
    if (typeof sourceId !== 'string' || !sourceId) throw new Error('A native Codex session ID is required')
    return startCodex({ ...options, forkFrom: sourceId })
  },
  async setArchived({ remoteId, archived, signal, env }: Remote & { archived: boolean }) {
    if (typeof remoteId !== 'string' || !nativeUuid.test(remoteId)) throw new Error('A native Codex session ID is required')
    if (typeof archived !== 'boolean') throw new Error('A Codex archive state is required')
    try {
      // Archive addresses a thread by ID even when its former workspace no longer exists.
      await setCodexArchived({ remoteId, cwd: homedir(), archived, signal, env })
    } catch (error) {
      signal?.throwIfAborted()
      // Codex rejects repeated mutations. A lost reply can also follow a successful mutation.
      const current = await list({ remoteId, ...codexPaths(env) }).catch(() => [])
      signal?.throwIfAborted()
      if (!current.length || current.some(thread => thread.archived !== archived)) throw error
    }
  },
  history: { list, messages, metrics, context, continuation: readCodexContinuation },
}

export default engine
