import { engineLabel } from './engine-catalog.mts'
import { groupSidebarSessions, normalizeCwdKey } from './sidebar-history.mts'

type Target = {
  id: string
  engine: string
  cwd: string
  title?: string
  related?: unknown
  sessionGroup?: { id?: string; name?: string } | null
}
type Workspace = { path: string; title?: string; workspaceId?: string }
type SessionGroup<Row> = { id: string; name: string; targets: Row[] }
type WorkspaceGroup<Row> = { key: string; cwd: string; title: string; targets: Row[]; sessionGroups: SessionGroup<Row>[] }

export function manualTargetGroups<Row extends Target>(targets: readonly Row[], workspaces: readonly Workspace[], defaultName: string, sourceCwd?: string) {
  const byCwd: Map<string, Row[]> = groupSidebarSessions(targets)
  const groups: WorkspaceGroup<Row>[] = []
  for (const workspace of workspaces) {
    const key = normalizeCwdKey(workspace.path)
    const targets = byCwd.get(key)
    if (!targets) continue
    byCwd.delete(key)
    groups.push(workspaceGroup(key, workspace.path, workspace.title || folderTitle(workspace.path, defaultName), targets))
  }
  for (const [key, targets] of byCwd) {
    const cwd = targets[0].cwd?.trim() ?? ''
    groups.push(workspaceGroup(key, cwd, folderTitle(cwd, defaultName), targets))
  }
  if (typeof sourceCwd === 'string') {
    const sourceKey = normalizeCwdKey(sourceCwd)
    const index = groups.findIndex(group => group.key === sourceKey)
    if (index > 0) groups.unshift(...groups.splice(index, 1))
  }
  return groups
}

function workspaceGroup<Row extends Target>(key: string, cwd: string, title: string, rows: readonly Row[]): WorkspaceGroup<Row> {
  const targets: Row[] = []
  const byId = new Map<string, SessionGroup<Row>>()
  for (const row of rows) {
    const membership = row.sessionGroup
    if (!membership?.id || !membership.name) {
      targets.push(row)
      continue
    }
    let group = byId.get(membership.id)
    if (!group) {
      group = { id: membership.id, name: membership.name, targets: [] }
      byId.set(group.id, group)
    }
    group.targets.push(row)
  }
  return { key, cwd, title, targets, sessionGroups: [...byId.values()] }
}

function folderTitle(cwd: string, defaultName: string) {
  return cwd.split(/[/\\]/).filter(Boolean).at(-1) || cwd || defaultName
}

function searchText(value: string) {
  return value.toLowerCase().replaceAll('\\', '/')
}

export function isManualTargetGroupExpanded(key: string, { selectedGroupKey, filtering = false, overrides }: {
  selectedGroupKey?: string
  filtering?: boolean
  overrides: ReadonlyMap<string, boolean>
}) {
  return key === selectedGroupKey || (overrides.get(key) ?? filtering)
}

export function searchManualTargetGroups<Row extends Target>(groups: readonly WorkspaceGroup<Row>[], query: string,
  engines: readonly { id: string; label?: string }[], selectedId: string, relatedOnly = false) {
  const terms = searchText(query).trim().split(/\s+/).filter(Boolean)
  if (!terms.length && !relatedOnly) return { groups, hasMatches: groups.length > 0, outsideSearchId: '' }

  const visibleGroups: WorkspaceGroup<Row>[] = []
  let hasMatches = false
  let outsideSearchId = ''
  for (const group of groups) {
    const filterTargets = (rows: readonly Row[], groupName?: string) => rows.filter(row => {
      if (relatedOnly && row.related !== true) return false
      const text = terms.length ? searchText([group.title, group.cwd, groupName, row.cwd, row.title, row.id, row.engine,
        engineLabel(engines, row.engine)].join('\n')) : ''
      const matches = terms.every(term => text.includes(term))
      if (matches) hasMatches = true
      if (!matches && row.id === selectedId) outsideSearchId = selectedId
      return matches || row.id === selectedId
    })
    const targets = filterTargets(group.targets)
    const sessionGroups = group.sessionGroups.flatMap(sessionGroup => {
      const members = filterTargets(sessionGroup.targets, sessionGroup.name)
      return members.length ? [{ ...sessionGroup, targets: members }] : []
    })
    if (targets.length || sessionGroups.length) visibleGroups.push({ ...group, targets, sessionGroups })
  }
  return { groups: visibleGroups, hasMatches, outsideSearchId }
}
