import { nativeId } from './native-history.mjs'
import type { SessionRecord } from './session-storage.mjs'
import { activeTask } from './transcript-activity.mjs'

type Session = { record: SessionRecord; turnStartedAt?: number | null }
type Child = { engine: string; remoteId: string; title?: string; status?: string; agentId?: string
  createdAt?: number; startedAt?: number }
type Indexed = Omit<Child, 'engine' | 'title'> & { id: string; sessionId: string; kind: 'native'; name: string }
type Observation = { parent: string; agentId: string; status: string }
type State = { key: string; indexed: Indexed[]; scan: number; pending?: Promise<void>; timer?: NodeJS.Timeout
  refreshTimer?: NodeJS.Timeout; observation?: Observation; observing?: Promise<void> }
const pollLimit = 30 * 60_000
const running = ({status}: {status?: string}) => status === 'running' || status === 'in_progress'
const unfinished = ({status}: {status?: string}) => activeTask(status) || status === 'in_progress'
const timestamp = (value?: number | null) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

export function createSessionAgents<S extends Session>({ sessions, signal, children, findChild, notify, notifyStatus, broadcastGlobalStatus, interval }: {
  sessions: ReadonlyMap<string, S>
  signal: AbortSignal
  children?(engine: string, remoteId: string, refresh?: boolean, childId?: string): Promise<Child[]>
  findChild?(record: SessionRecord): Promise<(Child & { nativeParent?: string }) | undefined>
  notify(session: S): void
  notifyStatus?(session: S, status: string): void
  broadcastGlobalStatus(): void
  interval(record: SessionRecord): number
}) {
  const states = new WeakMap<S, State>()
  function detach(session: S) {
    clearInterval(states.get(session)?.timer)
    clearTimeout(states.get(session)?.refreshTimer)
    states.delete(session)
  }
  signal.addEventListener('abort', () => { for (const session of sessions.values()) detach(session) }, { once: true })

  function stateFor(session: S) {
    const { id, engine, profileId, agyHistoryProfileId, remoteId, configId, parentId, requestId } = session.record
    if (signal.aborted || sessions.get(id) !== session) return
    const key = JSON.stringify([engine, profileId, agyHistoryProfileId, remoteId, configId, parentId, requestId])
    let state = states.get(session)
    if (state?.key !== key) {
      detach(session)
      state = { key, indexed: [], scan: 0 }
      states.set(session, state)
    }
    return state
  }
  function localIdFor(engine: string, remoteId?: string) {
    if (!remoteId) return
    for (const { record } of sessions.values()) {
      if (record.engine === engine && record.remoteId === remoteId) return record.id
    }
    return nativeId(engine, remoteId)
  }
  // Writer guards must still consider conflicting evidence, even when live events win in the UI.
  function hasRunningAgents(session: S) {
    return Boolean(stateFor(session)?.indexed.some(unfinished) || session.record.nativeAgents?.some(unfinished))
  }
  function showsRunningAgents(session: S) {
    return hasRunningAgents(session) && nativeRows(session).some(running)
  }
  function nativeRows(session: S) {
    const indexed = new Map(stateFor(session)?.indexed.map(agent => [agent.agentId || agent.remoteId, agent]))
    const native = (session.record.nativeAgents ?? []).map(agent => {
      const id = agent.id.replace(/^native:/, '')
      const history = indexed.get(id)
      if (!history) return agent
      indexed.delete(id)
      const liveStatus = agent.status && agent.status !== 'unknown'
      const status = liveStatus ? agent.status : history.status
      // A new live run without a start must not inherit the indexed run's clock.
      const startedAt = timestamp(agent.startedAt) ?? (liveStatus ? undefined : history.startedAt)
      return { ...history, ...agent, status, startedAt, sessionId: history.sessionId, kind: 'native' }
    })
    return [...native, ...indexed.values()]
  }
  function agentList(session: S) {
    const parallel = [...sessions.values()].filter(({ record }) => record.parentId === session.record.id && record.requestId)
      .map(({ record, turnStartedAt }) => ({ id: record.id, sessionId: record.id, kind: 'parallel', name: record.title,
        status: record.taskStatus, detail: record.taskDetail,
        startedAt: running({ status: record.taskStatus }) ? timestamp(turnStartedAt) : undefined }))
    return [...nativeRows(session), ...parallel]
  }
  function observedAgentStatus(session: S) {
    const { parentId, requestId } = session.record
    if (parentId && !requestId) return stateFor(session)?.observation?.status ?? 'unknown'
  }
  function publishStatus(session: S, observation: Observation, status = 'unknown') {
    if (status === observation.status) return
    observation.status = status
    notifyStatus?.(session, status)
  }
  function updateFromParent(session: S, parent: S, observation: Observation, rows: ReturnType<typeof nativeRows>) {
    const { engine, remoteId, id, parentId } = session.record
    if (engine !== parent.record.engine || parentId !== parent.record.id || observation.parent !== parent.record.remoteId) {
      return publishStatus(session, observation)
    }
    const row = rows.find(agent => 'remoteId' in agent
      ? agent.remoteId === remoteId && agent.sessionId === id : agent.id === 'native:' + observation.agentId)
    publishStatus(session, observation, row?.status)
  }
  function notifyAgents(parent: S) {
    notify(parent)
    let rows: ReturnType<typeof nativeRows> | undefined
    for (const child of sessions.values()) {
      if (child.record.parentId !== parent.record.id || child.record.requestId) continue
      const observation = stateFor(child)?.observation
      if (observation) updateFromParent(child, parent, observation, rows ??= nativeRows(parent))
    }
  }
  async function refreshObservation(session: S, state: State) {
    const { engine, remoteId, parentId, requestId } = session.record
    if (!parentId || requestId || !remoteId || !children) return
    if (!state.observation) {
      const entry = await findChild?.(session.record)
      if (stateFor(session) !== state || !entry?.nativeParent || entry.engine !== engine || entry.remoteId !== remoteId) return
      state.observation = { parent: entry.nativeParent, agentId: entry.agentId || remoteId, status: 'unknown' }
    }
    const observation = state.observation
    const parent = sessions.get(parentId)
    const owner = parent && stateFor(parent)
    if (parent ? parent.record.engine !== engine || parent.record.remoteId !== observation.parent
      : parentId !== nativeId(engine, observation.parent)) return publishStatus(session, observation)

    // A deep link must not open the parent or read all sibling transcripts.
    if (!owner?.pending) {
      const scan = owner?.scan
      const rows = await children(engine, observation.parent, false, remoteId)
      if (stateFor(session) !== state || sessions.get(parentId) !== parent) return
      const row = rows.find(row => row.engine === engine && row.remoteId === remoteId)
      if (!parent || !owner) return publishStatus(session, observation, row?.status)
      // A newer whole-parent scan wins even if its rows didn't change.
      if (stateFor(parent) === owner && owner.scan === scan) replaceWorker(parent, owner, remoteId, row)
    }
    if (owner?.pending) await owner.pending
    if (parent && stateFor(session) === state && stateFor(parent) === owner) {
      updateFromParent(session, parent, observation, nativeRows(parent))
    }
  }
  function replaceWorker(parent: S, owner: State, remoteId: string, row?: Child) {
    const index = owner.indexed.findIndex(item => item.remoteId === remoteId)
    const worker = row && indexedRow(row)
    if (JSON.stringify(worker) === JSON.stringify(owner.indexed[index])) return
    if (index < 0 && worker) owner.indexed.push(worker)
    else if (worker) owner.indexed[index] = worker
    else owner.indexed.splice(index, 1)
    notifyAgents(parent)
    broadcastGlobalStatus()
  }
  function indexedRow(child: Child): Indexed {
    return {
      id: 'native:' + (child.agentId || child.remoteId), agentId: child.agentId, remoteId: child.remoteId,
      sessionId: localIdFor(child.engine, child.remoteId) ?? nativeId(child.engine, child.remoteId),
      kind: 'native', name: child.title || child.remoteId, status: child.status || 'unknown',
      createdAt: timestamp(child.createdAt), startedAt: timestamp(child.startedAt),
    }
  }
  async function refreshForView(session: S) {
    const state = stateFor(session)
    if (!state) return
    if (session.record.parentId && !session.record.requestId) {
      state.observing ??= refreshObservation(session, state).catch(() => {
        // A failed optional status probe must not prevent opening the transcript or clear a writer guard.
        if (stateFor(session) !== state || !state.observation) return
        const parent = sessions.get(session.record.parentId ?? '')
        if (parent) updateFromParent(session, parent, state.observation, parent.record.nativeAgents ?? [])
        else publishStatus(session, state.observation)
      }).finally(() => { state.observing = undefined })
    }
    await Promise.all([refreshIndexedAgents(session), state.observing])
  }
  function scheduleAgentRefresh(session: S) {
    const state = stateFor(session)
    if (!state || state.refreshTimer || !children || !session.record.remoteId) return
    // A burst of spawn events can precede the index write. Don't join a stale view scan.
    state.refreshTimer = setTimeout(async () => {
      await state.pending?.catch(() => {})
      state.refreshTimer = undefined
      if (stateFor(session) !== state) return
      await refreshIndexedAgents(session, true).catch(() => {})
      if (stateFor(session) === state) ensureAgentPoll(session)
    }, 250).unref()
  }
  async function refreshIndexedAgents(session: S, refresh = false) {
    const { remoteId, engine } = session.record
    const state = stateFor(session)
    if (!remoteId || !children || !state) return
    if (state.pending) return state.pending
    state.scan++
    state.pending = children(engine, remoteId, refresh).then(rows => {
      if (stateFor(session) !== state) return
      const next = rows.map(indexedRow)
      if (JSON.stringify(next) === JSON.stringify(state.indexed)) return
      state.indexed = next
      notifyAgents(session)
      broadcastGlobalStatus()
    }).finally(() => { state.pending = undefined })
    return state.pending
  }
  function ensureAgentPoll(session: S) {
    const state = stateFor(session)
    if (!state || state.timer || !hasRunningAgents(session)) return
    const startedAt = Date.now()
    state.timer = setInterval(() => {
      if (stateFor(session) !== state) return clearInterval(state.timer)
      void refreshIndexedAgents(session).catch(() => {}).then(() => {
        if (stateFor(session) !== state || !state.timer) return
        if (!hasRunningAgents(session) || Date.now() - startedAt > pollLimit) {
          clearInterval(state.timer)
          state.timer = undefined
          broadcastGlobalStatus()
        }
      })
    }, interval(session.record)).unref()
  }
  return { localIdFor, agentList, notifyAgents, observedAgentStatus, refreshForView, showsRunningAgents,
    hasRunningAgents, refreshIndexedAgents, scheduleAgentRefresh, ensureAgentPoll, detach }
}
