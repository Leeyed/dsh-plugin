import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { inside } from './workspace-contained.mjs'

const claudePlanLimit = 64 * 1024

interface ClaudePlanInput {
  plan?: unknown
  planFilePath?: unknown
  filePath?: unknown
}

export function claudePlanPath(cwd: string, env: Readonly<NodeJS.ProcessEnv>, candidate: unknown) {
  if (typeof candidate !== 'string' || !candidate.toLowerCase().endsWith('.md')) return
  const target = resolve(cwd, candidate)
  const configDir = resolve(cwd, env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude'))
  const roots: [string, string][] = [[cwd, join('.claude', 'plans')], [configDir, 'plans']]
  const root = roots.find(([base, plans]) => inside(resolve(base, plans), target))
  if (root) return { target, root }
}

export function readClaudePlanText(cwd: string, env: Readonly<NodeJS.ProcessEnv>, input: ClaudePlanInput | null | undefined, fallbackPath: unknown) {
  if (typeof input?.plan === 'string' && input.plan.trim()) return input.plan.slice(0, claudePlanLimit).trim()
  const candidate = [input?.planFilePath, input?.filePath, fallbackPath].find(value => typeof value === 'string' && value.trim())
  const plan = claudePlanPath(cwd, env, candidate)
  if (!plan) return ''
  let fd
  try {
    const [base, plans] = plan.root
    const root = resolve(realpathSync(base), plans)
    const canonical = realpathSync(plan.target)
    if (!inside(root, canonical)) return ''
    fd = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const actual = realpathSync(process.platform === 'linux' ? '/proc/self/fd/' + fd : canonical)
    if (!inside(root, actual) || !fstatSync(fd).isFile()) return ''
    const bytes = Buffer.allocUnsafe(claudePlanLimit)
    return bytes.subarray(0, readSync(fd, bytes)).toString('utf8').trim()
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}
