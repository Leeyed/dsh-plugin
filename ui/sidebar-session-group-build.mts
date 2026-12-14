// Extend only the plugin's bundled copy of WorkspaceBrowser. Native rows still
// use its existing renderer, scope access checks, reveal and ordering handlers.
export function patchSessionGroupBrowser(source: string, replaceExact: (source: string, before: string, after: string, label: string) => string) {
  const patches: [string, string, string][] = [
    ['  const revealGroup = revealSessionId === undefined || !workspaceReady',
      '  const nativeRevealGroup = revealSessionId === undefined || !workspaceReady', 'native reveal fallback'],
    ['rowState.archivedFilter, extension.orderBy) ?? nativeGroups',
      `rowState.archivedFilter, extension.orderBy, { current, revealSessionId, ungroupedKey: UNGROUPED_KEY }) ?? nativeGroups
  const directoryKeys = new Set(groups.filter(group => 'directCwd' in group).map(group => group.key))
  const parentOf = (key: string) => directoryKeys.has(key) ? UNGROUPED_KEY : parents.get(key)
  const sessionGroupsOf = (group: GroupNode) => (group as any).sessionGroups ?? []
  const scopes = groups.flatMap(group => [group, ...sessionGroupsOf(group)])
  const sectionParents = new Map<string, string>(groups.flatMap(group => sessionGroupsOf(group).map(section => [section.key, group.key])))
  const revealGroup = (revealSessionId === undefined ? undefined : groups.find(group =>
    sessionGroupsOf(group).some(section => section.sessions.some(node => node.id === revealSessionId)))?.key) ?? nativeRevealGroup
  const draftInDirectory = extension?.activeId?.startsWith('direct-chat:draft:') &&
    groups.some(group => directoryKeys.has(group.key) && group.containsCurrent) ? extension.activeId : undefined
  const lastDraft = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (draftInDirectory !== undefined && draftInDirectory !== lastDraft.current && !groupExpansion[UNGROUPED_KEY]) {
      setGroupExpanded(UNGROUPED_KEY, true)
    }
    lastDraft.current = draftInDirectory
  }, [draftInDirectory, groupExpansion, setGroupExpanded])`, 'projection'],
    ['let parent = parents.get(group.key)', 'let parent = parentOf(group.key)', 'directory nesting'],
    ['for (let key = revealGroup; key !== undefined; key = parents.get(key))',
      'for (let key = revealGroup; key !== undefined; key = parentOf(key))', 'directory reveal'],
    ['(key === revealGroup && groupExpansion[key] !== true)',
      '((key === revealGroup || key === UNGROUPED_KEY) && groupExpansion[key] !== true)', 'reveal folded bucket'],
    ['for (let owner = parents.get(key); owner !== undefined; owner = parents.get(owner))',
      'for (let owner = parentOf(key); owner !== undefined; owner = parentOf(owner))', 'directory watermark'],
    ['  const baselines = new Map(groups.map(group =>', '  const baselines = new Map(scopes.map(group =>', 'watermark baseline'],
    ['    group.key === revealGroup ? revealSessionId : undefined,',
      '    (sectionParents.get(group.key) ?? group.key) === revealGroup ? revealSessionId : undefined,', 'watermark reveal'],
    ['!underFoldedAncestor(key)))', '!underFoldedAncestor(sectionParents.get(key) ?? key)))', 'watermark ancestry'],
    ['for (let owner: string | undefined = key; owner !== undefined; owner = parents.get(owner))',
      'for (let owner: string | undefined = sectionParents.get(key) ?? key; owner !== undefined; owner = parentOf(owner))', 'watermark reset'],
    ['  const dropWatermarks = (drop: (key: string) => boolean): void => {',
      '  const dropWatermarks = (drop: (key: string) => boolean, resetMotion = true): void => {', 'watermark motion option'],
    ['    setWatermarkMotionKey(key => key + 1)\n  }\n  const withinGroup',
      '    if (resetMotion) setWatermarkMotionKey(key => key + 1)\n  }\n  const withinGroup', 'watermark motion reset'],
    ['    const group = groups.find(candidate => candidate.key === activeDrag.accountKey)',
      '    const group = scopes.find(candidate => candidate.key === activeDrag.accountKey)', 'drag scope'],
    ['    const accountSessionIds = activeDrag.accountKey === UNGROUPED_KEY\n      ? ungroupedSessionIds\n      : workspaces.find(workspace => workspace.workspaceId === activeDrag.accountKey)?.sessionIds',
      `    const parent = sectionParents.get(group.key) ?? group.key
    const nativeAccount = (group.sessions.find(node => node.id === activeDrag.sessionId) as any)?.sidebarNativeAccountKey ?? parent
    const accountSessionIds = nativeAccount === UNGROUPED_KEY
      ? ungroupedSessionIds
      : workspaces.find(workspace => workspace.workspaceId === nativeAccount)?.sessionIds`, 'drag account'],
    ['.rows.filter((node: any) => !node.directChat)\n    const nextOrder',
      '.rows.filter((node: any) => !node.directChat && (node.sidebarNativeAccountKey ?? parent) === nativeAccount)\n    const nextOrder', 'native drag order'],
    ['setSessionOrder(activeDrag.accountKey, nextOrder)',
      'setSessionOrder(nativeAccount, sectionParents.has(group.key) ? extension.preserveSessionGroupOrder(accountSessionIds, nextOrder, renderedSessions) : nextOrder)', 'persist native order'],
    [`    const watermark = sessionWatermarks[group.key] ?? SESSION_WATERMARK_BASE
    const collapsed = watermarkRows(group.sessions, baselines.get(group.key) ?? SESSION_WATERMARK_BASE)
    const visible = watermarkRows(group.sessions, watermark)
    const sessionsExpanded = visible.hiddenCount === 0
    rowKeys.push((group as any).directCwd !== undefined ? group.key : \`workspace:\${group.key}\`)
    const childRows = group.expanded ? children.map(child => renderGroup(child, depth + 1)) : []
    const sessions = visible.rows
    for (const node of sessions) rowKeys.push(\`session:\${node.id}\`)
    if (collapsed.hiddenCount > 0) rowKeys.push(\`overflow:\${group.key}\`)`,
      `    rowKeys.push((group as any).directCwd !== undefined ? group.key : \`workspace:\${group.key}\`)
    const childRows = group.expanded ? children.map(child => renderGroup(child, depth + 1)) : []`, 'session window allocation'],
    ['    return (\n    // Group section:',
      `    const renderSessionWindow = (scope: GroupNode, section?: any) => {
      const watermark = sessionWatermarks[scope.key] ?? SESSION_WATERMARK_BASE
      const collapsed = watermarkRows(scope.sessions, baselines.get(scope.key) ?? SESSION_WATERMARK_BASE)
      const visible = watermarkRows(scope.sessions, watermark)
      const sessions = visible.rows
      const sessionsExpanded = visible.hiddenCount === 0
      for (const node of sessions) rowKeys.push(\`session:\${node.id}\`)
      if (collapsed.hiddenCount > 0) rowKeys.push(\`overflow:\${scope.key}\`)
      return <>
        {/* direct-chat native session window */}
      </>
    }
    const ungroupedRows = renderSessionWindow(group)
    const sessionSections = sessionGroupsOf(group).map(section => {
      rowKeys.push(\`session-group:\${section.id}\`)
      if (section.expanded && section.count === 0) rowKeys.push(\`session-group-empty:\${section.id}\`)
      return extension.renderSessionGroup(section, RowsCss,
        section.expanded && section.count > 0 ? renderSessionWindow(section, section) : null,
        // Keep AnimatedRows active while clearing the now-hidden overflow window.
        () => dropWatermarks(key => key === section.key, false))
    })
    return (
    // Group section:`, 'session windows'],
    ['          drag={workspaceDragProps}\n          directActions=',
      '          drag={workspaceDragProps}\n          directGroupAction={workspaceId === undefined ? undefined : extension?.renderRegisteredGroupAction(group, RowsCss, setGroupExpanded)}\n          directActions=', 'registered creation action'],
  ]
  source = patches.reduce((value, [before, after, label]) => replaceExact(value, before, after, `Session groups ${label}`), source)

  const start = source.indexOf('        {sessions.map((node) => {')
  const end = source.indexOf('\n      </div>\n    )\n  }\n\n  const groupRows', start)
  if (start === -1 || end === -1) throw new Error('Missing SessionTree native session window')
  const window = source.slice(start, end)
  const rewritten = [
    ['drag !== null && drag.accountKey === group.key', 'drag !== null && drag.accountKey === scope.key'],
    ['const compatibleTarget = sameGroupDrag && drag.pinned === node.pinned',
      'const compatibleTarget = sameGroupDrag && drag.pinned === node.pinned &&\n            (sessions.find(row => row.id === drag.sessionId) as any)?.sidebarNativeAccountKey === (node as any).sidebarNativeAccountKey'],
    ['accountKey: group.key, sessionId:', 'accountKey: scope.key, sessionId:'],
    ['? () => { onSessionRevealed(node.id) }',
      '? () => { extension?.revealSessionGroup?.(group, section, setGroupExpanded); onSessionRevealed(node.id) }'],
    ['data-row-key={`overflow:${group.key}`}', 'data-row-key={`overflow:${scope.key}`}'],
    ['dropWatermarks(key => key === group.key)', 'dropWatermarks(key => key === scope.key)'],
    ['[group.key]: visible.hiddenCount', '[scope.key]: visible.hiddenCount'],
  ].reduce((value, [before, after]) => replaceExact(value, before, after, `Session groups row window: ${before}`), window)
  source = replaceExact(source, window, '        {ungroupedRows}\n        {sessionSections}', 'Session groups separate row windows')
  source = replaceExact(source, '        {/* direct-chat native session window */}', rewritten, 'Session groups native renderer reuse')

  const search: [string, string][] = [
    ['function SearchResults({\n  useSessions,', 'function SearchResults({\n  extension,\n  useSessions,'],
    ['  remote: RemoteSearchState\n  resultLimit: number\n}) {', '  remote: RemoteSearchState\n  resultLimit: number\n  extension?: any\n}) {'],
    ["  const pending = currentRemote.status === 'loading'", "  const pending = currentRemote.status === 'loading'\n  const directRows = extension?.flat([], archivedFilter, query) ?? []"],
    ['    <div className={clsx(css.treeBody, css.wide)}>\n      <div className={css.list}>', '    <HoverCardGroup className={clsx(css.treeBody, css.wide)}>\n      <div className={css.list}>'],
    ['          ))}\n        </div>\n        {pending && (',
      '          ))}\n          {directRows.slice(0, resultLimit).map(node => extension.renderRow(node, RowsCss, timeLabel(node.updatedAt, Date.now(), t), directChatFormatTime))}\n        </div>\n        {pending && ('],
    ['!pending && results.items.length === 0', '!pending && results.items.length === 0 && directRows.length === 0'],
    ['{results.hasMore && (', '{(results.hasMore || directRows.length > resultLimit) && ('],
    ['    </div>\n  )\n}\n\n/**\n * Render the browsing region.', '    </HoverCardGroup>\n  )\n}\n\n/**\n * Render the browsing region.'],
    ['            <SearchResults\n              usePanelInfo=', '            <SearchResults\n              extension={extension}\n              usePanelInfo='],
  ]
  return search.reduce((value, [before, after]) => replaceExact(value, before, after, `Session groups search: ${before}`), source)
}
