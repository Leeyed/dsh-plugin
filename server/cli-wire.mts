import { createInterface } from 'node:readline'
import { spawnCli } from '../engines/cli-process.mjs'
import { wireProtocol } from './cli-wire-protocol.mjs'

type Engine = 'codex' | 'claude'
type Options = { cwd: string; env: NodeJS.ProcessEnv; onAuthWarning?: () => void }
type Pending = PromiseWithResolvers<unknown> & { method: string }
type OnMessage = (message: unknown) => void
type OnFailure = (error: Error) => void

// The native command and the wire format are independent of the host's process-group rules.
export function openCliWire(engine: Engine, command: string, args: string[], { cwd, env, onAuthWarning }: Options,
  onMessage: OnMessage, onFailure: OnFailure) {
  const protocol = wireProtocol(engine)
  const { label } = protocol
  const group = process.platform !== 'win32'
  const watchAuth = engine === 'codex' && typeof onAuthWarning === 'function'
  const child = spawnCli(command, args, { cwd, env, detached: group, stdio: ['pipe', 'pipe', watchAuth ? 'pipe' : 'ignore'] })
  if (watchAuth) {
    let tail = '', warned = false
    child.stderr?.on('data', (chunk: Buffer) => {
      if (warned) return
      const text = tail + chunk.toString().replace(/\x1b\[[\d;]*m/g, '')
      if (/codex_login::auth::manager:[^\r\n]{0,40}Failed to refresh token: (?:401\b|Your access token could not be refreshed)/i.test(text)) {
        warned = true
        tail = ''
        onAuthWarning()
      } else tail = text.slice(-160)
    })
  }
  const ended = Promise.withResolvers<void>()
  const pending = new Map<unknown, Pending>()
  let nextId = 0
  let failure: Error | undefined
  let termTimer: NodeJS.Timeout | undefined, killTimer: NodeJS.Timeout | undefined

  function stop(error: Error) {
    if (failure) return
    failure = error
    for (const request of pending.values()) request.reject(error)
    pending.clear()
    onFailure(error)
  }

  function kill(signal: NodeJS.Signals) {
    try {
      if (group && child.pid) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) child.kill(signal)
    }
  }

  function close(error = new Error(`${label} session closed`)) {
    stop(error)
    if (!termTimer && child.exitCode === null && child.signalCode === null) {
      child.stdin.end()
      termTimer = setTimeout(() => kill('SIGTERM'), 1_000)
      killTimer = setTimeout(() => kill('SIGKILL'), 3_000)
    }
    return ended.promise
  }

  function send(message: unknown) {
    if (failure) throw failure
    child.stdin.write(JSON.stringify(message) + '\n')
  }

  async function request(method: string, params?: Record<string,unknown>, optionalTimeout?: number, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const id = protocol.requestId(++nextId)
    const result = Promise.withResolvers<unknown>()
    const abort = () => {
      if (!failure && engine === 'claude') send({ type: 'control_cancel_request', request_id: id })
      result.reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      const error = new Error(`${label} timed out during ${method}`)
      if (optionalTimeout === undefined) void close(error)
      else result.reject(error)
    }, optionalTimeout ?? 30_000)
    try {
      pending.set(id, { method, ...result })
      signal?.addEventListener('abort', abort, { once: true })
      send(protocol.encode(id, method, params))
      return await result.promise
    } finally {
      signal?.removeEventListener('abort', abort)
      pending.delete(id)
      clearTimeout(timer)
    }
  }

  child.on('error', (error: NodeJS.ErrnoException) => {
    stop(new Error(error.code === 'ENOENT' ? `${label} executable or workspace was not found` : `${label} process failed to start`))
  })
  child.stdin.on('error', () => { void close(new Error(`${label} connection closed`)) })
  child.on('close', (code, signal) => {
    clearTimeout(termTimer)
    clearTimeout(killTimer)
    stop(new Error(`${label} exited (${signal ?? code})`))
    ended.resolve()
  })

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('error', () => { void close(new Error(`${label} connection closed`)) })
  lines.on('line', line => {
    if (failure || !line.trim()) return
    try {
      const frame = protocol.decode(JSON.parse(line))
      if (frame.kind === 'notification') return onMessage(frame.message)
      const request = pending.get(frame.id)
      if (request) {
        const error = frame.error(request.method)
        if (error) request.reject(error)
        else request.resolve(frame.result)
      }
    } catch { void close(new Error(`${label} sent an invalid protocol message`)) }
  })
  return { request, send, close }
}

export function connect(engine: Engine, args: string[], options: Options, onMessage: OnMessage, onFailure: OnFailure) {
  return openCliWire(engine, engine, args, options, onMessage, onFailure)
}
