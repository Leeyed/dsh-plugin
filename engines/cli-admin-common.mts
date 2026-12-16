import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { execCliFile } from './cli-process.mjs'

export type AdminOptions = { env?: NodeJS.ProcessEnv; signal?: AbortSignal }

export function accountEmail(email: unknown) {
  if (typeof email === 'string' && email.length <= 254 && /^[^\s@\p{C}]+@[^\s@\p{C}]+\.[^\s@\p{C}]+$/u.test(email)) return email
}

export function parseSemver(text: unknown) {
  return /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(String(text || ''))?.[1]
}

export function compareSemver(a: unknown, b: unknown) {
  const pa = parseSemver(a), pb = parseSemver(b)
  if (!pa || !pb) return 0
  const aParts = pa.split('-', 1)[0].split('.').map(Number)
  const bParts = pb.split('-', 1)[0].split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = (aParts[i] || 0) - (bParts[i] || 0)
    if (diff !== 0) return diff > 0 ? 1 : -1
  }
  return 0
}

function adminOptions({ cwd = homedir(), timeout = 8_000, signal, env }: AdminOptions & { cwd?: string; timeout?: number } = {}) {
  const safeCwd = typeof cwd === 'string' && existsSync(cwd) ? cwd : homedir()
  return { cwd: safeCwd, timeout, maxBuffer: 512 * 1024, signal, ...(env ? { env: { ...process.env, ...env } } : {}) }
}

export function execCli(bin: string, args: readonly string[], options?: AdminOptions & { cwd?: string; timeout?: number }) {
  return execCliFile(bin, args, adminOptions(options))
}

// System credential helpers must not inherit extra agent installation directories.
const systemFile = promisify(execFile)
export function execSystemTool(bin: string, args: readonly string[], options?: AdminOptions & { timeout?: number }) {
  return systemFile(bin, args, adminOptions(options))
}

export async function fetchNpmLatest(pkg: string, signal?: AbortSignal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5_000)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkg)}/latest`, {
      signal: controller.signal, headers: { Accept: 'application/json' },
    })
    if (!res.ok) return undefined
    const data: unknown = await res.json()
    return parseSemver(data && typeof data === 'object' && 'version' in data ? data.version : undefined)
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}
