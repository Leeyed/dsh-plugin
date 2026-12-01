export function createNativeFailures() {
  let snapshot = new Map()
  let revision = 0
  const listeners = new Set()
  function publish(next) {
    snapshot = next
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    fail(id, message) {
      publish(new Map(snapshot).set(id, { message, revision: ++revision }))
    },
    clear(id) {
      if (!snapshot.has(id)) return
      const next = new Map(snapshot)
      next.delete(id)
      publish(next)
    },
  }
}

export function petMood(counts) {
  if (counts.attention) return 'attention'
  if (counts.error) return 'fallen'
  if (counts.running) return 'running'
  if (counts.done) return 'done'
  return 'idle'
}

export function petTerminalKey(item) {
  if (item.state === 'done') return item.key
  if (item.state === 'error') return JSON.stringify([item.key, 'error', item.revision ?? item.updatedAt])
  return null
}

export function clearFailuresOnNativeNavigation(sessions, panelInfo, failures) {
  let previousId
  const sync = () => {
    const currentId = panelInfo.getSnapshot()?.activePanelId === null
      ? Object.values(sessions.getSnapshot().byId).find(row => row?.retainedBy?.mainView > 0)?.id
      : undefined
    if (currentId !== undefined && currentId !== previousId) failures.clear(currentId)
    previousId = currentId
  }
  const offSessions = sessions.subscribe(sync)
  const offPanel = panelInfo.subscribe(sync)
  sync()
  return () => { offSessions(); offPanel() }
}
