import { useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react'
import { IconRefreshOutlineRegular, IconUsersOutlineRegular, Toast, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { ExternalSessionRow, FolderActions, SessionDelete, SessionRename, WorkspaceArchive } from './SidebarActions.tsx'
import { archiveWorkspace, deleteSession, sessionAction } from './chat-api.mts'
import { engineLabel } from './engine-catalog.mts'
import { EngineLogo } from './EngineHero.tsx'
import { hideNativeDraft, isVirtualGroup, mergeSidebarRows, normalizeCwdKey, preserveSessionGroupOrder, projectSidebarGroups, sidebarAgentRows, sidebarRowsForCwd, paintSidebarGroup, paintNativeRows, directWorkspaceStates, sessionGroupCandidates, sessionGroupsByCwd, sidebarRowVisible, virtualGroupKey, type createSidebarHistory, type DirectNode } from './sidebar-history.mts'
import { CreateSessionGroupAction, SessionGroupDialog, SessionGroupMembers, SessionGroupSection } from './SidebarSessionGroups.tsx'
import type { SessionMutation, Translate } from './SidebarActions.tsx'
import type { SessionSummary } from './chat-api.mts'
import type { createEngineCatalog } from './engine-catalog.mts'
import type { createNativeFailures } from './pet-failures.mts'
import type { createDirectStatusStore } from './direct-status-store.mts'
import type { createNavigation } from './navigation.mts'
import type { HandoffRequest } from './handoff-controller.mts'
import type { ArchiveFilter, HostRow, HostWorkspace, OrderBy, ProjectionOptions, Workspace } from './sidebar-history.mts'

type History = ReturnType<typeof createSidebarHistory>
type SectionProps = ComponentProps<typeof SessionGroupSection>
type Section = SectionProps['group'] & { key: string }
type Folder = { key: string; label: string; cwd?: string | null; directCwd?: string }
type Expand = (key: string, expanded: boolean) => void
type DialogTarget = ComponentProps<typeof SessionGroupDialog>['target']
type Move = Omit<Extract<DialogTarget, {action:'move'}>, 'action'>
type GroupTarget = (DialogTarget & { onSaved?(): void }) | { action: 'members'; group: SectionProps['group'] }
type ArchiveTarget = { name: string; cwd: string; count: number }
type RowProps = ComponentProps<typeof ExternalSessionRow>
type DraftNode = DirectNode<Pick<SessionSummary, 'id' | 'engine' | 'cwd' | 'title'> & { blank: true }> & { blank: true }
type Notice = { id: number; text: string; success: boolean }
export type SidebarServices = {
  history: History; engineSource: ReturnType<typeof createEngineCatalog>; navigation: ReturnType<typeof createNavigation>
  statusStore: ReturnType<typeof createDirectStatusStore>; nativeFailures: ReturnType<typeof createNativeFailures>
  panelId: string; openDirect(id: string): void; startDirect(engine: string, cwd: string): void
  startNative(workspaceId: string | undefined, cwd: string | undefined): Promise<boolean>; startGroupSession(engine: string, group: Section): Promise<boolean>
  requestHandoff(request: HandoffRequest): void; registerWorkspace(cwd: string): Promise<{workspaceId: string}>
  archiveRequest: { getSnapshot(): ArchiveTarget | null; subscribe(listener: () => void): () => void; set(next: ArchiveTarget | null): void }
}
type ProjectionProps = SidebarServices & {
  t: Translate; nativeSessions: Readonly<Record<string, HostRow>>; nativeWorkspaces: ReadonlyMap<string, Pick<Workspace, 'path'>>
  archivedNativeIds: ReadonlySet<string>; nativeGroupDraft: ProjectionOptions['nativeGroupDraft']; useWorkspaceAccess: SectionProps['useWorkspaceAccess']
  usePanelInfo(select: (info: {activePanelId?: string | null}) => boolean): boolean
}

export function SidebarRefresh({ history, t }: { history: History; t: Translate }) {
  const snapshot = useSyncExternalStore(history.subscribe, history.getSnapshot)
  const pending = snapshot.pending || snapshot.groupsPending
  const error = snapshot.error || snapshot.groupsError
  const label = t(snapshot.error ? 'sidebar.failed' : snapshot.groupsError ? 'sidebar.group.loadFailed' : 'sidebar.refresh')
  return <button type="button" className="dchat-sidebar-refresh" title={label} aria-label={label} data-error={error || undefined}
    aria-disabled={pending || undefined} onClick={() => { if (!pending) void history.refresh() }}>
    <IconRefreshOutlineRegular size={14} />
  </button>
}

export function useSidebarProjection({ history, statusStore, nativeFailures, nativeSessions, nativeWorkspaces, archivedNativeIds, nativeGroupDraft, navigation, openDirect, startDirect, startNative, startGroupSession, requestHandoff, usePanelInfo, useWorkspaceAccess, panelId, engineSource, registerWorkspace, archiveRequest, t }: ProjectionProps) {
  const { byCwd, sessionGroups, groupsReady } = useSyncExternalStore(history.subscribe, history.getSnapshot)
  const definitionsByCwd = useMemo(() => sessionGroupsByCwd(sessionGroups), [sessionGroups])
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const [agent, setAgent] = useState('all')
  const directOnly = agent.startsWith('engine:')
  const filteredCwds = useMemo(() => sidebarAgentRows(byCwd, agent), [byCwd, agent])
  const agentIds = useMemo(() => {
    const ids = new Set(engines.map(engine => engine.id))
    for (const rows of byCwd.values()) for (const row of rows) if (row.engine) ids.add(row.engine)
    if (directOnly) ids.add(agent.slice(7))
    return [...ids]
  }, [engines, byCwd, agent, directOnly])
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot)
  const target = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
  const active = usePanelInfo(info => info.activePanelId === panelId)
  const [expanded, setExpanded] = useState(() => new Set<string>())
  const [sessionGroupExpansion, setSessionGroupExpansion] = useState(() => new Map<string, boolean>())
  const [sessionGroupTarget, setSessionGroupTarget] = useState<GroupTarget | null>(null)
  const newlyCreatedGroup = useRef<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [renameTarget, setRenameTarget] = useState<SessionSummary | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null)
  const archiveTarget = useSyncExternalStore(archiveRequest.subscribe, archiveRequest.getSnapshot)
  const failures = useSyncExternalStore(nativeFailures.subscribe, nativeFailures.getSnapshot)
  const report = (text: string, success: boolean) => setNotice(old => ({ id: (old?.id ?? 0) + 1, text, success }))
  const copy = async (text: string) => {
    const copied = await writeClipboard(text).catch(() => false)
    report(t(copied ? 'sidebar.copied' : 'sidebar.copyFailed'), copied)
  }
  const updateSession: SessionMutation = async (row, action, data) => {
    await sessionAction(row.id, action, data)
    await history.refresh()
  }
  const removeSession = async (row: SessionSummary) => {
    const { deletedIds } = await deleteSession(row.id)
    const removed = new Set(deletedIds)
    history.remove(removed)
    navigation.forget(removed, row)
    void history.refresh()
    report(t('sidebar.deleted'), true)
  }
  const directDraft = active && !target.id && target.engine && target.cwd
    && (agent === 'all' || agent === 'engine:' + target.engine)
    ? { key: target.key || 'draft', engine: target.engine, cwd: target.cwd, groupId: target.groupId, title: t('new') }
    : null
  const setSessionGroupExpanded: Expand = (id, open) => setSessionGroupExpansion(current => (
    current.get(id) === open ? current : new Map(current).set(id, open)
  ))
  const createGroup = (group: Folder, setWorkspaceExpanded: Expand) => {
    const cwd = group.cwd || group.directCwd
    if (cwd) setSessionGroupTarget({ action: 'create', cwd, workspaceName: group.label, onSaved: () => setWorkspaceExpanded(group.key, true) })
  }
  const editingMembers = sessionGroupTarget?.action === 'members' ? sessionGroupTarget.group : null
  const candidates = useMemo(() => editingMembers ? sessionGroupCandidates(editingMembers,
    sidebarRowsForCwd(definitionsByCwd, editingMembers.cwd), sidebarRowsForCwd(byCwd, editingMembers.cwd), nativeSessions, nativeWorkspaces, archivedNativeIds)
    .map(row => ({...row, engine: row.kind === 'native' ? t('engine.native') : engineLabel(engines, row.engine ?? '')})) : [],
    [editingMembers, definitionsByCwd, byCwd, nativeSessions, nativeWorkspaces, archivedNativeIds, engines, t])
  const folderEngineFor = (rows: readonly SessionSummary[]) => {
    if (directOnly) return agent.slice(7)
    const installed = engines.filter(item => item.status?.installed !== false)
    return navigation.preferredEngine(engines) ?? rows.find(row => installed.some(item => item.id === row.engine))?.engine
      ?? installed[0]?.id ?? rows[0]?.engine
  }
  const moveGroup = (target: Move) => setSessionGroupTarget({ ...target, action: 'move' })
  const activeId = active ? (target.id ? `direct-chat:session:${target.id}` : (directDraft ? `direct-chat:draft:${directDraft.key}` : undefined)) : undefined
  const extension = {
    agent,
    directOnly,
    setAgent,
    agentItems: [
      { type: 'separator', id: 'agent-separator' },
      { type: 'label', id: 'agent-label', text: t('sidebar.agentFilter') },
      { id: 'agent:all', label: t('sidebar.allAgents'), icon: <IconUsersOutlineRegular size={16} /> },
      { id: 'agent:native', label: t('engine.native'), icon: <EngineLogo engine={null} size={16} /> },
      ...agentIds.map(id => {
        const engine = engines.find(item => item.id === id)
        const label = engine?.label || id
        return { id: 'agent:engine:' + id, label, icon: <EngineLogo engine={id} label={label} icon={engine?.meta?.icon} size={16} /> }
      }),
    ],
    activeId,
    definitionsByCwd,
    moveGroup,
    preserveSessionGroupOrder,
    groups: (groups: readonly HostWorkspace[], workspaces: readonly Workspace[], expandedGroups: readonly string[], filter: ArchiveFilter, orderBy: OrderBy,
      { current, revealSessionId, ungroupedKey }: { current?: string | null; revealSessionId?: string; ungroupedKey: string }) => {
      const nativeGroups = directOnly
        ? groups.filter(group => group.workspaceId !== undefined).map(group => ({ ...group, sessions: [], foldedMembers: [], sessionCount: 0, latestSessionUpdate: 0, containsCurrent: false }))
        : groups
      const activeDirectId = active ? target.id : undefined
      const projected = projectSidebarGroups(nativeGroups, workspaces, expandedGroups, expanded, filteredCwds, filter, t('cwd.default'), active, orderBy, directDraft, {
        definitionsByCwd, groupExpansion: sessionGroupExpansion, nativeGroupDraft, showEmpty: agent === 'all', currentId: current ?? activeId, revealSessionId, ungroupedKey,
      })
      const directStates = directWorkspaceStates(statusSnapshot.list, byCwd, agent, filter, activeDirectId)
      return projected.map(group => paintSidebarGroup(group, failures, directStates, t('sidebar.status.error'), statusSnapshot.byId, activeDirectId))
    },
    flat: (rows: HostWorkspace['sessions'], filter: ArchiveFilter, query = '') => mergeSidebarRows(directOnly ? [] : paintNativeRows(hideNativeDraft(rows, active), failures, t('sidebar.status.error')),
      [
        ...(directDraft && filter !== 'only' && !query ? [{ id: directDraft.key, engine: directDraft.engine, cwd: directDraft.cwd, title: directDraft.title, blank: true, updatedAt: 0 }] : []),
        ...[...filteredCwds.values()].flat().filter(row => sidebarRowVisible(row, filter) &&
          (!query || [row.title, row.cwd, row.id, row.sessionGroup?.name].some(value => value?.toLowerCase().includes(query.toLowerCase())))),
      ]),
    expandGroup(key: string, open: boolean) {
      if (!isVirtualGroup(key)) return false
      setExpanded(current => {
        if (current.has(key) === open) return current
        const next = new Set(current)
        if (open) next.add(key)
        else next.delete(key)
        return next
      })
      return true
    },
    renderRegisteredGroupAction: (group: Folder, css: SectionProps['css'], setWorkspaceExpanded: Expand) => groupsReady && group.cwd
      ? <CreateSessionGroupAction className={css.iconButton} t={t} onClick={() => createGroup(group, setWorkspaceExpanded)} /> : null,
    renderSessionGroup: (group: Section, css: SectionProps['css'], children: ReactNode, onCollapse: () => void) => <SessionGroupSection key={group.key} group={group}
      revealRef={newlyCreatedGroup.current === group.id && !sessionGroupTarget ? button => {
        if (!button) return
        newlyCreatedGroup.current = null
        button.focus({preventScroll:true}); button.scrollIntoView({block:'nearest'})
      } : undefined}
      css={css} edit={setSessionGroupTarget} useWorkspaceAccess={useWorkspaceAccess} t={t}
      start={async () => {
        const engine = group.workspaceId === undefined ? folderEngineFor(sidebarRowsForCwd(byCwd, group.cwd)) : navigation.preferredEngine(engines)
        try {
          if (await startGroupSession(engine ?? 'native', group)) setSessionGroupExpanded(group.id, true)
        } catch (error) { report(error instanceof Error && error.message || t('sidebar.newSessionFailed'), false) }
      }}
      toggle={() => {
        setSessionGroupExpanded(group.id, !group.expanded)
        if (group.expanded) onCollapse()
      }}>{children}</SessionGroupSection>,
    revealSessionGroup: (group: Folder, section: Section | undefined, setWorkspaceExpanded: Expand) => {
      if (!section) return
      setSessionGroupExpanded(section.id, true)
      setWorkspaceExpanded(group.key, true)
    },
    renderRow: (node: DraftNode | RowProps['node'], css: RowProps['css'], compactTime: string, formatTime: RowProps['formatTime']) => {
      if (node.blank) {
        return <div key={node.id} role="treeitem" tabIndex={0} data-row-key={`session:${node.id}`} data-direct-row=""
          className={[css.sessionRow, css.selected].filter(Boolean).join(' ')} aria-selected={true}>
          <span className={`${css.slot} dchat-sidebar-slot`} aria-hidden="true">
            <EngineLogo engine={node.directChat.engine} label={engineLabel(engines, node.directChat.engine)} size={14} />
          </span>
          <span className={css.title}>{node.directChat.title || t('new')}</span>
        </div>
      }
      const isRowActive = active && node.directChat.id === target.id
      const live = !node.archived ? statusSnapshot.byId.get(node.directChat.id) : undefined
      const liveState = (live?.state === 'done' || live?.state === 'error') && isRowActive ? undefined : live?.state
      const row = node.directChat
      const rowGroups = sidebarRowsForCwd(definitionsByCwd, row.cwd)
      const currentId = rowGroups.find(group => group.id === row.sessionGroup?.id)?.id ?? null
      return <ExternalSessionRow key={node.id}
        node={node} css={css} label={engineLabel(engines, node.directChat.engine)} compactTime={compactTime} formatTime={formatTime}
        active={isRowActive} liveState={liveState} openDirect={openDirect} updateSession={updateSession}
        handoff={requestHandoff} rename={setRenameTarget} confirmDelete={setDeleteTarget} copy={copy} report={report} t={t}
        moveGroup={rowGroups.length ? () => moveGroup({ kind: 'direct', sessionId: row.id, cwd: row.cwd, currentId }) : undefined} />
    },
    renderFolderActions: (group: Folder, css: RowProps['css'], setGroupExpanded: Expand) => {
      const cwd = group.directCwd
      if (cwd === undefined) return null
      const rows = sidebarRowsForCwd(byCwd, cwd)
      const archivableCount = rows.filter(row => !row.archived && row.archiveMode !== 'unsupported').length
      const folderEngine = folderEngineFor(rows)
      const startNativeInFolder = async () => {
        try {
          await startNative(undefined, cwd)
          navigation.selectNative()
        } catch (error) {
          report(error instanceof Error && error.message || t('sidebar.newSessionFailed'), false)
        }
      }
      const startDirectInFolder = () => {
        const chosen = folderEngine
        if (chosen) {
          startDirect(chosen, cwd)
          return
        }
        void startNativeInFolder()
      }
      return <FolderActions path={cwd} name={group.label} css={css} archivableCount={archivableCount}
        canStartDirect={Boolean(folderEngine)} canStartNative
        newDirect={startDirectInFolder}
        newNative={startNativeInFolder}
        copy={copy} archiveAll={() => archiveRequest.set({ cwd, name: group.label, count: archivableCount })}
        createGroup={groupsReady && group.directCwd ? () => createGroup(group, setGroupExpanded) : undefined}
        register={async () => {
          try {
            const workspace = await registerWorkspace(cwd)
            setGroupExpanded(workspace.workspaceId, true)
            report(t('sidebar.registered'), true)
          } catch (error) {
            report(error instanceof Error && error.message || t('sidebar.registerFailed'), false)
          }
        }} t={t} />
    },
  }
  const dialogs = <>
    {sessionGroupTarget?.action === 'members' ? <SessionGroupMembers group={sessionGroupTarget.group} candidates={candidates} t={t} close={() => setSessionGroupTarget(null)}
      change={async input => { await history.changeGroup(input); setSessionGroupExpanded(sessionGroupTarget.group.id, true) }} /> : sessionGroupTarget && <SessionGroupDialog target={sessionGroupTarget}
      groups={sidebarRowsForCwd(definitionsByCwd, 'cwd' in sessionGroupTarget ? sessionGroupTarget.cwd : sessionGroupTarget.group.cwd)} close={() => setSessionGroupTarget(null)} t={t}
      save={async input => {
        const knownIds = new Set(history.getSnapshot().sessionGroups.map(group => group.id))
        const groups = await history.changeGroup(input)
        sessionGroupTarget.onSaved?.()
        if (input.action === 'create') {
          const created = groups.find(group => !knownIds.has(group.id) && group.name === input.name.normalize('NFC')
            && normalizeCwdKey(group.cwd) === normalizeCwdKey(input.cwd))
          if (created) { newlyCreatedGroup.current = created.id; setAgent('all'); setSessionGroupExpanded(created.id, true) }
        }
        if (input.action === 'move' && input.groupId) {
          setSessionGroupExpanded(input.groupId, true)
          if (input.kind === 'native') extension.expandGroup(virtualGroupKey(normalizeCwdKey(input.cwd)), true)
        }
      }} />}
    {renameTarget && <SessionRename key={renameTarget.id} row={renameTarget}
      save={title => updateSession(renameTarget, 'rename', renameTarget.renameMode === 'local' ? { title, mode:'local' } : { title })} close={() => setRenameTarget(null)} t={t} />}
    {deleteTarget && <SessionDelete key={deleteTarget.id}
      name={deleteTarget.title || engineLabel(engines, deleteTarget.engine)}
      remove={() => removeSession(deleteTarget)} close={() => setDeleteTarget(null)} t={t} />}
    {archiveTarget && <WorkspaceArchive key={archiveTarget.cwd}
      name={archiveTarget.name} count={archiveTarget.count}
      hasLocalArchive={sidebarRowsForCwd(byCwd, archiveTarget.cwd).some(row => !row.archived && row.archiveMode === 'local')}
      archive={async () => {
        const result = await archiveWorkspace(archiveTarget.cwd)
        await history.refresh()
        const archivedCount = result?.archivedIds?.length ?? 0
        const skipped = (result?.skippedActive ?? 0) + (result?.skippedUnsupported ?? 0)
        if (archivedCount > 0 && skipped === 0) report(t('sidebar.archivedFolder', { count: archivedCount }), true)
        else if (archivedCount > 0) report(t('sidebar.archivedFolderPartial', { count: archivedCount, skipped }), true)
        else report(t('sidebar.archiveFolderNone'), false)
      }} close={() => archiveRequest.set(null)} t={t} />}
    {notice && <Toast key={notice.id} text={notice.text} tone={notice.success ? 'success' : undefined}
      onDone={() => setNotice(null)} />}
  </>
  return { extension, dialogs }
}
