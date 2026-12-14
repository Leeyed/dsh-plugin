import { reject } from './http.mjs'
import { HistoryBusy } from './history-write.mjs'
import { interruptBackgroundTools, type LiveSession } from './live-session.mjs'
import { nativeId } from './native-history.mjs'
import { changeKey } from './session-identity.mjs'
import type { SessionRecord } from './session-storage.mjs'

type Owner = Pick<SessionRecord, 'engine' | 'profileId' | 'agyHistoryProfileId'>

export function createAdapterShutdown() {
  // Detaching an adapter stops event delivery, but does not prove its writer exited.
  // close() is not guaranteed retryable. Keep only the affected IDs until unload.
  const unconfirmed = new Map<Owner, 'closing' | 'failed'>()
  const failedKeys = new Set<string>()
  const blocked = () => reject(409, 'Session shutdown is unconfirmed. Check that the CLI has stopped and restart Direct Chat before retrying.')

  async function close(adapter: { id: string; close(): void | Promise<void> },
    record: Owner & Pick<SessionRecord, 'id' | 'remoteId'>, profileId = record.profileId) {
    const owner = { engine: record.engine, profileId, agyHistoryProfileId: record.agyHistoryProfileId }
    unconfirmed.set(owner, 'closing')
    const key = changeKey(record)
    const candidateKey = nativeId(owner.engine, adapter.id)
    try { await adapter.close() }
    catch {
      unconfirmed.set(owner, 'failed')
      // An uncommitted resume may already have opened a different native ID.
      failedKeys.add(key)
      failedKeys.add(candidateKey)
      throw blocked()
    }
    unconfirmed.delete(owner)
  }

  function requireClosed(engine: string, profileId?: string) {
    let closing = false
    for (const [owner, state] of unconfirmed) {
      if (owner.engine !== engine) continue
      if (profileId && owner.profileId && owner.profileId !== profileId && owner.agyHistoryProfileId !== profileId) continue
      if (state === 'failed') throw blocked()
      closing = true
    }
    if (closing) throw new HistoryBusy('Session shutdown is in progress. Retry after it finishes.')
  }

  function requireSafe(key: string) {
    if (failedKeys.has(key)) throw blocked()
  }

  function release(session: LiveSession) {
    const adapter = session.adapter
    if (!adapter) return session.closing
    interruptBackgroundTools(session)
    session.unconfirmedOptions = undefined
    session.adapter = null
    session.view = undefined
    const closed = close(adapter, session.record).finally(() => { session.closing = null })
    // Handle unattended releases without hiding failure from a concurrent waiter.
    session.closing = closed
    void closed.catch(() => {})
    return closed
  }

  return { close, release, requireClosed, requireSafe, failedKeys: failedKeys as ReadonlySet<string> }
}
