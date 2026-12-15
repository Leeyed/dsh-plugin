import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { DockLayout, activeDockPaneId, dockPaneIds, findTabPane, getPane } from '@deepseek-ai/dsh-client-ui-dockkit'
import {
  Button, FileTypeIcon, GuideArtworkBrowser, GuideArtworkFiles,
  IconGlobeOutlineRegular, IconListPenOutlineRegular, IconPanelLeftOutlineRegular, IconRefreshOutlineRegular, Input,
  MarkdownDelegateProvider, MarkdownText, PluginArtworkTerminal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { ComponentProps, CSSProperties, FormEvent, ReactNode } from 'react'
import type { PaneId, TabId, TabRecord } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { ContextMenus, UseContextMenu } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { SidebarRightGuideBox } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tab-registry.ts'
import type { SidebarRightTabActions } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/contract/slots.ts'
import type { createWorkspaceSidebar } from './workspace-sidebar.ts'
import type { WorkspaceController } from './workspace-diff-view.mts'
import type { FileRequest, PlanRequest, TabDetails } from './workspace-sidebar-storage.mts'
import { normalizeMarkdownFileUrls } from './file-references.mts'
import { useWorkspaceMarkdown } from './workspace-markdown.mts'
import { GUIDE_KIND, pageAddress } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/contract/seed.ts'
import { dockLabels } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/labels.ts'
import { en as rightbarEn, zh as rightbarZh } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/locales.ts'
import panelStyles from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/SidebarRight.module.css'
import { PanelChrome } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/SidebarRight.tsx'
import { canCloseTab, type OpenContentIntent } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/stores.ts'
import { GuideBody } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tabs/guide/GuideBody.tsx'
import { GuideTitle } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/tabs/guide/GuideTitle.tsx'
import { TerminalIcon } from '@deepseek-ai/dsh-client-ui-sidebar-terminal/src/client/TerminalIcon.tsx'
import { WorkspaceFiles, filesCopy } from './FilePreview.tsx'
import { ForgeChanges, type ForgeChangesTranslate } from './ForgeChanges.tsx'
import { workspaceFileLocation, workspaceSessionKey, workspaceTabMenuGroup } from './workspace-diff-view.mts'
import { terminalsToRestore, workspaceTerminalIds } from './workspace-sidebar-storage.mts'
import { createTerminal, listTerminals, newTerminalIdentity } from './terminal-session.mts'
import { RightbarTerminal } from './RightbarTerminal.tsx'

const workspaceTabTarget = 'direct-chat-tab'
declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    [workspaceTabTarget]: { sessionKey: string; paneId: PaneId; tabId: TabId }
  }
}

type Translate = (key: string, params?: Record<string, unknown>) => string
type Controls = { controller: WorkspaceController; t: Translate }
type Target = NonNullable<ReturnType<WorkspaceController['getSnapshot']>['target']>
export type WorkspacePaneProps = Controls & {
  workspaceSidebar: ReturnType<typeof createWorkspaceSidebar>
  layout?: { openRightbar(push: boolean, fullscreen: boolean): void; closeRightbar(): void }
  panelSource: { subscribe(callback: () => void): () => void; getSnapshot(): { activePanelId?: string | null } }
  panelId: string
  width?: number
  viewportWidth?: number
  canShow?: boolean
  terminalHost: ComponentProps<typeof RightbarTerminal>['terminalHost']
  forgeT: ForgeChangesTranslate
  contextMenus: ContextMenus
  useContextMenu: UseContextMenu
}
type TabOptions = Pick<OpenContentIntent, 'paneId' | 'replaceTab' | 'destination'> & Pick<TabDetails, 'requested'>
type ContentOptions = TabOptions & { termId?: string; title?: string }
type VisiblePreview = {
  sessionKey?: string
  view?: string
  requestedFile?: FileRequest | null
  requestedPlan?: PlanRequest | null
  requestedDirectory?: ReturnType<WorkspaceController['getDirectoryRequest']>
}
const empty: never[] = []
const guideFallback = (_seat: string, _props: unknown, options?: { fallback?: ReactNode }) => options?.fallback
const selectEmpty = <T,>(select: (values: never[]) => T) => select(empty)
const selectFalse = <T,>(select: (value: boolean) => T) => select(false)

