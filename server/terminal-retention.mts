import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { Readable } from 'node:stream'

const maximumTimerDelay = 2_147_483_647

export function terminalShell(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, exists: (path: string) => boolean = existsSync) {
  if (env.SHELL && exists(env.SHELL)) return env.SHELL
  if (platform === 'win32') {
    const cmd = env.ComSpec || env.COMSPEC
    return cmd && exists(cmd) ? cmd : 'cmd.exe'
  }
  return exists('/bin/bash') ? '/bin/bash' : '/bin/sh'
}

type Activity = { state: 'idle' | 'busy' | 'unknown'; revision: number }
type RetentionOptions = {
  inspect?: () => Activity | Promise<Activity>
  terminate: () => void | Promise<void>
  onError?: (error: unknown) => void
  unattendedTimeoutMs?: number
  activityPollIntervalMs?: number
  cleanupRetryMs?: number
}

// A window hold is independent of the terminal's screen subscribers.
export class TerminalRetention {
  #holders = 0
  #epoch = 0
  #idle?: { revision: number; since: number; observedAt: number }
  #timer?: NodeJS.Timeout
  #observation?: Promise<void>
  #cleanup?: Promise<void>
  #closed = false
  #disposed = false

  inspect: RetentionOptions['inspect']
  terminate: RetentionOptions['terminate']
  onError: (error: unknown) => void
  unattendedTimeoutMs: number
  activityPollIntervalMs: number
  cleanupRetryMs: number

  constructor({ inspect, terminate, onError = () => {}, unattendedTimeoutMs = 7_200_000,
    activityPollIntervalMs = 30_000, cleanupRetryMs = 60_000 }: RetentionOptions) {
    this.inspect = inspect
    this.terminate = terminate
    this.onError = onError
    this.unattendedTimeoutMs = unattendedTimeoutMs
    this.activityPollIntervalMs = activityPollIntervalMs
    this.cleanupRetryMs = cleanupRetryMs
    this.#schedule(0)
  }

