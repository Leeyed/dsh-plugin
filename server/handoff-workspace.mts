import { existsSync } from 'node:fs'
import type { WorkspaceSnapshot } from './handoff.mjs'
import { filterOverrides, runWorkspaceGit } from './workspace-git.mjs'

const MAX_GIT_STATUS_LINES = 40
const MAX_GIT_DIFF_STAT_LINES = 30

export async function collectWorkspaceSnapshot(cwd: string, signal?: AbortSignal): Promise<WorkspaceSnapshot> {
  signal?.throwIfAborted()
  if (!cwd || typeof cwd !== 'string' || !existsSync(cwd)) {
    return { cwd: cwd || '', isGit: false }
  }
  const git = async (args: string[], allowEmpty = false) => {
    const { code, stdout } = await runWorkspaceGit(cwd, ['-c', 'core.quotepath=false', ...args], {
      signal, timeout: 1_200, lazyFetch: false, maxBuffer: 256 * 1024,
    })
    if (code !== 0 && !(allowEmpty && code === 1)) throw new Error('Git snapshot unavailable')
    return stdout.replace(/\r?\n$/, '')
  }
  try {
    const overrides = await filterOverrides(args => git(args, true))
    const [branch, head, statusRaw, diffStatRaw] = await Promise.all([
      git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
      git(['rev-parse', '--short', 'HEAD']).catch(() => ''),
      // Even outside a repository, wait for the other Git processes to release cwd.
      git([...overrides, 'status', '--porcelain=v1']).catch(() => null),
      git([...overrides, 'diff', '--no-ext-diff', '--no-textconv', '--stat']).catch(() => ''),
    ])
    signal?.throwIfAborted()
    if (statusRaw === null || (!branch && !head)) return { cwd, isGit: false }
    const statusLines = statusRaw ? statusRaw.split('\n').filter(Boolean) : []
    const diffLines = diffStatRaw ? diffStatRaw.split('\n').filter(Boolean) : []
    return {
      cwd,
      isGit: true,
      branch: branch || undefined,
      head: head || undefined,
      dirtyCount: statusLines.length,
      statusLines: statusLines.slice(0, MAX_GIT_STATUS_LINES),
      statusTruncated: statusLines.length > MAX_GIT_STATUS_LINES,
      diffStat: diffLines.slice(0, MAX_GIT_DIFF_STAT_LINES).join('\n'),
    }
  } catch {
    signal?.throwIfAborted()
    return { cwd, isGit: false }
  }
}
