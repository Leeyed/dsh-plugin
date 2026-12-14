import { cancelIdleRelease } from './live-session.mjs'

type Adapter = { close(): void | Promise<void> }
type Event = [type: string, data: unknown]
type Emit<E extends Event> = (...event: E) => void
export type BindingChange = ({ profileId: string; configId?: never } | { configId: string; profileId?: never }) & {
  interrupted?: boolean
}

interface LiveSession<R, A, L> {
  record: R
  bindingChange: BindingChange | null
  idleTimer?: NodeJS.Timeout
  closing?: Promise<unknown> | null
  adapter: A | null
  unconfirmedOptions?: A
  adapterLaunch?: L
  openError?: string
  openErrorCode?: string
  importViewOnly: boolean
  view?: unknown
  updates: unknown[]
  codexLoginWarning: boolean
}

interface SwitchTarget<R, A, L, E extends Event> {
  checkAccess?(): Promise<void>
  start(emit: Emit<E>): Promise<A>
  // Re-read live inputs after startup, before any writes. No async gap before save.
  binding(adapter: A): { record: R; launch: L }
}

function initialOptions(data: unknown): boolean {
  if (!data || typeof data !== 'object' || !('update' in data)) return false
  const update = data.update
  return !!update && typeof update === 'object' && 'sessionUpdate' in update && update.sessionUpdate === 'config_option_update'
}

export async function switchSessionBinding<R extends object, A extends Adapter, L, E extends Event = Event>(
  s: LiveSession<R, A, L>, change: BindingChange, io: {
    currentProfileId: string
    key: string
    locks: Set<string>
    prepare(): SwitchTarget<R, A, L, E>
    close(adapter: A, profileId: string): Promise<void>
    save(record: R, force: boolean): void
    emit: Emit<E>
    notify(): void
  },
): Promise<void> {
  if (s.bindingChange || io.locks.has(io.key)) throw Object.assign(new Error('Session change in progress'), {status:409})
  const target = io.prepare()
  s.bindingChange = change
  io.locks.add(io.key)
  cancelIdleRelease(s)
  let candidate: A | undefined
  let pending: E[] | undefined = []
  let adopted = false
  try {
    io.notify()
    if (target.checkAccess) await target.checkAccess()
    if (s.closing) await s.closing
    // A native turn can start and finish while a preflight read is outstanding.
    if (change.interrupted) throw Object.assign(new Error('Session resumed during the change. Retry when idle.'), {status:409})
    if (s.adapter) {
      const previous = s.adapter
      s.adapter = null
      s.unconfirmedOptions = undefined
      await io.close(previous, io.currentProfileId)
    }
    candidate = await target.start((...event) => {
      if (pending) pending.push(event)
      else if (adopted && s.adapter === candidate) io.emit(...event)
    })
    const next = target.binding(candidate)
    io.save(next.record, s.importViewOnly)
    // The host holds references to this record. Preserve its identity on commit.
    for (const key of Object.keys(s.record)) if (!Object.hasOwn(next.record, key)) Reflect.deleteProperty(s.record, key)
    Object.assign(s.record, next.record)
    s.importViewOnly = false
    s.adapter = candidate
    s.adapterLaunch = next.launch
    s.openError = undefined
    s.openErrorCode = undefined
    s.view = undefined
    s.updates = []
    s.codexLoginWarning = false
    adopted = true
    const buffered = pending
    pending = undefined
    for (const event of buffered) if (!initialOptions(event[1])) io.emit(...event)
  } finally {
    pending = undefined
    try {
      if (candidate && !adopted) await io.close(candidate, change.profileId ?? io.currentProfileId)
    } catch { /* Preserve the original startup or persistence error. */ }
    s.bindingChange = null
    io.locks.delete(io.key)
    io.notify()
  }
}