// The shipped guide only reads these fields when its optional entry actions are off.
type GuideProps = Pick<ComponentProps<typeof GuideBody>, 'useGuideEntries' | 'useShortcuts' | 'useEntryPins' |
  'useEntryActions' | 'renderSlot' | 'renderSlotChain' | 't'> & {
  useTabInfo(): { tab: { actions: Pick<SidebarRightTabActions, 'openTab' | 'close'> } }
}
const WorkspaceGuide = GuideBody as (props: GuideProps) => ReactNode
const WorkspaceGuideTitle = GuideTitle as (props: { useTabInfo(): { tab: Pick<TabRecord, 'title'> } }) => ReactNode

export function WorkspaceDiff({ controller, t }: Controls) {
  const { open, view } = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const changesLabel = t('diff.title')
  const sidebarLabel = t('files.sidebar')
  const changesOpen = open && view === 'changes'
  return <>
    <Tooltip label={changesLabel} side="bottom">
      <Button size="sm" className="dchat-diff-icon" aria-label={changesLabel} aria-pressed={changesOpen}
        aria-controls={changesOpen ? 'dchat-workspace-diff' : undefined} onClick={controller.toggle}>
        <IconListPenOutlineRegular size={16} />
      </Button>
    </Tooltip>
    <Tooltip label={sidebarLabel} side="bottom">
      <Button size="sm" className="dchat-files-icon" aria-label={sidebarLabel} aria-pressed={open}
        aria-controls={open ? 'dchat-workspace-diff' : undefined}
        onClick={() => open ? controller.close() : controller.openGuide()}>
        <IconPanelLeftOutlineRegular size={16} className="dchat-rightbar-toggle-icon" />
      </Button>
    </Tooltip>
  </>
}

function workspaceTabTitle(kind: string, t: Translate, requested?: TabDetails['requested']) {
  switch (kind) {
    case GUIDE_KIND: return t('tab.guide.title')
    case 'files': return t('files.title')
    case 'changes': return t('diff.title')
    case 'plan': return (requested && 'title' in requested && requested.title) || t('planReview.title')
    case 'terminal': return t('guide.terminalTabTitle')
    case 'browser': return t('guide.browserTitle')
    default: return requested && 'path' in requested && requested.path.split(/[/\\\\]/).at(-1) || t('files.preview')
  }
}

