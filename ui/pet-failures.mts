type NativeFailure = { message: string; revision: number }
type SnapshotStore<Snapshot> = {
  getSnapshot(): Snapshot
  subscribe(listener: () => void): () => void
}
type NativeRow = { id: string; retainedBy?: { mainView?: number } | null }

export function createNativeFailures() {
  let snapshot = new Map<string, NativeFailure>()
  let revision = 0
  const listeners = new Set<() => void>()
  function publish(next: Map<string, NativeFailure>) {
    snapshot = next
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    fail(id: string, message: string) {
      publish(new Map(snapshot).set(id, { message, revision: ++revision }))
    },
    clear(id: string) {
      if (!snapshot.has(id)) return
      const next = new Map(snapshot)
      next.delete(id)
      publish(next)
    },
  }
}

export function petMood(counts: Partial<Record<'attention' | 'error' | 'running' | 'done', number>>) {
  if (counts.attention) return 'attention'
  if (counts.error) return 'fallen'
  if (counts.running) return 'running'
  if (counts.done) return 'done'
  return 'idle'
}

export function petTerminalKey(item: { key: string; state: string; revision?: number; updatedAt?: number }) {
  if (item.state === 'done') return item.key
  if (item.state === 'error') return JSON.stringify([item.key, 'error', item.revision ?? item.updatedAt])
  return null
}

export function clearFailuresOnNativeNavigation(
  sessions: SnapshotStore<{ byId: Readonly<Record<string, NativeRow | null | undefined>> }>,
  panelInfo: SnapshotStore<{ activePanelId?: string | null } | null | undefined>,
  failures: Pick<ReturnType<typeof createNativeFailures>, 'clear'>,
) {
  let previousId: string | undefined
  const sync = () => {
    const currentId = panelInfo.getSnapshot()?.activePanelId === null
      ? Object.values(sessions.getSnapshot().byId).find(row => (row?.retainedBy?.mainView ?? 0) > 0)?.id
      : undefined
    if (currentId !== undefined && currentId !== previousId) failures.clear(currentId)
    previousId = currentId
  }
  const offSessions = sessions.subscribe(sync)
  const offPanel = panelInfo.subscribe(sync)
  sync()
  return () => { offSessions(); offPanel() }
}
