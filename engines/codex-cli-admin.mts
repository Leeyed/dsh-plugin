import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { codexDirectory } from '../server/cli-directory.mjs'
import { accountEmail, execCli, fetchNpmLatest, parseSemver, type AdminOptions } from './cli-admin-common.mjs'
import type { QuotaContext } from './registry-types.mjs'

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function readCodexCachedLatest(env?: NodeJS.ProcessEnv) {
  try {
    const dir = codexDirectory(env)
    const raw = readFileSync(join(dir, 'version.json'), 'utf8')
    return parseSemver(asRecord(JSON.parse(raw))?.latest_version)
  } catch {
    return undefined
  }
}

function readCodexChatGptAccount(env?: NodeJS.ProcessEnv) {
  try {
    const dir = codexDirectory(env)
    const raw = readFileSync(join(dir, 'auth.json'), 'utf8')
    const data = asRecord(JSON.parse(raw))
    const idToken = asRecord(data?.tokens)?.id_token
    if (typeof idToken === 'string' && idToken.includes('.')) {
      const payload = asRecord(JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8')))
      const email = payload?.email || payload?.preferred_username
      if (email) return { account: data?.auth_mode ? `${email} (${data.auth_mode})` : String(email), identity: accountEmail(email) }
    }
  } catch {}
  return undefined
}

type TomlFields = Partial<Record<string, string>>

function parseTomlSections(raw: string) {
  let fields: TomlFields = {}
  const sections = new Map([['', fields]])
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const sec = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(line)
    if (sec) {
      const name = sec[1].trim()
      fields = sections.get(name) ?? {}
      sections.set(name, fields)
      continue
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*(?:#.*)?$/.exec(line)
    if (!kv) continue
    let val = kv[2].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    fields[kv[1]] = val
  }
  return sections
}

type CodexConfigProfile = {
  id: string
  name: string
  kind: 'config'
  configProfile?: string
  modelProvider?: string
  envKey: string
  defaultBaseUrl: string
  hasInlineKey: boolean
}

export function readCodexConfigProfiles(env?: NodeJS.ProcessEnv): CodexConfigProfile[] {
  try {
    const dir = codexDirectory(env)
    const raw = readFileSync(join(dir, 'config.toml'), 'utf8')
    const sections = parseTomlSections(raw)
    const profiles: { name: string; fields: TomlFields }[] = []
    const providers = new Map<string, { name: string; baseUrl: string; envKey: string; hasInlineKey: boolean }>()
    for (const [secName, fields] of sections) {
      if (secName.startsWith('model_providers.')) {
        const name = secName.slice('model_providers.'.length)
        providers.set(name, {
          name,
          baseUrl: fields.base_url || '',
          envKey: fields.env_key || '',
          hasInlineKey: Boolean(fields.experimental_bearer_token || fields.api_key),
        })
      } else if (secName.startsWith('profiles.')) {
        const name = secName.slice('profiles.'.length)
        profiles.push({ name, fields })
      }
    }
    return [
      ...profiles.map(({ name, fields }): CodexConfigProfile => {
        const prov = fields.model_provider ? providers.get(fields.model_provider) : undefined
        return {
          id: `config:${name}`,
          name,
          kind: 'config',
          configProfile: name,
          modelProvider: fields.model_provider || undefined,
          envKey: prov?.envKey || '',
          defaultBaseUrl: prov?.baseUrl || '',
          hasInlineKey: Boolean(prov?.hasInlineKey || fields.experimental_bearer_token || fields.api_key),
        }
      }),
      ...[...providers.values()].map((prov): CodexConfigProfile => ({
        id: `provider:${prov.name}`,
        name: `${prov.name} (Provider)`,
        kind: 'config',
        modelProvider: prov.name,
        envKey: prov.envKey,
        defaultBaseUrl: prov.baseUrl,
        hasInlineKey: prov.hasInlineKey,
      })),
    ]
  } catch {
    return []
  }
}

export const codexCliAdmin = {
  excludesSubscriptionQuota({ modelProvider, has }: QuotaContext) {
    return Boolean(modelProvider && modelProvider !== 'openai') || ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN'].some(has)
  },
  loginCommand: 'codex login',
  loginSpec: { bin: 'codex', args: ['login'], needsCode: false, multiOAuth: true },
  configProfiles: readCodexConfigProfiles,
  defaultModelProvider(env?: NodeJS.ProcessEnv, profileName?: string) {
    const directory = codexDirectory(env)
    try {
      const sections = parseTomlSections(readFileSync(join(directory, 'config.toml'), 'utf8'))
      const root = sections.get('')
      const selected = profileName || root?.profile
      return (selected && sections.get(`profiles.${selected}`)?.model_provider) || root?.model_provider || 'openai'
    } catch { return 'openai' }
  },
  async cliInfo({ signal, env }: AdminOptions = {}) {
    const { stdout } = await execCli('codex', ['--version'], { signal, env })
    return { version: parseSemver(stdout), latestVersion: readCodexCachedLatest(env) }
  },
  async checkUpdate({ signal, remote = false, env }: AdminOptions & { remote?: boolean } = {}) {
    const { stdout } = await execCli('codex', ['--version'], { signal, env })
    const version = parseSemver(stdout)
    const latestVersion = remote
      ? (await fetchNpmLatest('@openai/codex', signal)) ?? readCodexCachedLatest(env)
      : readCodexCachedLatest(env) ?? (await fetchNpmLatest('@openai/codex', signal))
    return { version, latestVersion }
  },
  async updateCli({ signal, env }: AdminOptions = {}) {
    const { stdout, stderr } = await execCli('codex', ['update'], { signal, timeout: 120_000, env })
    const { stdout: verOut } = await execCli('codex', ['--version'], { signal, env }).catch(() => ({ stdout: '' }))
    return {
      version: parseSemver(verOut),
      output: [stdout, stderr].filter(Boolean).join('\n').trim().slice(0, 1000),
    }
  },
  async logoutCli({ signal, env }: AdminOptions = {}) {
    await execCli('codex', ['logout'], { signal, env })
    return { authenticated: false }
  },
  async authStatus({ signal, env }: AdminOptions = {}) {
    const apiKey = env?.OPENAI_API_KEY
    if (typeof apiKey === 'string' && apiKey.trim()) {
      return { authenticated: true, account: 'API Key', label: 'OPENAI_API_KEY' }
    }
    try {
      const { stdout, stderr } = await execCli('codex', ['login', 'status'], { signal, env })
      const lines = [stdout, stderr].flatMap(output => output.split(/\r?\n/)).map(line => line.trim())
      if (lines.some(line => /^(?:API key configured|Logged in using an? API key)(?:\s+-\s+.*)?$/i.test(line))) {
        return { authenticated: true, account: 'API Key', label: 'API key configured' }
      }
      const label = lines.find(line => /^Logged in(?: using .+)?$/i.test(line))
      if (label) {
        const chatgpt = /^Logged in using ChatGPT$/i.test(label) ? readCodexChatGptAccount(env) : undefined
        return { authenticated: true, account: chatgpt?.account || label.slice(0, 120), label: label.slice(0, 120),
          ...(chatgpt?.identity ? { identity: chatgpt.identity } : {}) }
      }
    } catch {
      return { authenticated: false }
    }
    return { authenticated: false }
  },
}
