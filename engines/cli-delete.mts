import { homedir } from 'node:os'
import { prepareCliFile } from './cli-process.mjs'

type Command = ReturnType<typeof prepareCliFile>

export function createCliDelete(bin: string, label: string, helpArgs: readonly string[], supported: (help: string) => boolean,
  missing: RegExp) {
  const options = { windowsHide: true, maxBuffer: 64 * 1024 }
  let cached: Promise<boolean> | undefined, expires = 0

  async function probe(run: Command) {
    try { return supported((await run(helpArgs, 5_000)).stdout) }
    catch { return false }
  }

  // The sidebar only probes the host installation, never a profile's custom PATH.
  function supportsDelete() {
    if (!cached || Date.now() >= expires) {
      expires = Date.now() + 60_000
      cached = probe(prepareCliFile(bin, { ...options, cwd: homedir() }))
    }
    return cached
  }

  async function remove(args: readonly string[], env?: NodeJS.ProcessEnv, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const run = prepareCliFile(bin, { ...options, cwd: homedir(), env: { ...process.env, ...env }, signal })
    const available = await probe(run)
    signal?.throwIfAborted()
    if (!available) throw Object.assign(new Error(`${label} session deletion is unavailable for this account`), { status: 409 })
    try { await run(args, 30_000) }
    catch (error) {
      signal?.throwIfAborted()
      if (error && typeof error === 'object') {
        if ('killed' in error && error.killed) {
          throw Object.assign(new Error(`${label} session deletion timed out`), { status: 504 })
        }
        if ('stderr' in error && typeof error.stderr === 'string' && missing.test(error.stderr.trim())) {
          throw Object.assign(new Error(`${label} session was not found`), { status: 404 })
        }
      }
      throw Object.assign(new Error(`${label} refused to delete this session`), { status: 502 })
    }
  }

  return { supportsDelete, remove }
}
