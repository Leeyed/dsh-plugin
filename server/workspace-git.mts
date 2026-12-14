import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
export const maxBuffer = 2 * 1024 * 1024
const gitPrefix = ['--no-pager', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
const selectors = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX', 'GIT_SHALLOW_FILE', 'GIT_GRAFT_FILE', 'GIT_REPLACE_REF_BASE', 'GIT_ATTR_SOURCE',
]

export type GitOptions = { signal?: AbortSignal; timeout?: number; lazyFetch?: boolean; maxBuffer?: number }

export async function runWorkspaceGit(cwd: string, args: string[], {signal, timeout = 10_000, lazyFetch, maxBuffer: limit = maxBuffer}: GitOptions) {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  if (lazyFetch !== undefined) env.GIT_NO_LAZY_FETCH = lazyFetch ? '0' : '1'
  for (const key of selectors) delete env[key]
  try {
    const { stdout, stderr } = await run('git', [...gitPrefix, ...args], { cwd, signal, env, timeout, maxBuffer: limit, encoding: 'utf8', windowsHide: true })
    return { stdout, stderr, code: 0, message: '' }
  } catch (error) {
    signal?.throwIfAborted()
    if (!(error instanceof Error)) throw error
    const code = 'code' in error ? error.code : undefined
    return {
      code: typeof code === 'number' || typeof code === 'string' ? code : undefined,
      stdout: 'stdout' in error && typeof error.stdout === 'string' ? error.stdout : '',
      stderr: 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '',
      message: error.message,
    }
  }
}

export async function filterOverrides(listConfig: (args: string[]) => Promise<string>) {
  const names = await listConfig(['config', '--null', '--name-only', '--get-regexp', '^filter\\.'])
  const drivers = new Set(names.split('\0').filter(key => /\.(clean|process|required)$/.test(key))
    .map(key => key.slice(0, key.lastIndexOf('.'))))
  return [...drivers].flatMap(driver => ['-c', `${driver}.clean=`, '-c', `${driver}.process=`, '-c', `${driver}.required=false`])
}
