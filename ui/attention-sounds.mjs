// A sound provider claims a notification synchronously with preventDefault().
// The signal expires when the request resolves or the producing session changes state.
export function createAttentionSounds(events) {
  const pending = new Map()
  let previous = new Map()
  return tasks => {
    const current = new Map()
    const live = new Set()
    let fallback = null
    const notify = (item, kind, requestId) => {
      const key = JSON.stringify([item.id, kind, requestId])
      live.add(key)
      if (pending.has(key)) return
      const controller = new AbortController()
      pending.set(key, controller)
      const detail = { source: 'direct-chat', sessionId: item.id, kind, requestId, signal: controller.signal }
      if (events.dispatchEvent(new CustomEvent('direct-chat:attention-sound', { detail, cancelable: true }))) {
        if (kind === 'approval') fallback = 'attention'
        else fallback ??= 'done'
      }
    }
    for (const item of tasks) {
      if (item.kind !== 'direct') continue
      const last = previous.get(item.id)
      current.set(item.id, item.state)
      if (item.state === 'attention') {
        for (const permission of item.permissions) {
          if (permission.options?.length) notify(item, 'approval', permission.id)
        }
        if (item.elicitations.length && !item.permissions.length && last !== 'attention') fallback = 'attention'
      }
      if (item.state === 'done') {
        if (last === 'running' || last === 'attention') notify(item, 'complete', item.updatedAt)
        else if (last === 'done') live.add(JSON.stringify([item.id, 'complete', item.updatedAt]))
      }
    }
    for (const [key, controller] of pending) {
      if (live.has(key)) continue
      controller.abort()
      pending.delete(key)
    }
    previous = current
    return fallback
  }
}
