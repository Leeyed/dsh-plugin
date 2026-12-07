import { listSessions } from './chat-state.mjs'

export function sidebarTime(raw) {
  const value = typeof raw === 'number' ? raw : Date.parse(raw)
  return Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : 0
}

function time(row) {
  return sidebarTime(row.updatedAt) || sidebarTime(row.createdAt)
}

export function normalizeCwdKey(raw) {
  if (typeof raw !== 'string') return ''
  let value = raw.trim()
  if (!value) return ''
  if (value.startsWith('\\\\?\\UNC\\') || value.startsWith('//?/UNC/')) {
    value = '\\\\' + value.slice(8)
  } else if (value.startsWith('\\\\?\\') || value.startsWith('//?/')) {
    value = value.slice(4)
  }
  const isWindowsDrive = /^[A-Za-z]:(?:[\\/]|$)/.test(value)
  const isWindowsUnc = /^\\\\[^\\]/.test(value)
  if (isWindowsDrive || isWindowsUnc) {
    value = value.replace(/\//g, '\\')
    value = isWindowsUnc ? '\\\\' + value.slice(2).replace(/\\+/g, '\\') : value.replace(/\\+/g, '\\')
    if (value.length > 3 && value.endsWith('\\')) value = value.replace(/\\+$/, '')
    if (/^[A-Za-z]:$/.test(value)) value += '\\'
    return value.toLowerCase()
  }
  value = value.replace(/\/+/g, '/')
  if (value.length > 1 && value.endsWith('/')) value = value.replace(/\/+$/, '')
  return value
}

export function sameCwd(a, b) {
  return normalizeCwdKey(a) === normalizeCwdKey(b)
}

export function sidebarRowsForCwd(byCwd, cwd) {
  return byCwd.get(normalizeCwdKey(cwd)) ?? []
}

function displayCwd(rows, fallback = '') {
  const candidates = rows.map(row => typeof row.cwd === 'string' ? row.cwd.trim() : '').filter(Boolean)
  let raw = candidates.find(value => /^[A-Z]:\\/.test(value)) ?? candidates[0] ?? fallback
  if (!raw) return ''
  if (raw.startsWith('\\\\?\\UNC\\') || raw.startsWith('//?/UNC/')) raw = '\\\\' + raw.slice(8)
  else if (raw.startsWith('\\\\?\\') || raw.startsWith('//?/')) raw = raw.slice(4)
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(raw)) {
    raw = raw[0].toUpperCase() + raw.slice(1).replace(/\//g, '\\').replace(/\\+/g, '\\')
    if (raw.length > 3 && raw.endsWith('\\')) raw = raw.replace(/\\+$/, '')
    if (/^[A-Z]:$/.test(raw)) raw += '\\'
    return raw
  }
  return raw
}

export function groupSidebarSessions(rows) {
  const byCwd = new Map()
  const rootRows = rows.filter(row => !row.isChild && !row.parentId)
  for (const row of rootRows.sort((a, b) => time(b) - time(a))) {
    const cwd = normalizeCwdKey(row.cwd)
    const group = byCwd.get(cwd)
    if (group) group.push(row)
    else byCwd.set(cwd, [row])
  }
  return byCwd
}

const virtualPrefix = 'direct-chat:cwd:'

export function virtualGroupKey(cwd) {
  return virtualPrefix + cwd
}

export function isVirtualGroup(key) {
  return key.startsWith(virtualPrefix)
}

export function sidebarRowVisible(row, filter) {
  if (filter === 'show') return true
  return Boolean(row.archived) === (filter === 'only')
}

export function sidebarAgentRows(byCwd, agent) {
  if (agent === 'all') return byCwd
  const matches = new Map()
  if (agent === 'native') return matches
  for (const [cwd, rows] of byCwd) {
    const selected = rows.filter(row => agent === 'engine:' + row.engine)
    if (selected.length) matches.set(cwd, selected)
  }
  return matches
}

export function mergeSidebarRows(nativeRows, externalRows) {
  if (!externalRows.length) return nativeRows
  const blanks = []
  const pinned = []
  const external = []
  for (const row of externalRows) {
    const node = { id: row.blank ? `direct-chat:draft:${row.id}` : `direct-chat:session:${row.id}`, directChat: row, updatedAt: time(row),
      blank: Boolean(row.blank), archived: Boolean(row.archived), pinned: Boolean(row.pinned && !row.archived && !row.blank) }
    if (node.blank) blanks.push(node)
    else if (node.pinned) pinned.push(node)
    else external.push(node)
  }
  pinned.sort((a, b) => sidebarTime(b.directChat.pinnedAt) - sidebarTime(a.directChat.pinnedAt) || b.updatedAt - a.updatedAt)
  external.sort((a, b) => b.updatedAt - a.updatedAt)

  // The native account already orders its blank row and pins. External pins
  // follow those entries, and the remaining rows share the recency list.
  const regular = nativeRows.findIndex(row => !row.blank && !row.pinned)
  const offset = regular < 0 ? nativeRows.length : regular
  const combined = blanks.concat(nativeRows.slice(0, offset), pinned)
  let nextExternal = 0
  for (const row of nativeRows.slice(offset)) {
    while (nextExternal < external.length && external[nextExternal].updatedAt > time(row)) {
      combined.push(external[nextExternal++])
    }
    combined.push(row)
  }
  return combined.concat(external.slice(nextExternal))
}

export function hideNativeDraft(rows, directPanelActive) {
  return directPanelActive ? rows.filter(row => !row.blank) : rows
}

const priority = { done: 1, running: 2, error: 3, attention: 4 }
function higherState(current, candidate) {
  return (priority[candidate] ?? 0) > (priority[current] ?? 0) ? candidate : current
}

function nativeState(row, failures) {
  if (row.archived || row.blank) return undefined
  if (row.pendingInteraction) return 'attention'
  if (failures.has(row.id)) return 'error'
  if (row.running || row.runningSubagentCount > 0) return 'running'
  if (row.completed) return 'done'
}

export function paintNativeRows(rows, failures, failureLabel) {
  return rows.map(row => {
    if (row.directChat) return row
    const liveState = nativeState(row, failures)
    if (!liveState) return row
    return liveState === 'error' ? { ...row, liveState, failureLabel } : { ...row, liveState }
  })
}

export function directWorkspaceStates(items, byCwd, agent, filter, activeId) {
  const states = new Map()
  if (agent === 'native' || filter === 'only') return states
  const archived = new Set()
  for (const rows of byCwd.values()) {
    for (const row of rows) if (row.archived) archived.add(row.id)
  }
  for (const item of items) {
    if (archived.has(item.id) || (agent !== 'all' && agent !== 'engine:' + item.engine)) continue
    if (item.id === activeId && (item.state === 'done' || item.state === 'error')) continue
    const cwd = normalizeCwdKey(item.cwd)
    states.set(cwd, higherState(states.get(cwd), item.state))
  }
  return states
}

export function paintSidebarGroup(group, failures, directStates, failureLabel) {
  if (group.expanded) return { ...group, sessions: paintNativeRows(group.sessions, failures, failureLabel) }
  const cwd = group.directCwd ?? group.cwd
  let liveState = cwd === undefined ? undefined : directStates.get(normalizeCwdKey(cwd))
  for (const row of group.foldedMembers ?? []) liveState = higherState(liveState, nativeState(row, failures))
  return liveState ? { ...group, liveState } : group
}

export function projectSidebarGroups(nativeGroups, workspaces, expandedGroups, extraExpansion, byCwd, filter, defaultName, directPanelActive = false, orderBy = 'manual', directDraft = null) {
  if (directPanelActive) {
    nativeGroups = nativeGroups.map(group => {
      const sessions = hideNativeDraft(group.sessions, true)
      const hidden = group.sessions.length - sessions.length
      return hidden ? { ...group, sessions, containsCurrent: false,
        sessionCount: typeof group.sessionCount === 'number' ? group.sessionCount - hidden : undefined } : group
    })
  }
  const activeDraft = directPanelActive && directDraft?.engine && directDraft?.cwd && filter !== 'only'
    ? { id: directDraft.key || 'draft', engine: directDraft.engine, cwd: directDraft.cwd, title: directDraft.title || '', blank: true, updatedAt: 0 }
    : null
  const draftCwdKey = activeDraft ? normalizeCwdKey(activeDraft.cwd) : ''
  if (!byCwd.size && !activeDraft && orderBy !== 'updated') return nativeGroups
  const nativeById = new Map(nativeGroups.map(group => [group.workspaceId, group]))
  const expanded = new Set(expandedGroups)
  const registered = new Set(workspaces.map(workspace => normalizeCwdKey(workspace.path)))
  const groups = []
  for (const workspace of workspaces) {
    const wsCwdKey = normalizeCwdKey(workspace.path)
    const rows = sidebarRowsForCwd(byCwd, workspace.path).filter(row => sidebarRowVisible(row, filter))
    const hasDraft = Boolean(activeDraft && draftCwdKey === wsCwdKey)
    const effectiveRows = hasDraft ? [activeDraft, ...rows] : rows
    const native = nativeById.get(workspace.workspaceId)
    if (!native && !effectiveRows.length) continue
    const group = native ?? {
      key: workspace.workspaceId,
      workspaceId: workspace.workspaceId,
      cwd: workspace.path,
      label: workspace.title,
      createdAt: sidebarTime(workspace.createdAt) || undefined,
      expanded: expanded.has(workspace.workspaceId),
      sessions: [],
    }
    const nativeLatest = group.latestSessionUpdate || (group.sessions ?? []).reduce((latest, row) => row.blank ? latest : Math.max(latest, time(row)), 0)
    if (!effectiveRows.length) groups.push(nativeLatest && !group.latestSessionUpdate ? { ...group, latestSessionUpdate: nativeLatest } : group)
    else groups.push({
      ...group,
      ...(hasDraft ? { containsCurrent: true } : {}),
      latestSessionUpdate: rows.reduce((latest, row) => Math.max(latest, time(row)), nativeLatest),
      sessions: group.expanded ? mergeSidebarRows(group.sessions, effectiveRows) : group.sessions,
    })
  }
  groups.push(...nativeGroups.filter(group => group.workspaceId === undefined).map(group => {
    if (group.latestSessionUpdate) return group
    const latest = (group.sessions ?? []).reduce((max, row) => row.blank ? max : Math.max(max, time(row)), 0)
    return latest ? { ...group, latestSessionUpdate: latest } : group
  }))
  const virtualCwds = new Map(byCwd)
  if (activeDraft && draftCwdKey && !registered.has(draftCwdKey) && !virtualCwds.has(draftCwdKey)) {
    virtualCwds.set(draftCwdKey, [])
  }
  for (const [cwdKey, items] of virtualCwds) {
    if (registered.has(cwdKey)) continue
    const rows = items.filter(row => sidebarRowVisible(row, filter))
    const hasDraft = Boolean(activeDraft && draftCwdKey === cwdKey)
    const effectiveRows = hasDraft ? [activeDraft, ...rows] : rows
    if (!effectiveRows.length) continue
    const cwd = displayCwd(effectiveRows, cwdKey)
    const key = virtualGroupKey(cwdKey)
    const isExpanded = extraExpansion.has(key) || hasDraft
    const created = rows.map(row => sidebarTime(row.createdAt)).filter(Boolean)
    groups.push({
      key, directCwd: cwd, cwd: cwd || undefined,
      label: cwd.split(/[/\\]/).filter(Boolean).at(-1) || cwd || defaultName,
      createdAt: created.length ? Math.min(...created) : undefined,
      latestSessionUpdate: rows.reduce((latest, row) => Math.max(latest, time(row)), 0),
      ...(hasDraft ? { containsCurrent: true } : {}),
      expanded: isExpanded, sessions: isExpanded ? mergeSidebarRows([], effectiveRows) : [],
    })
  }
  if (orderBy === 'updated') groups.sort((a, b) => (b.latestSessionUpdate || 0) - (a.latestSessionUpdate || 0))
  return groups
}

export function createSidebarHistory(load = listSessions, focus = globalThis.window) {
  const listeners = new Set()
  let snapshot = { byCwd: new Map(), pending: false, error: false }
  let activeRequest

  function publish(next) {
    snapshot = next
    for (const listener of listeners) listener()
  }

  async function refresh() {
    if (!listeners.size) return
    activeRequest?.abort()
    const request = new AbortController()
    activeRequest = request
    publish({ ...snapshot, pending: true, error: false })
    try {
      const rows = await load(request.signal)
      if (!request.signal.aborted) publish({ byCwd: groupSidebarSessions(rows), pending: false, error: false })
    } catch {
      if (!request.signal.aborted) publish({ ...snapshot, pending: false, error: true })
    } finally {
      if (activeRequest === request) activeRequest = undefined
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) {
        focus?.addEventListener('focus', refresh)
        void refresh()
      }
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          focus?.removeEventListener('focus', refresh)
          activeRequest?.abort()
        }
      }
    },
    remove(ids) {
      activeRequest?.abort()
      const byCwd = new Map()
      for (const [cwd, rows] of snapshot.byCwd) {
        const remaining = rows.filter(row => !ids.has(row.id))
        if (remaining.length) byCwd.set(cwd, remaining)
      }
      publish({ ...snapshot, byCwd, pending: false })
    },
    refresh,
  }
}
