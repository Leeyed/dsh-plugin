import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { TerminalResumeContext } from './types.mjs'
import { createClaudeFork, recoverClaudeFork } from '../server/claude-fork.mjs'
import { startClaude } from '../server/claude-driver.mjs'
import { claudeDirectory } from '../server/cli-directory.mjs'
import { requestClaudeControl } from '../server/cli-control.mjs'
import { claudeAccountUsage, claudeCachedAccountUsage } from '../server/claude-native.mjs'
import { forgetClaudeTranscript, list } from '../server/claude-index.mjs'
import { messages, metrics, context } from '../server/claude-transcript.mjs'
import { nativeUuid, transcriptFiles } from '../server/native-history.mjs'
import { claudeCliAdmin, claudeExternalAuthEnvKeys } from './claude-cli-admin.mjs'

type Location = { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal }
type Recipe = Awaited<ReturnType<typeof createClaudeFork>>
type Launch = Omit<Parameters<typeof startClaude>[0], 'claudeFork'>

export const engine = {
  chatTool: true,
  capabilities: { sideQuestion: true },
  dshLaunchOptions: (binding: NonNullable<Launch['claudeDsh']>) => ({ claudeModel: binding.model, claudeDsh: binding }),
  id: 'claude',
  label: 'Claude Code',
  terminalResumeArgs({remoteId, profileId, historyProfileId}: Pick<TerminalResumeContext,'remoteId'|'profileId'|'historyProfileId'>) {
    if (profileId === 'default' && historyProfileId === 'default' && nativeUuid.test(remoteId)) return ['claude','--resume',remoteId] as const
  },
  composerVersion: 2,
  localArchive: true,
  meta: { accentColor: '#d88167' },
  readableRoots: ({ home = homedir(), cwd, env }: {home?: string; cwd?: string; env?: NodeJS.ProcessEnv} = {}) => {
    const base = cwd || home
    const configDir = resolve(base, env?.CLAUDE_CONFIG_DIR || join(env?.HOME || home, '.claude'))
    return [...new Set([join(configDir, 'plans'), ...(cwd ? [join(cwd, '.claude', 'plans')] : [])])]
  },
  ...claudeCliAdmin,
  async rename({ cwd, remoteId, title, signal, env }: Location & {remoteId: string; title: string}) {
    if (typeof remoteId !== 'string' || !nativeUuid.test(remoteId)) throw new Error('A native Claude session ID is required')
    if (typeof title !== 'string' || !title.trim() || title.length > 256) throw new Error('Invalid Claude session title')
    await requestClaudeControl({ cwd, remoteId, signal, env, method: 'rename_session', params: { title, source: 'host' } })
  },
  async deleteSession({ remoteId, signal, env }: Pick<Location,'signal'|'env'> & {remoteId: string}) {
    if (typeof remoteId !== 'string' || !nativeUuid.test(remoteId)) throw new Error('A native Claude session ID is required')
    signal?.throwIfAborted()
    const configDir = claudeDirectory(env)
    const matched = transcriptFiles(join(configDir, 'projects'), 1)
      .filter(file => basename(file, '.jsonl') === remoteId)
    if (!matched.length) throw new Error('Claude Code session file was not found')
    for (const file of matched) {
      signal?.throwIfAborted()
      await rm(file, { force: true })
      await rm(join(dirname(file), remoteId), { recursive: true, force: true })
      forgetClaudeTranscript(file)
    }
  },
  async accountUsage({ cwd, signal, env }: Location) {
    const result = await requestClaudeControl({ cwd, signal, env, method: 'get_usage', params: { skip_behaviors: true }, waitForExit: false })
      .catch(() => undefined)
    signal?.throwIfAborted()
    return claudeAccountUsage(result)
  },
  async cachedAccountUsage({ cwd = homedir(), signal, env }: Partial<Location>) {
    signal?.throwIfAborted()
    const effectiveEnv={...process.env,...env}
    if (claudeExternalAuthEnvKeys.some(key => effectiveEnv[key])) return
    const directory = resolve(cwd,effectiveEnv.CLAUDE_CONFIG_DIR || effectiveEnv.HOME || homedir())
    if (effectiveEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined &&
        resolve(cwd, effectiveEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR || join(effectiveEnv.HOME || homedir(), '.claude')) !==
          resolve(cwd, effectiveEnv.CLAUDE_CONFIG_DIR || join(effectiveEnv.HOME || homedir(), '.claude'))) return
    try {
      const config: unknown = JSON.parse(await readFile(join(directory, '.claude.json'), { encoding: 'utf8', signal }))
      return claudeCachedAccountUsage(config)
    } catch { signal?.throwIfAborted() }
  },
  async start({ forkRecipe, resumeId, ...options }: Launch & ({ forkRecipe: Recipe; resumeId: string } | { forkRecipe?: undefined })) {
    const claudeFork = forkRecipe && await recoverClaudeFork({ cwd: options.cwd, resumeId, forkRecipe, env:options.env })
    return startClaude({ ...options, resumeId: claudeFork ? undefined : resumeId, claudeFork })
  },
  async fork({ sourceId, sourceRecipe, ...options }: Launch & {sourceId: string; sourceRecipe?: Recipe}) {
    const forkRecipe = await createClaudeFork({ cwd: options.cwd, sourceId, sourceRecipe, env:options.env })
    const adapter = await startClaude({ ...options, claudeFork: forkRecipe })
    return Object.assign(adapter, { forkRecipe })
  },
  history: { list, messages, metrics, context, terminalMessages: (entry: Parameters<typeof messages>[0], since: number) => messages(entry, since) },
}

export default engine