  get closed() { return this.#closed }

  hold() {
    if (this.#closed) return
    this.#holders++
    this.invalidate()
    this.#cancelTimer()
    let held = true
    return () => {
      if (!held) return
      held = false
      this.#holders--
      this.invalidate()
      if (!this.#closed) this.#schedule(0)
    }
  }

  invalidate() {
    this.#epoch++
    this.#idle = undefined
  }

  close() {
    if (this.#cleanup) return this.#cleanup
    this.#closed = true
    this.invalidate()
    this.#cancelTimer()
    this.#cleanup = Promise.resolve().then(() => this.terminate()).catch(error => {
      this.#cleanup = undefined
      this.#schedule(this.cleanupRetryMs)
      throw error
    })
    return this.#cleanup
  }

  async dispose() {
    this.#disposed = true
    this.#cancelTimer()
    const observation = this.#observation
    try { await this.close() }
    finally { await observation }
  }

  #cancelTimer() {
    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  #schedule(delay: number) {
    if (this.#disposed || this.#timer) return
    if (!this.#closed && (!this.inspect || this.#holders || this.unattendedTimeoutMs === 0)) return
    const due = performance.now() + delay
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      const remaining = due - performance.now()
      if (remaining > 0) this.#schedule(remaining)
      else if (this.#closed) void this.close().catch(this.onError)
      else this.#observe()
    }, Math.min(delay, maximumTimerDelay))
    this.#timer.unref()
  }

  #observe() {
    if (this.#observation) return
    const epoch = this.#epoch
    this.#observation = (async () => {
      let activity: Activity | undefined
      try { activity = await this.inspect?.() } catch {}
      if (this.#closed || this.#holders || epoch !== this.#epoch) return
      if (activity?.state !== 'idle' || !Number.isSafeInteger(activity.revision)) {
        this.#idle = undefined
        return
      }
      const now = performance.now()
      const { revision } = activity
      if (this.#idle?.revision !== revision || now - this.#idle.observedAt > 2 * this.activityPollIntervalMs) {
        this.#idle = { revision, since: now, observedAt: now }
      } else {
        this.#idle.observedAt = now
      }
      if (now - this.#idle.since >= this.unattendedTimeoutMs) await this.close()
    })().catch(this.onError).finally(() => {
      this.#observation = undefined
      if (!this.#closed) this.#schedule(this.activityPollIntervalMs)
    })
  }
}

type TerminalOptions = { shellPath: string; cwd: string; cols: number; rows: number; signal?: AbortSignal }
type TerminalExit = { exitCode: number | null; error?: unknown }
type TerminalProcess = {
  onData(listener: (data: string) => void): unknown
  onExit(listener: (event: TerminalExit) => void): unknown
  write(data: string): void | Promise<void>
  resize(cols: number, rows: number): void | Promise<void>
  terminate: RetentionOptions['terminate']
  inspectActivity?: () => Promise<Activity>
}
type TerminalHandle = Pick<TerminalProcess, 'write' | 'resize' | 'terminate' | 'inspectActivity'> & {
  output: Readable
  done: Promise<{ exitCode: number | null }>
}
type SpawnSpec = Pick<TerminalOptions, 'cwd' | 'cols' | 'rows' | 'signal'> & {
  argv: string[]; terminalType: string; env: Record<string, string>; shellActivity: boolean; graceMs: number
}
type TerminalContext = {
  get?(name: 'subprocess'): { spawnTerminal?(spec: SpawnSpec): Promise<TerminalHandle> } | undefined
}
type LegacyPty = Pick<TerminalProcess, 'onData' | 'onExit' | 'write' | 'resize'> & { kill(): void }
type PtyModule = {
  spawn(shell: string, args: string[], options: {
    name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv
  }): LegacyPty
}

// DSH combines shell lifecycle evidence with foreground and owned-job checks.
export async function spawnTerminalProcess(ctx: TerminalContext, getDshRequire: () => (id: 'node-pty') => PtyModule,
  { shellPath, cwd, cols, rows, signal }: TerminalOptions): Promise<TerminalProcess> {
  signal?.throwIfAborted()
  const subprocess = ctx.get?.('subprocess')
  if (typeof subprocess?.spawnTerminal === 'function') {
    const args = ['bash', 'zsh'].includes(basename(shellPath)) ? ['-i'] : []
    const handle = await subprocess.spawnTerminal({
      argv: [shellPath, ...args], cwd, cols, rows, terminalType: 'xterm-256color',
      env: { COLORTERM: 'truecolor' }, shellActivity: true, graceMs: 1_500, signal,
    })
    const outcome = handle.done.then(
      ({ exitCode }) => ({ exitCode }),
      (error: unknown) => ({ exitCode: null, error }),
    )
    handle.output.setEncoding('utf8')
    // Transport failure is reported through the handle's outcome.
    handle.output.on('error', () => {})
    return {
      onData: listener => handle.output.on('data', listener),
      onExit: listener => { void outcome.then(listener) },
      write: data => handle.write(data),
      resize: (cols, rows) => handle.resize(cols, rows),
      terminate: () => handle.terminate(),
      inspectActivity: typeof handle.inspectActivity === 'function' ? () => handle.inspectActivity!() : undefined,
    }
  }

  // Older hosts can still run a PTY. Without an activity provider, it has no idle deadline.
  const pty = getDshRequire()('node-pty').spawn(shellPath, [], {
    name: 'xterm-256color', cols, rows, cwd,
    env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  })
  let terminated = false
  function terminate() {
    if (terminated) return
    pty.kill()
    terminated = true
  }
  return {
    onData: listener => pty.onData(listener),
    onExit: listener => pty.onExit(event => {
      // Release node-pty's ConPTY output worker on natural exit as well.
      if (process.platform === 'win32') {
        try { terminate() } catch {}
      }
      listener(event)
    }),
    write: data => pty.write(data),
    resize: (cols, rows) => pty.resize(cols, rows),
    terminate,
  }
}