export function WorkspaceDiffPane({
  controller, workspaceSidebar, layout, panelSource, panelId, width, viewportWidth = 0, canShow, terminalHost, forgeT, t,
  contextMenus, useContextMenu,
}: WorkspacePaneProps) {
  const { open, view, file, target, layoutSeat } = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const { activePanelId } = useSyncExternalStore(panelSource.subscribe, panelSource.getSnapshot)
  const menuSource = contextMenus.active
  const menuTarget = useSyncExternalStore(menuSource.subscribe, menuSource.getSnapshot)
  const { getTriggerProps } = useContextMenu()
  const sessionKey = workspaceSessionKey(target)
  const sessionId = target?.id
  const sidebar = workspaceSidebar.get(sessionKey, sessionId)
  const { dock, details, closing, creating } = sidebar
  const { bySession } = useSyncExternalStore(dock.subscribe, dock.getSnapshot)
  const tabDetails = useSyncExternalStore(details.subscribe, details.getSnapshot)
  const [terminalError, setTerminalError] = useState<{ sessionKey: string; message: string } | null>(null)
  const [expanded, setExpanded] = useState(false)
  const previousView = useRef<VisiblePreview>({})
  const titleId = useId()
  const fallback = layout === undefined
  const activeSeat = activePanelId === panelId && (fallback ? !layoutSeat : layoutSeat)
  const shown = open && activeSeat
  const autoFullscreen = !fallback && (!canShow || viewportWidth < 768)
  const fullscreen = !fallback && (expanded || autoFullscreen)
  const requested = target && target.id === file?.id ? file.requested : null
  const requestedFile = view === 'files' && requested && 'path' in requested ? requested : null
  const requestedPlan = view === 'plan' && requested && 'planKey' in requested ? requested : null
  const dirReq = controller.getDirectoryRequest?.()
  const requestedDirectory = view === 'files' && !requestedFile && dirReq && dirReq.id === target?.id && dirReq.cwd === target?.cwd ? dirReq : null
  const surface = bySession[sessionKey]
  const actions = dock.actions
  const readSurface = useCallback(() => dock.getSnapshot().bySession[sessionKey], [dock, sessionKey])

  const updateTabDetails = useCallback((tabId: TabId, patch: TabDetails) => {
    if (readSurface()?.layout.tabs[tabId]) details.update(tabId, patch)
  }, [details, readSurface])

  const openContent = useCallback((kind: string, { paneId, replaceTab, requested, destination, termId, title }: ContentOptions = {}) => {
    const current = readSurface()?.layout
    if (!current) return
    const activePane = getPane(current, activeDockPaneId(current))
    const pane = paneId && current.nodes[paneId]?.kind === 'pane' ? getPane(current, paneId) : activePane
    const dockPane = pane.host === 'dock' ? pane : activePane
    const active = dockPane.activeTabId && current.tabs[dockPane.activeTabId]
    const replace = replaceTab ?? (active?.kind === GUIDE_KIND ? active.id : undefined)
    let contentId = kind
    if (requested) {
      contentId = 'planKey' in requested
        ? 'plan:' + requested.planKey
        : requested.attachmentId
          ? 'attachment:' + requested.attachmentId
          : 'file:' + requested.path
    }
    if (kind === 'terminal') {
      if (!termId) return
      contentId = termId
    }
    let openedTab: TabId | undefined
    actions.openContent(sessionKey, {
      kind, contentId, title: title || workspaceTabTitle(kind, t, requested),
      paneId: dockPane.id, replaceTab: replace, destination,
      revealIfOpened: kind !== 'browser',
    }, tabId => { openedTab = tabId })
    if (requested && openedTab && (!destination || !current.tabs[openedTab])) {
      updateTabDetails(openedTab, { requested })
    }
    if (destination === 'float' && openedTab) {
      const floated = findTabPane(readSurface().layout, openedTab)
      if (current.floats.includes(floated.id)) return openedTab
      const rect = floated.rect
      if (!rect) return openedTab
      const width = Math.min(rect.width, window.innerWidth)
      const height = Math.min(rect.height, window.innerHeight)
      const x = Math.min(rect.x, window.innerWidth - width)
      const y = Math.min(rect.y, window.innerHeight - height)
      if (width !== rect.width || height !== rect.height || x !== rect.x || y !== rect.y) {
        actions.resizeFloat(sessionKey, floated.id, { x, y, width, height })
      }
    }
    return openedTab
  }, [actions, sessionKey, readSurface, t, updateTabDetails])

  const retireTerminal = closing.close
  const closingIds = useSyncExternalStore(closing.subscribe, closing.getSnapshot)

  const openTab = useCallback((kind: string, options: TabOptions = {}) => {
    if (kind !== 'terminal') return openContent(kind, options)
    if (!sessionId) return
    const request = options.replaceTab ?? options.paneId ?? ''
    if (creating.has(request)) return
    const termId = 'terminal:' + newTerminalIdentity()
    creating.set(request, termId)
    setTerminalError(null)
    void createTerminal(sessionId, termId).then(async terminal => {
      const replaced = options.replaceTab && readSurface()?.layout.tabs[options.replaceTab]
      let replaceTab = options.replaceTab
      if (replaced?.kind === 'terminal') {
        try { await retireTerminal(replaced.contentId) } catch (error) {
          setTerminalError({ sessionKey, message: error instanceof Error ? error.message : String(error) })
          replaceTab = undefined
        }
      }
      openContent('terminal', { ...options, replaceTab, termId, title: terminal?.title })
    }).catch(error => {
      setTerminalError({ sessionKey, message: error.message })
    }).finally(() => creating.delete(request))
  }, [creating, openContent, readSurface, retireTerminal, sessionId, sessionKey])

  useEffect(() => {
    if (!activeSeat || !sessionId) return
    workspaceSidebar.track(sidebar)
    const abort = new AbortController()
    const remembered = workspaceTerminalIds(readSurface()?.layout.tabs)
    if (remembered.length) controller.revealRestoredTerminals(sessionKey)
    const alreadySeen = [...remembered, ...closing.getSnapshot(), ...creating.values()]
    void listTerminals(sessionId, abort.signal).then(terminals => {
      if (abort.signal.aborted || workspaceSessionKey(controller.getSnapshot().target) !== sessionKey) return
      const previous = readSurface()?.layout
      const restored = terminalsToRestore(terminals, previous?.tabs, [...alreadySeen, ...closing.getSnapshot(), ...creating.values()])
      if (!restored.length) return
      const activeTab = previous && getPane(previous, previous.activePaneId).activeTabId
      actions.setExpanded(sessionKey, true)
      for (const { id, title } of restored) openContent('terminal', { termId: id, title })
      const updated = readSurface().layout
      if (activeTab && updated.tabs[activeTab]) actions.focusTab(sessionKey, activeTab)
      controller.revealRestoredTerminals(sessionKey)
    }).catch(() => {})
    return () => abort.abort()
  }, [actions, activeSeat, closing, controller, creating, openContent, readSurface, sessionId, sessionKey, sidebar, workspaceSidebar])

  useLayoutEffect(() => {
    if (!shown) return
    const previous = previousView.current
    previousView.current = { sessionKey, view, requestedFile, requestedPlan, requestedDirectory }
    const tabs = readSurface()?.layout.tabs
    const hadTabs = tabs !== undefined && Object.keys(tabs).length > 0
    actions.setExpanded(sessionKey, true)
    if (requestedPlan) {
      if (!hadTabs || previous.requestedPlan !== requestedPlan) openTab('plan', { requested: requestedPlan })
    } else if (requestedFile) {
      if (!hadTabs || previous.requestedFile !== requestedFile) openTab('file', { requested: requestedFile })
    } else if (requestedDirectory) {
      if (!hadTabs || previous.requestedDirectory !== requestedDirectory) {
        const filesTab = openTab('files')
        if (filesTab) updateTabDetails(filesTab, { location: requestedDirectory.location })
      }
    } else if ((view === 'changes' || view === 'files') && (!hadTabs ||
      (previous.sessionKey === sessionKey && (previous.view !== view || previous.requestedFile || previous.requestedPlan)))) {
      openTab(view)
    }
  }, [shown, view, requestedFile, requestedPlan, requestedDirectory, sessionKey, readSurface, actions, openTab, updateTabDetails])

  useLayoutEffect(() => {
    if (shown && layout) layout.openRightbar(Boolean(canShow) && !autoFullscreen, fullscreen)
  }, [shown, canShow, autoFullscreen, fullscreen, layout])
  useLayoutEffect(() => {
    if (!shown || !layout) return
    return () => layout.closeRightbar()
  }, [shown, layout])


  const closeTab = useCallback((tabId: TabId) => {
    const current = readSurface()
    if (!current || !canCloseTab(current, tabId)) return
    const tab = current.layout.tabs[tabId]
    const remove = () => {
      actions.closeTab(sessionKey, tabId)
      if (!readSurface().layout.expanded && workspaceSessionKey(controller.getSnapshot().target) === sessionKey) {
        controller.close()
      }
    }
    if (tab.kind !== 'terminal') {
      remove()
      return
    }
    if (closing.getSnapshot().has(tab.contentId)) return
    setTerminalError(null)
    void retireTerminal(tab.contentId).then(() => {
      if (readSurface()?.layout.tabs[tabId]?.contentId === tab.contentId) remove()
    }, error => setTerminalError({ sessionKey, message: error.message }))
  }, [actions, controller, sessionKey, readSurface, retireTerminal, closing])

  useEffect(() => {
    if (!shown || !contextMenus) return
    const dispose = contextMenus.register({
      id: 'direct-chat.tabs',
      target: workspaceTabTarget,
      order: 100,
      resolve: captured => {
        const getGroup = () => {
          const current = controller.getSnapshot()
          if (!current.open || workspaceSessionKey(current.target) !== captured.sessionKey || captured.sessionKey !== sessionKey) return null
          return workspaceTabMenuGroup(readSurface(), captured.paneId, captured.tabId)
        }
        const group = getGroup()
        if (!group) return []
        const closable = canCloseTab(readSurface(), captured.tabId)
        if (!closable && group.others.length === 0) return []
        const closeMany = (property: 'others' | 'right') => {
          for (const id of getGroup()?.[property] ?? []) closeTab(id)
        }
        return [
          {
            id: 'close', label: t('menu.close'), icon: { key: 'sidebar.close' },
            disabled: !closable,
            run: () => { if (getGroup()) closeTab(captured.tabId) },
          },
          { id: 'others', label: t('menu.closeOthers'), disabled: group.others.length === 0, run: () => closeMany('others') },
          ...(group.right.length ? [{ id: 'right', label: t('menu.closeRight'), run: () => closeMany('right') }] : []),
        ]
      },
    })
    return () => {
      if (contextMenus.active.getSnapshot()?.kind === workspaceTabTarget) contextMenus.close()
      dispose()
    }
  }, [shown, contextMenus, controller, sessionKey, readSurface, closeTab, t])

  const panelRef = useRef<HTMLElement>(null)
  // Closing the last tab immediately empties the store, including after an
  // async terminal close. Slide the last rendered dock out, inert, without
  // delaying the close or restoring any tab to the store.
  const live = surface?.layout
  const [frame, setFrame] = useState<{ sessionKey: string; layout: typeof live; details: typeof tabDetails } | null>(null)
  if (shown && live?.expanded && (frame?.sessionKey !== sessionKey || frame.layout !== live || frame.details !== tabDetails)) {
    setFrame({sessionKey, layout:live, details:tabDetails})
  }
  const exit = activeSeat && !shown && !live?.expanded && frame?.sessionKey === sessionKey ? frame : null
  const dockLayout = exit ? { ...exit.layout, expanded:false } : live
  const canRender = activeSeat && Boolean(dockLayout)
  // Like SidebarPanel, mark each opening so a freshly seeded tab gets the
  // host's @starting-style even when the panel itself stayed mounted.
  const [wasShown, setWasShown] = useState(false)
  const [opening, setOpening] = useState(false)
  if (wasShown !== shown) {
    setWasShown(shown)
    setOpening(shown)
  }

  useEffect(() => {
    if (frame && !exit && (!shown || frame.sessionKey !== sessionKey)) setFrame(null)
    if (!opening && !exit && !(expanded && !shown)) return
    const slides = panelRef.current?.getAnimations({ subtree: true }).filter(animation =>
      'transitionProperty' in animation && animation.transitionProperty === 'transform') ?? []
    let cancelled = false
    const settle = () => {
      if (cancelled) return
      setOpening(false)
      if (!shown) {
        setFrame(null)
        setExpanded(false)
      }
    }
    if (slides.length) void Promise.allSettled(slides.map(slide => slide.finished)).then(settle)
    else settle()
    return () => { cancelled = true }
  }, [shown, opening, expanded, frame, exit, sessionKey, canRender])

  if (!canRender || !dockLayout || !target) return null
  const close = controller.close
  const detailsFor = (tabId: TabId) => (exit?.details ?? tabDetails)[tabId] ?? {}
  const duplicateTab = (tabId: TabId) => {
    const tab = dockLayout.tabs[tabId]
    if (!tab) return
    if (tab.kind === 'terminal') {
      openTab('terminal', { paneId: findTabPane(dockLayout, tabId).id })
      return
    }
    actions.duplicateTab(sessionKey, tabId)
    const copied = Object.values<TabRecord>(readSurface().layout.tabs).find(tab => !dockLayout.tabs[tab.id])?.id
    if (copied) updateTabDetails(copied, detailsFor(tabId))
  }
  const guideEntries: SidebarRightGuideBox[] = ([
    [ 'files', GuideArtworkFiles, 'files.title', 'guide.filesDesc' ],
    [ 'terminal', PluginArtworkTerminal, 'guide.terminalTitle', 'guide.terminalDesc' ],
    [ 'changes', IconListPenOutlineRegular, 'diff.title', 'guide.changesDesc' ],
    [ 'browser', GuideArtworkBrowser, 'guide.browserTitle', 'guide.browserDesc' ],
  ] as const).map(([kind, icon, title, description], order) => ({
    id: kind, kind, order, providerId: 'dsh-direct-chat', icon, title: () => t(title), description: () => t(description),
  }))
  const renderTabTitle = (tab: TabRecord) => {
    const details = detailsFor(tab.id)
    const title = details.title || (tab.kind === 'terminal' && tab.title) || workspaceTabTitle(tab.kind, t, details.requested)
    switch (tab.kind) {
      case GUIDE_KIND: return <WorkspaceGuideTitle useTabInfo={() => ({ tab: { title } })} />
      case 'files': return <><FileTypeIcon kind="folder" size={14} />{title}</>
      case 'changes': return <><IconListPenOutlineRegular size={14} />{title}</>
      case 'plan': return <><FileTypeIcon kind="markdown" size={14} />{title}</>
      case 'terminal': return <><TerminalIcon />{closingIds.has(tab.contentId) ? <span role="status">{t('guide.terminalClosing')}</span> : title}</>
      case 'browser': return <><IconGlobeOutlineRegular size={14} />{title}</>
      default: return <><FileTypeIcon path={details.requested && 'path' in details.requested ? details.requested.path : ''} size={14} />{title}</>
    }
  }
  const renderTabBody = (tab: TabRecord, details: TabDetails, paneId: PaneId) => {
    const preview = details.requested
    switch (tab.kind) {
      case GUIDE_KIND:
        return <WorkspaceGuide useTabInfo={() => ({ tab: { actions: {
          openTab: kind => openTab(kind, { paneId, replaceTab: tab.id }),
          close: () => {
            // A reveal in another pane leaves this pane usable when it only has the guide.
            const current = readSurface().layout
            if (!creating.has(tab.id) && current.tabs[tab.id] && getPane(current, paneId).tabs.length > 1) closeTab(tab.id)
          },
        } } })} useGuideEntries={select => select(guideEntries)} useShortcuts={selectEmpty}
          useEntryPins={selectEmpty} useEntryActions={selectFalse}
          renderSlot={guideFallback} renderSlotChain={guideFallback} t={t} />
      case 'files':
        return <WorkspaceFiles location={details.location} getTriggerProps={getTriggerProps} target={target} selected={null} controller={controller} t={t}
          selectedPath={requestedFile?.path}
          openIn={(path, destination) => {
            const current = controller.getSnapshot()
            if (current.open && workspaceSessionKey(current.target) === sessionKey) {
              openTab('file', { requested: { path }, destination })
            }
          }} />
      case 'file':
        return preview && 'path' in preview && <WorkspaceFiles target={target} selected={preview} selectedPath={preview.path}
          onDirectory={resolvedPath => {
            const location = workspaceFileLocation(target.cwd, resolvedPath, { expandSelf: true })
            if (!location) return false
            const current = readSurface()?.layout
            if (!current?.tabs[tab.id]) return false
            const pane = getPane(current, paneId)
            const existing = pane.tabs.find(id => current.tabs[id]?.kind === 'files')
            let filesTab = existing
            if (existing) {
              actions.focusTab(sessionKey, existing)
              if (tab.id !== existing) actions.closeTab(sessionKey, tab.id)
            } else {
              actions.openContent(sessionKey, {
                kind: 'files', contentId: pageAddress('files'), title: t('files.title'), paneId,
                replaceTab: tab.id,
              }, id => { filesTab = id })
            }
            if (filesTab) updateTabDetails(filesTab, { location: { ...location, token: Date.now() + Math.random() } })
            return true
          }}
          controller={{ ...controller, browseFiles: () => {
            const current = readSurface()?.layout
            if (!current?.tabs[tab.id]) return
            const pane = getPane(current, paneId)
            const existing = pane.tabs.find(id => current.tabs[id]?.kind === 'files')
            let filesTab = existing
            if (existing) actions.focusTab(sessionKey, existing)
            else actions.openContent(sessionKey, {
              kind: 'files', contentId: pageAddress('files'), title: t('files.title'), paneId,
              replaceTab: pane.host === 'float' ? tab.id : undefined,
            }, id => { filesTab = id })
            if (filesTab) updateTabDetails(filesTab, { location: preview.attachmentId ? null
              : workspaceFileLocation(target.cwd, preview.path) })
          }, closeIfOverlay: () => { if (fullscreen || fallback) close() } }} t={t} />
      case 'plan':
        return preview && 'planKey' in preview && <PlanSidebarPreview plan={preview} target={target} controller={controller} t={t} />
      case 'changes':
        return <ForgeChanges target={target} controller={controller} t={forgeT} onQuote={format => {
          if (!controller.addReviewToInput(target, format)) return false
          if (fullscreen || fallback) close()
          return true
        }} />
      case 'terminal':
        return <RightbarTerminal id={target?.id} termId={tab.contentId} initialCwd={target?.cwd} terminalHost={terminalHost}
          onTitle={title => updateTabDetails(tab.id, { title })}
          onReplaceTerminal={() => openTab('terminal', { paneId, replaceTab: tab.id })} t={t} />
      case 'browser':
        return <RightbarBrowser tab={details} t={t} onNavigate={url => updateTabDetails(tab.id, { url })} />
      default:
        return null
    }
  }
  const renderTab = (tab: TabRecord) => {
    const details = detailsFor(tab.id)
    const paneId = findTabPane(dockLayout, tab.id).id
    return <div className={panelStyles.tabBody} data-sidebar-right-tab={tab.id}>{renderTabBody(tab, details, paneId)}</div>
  }

  return <aside ref={panelRef} id="dchat-workspace-diff" className={panelStyles.panel + ' dchat-diff-pane'}
    data-sidebar-right-open={shown || undefined} data-sidebar-right-opening={opening || undefined}
    data-sidebar-right-panel={fullscreen ? 'fullscreen' : 'push'} aria-hidden={!shown || undefined}
    data-fullscreen={fullscreen || undefined} data-fallback={fallback || undefined}
    style={{ width: fullscreen || fallback ? undefined : width, '--dsh-sidebar-width': fullscreen ? '100vw' : fallback ? 'min(480px, 100vw)' : width + 'px' } as CSSProperties} aria-labelledby={titleId}
    onKeyDown={event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      close()
    }}>
    <h2 id={titleId} className="dchat-diff-visually-hidden">{t('files.sidebar')}</h2>
    {shown && terminalError?.sessionKey === sessionKey && <p className="dchat-preview-status" role="alert">
      {t('guide.terminalFailed', { message: terminalError.message })}
    </p>}
    <div className={panelStyles.panelBody}><DockLayout key={sessionKey} state={dockLayout}
      keepMounted={tab => tab.kind === 'terminal'}
      canSplit={dockPaneIds(dockLayout).length < 2} dropZones="horizontal" minPaneFraction={0.2}
      canAddTab={paneId => !getPane(dockLayout, paneId).tabs.some(id => dockLayout.tabs[id].kind === GUIDE_KIND)}
      canCloseTab={tabId => canCloseTab(surface, tabId) && !closingIds.has(dockLayout.tabs[tabId].contentId)}
      labels={dockLabels(t)} renderTab={renderTab} renderTabTitle={renderTabTitle}
      getTabTriggerProps={(tab, paneId, handlers) => getTriggerProps({
        kind: workspaceTabTarget, value: { sessionKey, paneId, tabId: tab.id },
      }, handlers)}
      tabMenuOpen={menuTarget?.kind === workspaceTabTarget && menuTarget.value.sessionKey === sessionKey}
      intents={{
        focusTab: tabId => actions.focusTab(sessionKey, tabId),
        focusPane: paneId => actions.focusPane(sessionKey, paneId),
        splitPane: paneId => actions.splitPane(sessionKey, paneId),
        addTab: paneId => actions.openContent(sessionKey, { kind: GUIDE_KIND, contentId: pageAddress(GUIDE_KIND), title: t('tab.guide.title'), paneId }, () => {}),
        closeTab,
        duplicateTab,
        placeTab: (tabId, paneId, index) => actions.placeTab(sessionKey, tabId, paneId, index),
        dropTab: (tabId, paneId, zone) => actions.dropTab(sessionKey, tabId, paneId, zone),
        floatTab: (tabId, rect) => actions.floatTab(sessionKey, tabId, rect),
        unfloatPane: paneId => actions.unfloatPane(sessionKey, paneId),
        moveFloat: (paneId, x, y) => actions.moveFloat(sessionKey, paneId, x, y),
        resizeFloat: (paneId, rect) => actions.resizeFloat(sessionKey, paneId, rect),
        resizeSplit: (splitId, sizes) => actions.resizeSplit(sessionKey, splitId, sizes),
      }}
      chrome={<PanelChrome sessionId={sessionKey} fullscreen={fullscreen} shortcuts={empty} t={t}
        actions={{ toggleExpanded: close }} toggleFullscreen={() => {
          if (autoFullscreen) close()
          else setExpanded(current => !current)
        }} />}
    /></div>
  </aside>
}

