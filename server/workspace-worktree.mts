import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { filterOverrides, runWorkspaceGit, type GitOptions } from './workspace-git.mjs'

const fail = (status: number, message: string) => Object.assign(new Error(message), { status })

async function resolveDirectory(cwd: unknown) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return null
  const directory = await realpath(cwd).catch(() => null)
  if (!directory) return null
  const stat = await lstat(directory).catch(() => null)
  return stat?.isDirectory() ? directory : null
}

async function git(cwd: string, args: string[], options: GitOptions & {allowedExitCodes?: number[]}) {
  const result = await runWorkspaceGit(cwd, args, options)
  if (result.code === 0 || (typeof result.code === 'number' && options.allowedExitCodes?.includes(result.code))) return result
  if (/not a git repository|must be run in a work tree/i.test(result.stderr)) throw fail(422, 'Not a Git worktree')
  throw fail(409, (result.stderr || result.message || 'Git command failed').trim())
}

async function repositoryPath(directory: string, signal?: AbortSignal) {
  const top = await git(directory, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], {signal, allowedExitCodes:[128]})
  if (top.code !== 0) return
  // The path itself can contain whitespace and embedded newlines.
  const newline = top.stdout.startsWith('true\r\n') ? '\r\n' : '\n'
  const prefix = 'true' + newline
  if (top.stdout.startsWith(prefix) && top.stdout.endsWith(newline)) return top.stdout.slice(prefix.length, -newline.length)
}

/**
 * Inspect Git repository branch state for a workspace directory.
 */
export async function gitBranchInfo(cwd: unknown, signal?: AbortSignal) {
  const directory = await resolveDirectory(cwd)
  if (!directory) return { isGit: false } as const
  const path = await repositoryPath(directory, signal)
  if (!path) return { isGit: false } as const
  const root = await realpath(path).catch(() => path)

  const [branchRes, commitRes, refsRes] = await Promise.all([
    git(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, allowedExitCodes: [1, 128] }),
    git(directory, ['rev-parse', '--short', 'HEAD'], { signal, allowedExitCodes: [128] }),
    git(directory, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { signal, allowedExitCodes: [128] }),
  ])
  const current = branchRes.code === 0 ? branchRes.stdout.trim() || null : null
  const commit = commitRes.code === 0 ? commitRes.stdout.trim() || null : null
  const branches = refsRes.code === 0
    ? refsRes.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean).sort((a, b) => a.localeCompare(b))
    : []
  return { isGit: true, root, current, commit, branches } as const
}

/**
 * Create a new Git worktree and branch from `from` (or HEAD) under `<repoRoot>/.agents/worktrees/`.
 */
export async function createWorkspaceWorktree(cwd: unknown, from?: unknown, signal?: AbortSignal) {
  const directory = await resolveDirectory(cwd)
  if (!directory) throw fail(422, 'Workspace directory is unavailable')
  const path = await repositoryPath(directory, signal)
  if (!path) throw fail(422, 'Not a Git repository')
  const repositoryRoot = await realpath(path)

  const baseRef = typeof from === 'string' && from.trim() ? from.trim() : 'HEAD'
  if (baseRef.startsWith('-')) throw fail(400, 'Invalid base branch')
  const commitRes = await git(repositoryRoot, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
    signal, allowedExitCodes: [1, 128],
  })
  const baseCommit = commitRes.stdout.trim()
  if (commitRes.code !== 0 || !baseCommit) {
    throw fail(409, baseRef === 'HEAD' ? 'Repository has no commits yet' : `Unknown base branch: ${baseRef}`)
  }

  const poolDir = join(repositoryRoot, '.agents', 'worktrees')
  await mkdir(poolDir, { recursive: true })
  try {
    const handle = await open(join(poolDir, '.gitignore'), 'wx', 0o644)
    try { await handle.writeFile('*\n', 'utf8') } finally { await handle.close() }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }

  const branch = `dsh-${randomUUID().replace(/-/g, '').slice(0, 8)}-${randomBytes(2).toString('hex')}`
  const targetPath = join(poolDir, branch)
  const overrides = await filterOverrides(async args => (await git(repositoryRoot, args, {signal, allowedExitCodes:[1]})).stdout)
  await git(repositoryRoot, [...overrides, 'worktree', 'add', '-b', branch, targetPath, baseCommit], {
    signal,
    timeout: 120_000,
    lazyFetch: true,
  })
  return {
    path: await realpath(targetPath),
    branch,
    baseCommit,
    repositoryRoot,
  }
}
