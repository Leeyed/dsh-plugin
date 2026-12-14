import { existsSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename } from 'node:path'
import { terminalBufferBytes } from '../shared/terminal-buffer.mjs'
import { body, json, reject } from './http.mjs'
import { spawnTerminalProcess, terminalShell, TerminalRetention } from './terminal-retention.mjs'

type Serializer = { serialize(): string }
type Screen = {
  loadAddon(addon: Serializer): void
  write(data: string, done: () => void): void
  resize(cols: number, rows: number): void
  dispose(): void
}
type Terminal = {
  id: string
  info: { id: string; title: string; cwd: string; cols: number; rows: number; state: 'running' | 'failed' | 'exited'; exitCode: number | null; controllerId?: string }
  environment: { cwd: string; maxInputBytes: number; maxCols: number; maxRows: number; scrollback: number }
  ptyProcess: Awaited<ReturnType<typeof spawnTerminalProcess>>
  headless: Screen
  serializer: Serializer
  clients: Set<ServerResponse>
  controller?: ServerResponse
  holds: Map<string, {release(): void; timer: NodeJS.Timeout}>
  retention: TerminalRetention
  broadcastTerm(frame: object): void
}
export type SessionTerminals = {
  terminals?: Map<string, Terminal>
  terminalStarts?: Map<string, Promise<Terminal>>
  closedTerminalIds?: Set<string>
}
type TerminalHost = {
  ctx: Parameters<typeof spawnTerminalProcess>[0] & { logger?: {warn?(message: string): void} }
  session: SessionTerminals & {record: {cwd?: string}}
  signal: AbortSignal
  requirePresent(): void
  scheduleRelease(): void
}

// The plugin may ship xterm while only the host provides the native PTY.
function terminalRuntime(...modules: string[]) {
  const roots = [process.argv[1], new URL('../index.mjs', import.meta.url), '/usr/lib/node_modules/@deepseek-ai/dsh/package.json']
  for (const root of roots) {
    if (!root) continue
    try {
      const candidate = createRequire(root)
      for (const name of modules) candidate.resolve(name)
      return candidate
    } catch {}
  }
  throw new Error('DSH terminal runtime is unavailable')
}

