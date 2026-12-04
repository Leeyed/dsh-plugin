const prefix = 'dsh-direct-chat.sidebar.v1'

export function readSidebarValue(scope, type, storage = () => globalThis.localStorage) {
  if (!scope) return undefined
  try {
    const value = storage()?.getItem(`${prefix}.${type}.${scope}`)
    if (value != null) return JSON.parse(value)
  } catch {}
}

export function writeSidebarValue(scope, type, value, storage = () => globalThis.localStorage) {
  if (!scope) return
  try { storage()?.setItem(`${prefix}.${type}.${scope}`, JSON.stringify(value)) } catch {}
}

export function workspaceTerminalIds(tabs) {
  return Object.values(tabs ?? {}).flatMap(tab => tab.kind === 'terminal' ? [tab.contentId] : [])
}

export function terminalsToRestore(terminals, tabs, alreadySeen = []) {
  const known = new Set([...workspaceTerminalIds(tabs), ...alreadySeen])
  return terminals.filter(terminal => {
    if (typeof terminal?.id !== 'string' || !terminal.id || known.has(terminal.id)) return false
    known.add(terminal.id)
    return true
  })
}

export function createWorkspaceTabDetails(scope) {
  const saved = readSidebarValue(scope, 'details')
  let details = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}
  const listeners = new Set()
  const publish = next => {
    details = next
    writeSidebarValue(scope, 'details', details)
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => details,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    prune(tabs) {
      const retained = Object.entries(details).filter(([id]) => tabs[id])
      if (retained.length !== Object.keys(details).length) publish(Object.fromEntries(retained))
    },
    update(tabId, patch) {
      const previous = details[tabId] ?? {}
      if (Object.entries(patch).every(([name, value]) => previous[name] === value)) return
      publish({ ...details, [tabId]: { ...previous, ...patch } })
    },
  }
}
