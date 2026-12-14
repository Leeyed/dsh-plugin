import { changeSessionGroup, listSessionGroups, listSessions, type GroupChange, type SessionGroup, type SessionSummary } from './chat-api.mts'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'

export { normalizeCwdKey } from '../shared/workspace-path.mjs'

type Timestamp = string | number | null | undefined
type TimedRow = { updatedAt?: Timestamp; createdAt?: Timestamp }
type PlacedRow = TimedRow & { cwd?: string | null; isChild?: boolean; parentId?: string | null }
type RowBase = TimedRow & { id: string; title?: string; cwd?: string | null; blank?: boolean; archived?: boolean; pinned?: boolean; origin?: string }
type Membership = { id: string; name?: string }
type DirectRow = RowBase & PlacedRow & { engine?: string; pinnedAt?: Timestamp; sessionGroup?: Membership | null }
export type HostRow = RowBase & {
  pendingInteraction?: unknown
  running?: boolean
  runningSubagentCount?: number
  completed?: boolean
  sidebarNativeAccountKey?: string
}
export type DirectNode<Row extends DirectRow = DirectRow> = {
  id: string; directChat: Row; updatedAt: number; blank: boolean; archived: boolean; pinned: boolean
}
type SidebarRow = (HostRow & { directChat?: undefined }) | DirectNode
type LiveState = 'done' | 'running' | 'error' | 'attention'
type Painted = { liveState?: LiveState; failureLabel?: string }
export type Workspace = { workspaceId: string; path: string; title?: string; createdAt?: Timestamp }
export type ArchiveFilter = 'default' | 'show' | 'only' | 'hide'
export type OrderBy = 'manual' | 'updated'
type GroupRows<Row> = { expanded: boolean; sessions: readonly Row[]; foldedMembers?: readonly Row[] }
type GroupSection<Row> = GroupRows<Row> & {
  key: string; id: string; name: string; cwd: string; workspaceId?: string; count: number
  containsCurrent: boolean; latestSessionUpdate: number; foldedMembers: readonly Row[]; liveState?: LiveState
}
type FoldedDirectory = { cwd: string; native: readonly HostRow[] }
type WorkspaceRows<Row> = GroupRows<Row> & {
  key?: string; workspaceId?: string; cwd?: string | null; directCwd?: string; label?: string
  foldedDirectories?: readonly FoldedDirectory[]
  createdAt?: number; sessionCount?: number; containsCurrent?: boolean; latestSessionUpdate?: number
  sessionGroups?: readonly GroupSection<Row>[]; liveState?: LiveState
}
type Draft = { key?: string; engine?: string; cwd?: string | null; title?: string; groupId?: string | null }
export type ProjectionOptions = {
  ungroupedKey?: string
  definitionsByCwd?: ReadonlyMap<string, readonly SessionGroup[]>
  showEmpty?: boolean
  groupExpansion?: ReadonlyMap<string, boolean>
  currentId?: string | null
  revealSessionId?: string | null
  nativeGroupDraft?: { sessionId: string; groupId: string } | null
}

export function sidebarTime(raw: Timestamp) {
  const value = typeof raw === 'number' ? raw : Date.parse(String(raw))
  return Number.isFinite(value) && value > 0 && value <= 8.64e15 ? value : 0
}

function time(row: TimedRow) {
  return sidebarTime(row.updatedAt) || sidebarTime(row.createdAt)
}

export function sameCwd(a: unknown, b: unknown) {
  return normalizeCwdKey(a) === normalizeCwdKey(b)
}

export function sidebarRowsForCwd<Row>(byCwd: ReadonlyMap<string, readonly Row[]>, cwd: unknown): readonly Row[] {
  return byCwd.get(normalizeCwdKey(cwd)) ?? []
}

export function sessionGroupsByCwd<Group extends Pick<SessionGroup, 'cwd'>>(groups: readonly Group[]) {
  const byCwd = new Map<string, Group[]>()
  for (const group of groups) {
    const cwd = normalizeCwdKey(group.cwd)
    if (!cwd) continue
    const rows = byCwd.get(cwd)
    if (rows) rows.push(group)
    else byCwd.set(cwd, [group])
  }
  return byCwd
}

