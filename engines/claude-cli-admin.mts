import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { accountEmail, execCli, fetchNpmLatest, parseSemver, type AdminOptions } from './cli-admin-common.mjs'
import { resolveCliCommand } from './cli-process.mjs'
import type { QuotaContext } from './registry-types.mjs'

export const claudeExternalAuthEnvKeys = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY_FILE_DESCRIPTOR', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY', 'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_HOST_CREDS_FILE',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST', 'CCR_OAUTH_TOKEN_FILE',
]

function readClaudeAccount(env?: NodeJS.ProcessEnv) {
  try {
    const effective = { ...process.env, ...env }
    const file = join(effective.CLAUDE_CONFIG_DIR || effective.HOME || homedir(), '.claude.json')
    const data: { oauthAccount?: { emailAddress?: string; organizationName?: string } } | null = JSON.parse(readFileSync(file, 'utf8'))
    return data?.oauthAccount?.emailAddress || data?.oauthAccount?.organizationName || undefined
  } catch {
    return undefined
  }
}

type AuthStatus = { loggedIn?: boolean; authenticated?: boolean; authMethod?: string; apiProvider?: string; email?: string }

const apiCredentials = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']

export const claudeCliAdmin = {
  excludesSubscriptionQuota({ has, enabled }: QuotaContext) {
    return apiCredentials.some(has) || has('ANTHROPIC_API_KEY_FILE_DESCRIPTOR') || has('CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR') ||
      ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some(enabled)
  },
  loginCommand: 'claude auth login',
  loginSpec: { bin: 'claude', args: ['auth', 'login'], mode: 'terminal' as const, multiOAuth: true },
  async cliInfo({ signal, env }: AdminOptions = {}) {
    const { stdout } = await execCli('claude', ['--version'], { signal, env })
    return { version: parseSemver(stdout) }
  },
  async checkUpdate({ signal, env }: AdminOptions = {}) {
    const { stdout } = await execCli('claude', ['--version'], { signal, env })
    return { version: parseSemver(stdout), latestVersion: await fetchNpmLatest('@anthropic-ai/claude-code', signal) }
  },
  async updateCli({ signal, env }: AdminOptions = {}) {
    const { stdout, stderr } = await execCli('claude', ['update'], { signal, env, timeout: 120_000 })
    const { stdout: verOut } = await execCli('claude', ['--version'], { signal, env }).catch(() => ({ stdout: '' }))
    return { version: parseSemver(verOut), output: [stdout, stderr].filter(Boolean).join('\n').trim().slice(0, 1000) }
  },
  async logoutCli({ signal, env }: AdminOptions = {}) {
    await execCli('claude', ['auth', 'logout'], { signal, env })
    return { authenticated: false }
  },
  async authStatus({ signal, env }: AdminOptions = {}) {
    const apiKey = apiCredentials.map(key => env?.[key]).find(Boolean)
    if (typeof apiKey === 'string' && apiKey.trim()) {
      const host = env?.ANTHROPIC_BASE_URL ? ` (${env.ANTHROPIC_BASE_URL})` : ''
      return { authenticated: true, account: `API Key${host}`, label: env?.ANTHROPIC_BASE_URL || 'API Key' }
    }
    try {
      const args = ['auth', 'status']
      // On Linux the CLI can exit before flushing JSON to a Node stdout socket; use a pipe.
      const { stdout } = process.platform === 'linux'
        ? await execCli('/bin/sh', ['-c', 'output=$("$@"); status=$?; printf "%s\\n" "$output"; exit "$status"', 'sh',
          resolveCliCommand('claude', { ...process.env, ...env }).command, ...args], { signal, env })
        : await execCli('claude', args, { signal, env })
      const status: AuthStatus | null = JSON.parse(stdout)
      if (!status || (status.loggedIn ?? status.authenticated) !== true) return { authenticated: false }
      const fallback = status.authMethod === 'claude.ai' ? readClaudeAccount(env) : undefined
      const method = status.authMethod === 'api_key' ? 'API Key' : [status.authMethod, status.apiProvider].filter(Boolean).join(' · ')
      const identity = status.authMethod !== 'api_key' && accountEmail(status.email || fallback)
      return { authenticated: true, account: status.email || fallback || method || 'Signed in', label: status.email || status.authMethod,
        ...(identity ? { identity } : {}) }
    } catch {
      return { authenticated: false }
    }
  },
}
