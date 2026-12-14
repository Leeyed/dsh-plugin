import { terminalBufferBytes } from '../shared/terminal-buffer.mjs'

type TerminalInfo = {id:string; title:string; cwd:string; cols:number; rows:number; state:'running'|'exited'|'failed';
  exitCode:number | null; controllerId?:string}
type Environment = {cwd:string;maxInputBytes:number;maxCols:number;maxRows:number;scrollback:number}
type RenderFrame = {type:'output';data:string} | {type:'snapshot';info:TerminalInfo;screen:string}
type Frame = (RenderFrame & {environment?:Environment}) | {type:'state';info:TerminalInfo} | {type:'missing'}
type State = {
  phase:'connecting'|'connected'|'closed'|'disconnected'|'failed'; writable:boolean; environment:Environment
  issue?:'missingTerminal'; error?:string; info?:TerminalInfo; render?:{revision:number;frame:RenderFrame}
}
type Attachment = {id:string; source:EventSource; writes:Promise<void>; resize:string|null}
type Input = {action:'write';data:string} | {action:'resize';cols:number;rows:number}
type Action = {action:'create'|'close';termId:string} | {action:'retain';windowId:string;termIds:string[]} |
  (Input & {termId:string;attachmentId:string})
type Retention = {termIds:string[];pending:Promise<void>}

function terminalUrl(sessionId:string) {
  return `/api/direct-chat/sessions/${encodeURIComponent(sessionId)}/terminal`
}

export function newTerminalIdentity() {
  return globalThis.crypto?.randomUUID?.() ?? Date.now() + '-' + Math.random().toString(36).slice(2)
}

export function postTerminal(sessionId:string, payload:Action) {
  return fetch(terminalUrl(sessionId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload),
  })
}

export async function createTerminal(sessionId:string, termId:string) {
  const response = await postTerminal(sessionId, { action: 'create', termId })
  const result:{error?:string; terminal:TerminalInfo} = await response.json()
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
  return result.terminal
}

