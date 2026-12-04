import { readSidebarValue, writeSidebarValue } from './workspace-sidebar-storage.mjs'

export function createWorkspaceDiffController(storage) {
  const visibility = new Map()
  const listeners = new Set()
  const workspaces = new Map()
  const views = new Map()
  let snapshot = { open: false, view: 'changes', target: null, file: null, layoutSeat: false }
  const publish = next => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const readVisibility = target => {
    if (!target?.id) return undefined
    const key = workspaceSessionKey(target)
    return visibility.get(key) ?? readSidebarValue(key, 'open', storage)
  }
  const setVisibility = next => {
    if (next.target?.id) {
      const key = workspaceSessionKey(next.target)
      views.set(key, next.view)
      visibility.set(key, next.open)
      writeSidebarValue(key, 'open', next.open, storage)
    }
    publish(next)
  }
  const toggle = view => setVisibility({ ...snapshot, view, open: !snapshot.open || snapshot.view !== view })
  return {
    getSnapshot: () => snapshot,
    knownCwd: id => workspaces.get(id),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    toggle() { toggle('changes') },
    openGuide() { setVisibility({ ...snapshot, view: 'guide', open: true, file: null }) },
    toggleFiles() {
      const open = !snapshot.open || snapshot.view !== 'files' || Boolean(snapshot.file)
      setVisibility({ ...snapshot, view: 'files', open, file: null })
    },
    browseFiles() { setVisibility({ ...snapshot, view: 'files', open: true, file: null }) },
    openFile(id, requested) {
      const target = snapshot.target
      if (!id || target?.id !== id || typeof requested?.path !== 'string' || !requested.path) return
      setVisibility({ ...snapshot, view: 'files', open: true, file: { id, cwd: target.cwd, requested } })
    },
    openPlan(id, plan) {
      const target = snapshot.target
      if (!id || target?.id !== id || typeof plan?.markdown !== 'string' || !plan.markdown.trim()) return
      setVisibility({
        ...snapshot,
        view: 'plan',
        open: true,
        file: {
          id,
          cwd: target.cwd,
          requested: {
            planKey: String(plan.key || 'plan'),
            title: typeof plan.title === 'string' ? plan.title : '',
            markdown: plan.markdown,
          },
        },
      })
    },
    close() { if (snapshot.open) setVisibility({ ...snapshot, open: false }) },
    revealRestoredTerminals(key) {
      const target = snapshot.target
      if (snapshot.open || !target?.id || workspaceSessionKey(target) !== key || readVisibility(target) === false) return
      setVisibility({ ...snapshot, open: true, view: 'guide', file: null })
    },
    addReviewToInput(target, format) {
      return target === snapshot.target && target?.addReviewToInput?.(format) === true
    },
    useLayoutSeat(layoutSeat) { publish({ ...snapshot, layoutSeat }) },
    bindTarget(target) {
      const file = snapshot.file
      const savedVisibility = readVisibility(target)
      const scope = target?.id ? workspaceSessionKey(target) : undefined
      if (scope) workspaces.set(target.id, target.cwd)
      publish({
        ...snapshot,
        open: savedVisibility === true,
        view: views.get(scope) ?? 'changes',
        target,
        file: file?.id === target?.id && file?.cwd === target?.cwd ? file : null,
      })
      return () => {
        if (snapshot.target === target) publish({ ...snapshot, open: false, target: null })
      }
    },
  }
}

export function appendReviewQuote(draft, format) {
  const indices = Array.from(draft.matchAll(/(?:^|\n)(?:> )?## User Comment (\d+)/g), match => Number(match[1]))
  const last = indices.reduce((latest, index) => Number.isSafeInteger(index) ? Math.max(latest, index) : latest, 0)
  const separator = !draft || draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n'
  return draft + separator + format(last + 1)
}

export function workspaceSessionKey(target) {
  return 'direct-chat:' + JSON.stringify([target?.id, target?.cwd])
}

export function workspaceTabMenuGroup(surface, paneId, tabId) {
  const tabs = surface?.layout.nodes[paneId]?.tabs
  const index = tabs?.indexOf(tabId) ?? -1
  if (index < 0) return null
  return { others: tabs.filter(id => id !== tabId), right: tabs.slice(index + 1) }
}

export function workspaceFileLocation(cwd, path) {
  if (!cwd || !path) return null
  const root = cwd.replaceAll('\\', '/').replace(/\/+$/, '')
  let relative = path.replaceAll('\\', '/')
  if (/^(?:\/|[a-z]:\/)/i.test(relative)) {
    const prefix = root + '/'
    const windows = /^[a-z]:|^\/\//i.test(root)
    if (!(windows ? relative.toLowerCase().startsWith(prefix.toLowerCase()) : relative.startsWith(prefix))) return null
    relative = relative.slice(prefix.length)
  }
  const parts = []
  for (const part of relative.split('/')) {
    if (part === '..') {
      if (!parts.length) return null
      parts.pop()
    } else if (part && part !== '.') parts.push(part)
  }
  if (!parts.length) return null
  return { path: parts.join('/'), folders: parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/')) }
}
