import { patchSessionGroupBrowser } from './sidebar-session-group-build.mts'

export function replaceExact(source: string, before: string, after: string, label: string) {
  const index = source.indexOf(before)
  if (index < 0 || source.indexOf(before, index + before.length) >= 0) {
    throw new Error(`Unexpected build patch point (${label}): ${before}`)
  }
  return source.replace(before, () => after)
}

export function patchWorkspaceBrowser(source: string) {
  source = replaceExact(source,
    "import { ProjectRowItem, SearchResultItem, SessionNodeItem } from './Rows.tsx'",
    "import { ProjectRowItem, SearchResultItem, SessionNodeItem, timeLabel } from './Rows.tsx'\nimport RowsCss from './Rows.module.css'\nconst directChatClock = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' })\nfunction directChatFormatTime(at: number) { return Number.isFinite(at) && at > 0 && at <= 8.64e15 ? directChatClock.format(at) : undefined }",
    'WorkspaceBrowser imports')
  source = replaceExact(source,
    'function SessionTree({\n  list,',
    'function SessionTree({\n  extension,\n  list,',
    'SessionTree params')
  source = replaceExact(source,
    '}: SessionTreeProps) {',
    '}: SessionTreeProps & { extension?: any }) {',
    'SessionTree type')
  source = replaceExact(source,
    'const groups = useMemo(\n    () => deriveGroups(list, workspaces, rowState, statuses, {\n      expandedGroups,\n      ungroupedOrder: ungroupedSessionIds,\n    }),\n    [list, workspaces, rowState, statuses, expandedGroups, ungroupedSessionIds],\n  )',
    'const nativeGroups = useMemo(\n    () => deriveGroups(list, workspaces, rowState, statuses, {\n      expandedGroups,\n      ungroupedOrder: ungroupedSessionIds,\n    }),\n    [list, workspaces, rowState, statuses, expandedGroups, ungroupedSessionIds],\n  )\n  const groups = extension?.groups(nativeGroups, workspaces, expandedGroups, rowState.archivedFilter, extension.orderBy) ?? nativeGroups',
    'SessionTree groups')
  source = replaceExact(source,
    '  const baselines = new Map(groups.map(group => [group.key, Math.max(SESSION_WATERMARK_BASE, requiredWatermark(\n    group.sessions,\n    current,',
    '  const baselines = new Map(groups.map(group => [group.key, Math.max(SESSION_WATERMARK_BASE, requiredWatermark(\n    group.sessions,\n    current ?? extension?.activeId,',
    'SessionTree baselines')
  source = replaceExact(source,
    '  if (sessionWatermarks !== storedWatermarks) setStoredWatermarks(marks => raiseWatermarks(marks, requiredWatermarks))',
    '  // Keep storedWatermarks strictly user-driven so transient active/running raises collapse back once sessions move up.',
    'SessionTree transient required watermarks')
  source = replaceExact(source,
    'const renderedSessions = watermarkRows(group.sessions, sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE).rows',
    'const renderedSessions = watermarkRows(group.sessions, sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE).rows.filter((node: any) => !node.directChat)',
    'SessionTree commitSessionDrag')
  source = replaceExact(source,
    '    rowKeys.push(`workspace:${group.key}`)',
    '    rowKeys.push((group as any).directCwd !== undefined ? group.key : `workspace:${group.key}`)',
    'SessionTree group rowKey')
  source = replaceExact(source,
    '          drag={workspaceDragProps}\n        />',
    '          drag={workspaceDragProps}\n          directActions={(group as any).directCwd === undefined ? undefined : extension?.renderFolderActions(group, RowsCss, setGroupExpanded)}\n        />',
    'ProjectRowItem directActions')
  source = replaceExact(source,
    '        {sessions.map((node) => {\n        // Session drag',
    '        {sessions.map((node) => {\n          if ((node as any).directChat) return extension.renderRow(node, RowsCss, timeLabel(node.updatedAt, now, t), directChatFormatTime)\n        // Session drag',
    'SessionTree directChat row')
  source = replaceExact(source,
    'function FlatList({\n  list,',
    'function FlatList({\n  extension,\n  list,',
    'FlatList params')
  source = replaceExact(source,
    '> & {\n  list: SessionListState\n  sessionIds: readonly SessionId[]\n}) {',
    '> & {\n  extension?: any\n  list: SessionListState\n  sessionIds: readonly SessionId[]\n}) {',
    'FlatList type')
  source = replaceExact(source,
    '  const rows = useMemo(\n    () => deriveFlat(list, sessionIds, rowState, statuses),\n    [list, sessionIds, rowState, statuses],\n  )',
    '  const nativeRows = useMemo(\n    () => deriveFlat(list, sessionIds, rowState, statuses),\n    [list, sessionIds, rowState, statuses],\n  )\n  const rows = extension?.flat(nativeRows, rowState.archivedFilter) ?? nativeRows',
    'FlatList rows')
  source = replaceExact(source,
    'const nextOrder = sessionDragOrder(sessionIds, rows, activeDrag, over)',
    'const nextOrder = sessionDragOrder(sessionIds, rows.filter((node: any) => !node.directChat), activeDrag, over)',
    'FlatList drag order')
  source = replaceExact(source,
    '        {rows.map((node) => {\n          const active = drag !== null && drag.pinned === node.pinned',
    '        {rows.map((node) => {\n          if ((node as any).directChat) return extension.renderRow(node, RowsCss, timeLabel(node.updatedAt, now, t), directChatFormatTime)\n          const active = drag !== null && drag.pinned === node.pinned',
    'FlatList directChat row')
  source = replaceExact(source,
    '  renderSlot, renderFactorySlot, useContextMenuTarget, useContextMenu,\n  t,\n}: WorkspaceBrowserProps) {',
    '  renderSlot, renderFactorySlot, useContextMenuTarget, useContextMenu,\n  t,\n  extension,\n}: WorkspaceBrowserProps & { extension?: any }) {',
    'WorkspaceBrowser params')
  source = replaceExact(source,
    '        <div className={clsx(css.headerActions, wide && searchExpanded && css.headerActionsHidden)}>',
    '        {wide && !searchExpanded && extension?.renderToolbar?.()}\n        <div className={clsx(css.headerActions, wide && searchExpanded && css.headerActionsHidden)}>',
    'WorkspaceBrowser toolbar')
  source = replaceExact(source,
    '              <FlatList\n                useSessionAccess={useSessionAccess}',
    '              <FlatList\n                extension={extension}\n                useSessionAccess={useSessionAccess}',
    'WorkspaceBrowser FlatList')
  source = replaceExact(source,
    '              <SessionTree\n                useSessionAccess={useSessionAccess}',
    '              <SessionTree\n                extension={{ ...extension, orderBy }}\n                useSessionAccess={useSessionAccess}',
    'WorkspaceBrowser SessionTree')
  source = replaceExact(source,
    '                setGroupExpanded={actions.setGroupExpanded}',
    '                setGroupExpanded={(key, expanded) => { if (!extension?.expandGroup(key, expanded)) actions.setGroupExpanded(key, expanded) }}',
    'WorkspaceBrowser setGroupExpanded')
  source = replaceExact(source, 'function ViewOptionsMenu({ groupBy,', 'function ViewOptionsMenu({ extension, groupBy,', 'Agent menu props')
  source = replaceExact(source, '      <ViewOptionsMenu', '      <ViewOptionsMenu extension={extension}', 'Agent menu')
  source = replaceExact(source, '      selectedIds={[\n        groupBy,',
    '      selectedIds={[\n        "agent:" + extension.agent,\n        groupBy,', 'Selected Agent')
  source = replaceExact(source, "icon: <IconArchiveCheckOutlineRegular /> },",
    "icon: <IconArchiveCheckOutlineRegular /> },\n        ...extension.agentItems,", 'Agent choices')
  source = replaceExact(source, "        if (id === 'workspace' ||", "        if (id.startsWith('agent:')) extension.setAgent(id.slice(6))\n        else if (id === 'workspace' ||", 'Agent selection')
  source = replaceExact(source, "{wide && (normalizedQuery !== ''", "{wide && (normalizedQuery !== '' && !extension.directOnly", 'Agent search results')
  source = replaceExact(source, ": groupBy === 'flat'", ": groupBy === 'flat' || (normalizedQuery && extension.directOnly)", 'Filtered search list')
  source = replaceExact(source, '<FlatList\n                extension={extension}', '<FlatList\n                extension={{ ...extension, query: normalizedQuery }}', 'Filtered search query')
  source = replaceExact(source, 'extension?.flat(nativeRows, rowState.archivedFilter)', 'extension?.flat(nativeRows, rowState.archivedFilter, extension.query)', 'Filter direct matches')
  return patchSessionGroupBrowser(source, replaceExact)
}
