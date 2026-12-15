import { cancelEngineLogin, openLoginTerminal, sendLoginTerminalInput, type LoginTerminalAccess, type LoginTerminalInput, type startEngineLogin } from './chat-api.mts'
import type { createPtyTerminalModel } from './terminal-session.mts'

type NativeModel = ReturnType<typeof createPtyTerminalModel>
type Snapshot = ReturnType<NativeModel['getSnapshot']>
type Status = 'connecting' | 'connected' | 'awaiting-result' | 'disconnected' | 'disposed'
type Login = Awaited<ReturnType<typeof startEngineLogin>>
const maxPendingBytes = 64 * 1024
const maxPendingInputs = 256

export function createLoginTerminalModel(connection: LoginTerminalAccess, onDisconnect: () => void) {
  let access: LoginTerminalAccess | undefined = connection
  const controller = new AbortController()
  const { signal } = controller
  const listeners = new Set<() => void>()
  const pending: { input: LoginTerminalInput; bytes: number }[] = []
  const encoder = new TextEncoder()
  let pendingBytes = 0
  let status: Status = 'connecting'
  let started = false
  let draining = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let mountToken: symbol | undefined
  let resumeOutput: (() => void) | undefined
  let size = { cols: 80, rows: 24 }
  let revision = 0
  let snapshot: Snapshot = {
    // Let TerminalBody fit the grid before mount opens the PTY. Transport status is shown outside it.
    phase: 'connected', writable: true,
    info: { ...size, id: connection.loginId, state: 'running', cwd: '', title: '', exitCode: null },
    environment: { cwd: '', maxCols: 500, maxRows: 200, maxInputBytes: 65536, scrollback: 0 },
  }
  const notify = () => { for (const listener of listeners) listener() }
  const stop = (next: Status) => {
    if (signal.aborted) return
    access = undefined
    pending.length = 0
    pendingBytes = 0
    controller.abort()
    void reader?.cancel().catch(() => {})
    resumeOutput?.()
    resumeOutput = undefined
    snapshot = { ...snapshot, writable: false, render: undefined }
    status = next
    notify()
    if (next === 'disconnected') onDisconnect()
  }

  const drain = async () => {
    if (draining || status !== 'connected') return
    draining = true
    try {
      while (access && pending.length) {
        const next = pending.shift()
        if (!next) break
        const { input, bytes } = next
        pendingBytes -= bytes
        const response = await sendLoginTerminalInput(access, input, signal)
        void response.body?.cancel().catch(() => {})
        if (!response.ok) throw new Error('Terminal input failed')
      }
    } catch {
      stop('disconnected')
    } finally {
      draining = false
    }
  }
  const enqueue = (input: LoginTerminalInput) => {
    if (!access) return
    const bytes = input.action === 'resize' ? 0
      : input.data.length > maxPendingBytes ? Infinity : encoder.encode(input.data).byteLength
    if (pending.length >= maxPendingInputs || pendingBytes + bytes > maxPendingBytes) {
      stop('disconnected')
      return
    }
    pending.push({ input, bytes })
    pendingBytes += bytes
    void drain()
  }

  const render = async (data: string) => {
    if (!data || signal.aborted) return
    await new Promise<void>(resolve => {
      resumeOutput = resolve
      snapshot = { ...snapshot, render: { revision: ++revision, frame: { type: 'output', data } } }
      notify()
    })
  }

  const open = async () => {
    if (started || !access) return
    started = true
    try {
      const response = await openLoginTerminal(access, size, signal)
      if (signal.aborted) {
        void response.body?.cancel().catch(() => {})
        return
      }
      const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (response.status !== 200 || contentType !== 'text/plain' || !response.body) {
        void response.body?.cancel().catch(() => {})
        stop('disconnected')
        return
      }
      const currentReader = reader = response.body.getReader()
      const decoder = new TextDecoder()
      try {
        status = 'connected'
        notify()
        void drain()
        while (!signal.aborted) {
          const { done, value } = await currentReader.read()
          if (done) {
            await render(decoder.decode())
            stop('awaiting-result')
            break
          }
          // Keep only the in-flight frame until xterm has applied it; do not accumulate a transcript.
          await render(decoder.decode(value, { stream: true }))
        }
      } finally {
        reader = undefined
        currentReader.releaseLock()
      }
    } catch {
      stop('disconnected')
    }
  }

  const nativeModel: NativeModel = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mount() {
      const token = mountToken = Symbol()
      queueMicrotask(() => { if (mountToken === token) void open() })
      return () => { if (mountToken === token) mountToken = undefined }
    },
    connect() {},
    refresh() {},
    write(data) {
      if (data) enqueue({ action: 'write', data })
    },
    resize(cols, rows) {
      if (size.cols === cols && size.rows === rows) return
      size = { cols, rows }
      if (started) enqueue({ action: 'resize', ...size })
    },
    acknowledge(appliedRevision) {
      if (snapshot.render?.revision !== appliedRevision) return
      snapshot = { ...snapshot, render: undefined }
      const resume = resumeOutput
      resumeOutput = undefined
      resume?.()
      notify()
    },
  }

  return Object.assign(nativeModel, { getStatus: () => status, dispose: () => stop('disposed') })
}

export type LoginTerminalModel = ReturnType<typeof createLoginTerminalModel>

export function createLoginTerminalAttempt(engineId: string, focus: string | null) {
  let closed = false
  let loginId: string | undefined
  let model: LoginTerminalModel | undefined
  const cancel = async (id: string) => {
    try { await cancelEngineLogin(engineId, id, true); return true } catch { return false }
  }
  const finish = () => {
    closed = true
    model?.dispose()
    model = undefined
  }
  return {
    focus,
    accept(result: Login, onDisconnect: () => void) {
      if (closed) {
        if (result.loginId) void cancel(result.loginId)
        return null
      }
      loginId = result.loginId
      if (!loginId || result.status !== 'waiting_auth' || result.terminal !== true ||
        typeof result.terminalKey !== 'string' || !result.terminalKey) throw new Error('Invalid terminal login')
      model = createLoginTerminalModel({ engineId, loginId, terminalKey: result.terminalKey }, onDisconnect)
      const { profileId, status, terminal } = result
      return { model, login: { engineId, loginId, profileId, status, terminal } }
    },
    finish,
    close() {
      if (closed) return
      finish()
      if (loginId) return cancel(loginId)
    },
  }
}
