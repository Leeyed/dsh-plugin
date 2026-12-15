import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { resolveCliCommand, windowsBatchArgs } from '../engines/cli-process.mjs'
import { json, reject } from './http.mjs'
import { terminalRuntime } from './terminal-runtime.mjs'

type Pty = {
  onData(listener: (chunk: string) => void): void
  onExit(listener: (event: {exitCode: number; signal?: number}) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}
type Runtime = {spawn(bin: string, args: string[] | string, options: {
  cwd: string; env: NodeJS.ProcessEnv; name: string; cols: number; rows: number
}): Pty}
type Spec = {bin: string; args?: readonly string[]}
type Payload = Record<string, unknown>

function dimensions({cols,rows}: Payload) {
  if (typeof cols !== 'number' || !Number.isSafeInteger(cols) || cols < 2 || cols > 500 ||
      typeof rows !== 'number' || !Number.isSafeInteger(rows) || rows < 1 || rows > 200) throw reject(400,'Invalid terminal dimensions')
  return {cols,rows}
}

// Local, like the profile resolver and auth-status probe. Don't use a shell,
// the session terminal registry, a headless renderer, or a reconnectable feed.
function launch(spec: Spec, overrides: NodeJS.ProcessEnv | undefined, size: ReturnType<typeof dimensions>) {
  const runtime: Runtime = terminalRuntime('node-pty')('node-pty')
  const env: NodeJS.ProcessEnv = { ...process.env, ...overrides, TERM:'xterm-256color', COLORTERM:'truecolor' }
  for (const key of Object.keys(env)) if (env[key] === undefined) delete env[key]
  const {command,isBatch,resolvedPath} = resolveCliCommand(spec.bin,env)
  // node-pty accepts a verbatim command line on Windows.
  const args = isBatch && resolvedPath ? windowsBatchArgs(resolvedPath,spec.args ?? []).join(' ') : [...(spec.args ?? [])]
  return runtime.spawn(command,args,{...size,cwd:homedir(),env,name:'xterm-256color'})
}

export function createLoginTerminal(spec: Spec, env: NodeJS.ProcessEnv | undefined,
  exited: (code: number | null) => void, disconnected: () => void) {
  const key = randomUUID()
  let pty: Pty | undefined
  let stream: ServerResponse | undefined
  let closed = false
  const done = Promise.withResolvers<void>()

  function close() {
    if (closed) return done.promise
    closed = true
    stream?.end()
    stream = undefined
    if (!pty) done.resolve()
    else {
      try { pty.kill() } catch {}
      const force = setTimeout(() => {
        try { process.platform === 'win32' ? pty?.kill() : pty?.kill('SIGKILL') } catch {}
      }, 1000).unref()
      void done.promise.then(() => clearTimeout(force))
    }
    return done.promise
  }

  function open(data: Payload, res: ServerResponse) {
    if (stream) throw reject(409,'Login terminal already attached')
    if (res.destroyed) return disconnected()
    const size = dimensions(data)
    try { pty = launch(spec,env,size) } catch {
      disconnected()
      throw reject(503,'Could not start the login terminal')
    }
    stream = res
    pty.onExit(({exitCode,signal}) => {
      const finished = pty
      pty = undefined
      // A natural ConPTY exit leaves node-pty's output worker alive until kill().
      if (!closed && process.platform === 'win32') {
        try { finished?.kill() } catch {}
      }
      done.resolve()
      if (closed) return
      closed = true
      stream = undefined
      res.end()
      exited(signal ? null : exitCode)
    })
    res.once('close', () => { if (!closed) disconnected() })
    res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store, no-transform',
      'X-Content-Type-Options':'nosniff','X-Accel-Buffering':'no'})
    res.flushHeaders()
    pty.onData(chunk => {
      if (closed) return
      if (res.destroyed || res.writableLength + Buffer.byteLength(chunk) > 256 * 1024) return disconnected()
      res.write(chunk)
    })
  }

  function handle(action: 'terminal' | 'input', data: Payload, res: ServerResponse) {
    if (closed) throw reject(409,'Login terminal closed')
    if (data.terminalKey !== key) throw reject(403,'Login terminal belongs to another connection')
    if (action === 'terminal') return open(data,res)
    if (!pty || !stream || stream.destroyed) throw reject(409,'Login terminal is not connected')
    const size = data.action === 'resize' ? dimensions(data) : undefined
    const input = data.action === 'write' && typeof data.data === 'string' ? data.data : ''
    if (!size && (!input || Buffer.byteLength(input) > 65536)) throw reject(400,'Invalid terminal input')
    try {
      if (size) pty.resize(size.cols,size.rows)
      else pty.write(input)
    } catch {
      disconnected()
      throw reject(409,'Login terminal input unavailable')
    }
    return json(res,200,{ok:true})
  }
  return {key,handle,close}
}
