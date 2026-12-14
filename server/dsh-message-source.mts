type Locator = { seq: number; messageId: string }
type Block = { type: string; text?: string }
type Message = { id: string; source?: {kind: string}; content: readonly Block[] }
type EventData = Partial<Message> & { message?: Message; interrupted?: boolean; title?: string; turn?: number; reason?: {kind: string} }
type Session = {
  header: { id: string; cwd?: string; origin?: string }; seq: number
  surface: { nodes: readonly number[] }; eventAt(seq: number): {type: string; data: EventData} | undefined
}
type Source = {id: string; engine: 'native'; cwd: string; title: string}
type Context = {
  sessions?: {get(id: string): Session | undefined}
  sessionQuery?: {inspectSession<T>(id: string, read: (s: Session) => T, signal: AbortSignal): Promise<T>}
  workspaceRegistry?: {archivedSessionIds: readonly string[]}
}
const changed = () => Object.assign(new Error('The DSH source message is unavailable, busy or has changed.'), {status: 409})

export const validHostSessionId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\p{Cc}/\\]/u.test(id) && id !== '.' && id !== '..'
export function validDshMessage(value: unknown): value is Locator {
  if (!value || typeof value !== 'object' || !('seq' in value) || !('messageId' in value)) return false
  return typeof value.seq === 'number' && Number.isSafeInteger(value.seq) && value.seq >= 0 &&
    typeof value.messageId === 'string' && value.messageId.length > 0 && value.messageId.length <= 256
}

export async function resolveDshMessage(ctx: Context, id: string, locator: Locator, role: string, text: string, signal: AbortSignal) {
  const query = ctx.sessionQuery
  if (!query?.inspectSession || !ctx.sessions?.get || !ctx.workspaceRegistry) throw Object.assign(new Error('DSH message lookup is unavailable.'), {status: 503})
  const inspect = (s: Session) => {
    const event = s.eventAt(locator.seq)
    if (s.header.id !== id || s.header.origin === 'subagent' || !s.header.cwd || !s.surface.nodes.includes(locator.seq) ||
        event?.type !== `${role}/message` || event.data.interrupted) throw changed()
    const msg = role === 'user' ? event.data : event.data.message
    if (!msg || msg.id !== locator.messageId || msg.source?.kind !== (role === 'user' ? 'user' : 'model') || !Array.isArray(msg.content)) throw changed()
    if (msg.content.some(b => b.type !== 'text' && !(role === 'assistant' && b.type === 'reasoning'))) throw changed()
    if (msg.content.filter(b => b.type === 'text').map(b => b.text).join('') !== text) throw changed()
    if (role === 'assistant') {
      let closed = false
      for (let i = locator.seq + 1; i < s.seq; i++) {
        const next = s.eventAt(i)
        if (next?.type === 'assistant/message' || next?.type === 'turn/start') throw changed()
        if (next?.type !== 'turn/end') continue
        const reason = next.data.reason?.kind
        closed = !!reason && reason !== 'interrupted' && reason !== 'aborted' && next.data.turn === event.data.turn
        break
      }
      if (!closed) throw changed()
    }
    let title = '', settled = false
    for (let i = s.seq - 1; i >= 0 && (!title || !settled); i--) {
      const row = s.eventAt(i)
      if (!title && row?.type === 'session/title') title = row.data.title || ''
      if (!settled && row?.type === 'turn/start') throw changed()
      if (row?.type === 'turn/end') settled = true
    }
    if (!settled) throw changed()
    const source: Source = {id, engine: 'native', cwd: s.header.cwd, title: title || 'DSH'}
    return {source, seq: s.seq, live: !!ctx.sessions?.get(id)}
  }
  const snapshot = await query.inspectSession(id, inspect, signal).catch((err: unknown) => {
    if (signal.aborted) throw err
    if (err && typeof err === 'object' && 'code' in err && err.code === 'SESSION_QUERY_SESSION_NOT_FOUND') throw Object.assign(new Error('Unknown DSH source session'), {status: 404})
    throw err
  })
  const check = () => {
    signal.throwIfAborted()
    const live = ctx.sessions?.get(id)
    if (ctx.workspaceRegistry?.archivedSessionIds.includes(id) || !!live !== snapshot.live || (live && live.seq !== snapshot.seq)) throw changed()
  }
  check()
  return {source: snapshot.source, check}
}
