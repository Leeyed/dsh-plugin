import { randomUUID } from 'node:crypto'
import { codexSqliteDirectory } from './cli-directory.mjs'

export const codexArgs = ['app-server', '--stdio'] as const
export const codexDshProvider = 'dsh-direct-chat'
const codexDshTokenKey = 'DSH_CODEX_API_KEY'
export const chatToolServerName = 'dsh_direct_chat'
export const chatToolTokenKey = 'DSH_DIRECT_CHAT_MCP_TOKEN'

export type ChatTool = { url: string; token: string }

export function chatToolUrl({ url, token }: ChatTool) {
  const endpoint = URL.parse(url)
  if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) ||
      !['127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || typeof token !== 'string' || !/^[a-z0-9._~+/-]+=*$/i.test(token) ||
      endpoint.href.includes(token)) {
    throw new Error('Invalid Direct Chat MCP configuration')
  }
  return endpoint.href
}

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
  chatTool?: ChatTool
}

export interface CodexLaunchOptions {
  customEnv?: NodeJS.ProcessEnv; extraArgs?: readonly string[]; codexDsh?: boolean
  resumeId?: string; forkFrom?: string; signal?: AbortSignal; chatTool?: ChatTool
}

export function codexEnvironment(customEnv?: NodeJS.ProcessEnv) {
  if (!customEnv) return process.env
  const env = { ...process.env, ...customEnv }
  if (customEnv.CODEX_HOME && !env.CODEX_SQLITE_HOME) {
    const sqlite = codexSqliteDirectory(customEnv.CODEX_HOME)
    if (sqlite !== customEnv.CODEX_HOME) env.CODEX_SQLITE_HOME = sqlite
  }
  return env
}

export function prepareCodexLaunch({ customEnv, extraArgs, codexDsh, resumeId, forkFrom, signal, chatTool }: CodexLaunchOptions) {
  if (forkFrom !== undefined && (resumeId || typeof forkFrom !== 'string' || !forkFrom)) {
    throw new Error('Invalid Codex fork request')
  }
  signal?.throwIfAborted()
  const prefix: readonly string[] = Array.isArray(extraArgs) ? extraArgs : []
  // Codex shell snapshots can write the launch environment in plaintext.
  const mcpArgs = chatTool ? ['-c', 'features.shell_snapshot=false', '-c', 'features.shell_snapshot_v2=false', '-c',
    `mcp_servers.${chatToolServerName}={url=${JSON.stringify(chatToolUrl(chatTool))},bearer_token_env_var="${chatToolTokenKey}"}`] : []
  const args = [...prefix, ...(codexDsh ? codexDshArgs(customEnv) : []), ...mcpArgs, ...codexArgs]
  const env = codexEnvironment(customEnv ?? (chatTool ? {} : undefined))
  if (chatTool) env[chatToolTokenKey] = chatTool.token
  return { args, env }
}

export function prepareClaudeLaunch({ customEnv, claudeModel, resumeId, claudeFork, signal, chatTool }: ClaudeLaunchOptions) {
  if (claudeFork && resumeId) throw new Error('Invalid Claude fork request')
  signal?.throwIfAborted()
  const claudeId = claudeFork?.sessionId ?? resumeId ?? randomUUID()
  const mcpArgs = chatTool ? ['--mcp-config', JSON.stringify({ mcpServers: { [chatToolServerName]: {
    type: 'http', url: chatToolUrl(chatTool), headers: { Authorization: `Bearer \${${chatToolTokenKey}}` },
  } } })] : []
  const args = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--include-partial-messages', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
    ...mcpArgs,
    ...(claudeModel ? [`--model=${claudeModel}`] : []),
    ...(claudeFork ? [`--resume=${claudeFork.sourceId}`, '--fork-session', `--session-id=${claudeId}`, `--resume-session-at=${claudeFork.messageId}`]
      : [resumeId ? `--resume=${claudeId}` : `--session-id=${claudeId}`])]
  const env = claudeEnvironment(customEnv)
  if (chatTool) env[chatToolTokenKey] = chatTool.token
  return { args, claudeId, env }
}