export function sidebarNativeGroupTarget(session: HostRow | null | undefined, workspace: Pick<Workspace, 'path'> | null | undefined,
  byCwd: ReadonlyMap<string, readonly SessionGroup[]>) {
  if (!session || session.blank) return null
  const cwd = workspace?.path || session.cwd
  const groups = sidebarRowsForCwd(byCwd, cwd)
  if (!cwd || !groups.length) return null
  const currentId = groups.find(group => group.nativeIds.includes(session.id))?.id ?? null
  return { kind: 'native' as const, sessionId: session.id, cwd, currentId }
}

export function sessionGroupCandidates(group: Pick<SessionGroup, 'id' | 'cwd'>, definitions: readonly SessionGroup[],
  directRows: readonly DirectRow[], nativeSessions: Readonly<Record<string, HostRow>>,
  nativeWorkspaces: ReadonlyMap<string, Pick<Workspace, 'path'>>, archivedNativeIds: ReadonlySet<string>) {
  const cwd = normalizeCwdKey(group.cwd)
  const names = new Map(definitions.map(item => [item.id, item.name]))
  const nativeGroups = new Map(definitions.flatMap(item => item.nativeIds.map<[string, string]>(id => [id, item.id])))
  const rows: { kind: 'direct' | 'native'; id: string; title?: string; engine?: string; updatedAt: number; groupId?: string; groupName?: string }[] = []
  function add(source: { kind: 'direct'; row: DirectRow } | { kind: 'native'; row: HostRow }, path: unknown, groupId: string | undefined, archived?: boolean) {
    const { kind, row } = source
    if (row.blank || (kind === 'direct' && (row.isChild || row.parentId)) || row.origin === 'subagent' || normalizeCwdKey(path) !== cwd) return
    if (archived && groupId !== group.id) return
    rows.push({ kind, id: row.id, title: row.title, engine: kind === 'native' ? 'native' : row.engine, updatedAt: time(row), groupId, groupName: groupId === undefined ? undefined : names.get(groupId) })
  }
  for (const row of directRows) add({ kind: 'direct', row }, row.cwd, row.sessionGroup?.id, row.archived)
  for (const row of Object.values(nativeSessions)) add({ kind: 'native', row }, nativeWorkspaces.get(row.id)?.path || row.cwd, nativeGroups.get(row.id), archivedNativeIds.has(row.id))
  return rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
}

export function preserveSessionGroupOrder(order: readonly string[], reordered: readonly string[], visibleRows: readonly Pick<RowBase, 'id'>[]): (string | undefined)[] {
  const visible = new Set(visibleRows.map(row => row.id))
  const moved = reordered.filter(id => visible.has(id))
  let index = 0
  return order.map(id => visible.has(id) ? moved[index++] : id)
}