function RightbarBrowser({ tab, t, onNavigate }: { tab: TabDetails; t: Translate; onNavigate(url: string): void }) {
  const [inputUrl, setInputUrl] = useState(tab.url || 'http://localhost:3000')
  const activeUrl = tab.url || 'http://localhost:3000'
  const [revision, setRevision] = useState(0)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const raw = inputUrl.trim()
    if (!raw) return
    const next = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
    setInputUrl(next)
    onNavigate(next)
  }
  return <div className="dchat-files-pane">
    <form className="dchat-preview-toolbar dchat-browser-toolbar" onSubmit={submit}>
      <Input type="text" className="dchat-browser-url" value={inputUrl}
        placeholder="http://localhost:3000" onChange={event => setInputUrl(event.target.value)} />
      <Tooltip label={t('diff.refresh')} side="bottom">
        <Button size="sm" className="dchat-diff-icon" aria-label={t('diff.refresh')}
          onClick={() => setRevision(v => v + 1)}>
          <IconRefreshOutlineRegular size={15} />
        </Button>
      </Tooltip>
    </form>
    <div className="dchat-preview-content">
      <iframe key={`${activeUrl}:${revision}`} src={activeUrl} title={activeUrl} className="dchat-browser-frame"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups" />
    </div>
  </div>
}