export async function handleTerminal({ctx, signal, session: s, requirePresent, scheduleRelease}: TerminalHost,
  req: IncomingMessage, res: ServerResponse, url: URL) {
  const terminals = s.terminals ??= new Map<string, Terminal>()
  if (req.method === 'GET' && url.searchParams.get('list') === '1') {
    return json(res, 200, { terminals: Array.from(terminals.values()).filter(term => !term.retention.closed).map(term => term.info) })
  }
  const createTerminal = async (termId: string, cols: unknown, rows: unknown) => {
    const reqDsh = terminalRuntime('@xterm/headless', '@xterm/addon-serialize')
    const { Terminal }: { Terminal: new (options: { cols: number; rows: number; scrollback: number; allowProposedApi: boolean }) => Screen } = reqDsh('@xterm/headless')
    const { SerializeAddon }: { SerializeAddon: new () => Serializer } = reqDsh('@xterm/addon-serialize')
    const startCwd = s.record.cwd && existsSync(s.record.cwd) ? s.record.cwd : homedir()
    const shellPath = terminalShell(process.platform, process.env)
    const shellName = basename(shellPath)
    const validCols = typeof cols === 'number' && Number.isSafeInteger(cols) && cols >= 2 && cols <= 500 ? cols : 80
    const validRows = typeof rows === 'number' && Number.isSafeInteger(rows) && rows >= 1 && rows <= 200 ? rows : 24
    const ptyProcess = await spawnTerminalProcess(ctx, () => terminalRuntime('node-pty'), {
      shellPath, cwd: startCwd, cols: validCols, rows: validRows, signal,
    })
    let headless: Screen | undefined, serializer: Serializer
    try {
      signal.throwIfAborted()
      requirePresent()
      if (s.closedTerminalIds?.has(termId)) throw reject(410, 'Terminal was closed')
      headless = new Terminal({ cols: validCols, rows: validRows, scrollback: 1000, allowProposedApi: true })
      serializer = new SerializeAddon()
      headless.loadAddon(serializer)
    } catch (error) {
      await ptyProcess.terminate()
      headless?.dispose()
      throw error
    }
    const clients = new Set<ServerResponse>()
    const broadcastTerm = (frame: object) => {
      if (!clients.size) return
      const payload = `data: ${JSON.stringify(frame)}\n\n`
      const bytes = Buffer.byteLength(payload)
      for (const client of clients) {
        if (client.destroyed) continue
        // An overloaded viewer can reattach to the screen without killing the shell or stalling peers.
        if (client.writableLength + bytes > terminalBufferBytes) client.destroy()
        else client.write(payload)
      }
    }
    const term: Terminal = {
      holds: new Map(),
      id: termId,
      ptyProcess,
      headless,
      serializer,
      clients,
      broadcastTerm,
      info: {
        id: termId,
        title: shellName,
        cwd: startCwd,
        cols: validCols,
        rows: validRows,
        state: 'running',
        exitCode: null,
      },
      environment: {
        cwd: startCwd,
        maxInputBytes: 65536,
        maxCols: 500,
        maxRows: 200,
        scrollback: 1000,
      },
      retention: new TerminalRetention({
        inspect: ptyProcess.inspectActivity,
        terminate: async () => {
          await ptyProcess.terminate()
          s.closedTerminalIds ??= new Set()
          s.closedTerminalIds.add(termId)
          terminals.delete(termId)
          for (const hold of term.holds.values()) clearTimeout(hold.timer)
          term.holds.clear()
          broadcastTerm({ type: 'missing' })
          for (const client of clients) client.end()
          clients.clear()
          headless.dispose()
          if (!signal.aborted) scheduleRelease()
        },
        onError: () => ctx.logger?.warn?.('Direct Chat terminal cleanup failed'),
      }),
    }
    ptyProcess.onData(data => {
      headless.write(data, () => {
        broadcastTerm({ type: 'output', data })
      })
    })
    ptyProcess.onExit(({ exitCode, error }) => {
      term.info = { ...term.info, state: error ? 'failed' : 'exited', exitCode: typeof exitCode === 'number' ? exitCode : null }
      broadcastTerm({ type: 'state', info: term.info })
    })
    terminals.set(termId, term)
    return term
  }
  const ensureTerminal = async (termId: string, cols: unknown, rows: unknown) => {
    const term = terminals.get(termId)
    if (s.closedTerminalIds?.has(termId) || term?.retention.closed) throw reject(410, 'Terminal was closed')
    if (term) return term
    s.terminalStarts ??= new Map()
    const pending = s.terminalStarts.get(termId)
    if (pending) return pending
    const start = createTerminal(termId, cols, rows)
    s.terminalStarts.set(termId, start)
    try { return await start } finally { s.terminalStarts.delete(termId) }
  }

  if (req.method === 'GET') {
    const termId = url.searchParams.get('termId') || 'default'
    const cols = Number(url.searchParams.get('cols')) || 80
    const rows = Number(url.searchParams.get('rows')) || 24
    const term = url.searchParams.get('attach') === '1'
      ? terminals.get(termId)
      : await ensureTerminal(termId, cols, rows)
    if (res.destroyed) return
    const screen = term && !term.retention.closed ? term.serializer.serialize() : undefined
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    })
    const release = term?.retention.hold()
    if (!term || !release) {
      res.write('data: {"type":"missing"}\n\n')
      res.end()
      return
    }
    const attachmentId = url.searchParams.get('attachmentId') || undefined
    term.controller = res
    term.info = { ...term.info, controllerId: attachmentId }
    term.broadcastTerm({ type: 'state', info: term.info })
    res.write(': connected\n\n')
    term.clients.add(res)
    res.write(`data: ${JSON.stringify({
      type: 'snapshot',
      screen,
      info: term.info,
      environment: term.environment,
    })}\n\n`)
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20_000)
    res.on('close', () => {
      clearInterval(heartbeat)
      release()
      term.clients.delete(res)
      if (term.controller === res) {
        term.controller = undefined
        term.info = { ...term.info, controllerId: undefined }
        term.broadcastTerm({ type: 'state', info: term.info })
      }
    })
    return
  }

  const payload = await body(req)
  requirePresent()
  const termId = typeof payload?.termId === 'string' && payload.termId ? payload.termId : 'default'
  if (payload?.action === 'retain') {
    const { windowId, termIds } = payload
    if (typeof windowId !== 'string' || !windowId || windowId.length > 128 || !Array.isArray(termIds)) {
      throw reject(400, 'Invalid terminal hold')
    }
    const wanted = new Set(termIds)
    for (const term of terminals.values()) {
      const old = term.holds.get(windowId)
      if (old) clearTimeout(old.timer)
      if (!wanted.has(term.id) || term.retention.closed) {
        old?.release()
        term.holds.delete(windowId)
        continue
      }
      const release = old?.release ?? term.retention.hold()
      if (!release) continue
      const timer = setTimeout(() => {
        term.holds.delete(windowId)
        release()
      }, 5 * 60_000).unref()
      term.holds.set(windowId, { release, timer })
    }
    return json(res, 200, { ok: true })
  }
  if (payload?.action === 'create') {
    const term = await ensureTerminal(termId, payload.cols, payload.rows)
    return json(res, 200, { terminal: term.info })
  }
  if (payload?.action === 'close') {
    s.closedTerminalIds ??= new Set()
    s.closedTerminalIds.add(termId)
    await s.terminalStarts?.get(termId)?.catch(() => {})
    await terminals.get(termId)?.retention.close()
    return json(res, 200, { closed: true })
  }
  if (payload?.action !== 'write' && payload?.action !== 'resize') throw reject(400, 'Unsupported terminal action')
  const term = terminals.get(termId)
  if (!term || term.retention.closed) throw reject(404, 'Terminal no longer exists')
  if (!term.controller || (term.info.controllerId ?? undefined) !== payload.attachmentId) {
    throw reject(409, 'Terminal input belongs to another connection')
  }
  if (payload?.action === 'write') {
    if (typeof payload.data === 'string' && payload.data && term.info.state === 'running') {
      term.retention.invalidate()
      await term.ptyProcess.write(payload.data)
    }
    return json(res, 200, { ok: true })
  }
  if (payload?.action === 'resize') {
    const cols = Number(payload.cols)
    const rows = Number(payload.rows)
    if (Number.isSafeInteger(cols) && cols >= 2 && cols <= 500 &&
        Number.isSafeInteger(rows) && rows >= 1 && rows <= 200 &&
        term.info.state === 'running') {
      await term.ptyProcess.resize(cols, rows)
      term.headless.resize(cols, rows)
      term.info = { ...term.info, cols, rows }
      term.broadcastTerm({ type: 'state', info: term.info })
    }
    return json(res, 200, { ok: true })
  }
}