function displayCwd(rows: readonly Pick<RowBase, 'cwd'>[], fallback = '') {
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

export function groupSidebarSessions<Row extends PlacedRow>(rows: readonly Row[]): Map<string, Row[]> {
  const byCwd = new Map<string, Row[]>()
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
const directSessionPrefix = 'direct-chat:session:'

export function virtualGroupKey(cwd: string) {
  return virtualPrefix + cwd
}

export function isVirtualGroup(key: string) {
  return key.startsWith(virtualPrefix)
}

export function sidebarRowVisible(row: Pick<RowBase, 'archived'>, filter: ArchiveFilter) {
  if (filter === 'show') return true
  return Boolean(row.archived) === (filter === 'only')
}

export function sidebarAgentRows<Row extends Pick<DirectRow, 'engine'>>(byCwd: ReadonlyMap<string, readonly Row[]>, agent: string) {
  if (agent === 'all') return byCwd
  const matches = new Map<string, Row[]>()
  if (agent === 'native') return matches
  for (const [cwd, rows] of byCwd) {
    const selected = rows.filter(row => agent === 'engine:' + row.engine)
    if (selected.length) matches.set(cwd, selected)
  }
  return matches
}

export function mergeSidebarRows<Native extends HostRow, External extends DirectRow>(
  nativeRows: readonly (Native & { directChat?: undefined })[], externalRows: readonly External[],
): readonly ((Native & { directChat?: undefined }) | DirectNode<External>)[] {
  if (!externalRows.length) return nativeRows
  const blanks: DirectNode<External>[] = []
  const pinned: DirectNode<External>[] = []
  const external: DirectNode<External>[] = []
  for (const row of externalRows) {
    const node = { id: row.blank ? `direct-chat:draft:${row.id}` : directSessionPrefix + row.id, directChat: row, updatedAt: time(row),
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
  const combined: ((Native & { directChat?: undefined }) | DirectNode<External>)[] = [...blanks, ...nativeRows.slice(0, offset), ...pinned]
  let nextExternal = 0
  for (const row of nativeRows.slice(offset)) {
    while (nextExternal < external.length && external[nextExternal].updatedAt > time(row)) {
      combined.push(external[nextExternal++])
    }
    combined.push(row)
  }
  return combined.concat(external.slice(nextExternal))
}

export function hideNativeDraft<Row extends Pick<HostRow, 'id' | 'blank'>>(rows: readonly Row[], directPanelActive: boolean) {
  return directPanelActive ? rows.filter(row => !row.blank) : rows
}

const priority = { done: 1, running: 2, error: 3, attention: 4 }
function higherState(current: LiveState | undefined, candidate: LiveState | undefined) {
  return (candidate === undefined ? 0 : priority[candidate]) > (current === undefined ? 0 : priority[current]) ? candidate : current
}

function nativeState(row: HostRow, failures: Pick<ReadonlySet<string>, 'has'>): LiveState | undefined {
  if (row.archived || row.blank) return undefined
  if (row.pendingInteraction) return 'attention'
  if (failures.has(row.id)) return 'error'
  if (row.running || (row.runningSubagentCount ?? 0) > 0) return 'running'
  if (row.completed) return 'done'
}

export function paintNativeRows<Row extends SidebarRow>(rows: readonly Row[], failures: Pick<ReadonlySet<string>, 'has'>,
  failureLabel?: string): (Row & Painted)[] {
  return rows.map(row => {
    if (row.directChat) return row
    const liveState = nativeState(row, failures)
    if (!liveState) return row
    return liveState === 'error' ? { ...row, liveState, failureLabel } : { ...row, liveState }
  })
}

export function directWorkspaceStates(items: readonly (Pick<DirectRow, 'id' | 'cwd' | 'engine' | 'archived'> & { state?: LiveState })[],
  byCwd: ReadonlyMap<string, readonly Pick<DirectRow, 'id' | 'archived'>[]>, agent: string, filter: ArchiveFilter, activeId?: string | null) {
  const states = new Map<string, LiveState | undefined>()
  if (agent === 'native' || filter === 'only') return states
  const archived = new Set<string>()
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

export function paintSidebarGroup<Row extends SidebarRow>(group: WorkspaceRows<Row>, failures: Pick<ReadonlySet<string>, 'has'>,
  directStates: ReadonlyMap<string, LiveState | undefined>, failureLabel?: string,
  directSessionStates?: ReadonlyMap<string, { state?: LiveState }>, activeDirectId?: string | null,
): WorkspaceRows<Row & Painted> {
  if (group.expanded) {
    const sessionGroups = group.sessionGroups?.map(section => {
      if (section.expanded) return { ...section, sessions: paintNativeRows(section.sessions, failures, failureLabel) }
      let liveState: LiveState | undefined
      for (const row of section.foldedMembers) {
        const directId = row.directChat?.id
        const state = directId ? directSessionStates?.get(directId)?.state : nativeState(row, failures)
        if (row.archived || (directId && directId === activeDirectId && (state === 'done' || state === 'error'))) continue
        liveState = higherState(liveState, state)
      }
      return liveState ? { ...section, liveState } : section
    })
    return { ...group, sessions: paintNativeRows(group.sessions, failures, failureLabel), ...(sessionGroups ? { sessionGroups } : {}) }
  }
  const cwd = group.directCwd ?? group.cwd
  let liveState = cwd === undefined ? undefined : directStates.get(normalizeCwdKey(cwd))
  for (const row of group.foldedMembers ?? []) liveState = higherState(liveState, nativeState(row, failures))
  for (const directory of group.foldedDirectories ?? []) {
    liveState = higherState(liveState, directStates.get(directory.cwd))
    for (const row of directory.native) liveState = higherState(liveState, nativeState(row, failures))
  }
  return liveState ? { ...group, liveState } : group
}

function latestSessionTime(rows: readonly (TimedRow & { blank?: boolean })[]) {
  return rows.reduce((latest, row) => row.blank ? latest : Math.max(latest, time(row)), 0)
}

type ProjectedWorkspace = WorkspaceRows<SidebarRow> & { key: string }
export type HostWorkspace = WorkspaceRows<HostRow & { directChat?: undefined }> & { key: string }

function partitionWorkspaceSessions(group: ProjectedWorkspace, definitions: readonly SessionGroup[],
  options: ProjectionOptions & { orderBy: OrderBy }): ProjectedWorkspace {
  if (!group.expanded || !definitions.length) return group
  const members = new Map<string, SidebarRow[]>(definitions.map(({ id }) => [id, []]))
  const nativeIds = new Map(definitions.flatMap(definition => definition.nativeIds.map<[string, string]>(id => [id, definition.id])))
  const sessions = group.sessions.filter(row => {
    const pendingNative = row.id === options.nativeGroupDraft?.sessionId ? options.nativeGroupDraft?.groupId : undefined
    const groupId = row.directChat ? row.directChat.sessionGroup?.id : pendingNative ?? (row.blank ? undefined : nativeIds.get(row.id))
    const selected = groupId === undefined ? undefined : members.get(groupId)
    if (!selected) return true
    selected.push(row)
    return false
  })
  const sessionGroups = definitions.flatMap(definition => {
    const rows = members.get(definition.id)
    if (!rows || (!rows.length && !options.showEmpty)) return []
    const { id, name, cwd } = definition
    const reveal = rows.some(row => row.id === options.revealSessionId)
    const containsCurrent = rows.some(row => row.id === options.currentId)
    const expanded = reveal || (options.groupExpansion?.get(id) ?? containsCurrent)
    return [{
      key: `direct-chat:session-group:${id}`, id, name, cwd, workspaceId: group.workspaceId, expanded, count: rows.length,
      containsCurrent,
      latestSessionUpdate: latestSessionTime(rows),
      sessions: expanded ? rows : [], foldedMembers: expanded ? [] : rows,
    }]
  })
  if (options.orderBy === 'updated') sessionGroups.sort((a, b) => b.latestSessionUpdate - a.latestSessionUpdate)
  return { ...group, sessions, sessionGroups }
}

function redistributeLooseSessions(nativeGroups: readonly HostWorkspace[], definitionsByCwd: ReadonlyMap<string, readonly SessionGroup[]>,
  currentId?: string | null) {
  const transfers = new Map<string, HostRow[]>()
  if (!definitionsByCwd.size) return { nativeGroups, transfers }
  const nativePaths = new Map<string, string>()
  for (const [cwd, definitions] of definitionsByCwd) {
    for (const definition of definitions) for (const id of definition.nativeIds) nativePaths.set(id, cwd)
  }
  nativeGroups = nativeGroups.flatMap(group => {
    if (group.workspaceId !== undefined) return [group]
    const members = group.expanded ? group.sessions : group.foldedMembers ?? []
    const remaining = members.filter(row => {
      const cwd = nativePaths.get(row.id)
      if (row.blank || !cwd || normalizeCwdKey(row.cwd) !== cwd) return true
      const transferred = { ...row, sidebarNativeAccountKey: group.key }
      const rows = transfers.get(cwd)
      if (rows) rows.push(transferred)
      else transfers.set(cwd, [transferred])
      return false
    })
    const removed = members.length - remaining.length
    if (!removed) return [group]
    if (remaining.length === 0) return []
    return [{
      ...group, sessionCount: (group.sessionCount ?? NaN) - removed,
      containsCurrent: group.containsCurrent && remaining.some(row => row.id === currentId),
      latestSessionUpdate: latestSessionTime(remaining),
      sessions: group.expanded ? remaining : [], foldedMembers: group.expanded ? undefined : remaining,
    }]
  })
  return { nativeGroups, transfers }
}

const noSessionGroups: ReadonlyMap<string, readonly SessionGroup[]> = new Map()

export function projectSidebarGroups(nativeGroups: readonly HostWorkspace[], workspaces: readonly Workspace[], expandedGroups: readonly string[],
  extraExpansion: ReadonlySet<string>, byCwd: ReadonlyMap<string, readonly DirectRow[]>, filter: ArchiveFilter, defaultName: string,
  directPanelActive = false, orderBy: OrderBy = 'manual', directDraft: Draft | null = null, options: ProjectionOptions = {},
): readonly ProjectedWorkspace[] {
  const definitionsByCwd = options.definitionsByCwd ?? noSessionGroups
  const showEmpty = filter !== 'only' && options.showEmpty !== false
  const sections = { ...options, showEmpty, orderBy }
  if (directPanelActive) {
    nativeGroups = nativeGroups.map(group => {
      const sessions = hideNativeDraft(group.sessions, true)
      const hidden = group.sessions.length - sessions.length
      return hidden ? { ...group, sessions, containsCurrent: false,
        sessionCount: typeof group.sessionCount === 'number' ? group.sessionCount - hidden : undefined } : group
    })
  }
  const activeDraft = directPanelActive && directDraft?.engine && directDraft?.cwd && filter !== 'only'
    ? { id: directDraft.key || 'draft', engine: directDraft.engine, cwd: directDraft.cwd, title: directDraft.title || '', blank: true, updatedAt: 0,
      ...(directDraft.groupId ? {sessionGroup: {id: directDraft.groupId}} : {}) }
    : null
  const draftCwdKey = activeDraft ? normalizeCwdKey(activeDraft.cwd) : ''
  if (!byCwd.size && !activeDraft && !definitionsByCwd.size && orderBy !== 'updated') return nativeGroups
  // Moving the last loose member into a session group can remove the host bucket.
  const loose = nativeGroups.find(group => group.workspaceId === undefined)
  const ungroupedKey = loose?.key ?? options.ungroupedKey ?? ''
  const redistributed = redistributeLooseSessions(nativeGroups, definitionsByCwd, options.currentId)
  nativeGroups = redistributed.nativeGroups
  const nativeById = new Map(nativeGroups.map(group => [group.workspaceId, group]))
  const expanded = new Set(expandedGroups)
  const registered = new Set(workspaces.map(workspace => normalizeCwdKey(workspace.path)))
  const groups: ProjectedWorkspace[] = []
  for (const workspace of workspaces) {
    const wsCwdKey = normalizeCwdKey(workspace.path)
    const definitions = definitionsByCwd.get(wsCwdKey) ?? []
    const incoming = redistributed.transfers.get(wsCwdKey) ?? []
    const rows = sidebarRowsForCwd(byCwd, workspace.path).filter(row => sidebarRowVisible(row, filter))
    const hasDraft = activeDraft !== null && draftCwdKey === wsCwdKey
    const effectiveRows = hasDraft ? [activeDraft, ...rows] : rows
    const native = nativeById.get(workspace.workspaceId)
    if (!native && !effectiveRows.length && !incoming.length && !(showEmpty && definitions.length)) continue
    const group: HostWorkspace = native ?? {
      key: workspace.workspaceId,
      workspaceId: workspace.workspaceId,
      cwd: workspace.path,
      label: workspace.title,
      createdAt: sidebarTime(workspace.createdAt) || undefined,
      expanded: expanded.has(workspace.workspaceId),
      sessions: [],
    }
    const nativeLatest = group.latestSessionUpdate || latestSessionTime(group.sessions)
    if (!effectiveRows.length && !definitions.length && !incoming.length) {
      groups.push(nativeLatest && !group.latestSessionUpdate ? { ...group, latestSessionUpdate: nativeLatest } : group)
      continue
    }
    const containsIncoming = incoming.some(row => row.id === options.currentId)
    const isExpanded = group.expanded || incoming.some(row => row.id === options.revealSessionId)
    const baselineRows = group.expanded ? group.sessions : group.foldedMembers ?? []
    const nativeRows = incoming.length ? baselineRows.concat(incoming) : baselineRows
    groups.push(partitionWorkspaceSessions({
      ...group,
      expanded: isExpanded,
      ...(hasDraft || containsIncoming ? { containsCurrent: true } : {}),
      ...(incoming.length && !isExpanded ? { foldedMembers: nativeRows } : {}),
      latestSessionUpdate: Math.max(latestSessionTime(rows), latestSessionTime(incoming), nativeLatest),
      sessions: isExpanded ? mergeSidebarRows(nativeRows, effectiveRows) : group.sessions,
    }, definitions, sections))
  }
  const bucket = nativeById.get(undefined)
  const bucketExpanded = loose?.expanded ?? expanded.has(ungroupedKey)
  const folders: ProjectedWorkspace[] = []
  const foldedDirectories: FoldedDirectory[] = []
  const activeDirect = options.currentId?.startsWith(directSessionPrefix) ? options.currentId.slice(directSessionPrefix.length) : undefined
  const virtualCwds = new Map(byCwd)
  for (const cwd of definitionsByCwd.keys()) if (!virtualCwds.has(cwd)) virtualCwds.set(cwd, [])
  if (activeDraft && draftCwdKey && !registered.has(draftCwdKey) && !virtualCwds.has(draftCwdKey)) {
    virtualCwds.set(draftCwdKey, [])
  }
  for (const [cwdKey, items] of virtualCwds) {
    if (registered.has(cwdKey)) continue
    const definitions = definitionsByCwd.get(cwdKey) ?? []
    const incoming = redistributed.transfers.get(cwdKey) ?? []
    const rows = items.filter(row => sidebarRowVisible(row, filter))
    const hasDraft = activeDraft !== null && draftCwdKey === cwdKey
    const effectiveRows = hasDraft ? [activeDraft, ...rows] : rows
    if (!effectiveRows.length && !incoming.length && !(showEmpty && definitions.length)) continue
    const cwd = displayCwd(effectiveRows, definitions[0]?.cwd ?? cwdKey)
    const key = virtualGroupKey(cwdKey)
    const isExpanded = extraExpansion.has(key) || hasDraft || incoming.some(row => row.id === options.revealSessionId)
    const created = rows.map(row => sidebarTime(row.createdAt)).filter(Boolean)
    if (!bucketExpanded) foldedDirectories.push({ cwd: cwdKey, native: incoming })
    const containsCurrent = hasDraft || incoming.some(row => row.id === options.currentId)
      || (activeDirect !== undefined && rows.some(row => row.id === activeDirect))
    folders.push(partitionWorkspaceSessions({
      key, directCwd: cwd, cwd: cwd || undefined,
      label: cwd.split(/[/\\]/).filter(Boolean).at(-1) || cwd || defaultName,
      createdAt: created.length ? Math.min(...created) : undefined,
      latestSessionUpdate: Math.max(latestSessionTime(rows), latestSessionTime(incoming)),
      containsCurrent,
      expanded: isExpanded, sessions: isExpanded ? mergeSidebarRows(incoming, effectiveRows) : [],
      foldedMembers: isExpanded ? undefined : incoming,
    }, definitions, sections))
  }
  if (bucket || folders.length) {
    const latest = bucket?.latestSessionUpdate ?? latestSessionTime(bucket?.foldedMembers ?? bucket?.sessions ?? [])
    groups.push({
      key: ungroupedKey, label: '', sessions: [], expanded: bucketExpanded, ...bucket,
      containsCurrent: bucket?.containsCurrent || folders.some(folder => folder.containsCurrent),
      latestSessionUpdate: folders.reduce((max, folder) => Math.max(max, folder.latestSessionUpdate ?? 0), latest),
      foldedDirectories,
    })
    for (const folder of folders) groups.push(folder)
  }
  if (orderBy === 'updated') groups.sort((a, b) => (b.latestSessionUpdate || 0) - (a.latestSessionUpdate || 0))
  return groups
}

type HistorySnapshot = {
  byCwd: Map<string, SessionSummary[]>; pending: boolean; error: boolean
  sessionGroups: readonly SessionGroup[]; groupsReady: boolean; groupsPending: boolean; groupsError: boolean
}
type HistoryLoad = (signal: AbortSignal) => Promise<readonly SessionSummary[]>
type GroupApi = {
  listSessionGroups?: (signal: AbortSignal) => Promise<readonly SessionGroup[]>
  changeSessionGroup?: (input: GroupChange) => Promise<readonly SessionGroup[]>
}

function applyGroupChange(byCwd: ReadonlyMap<string, readonly SessionSummary[]>, groups: readonly SessionGroup[], input: GroupChange) {
  const byId = new Map(groups.map(group => [group.id, group]))
  return new Map([...byCwd].map(([cwd, rows]) => [cwd, rows.map(row => {
    const groupId = input.action === 'move' && input.kind === 'direct' && row.id === input.sessionId
      ? input.groupId : row.sessionGroup?.id
    const group = groupId == null ? undefined : byId.get(groupId)
    if (group && normalizeCwdKey(group.cwd) === cwd) {
      if (row.sessionGroup?.id === group.id && row.sessionGroup.name === group.name) return row
      return { ...row, sessionGroup: { id: group.id, name: group.name } }
    }
    if (!row.sessionGroup) return row
    const { sessionGroup: _, ...ungrouped } = row
    return ungrouped
  })]))
}

const sessionGroupApi: GroupApi = { listSessionGroups, changeSessionGroup }

export function createSidebarHistory(load: HistoryLoad = listSessions,
  focus: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | null | undefined = globalThis.window,
  groupApi: GroupApi | null = load === listSessions ? sessionGroupApi : null) {
  const listeners = new Set<() => void>()
  let snapshot: HistorySnapshot = { byCwd: new Map(), pending: false, error: false, sessionGroups: [], groupsReady: false, groupsPending: false, groupsError: false }
  let activeRequest: AbortController | undefined
  let groupRequest: AbortController | undefined
  let changing = false

  function publish(next: HistorySnapshot) {
    snapshot = next
    for (const listener of listeners) listener()
  }

  async function refreshGroups() {
    if (!groupApi?.listSessionGroups || changing) return
    groupRequest?.abort()
    const request = new AbortController()
    groupRequest = request
    publish({ ...snapshot, groupsPending: true, groupsError: false })
    try {
      const sessionGroups = await groupApi.listSessionGroups(request.signal)
      if (!request.signal.aborted) publish({ ...snapshot, sessionGroups, groupsReady: true, groupsPending: false })
    } catch {
      if (!request.signal.aborted) publish({ ...snapshot, groupsPending: false, groupsError: true })
    } finally {
      if (groupRequest === request) groupRequest = undefined
    }
  }

  async function refreshRows() {
    if (!listeners.size) return
    activeRequest?.abort()
    const request = new AbortController()
    activeRequest = request
    publish({ ...snapshot, pending: true, error: false })
    try {
      const rows = await load(request.signal)
      if (!request.signal.aborted) publish({ ...snapshot, byCwd: groupSidebarSessions(rows), pending: false, error: false })
    } catch {
      if (!request.signal.aborted) publish({ ...snapshot, pending: false, error: true })
    } finally {
      if (activeRequest === request) activeRequest = undefined
    }
  }

  function refresh() {
    if (!listeners.size) return
    const rows = refreshRows()
    return groupApi?.listSessionGroups ? Promise.all([rows, refreshGroups()]) : rows
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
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
          groupRequest?.abort()
        }
      }
    },
    remove(ids: ReadonlySet<string>) {
      activeRequest?.abort()
      const byCwd = new Map<string, SessionSummary[]>()
      for (const [cwd, rows] of snapshot.byCwd) {
        const remaining = rows.filter(row => !ids.has(row.id))
        if (remaining.length) byCwd.set(cwd, remaining)
      }
      publish({ ...snapshot, byCwd, pending: false })
    },
    async changeGroup(input: GroupChange) {
      if (changing || !groupApi?.changeSessionGroup) throw new Error('Session group actions unavailable')
      changing = true
      try {
        const sessionGroups = await groupApi.changeSessionGroup(input)
        const reloadRows = Boolean(activeRequest)
        activeRequest?.abort()
        groupRequest?.abort()
        publish({ ...snapshot, byCwd: applyGroupChange(snapshot.byCwd, sessionGroups, input), sessionGroups,
          pending: false, groupsReady: true, groupsPending: false, groupsError: false })
        if (reloadRows) void refreshRows()
        return sessionGroups
      } finally {
        changing = false
      }
    },
    refresh,
  }
}