function PlanSidebarPreview({ plan, target, controller, t }: Controls & { plan: PlanRequest; target: Target }) {
  const labels = useMemo(() => ({
    footnotes: t('footnotes'),
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
  }), [t])
  const { openMarkdownFile, openMarkdownExternalLink, fileMentions } = useWorkspaceMarkdown(controller, target.id, t)
  return <div className="dchat-files-pane">
    <div className="dchat-preview-content">
      <div className="dchat-preview-markdown">
        <MarkdownDelegateProvider openFile={openMarkdownFile} openExternalLink={openMarkdownExternalLink}>
          <MarkdownText text={normalizeMarkdownFileUrls(plan.markdown)} labels={labels} fileMentions={fileMentions} />
        </MarkdownDelegateProvider>
      </div>
    </div>
  </div>
}

export const diffCopy = {
  en: {
    ...rightbarEn,
    ...filesCopy.en,
    'guide.filesDesc': 'Browse directories and files in the current workspace',
    'guide.terminalTitle': 'New terminal',
    'guide.terminalTabTitle': 'Terminal',
    'guide.terminalDesc': 'Run commands in the session workspace',
    'guide.terminalClosed': 'Terminal closed.',
    'guide.terminalClosing': 'Closing terminal…',
    'guide.terminalReadOnly': 'Another window controls this terminal.',
    'guide.terminalControl': 'Take control',
    'guide.terminalExited': 'Process exited ({code})',
    'guide.terminalFailed': 'Terminal error: {message}',
    'guide.terminalMissing': 'This terminal no longer exists. Open a new terminal.',
    'guide.changesDesc': 'Review uncommitted, unstaged, and staged Git changes',
    'guide.browserTitle': 'Open browser',
    'guide.browserDesc': 'Open a web page or local dev server inside the sidebar',
    'diff.title': 'Code review changes', 'diff.refresh': 'Refresh',
  },
  zh: {
    ...rightbarZh,
    ...filesCopy.zh,
    'guide.filesDesc': '浏览当前工作区目录与文件',
    'guide.terminalTitle': '新建终端',
    'guide.terminalTabTitle': '终端',
    'guide.terminalDesc': '在会话工作区运行命令',
    'guide.terminalClosed': '终端已关闭。',
    'guide.terminalClosing': '正在关闭终端…',
    'guide.terminalReadOnly': '此终端由另一窗口控制。',
    'guide.terminalControl': '接管终端',
    'guide.terminalExited': '进程已退出（{code}）',
    'guide.terminalFailed': '终端错误：{message}',
    'guide.terminalMissing': '此终端已不存在，请新建终端。',
    'guide.changesDesc': '审查当前工作区的 Git 变更与代码差异',
    'guide.browserTitle': '打开浏览器',
    'guide.browserDesc': '在侧边栏中打开网页或本地调试服务',
    'diff.title': '代码审查变更', 'diff.refresh': '刷新',
  },
}