export async function listTerminals(sessionId:string, signal?:AbortSignal) {
  const response = await fetch(`${terminalUrl(sessionId)}?list=1`, { credentials: 'same-origin', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const { terminals }:{terminals:TerminalInfo[]} = await response.json()
  return terminals
}

export function createPtyTerminalModel(sessionId:string, termId:string, initialCwd?:string, onTitle?:(title:string)=>void) {
  const listeners = new Set<()=>void>()
  const pendingFrames:RenderFrame[] = []
  const encoder = new TextEncoder()
  let queuedBytes = 0
  let revision = 0
  let renderPending = false
  let attachment:Attachment | null = null
  let state:State = {
    phase: 'connecting',
    writable: false,
    environment: {
      cwd: initialCwd || '~',
      maxInputBytes: 65536,
      maxCols: 500,
      maxRows: 200,
      scrollback: 1000,
    },
    info: undefined,
    render: undefined,
  }
  const patch = (next:Partial<State>) => {
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  const renderNext = (changes?:Partial<State>) => {
    const frame = !renderPending && pendingFrames.shift()
    if (frame) {
      if (frame.type === 'output') queuedBytes = 0
      renderPending = true
      patch({ ...changes, render: { revision: ++revision, frame } })
    } else if (changes) {
      patch(changes)
    }
  }
  const disconnect = () => {
    const current = attachment
    attachment = null
    current?.source.close()
    pendingFrames.length = 0
    queuedBytes = 0
    renderPending = false
  }
  const connect = () => {
    if (!sessionId) return
    disconnect()
    patch({ phase: 'connecting', writable: false, issue: undefined, error: undefined, render: undefined })
    const id = newTerminalIdentity()
    const query = new URLSearchParams({ termId, attach: '1', attachmentId: id })
    const source = new EventSource(`${terminalUrl(sessionId)}?${query}`)
    const current:Attachment = { id, source, writes: Promise.resolve(), resize: null }
    attachment = current
    source.onmessage = ({ data }) => {
      if (attachment !== current) return
      let frame:Frame | null
      try { frame = JSON.parse(data) } catch { return }
      if (!frame) return
      if (frame.type === 'missing') {
        disconnect()
        patch({ phase: 'failed', writable: false, issue: 'missingTerminal', info: undefined, render: undefined })
        return
      }
      if (frame.type === 'output') {
        if (typeof frame.data !== 'string' || !frame.data) return
        queuedBytes += encoder.encode(frame.data).byteLength
        if (queuedBytes > terminalBufferBytes) {
          disconnect()
          patch({ phase:'disconnected', writable:false, render:undefined })
          return
        }
        const pending = pendingFrames.at(-1)
        if (pending?.type === 'output') pending.data += frame.data
        else pendingFrames.push({ type:'output', data:frame.data })
        renderNext()
        return
      }
      if ((frame.type !== 'snapshot' && frame.type !== 'state') || !frame.info) return
      const info = frame.info
      if (info.title) onTitle?.(info.title)
      const changes:Partial<State> = {
        phase: 'connected',
        writable: info.state === 'running' && info.controllerId === id,
        info,
      }
      if (frame.type === 'snapshot') {
        changes.environment = frame.environment ?? state.environment
        pendingFrames.push({ type: 'snapshot', screen: frame.screen || '', info })
        renderNext(changes)
      } else {
        patch(changes)
      }
    }
    source.onerror = () => {
      if (attachment !== current) return
      disconnect()
      patch({ phase: state.info?.state === 'exited' ? 'closed' : 'disconnected', writable: false })
    }
  }
  const post = (payload:Input, current:Attachment) => {
    current.writes = current.writes.then(async () => {
      if (attachment !== current || !state.writable) return
      try {
        const response = await postTerminal(sessionId, { termId, attachmentId: current.id, ...payload })
        if (attachment !== current) return
        if (response.status === 409) patch({ writable: false })
        else if (!response.ok) patch({ phase: 'failed', writable: false, error: `HTTP ${response.status}` })
      } catch {
        if (attachment === current) patch({ phase: 'disconnected', writable: false })
      }
    })
  }
  return {
    getSnapshot: () => state,
    subscribe(listener:()=>void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mount() {
      connect()
      return disconnect
    },
    connect,
    refresh: connect,
    write(data:string) {
      if (attachment && state.writable && data) post({ action: 'write', data }, attachment)
    },
    resize(cols:number, rows:number) {
      const current = attachment
      if (!current || !state.writable) return
      const size = `${cols}:${rows}`
      if ((current.resize ?? `${state.info?.cols}:${state.info?.rows}`) === size) return
      current.resize = size
      post({ action: 'resize', cols, rows }, current)
    },
    acknowledge(appliedRevision:number) {
      if (!renderPending || state.render?.revision !== appliedRevision) return
      renderPending = false
      renderNext()
    },
  }
}

export function createTerminalClosures(sessionId?:string) {
  const requests = new Map<string,Promise<void>>()
  const listeners = new Set<()=>void>()
  let pending:ReadonlySet<string> = new Set()
  function notify() {
    pending = new Set(requests.keys())
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => pending,
    subscribe(listener:()=>void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close(termId:string) {
      if (!sessionId) return Promise.resolve()
      const previous = requests.get(termId)
      if (previous) return previous
      const request = postTerminal(sessionId, {action:'close',termId}).then(async response => {
        const result:{ closed?:boolean; error?:string } | null = await response.json().catch(() => null)
        if (response.ok && result?.closed === true) return
        throw new Error(result?.error || `HTTP ${response.status}: terminal close not confirmed`)
      }).finally(() => {
        requests.delete(termId)
        notify()
      })
      requests.set(termId,request)
      notify()
      return request
    },
  }
}

export function createTerminalRetention() {
  const windowId = newTerminalIdentity()
  const sessions = new Map<string,Retention>()
  const flush = (sessionId:string, retained:Retention) => {
    const termIds = retained.termIds
    retained.pending = retained.pending.then(async () => {
      if (termIds !== retained.termIds) return
      try {
        const response = await postTerminal(sessionId, { action: 'retain', windowId, termIds })
        if (response.ok && termIds.length === 0 && retained.termIds === termIds) sessions.delete(sessionId)
      } catch {}
    })
  }
  const set = (sessionId:string, ids:Iterable<string>) => {
    const termIds = [...new Set(ids)].sort()
    let retained = sessions.get(sessionId)
    const previous = retained?.termIds
    if (previous && previous.length === termIds.length && termIds.every((id, i) => id === previous[i])) return
    if (!retained) {
      if (!termIds.length) return
      retained = { termIds, pending: Promise.resolve() }
      sessions.set(sessionId, retained)
    }
    retained.termIds = termIds
    flush(sessionId, retained)
  }
  let timer:ReturnType<typeof setInterval> | undefined
  return {
    start() {
      timer ??= setInterval(() => {
        for (const [sessionId, retained] of sessions) flush(sessionId, retained)
      }, 45_000)
    },
    set,
    dispose() {
      clearInterval(timer)
      timer = undefined
      for (const sessionId of sessions.keys()) set(sessionId, [])
    },
  }
}
