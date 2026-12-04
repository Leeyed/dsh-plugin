function terminalUrl(sessionId) {
  return `/api/direct-chat/sessions/${encodeURIComponent(sessionId)}/terminal`
}

export function newTerminalIdentity() {
  return globalThis.crypto?.randomUUID?.() ?? Date.now() + '-' + Math.random().toString(36).slice(2)
}

export function postTerminal(sessionId, payload) {
  return fetch(terminalUrl(sessionId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload),
  })
}

export async function createTerminal(sessionId, termId) {
  const response = await postTerminal(sessionId, { action: 'create', termId })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
  return result.terminal
}

export async function listTerminals(sessionId, signal) {
  const response = await fetch(`${terminalUrl(sessionId)}?list=1`, { credentials: 'same-origin', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const { terminals } = await response.json()
  return terminals
}

export function createPtyTerminalModel(sessionId, termId, initialCwd, onTitle) {
  const listeners = new Set()
  const pendingFrames = []
  let revision = 0
  let renderPending = false
  let attachment = null
  let state = {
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
  const patch = next => {
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  const renderNext = changes => {
    if (!renderPending && pendingFrames.length) {
      renderPending = true
      patch({ ...changes, render: { revision: ++revision, frame: pendingFrames.shift() } })
    } else if (changes) {
      patch(changes)
    }
  }
  const disconnect = () => {
    const current = attachment
    attachment = null
    current?.source.close()
  }
  const connect = () => {
    if (!sessionId) return
    disconnect()
    pendingFrames.length = 0
    renderPending = false
    patch({ phase: 'connecting', writable: false, issue: undefined, error: undefined, render: undefined })
    const id = newTerminalIdentity()
    const query = new URLSearchParams({ termId, attach: '1', attachmentId: id })
    const source = new EventSource(`${terminalUrl(sessionId)}?${query}`)
    const current = { id, source, writes: Promise.resolve(), resize: null }
    attachment = current
    source.onmessage = ({ data }) => {
      if (attachment !== current) return
      let frame
      try { frame = JSON.parse(data) } catch { return }
      if (frame.type === 'missing') {
        disconnect()
        pendingFrames.length = 0
        renderPending = false
        patch({ phase: 'failed', writable: false, issue: 'missingTerminal', info: undefined, render: undefined })
        return
      }
      if (frame.type === 'output') {
        const pending = pendingFrames.at(-1)
        if (pending?.type === 'output') pending.data += frame.data || ''
        else pendingFrames.push({ type: 'output', data: frame.data || '' })
        renderNext()
        return
      }
      if ((frame.type !== 'snapshot' && frame.type !== 'state') || !frame.info) return
      const info = frame.info
      if (info.title) onTitle?.(info.title)
      const changes = {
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
  const post = (payload, current) => {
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
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    mount() {
      connect()
      return disconnect
    },
    connect,
    refresh: connect,
    write(data) {
      if (attachment && state.writable && data) post({ action: 'write', data }, attachment)
    },
    resize(cols, rows) {
      const current = attachment
      if (!current || !state.writable) return
      const size = `${cols}:${rows}`
      if ((current.resize ?? `${state.info?.cols}:${state.info?.rows}`) === size) return
      current.resize = size
      post({ action: 'resize', cols, rows }, current)
    },
    acknowledge(appliedRevision) {
      if (!renderPending || state.render?.revision !== appliedRevision) return
      renderPending = false
      renderNext()
    },
  }
}

export function createTerminalRetention() {
  const windowId = newTerminalIdentity()
  const sessions = new Map()
  const flush = (sessionId, retained) => {
    const termIds = retained.termIds
    retained.pending = retained.pending.then(async () => {
      if (termIds !== retained.termIds) return
      try {
        const response = await postTerminal(sessionId, { action: 'retain', windowId, termIds })
        if (response.ok && termIds.length === 0 && retained.termIds === termIds) sessions.delete(sessionId)
      } catch {}
    })
  }
  const set = (sessionId, ids) => {
    const termIds = [...new Set(ids)].sort()
    let retained = sessions.get(sessionId)
    if (retained && retained.termIds.length === termIds.length && termIds.every((id, i) => id === retained.termIds[i])) return
    if (!retained) {
      if (!termIds.length) return
      retained = { pending: Promise.resolve() }
      sessions.set(sessionId, retained)
    }
    retained.termIds = termIds
    flush(sessionId, retained)
  }
  let timer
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
