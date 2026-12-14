import { randomUUID } from 'node:crypto'

export const codexArgs = ['app-server', '--stdio'] as const
export const codexDshProvider = 'dsh-direct-chat'
const codexDshTokenKey = 'DSH_CODEX_API_KEY'

export function claudeEnvironment(env?: NodeJS.ProcessEnv) {
  const effective: NodeJS.ProcessEnv = { ...process.env, ...env, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }
  delete effective.CLAUDECODE
  return effective
}

function codexDshArgs(env?: NodeJS.ProcessEnv) {
  const url = URL.parse(env?.OPENAI_BASE_URL ?? '')
  if (url?.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.search || url.hash || !env?.[codexDshTokenKey]) {
    throw new Error('Codex DSH bridge configuration is unavailable')
  }
  return ['-c', `model_provider="${codexDshProvider}"`, '-c',
    `model_providers.${codexDshProvider}={name="DSH",base_url=${JSON.stringify(url.href)},wire_api="responses",env_key="${codexDshTokenKey}",requires_openai_auth=false}`]
}

type Recipe = { sourceId: string; sessionId: string; messageId: string }
export interface ClaudeLaunchOptions {
  customEnv?: NodeJS.ProcessEnv; claudeModel?: string; resumeId?: string; claudeFork?: Recipe; signal?: AbortSignal
}

export interface CodexLaunchOptions {
  customEnv?: NodeJS.ProcessEnv; extraArgs?: readonly string[]; codexDsh?: boolean
  resumeId?: string; forkFrom?: string; signal?: AbortSignal
}

export function prepareCodexLaunch({ customEnv, extraArgs, codexDsh, resumeId, forkFrom, signal }: CodexLaunchOptions) {
  if (forkFrom !== undefined && (resumeId || typeof forkFrom !== 'string' || !forkFrom)) {
    throw new Error('Invalid Codex fork request')
  }
  signal?.throwIfAborted()
  const prefix: readonly string[] = Array.isArray(extraArgs) ? extraArgs : []
  const args = [...prefix, ...(codexDsh ? codexDshArgs(customEnv) : []), ...codexArgs]
  return { args, env: customEnv ? { ...process.env, ...customEnv } : process.env }
}

export function prepareClaudeLaunch({ customEnv, claudeModel, resumeId, claudeFork, signal }: ClaudeLaunchOptions) {
  if (claudeFork && resumeId) throw new Error('Invalid Claude fork request')
  signal?.throwIfAborted()
  const claudeId = claudeFork?.sessionId ?? resumeId ?? randomUUID()
  const args = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--include-partial-messages', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
    ...(claudeModel ? [`--model=${claudeModel}`] : []),
    ...(claudeFork ? [`--resume=${claudeFork.sourceId}`, '--fork-session', `--session-id=${claudeId}`, `--resume-session-at=${claudeFork.messageId}`]
      : [resumeId ? `--resume=${claudeId}` : `--session-id=${claudeId}`])]
  return { args, claudeId, env: claudeEnvironment(customEnv) }
}
