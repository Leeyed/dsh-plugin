import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Button, IconChevronLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { ConversationWidthControls } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationWidthControls.tsx'
import conversationLayout from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css'
import { HandoffOriginBadge } from './HandoffModal.tsx'
import { SessionPet } from './SessionPet.tsx'
import { RunningJobsAction } from './RunningJobs.tsx'
import { WorkspaceDiff } from './WorkspaceDiff.tsx'
import { sameCwd } from './sidebar-history.mts'
import { supportsNativeSync } from '../shared/native-sync.mjs'
import { NativeSyncAction } from './NativeSyncAction.tsx'
import { draftConfigKey } from './composer-draft.mts'
import type { ComponentProps, ComponentType, CSSProperties, PointerEvent, ReactNode } from 'react'
import { SessionPane } from './SessionPane.tsx'
import { SubagentCatalog, type AgentSummary } from './session-subagents.tsx'
import { ConversationHeader } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationHeader.tsx'
import type { Metadata, RuntimeSummary } from './chat-panel.ts'
import type { DirectChatProps } from './chat-panel.ts'

// The native header reads only blank/defined state before rendering its two slots.
const ChatHeader = ConversationHeader as ComponentType<{
  sessionId?: string
  useSession<T>(select: (session?: { blank: false }) => T): T
  useConversation<T>(select: (conversation?: object) => T): T
  renderSlot(name: string): ReactNode
}>
const WidthControls = ConversationWidthControls as ComponentType<Pick<ComponentProps<typeof ConversationWidthControls>, 'container' | 'phase'>>

const RIGHTBAR_MIN = 300
const RIGHTBAR_DEFAULT_RATIO = 0.45
const RIGHTBAR_MAX_RATIO = 0.7
const RIGHTBAR_CENTER_MIN = 360
const RIGHTBAR_WIDTH_KEY = 'dsh-direct-chat.rightbar-width'

function clampRightbarWidth(width: number, maxWidth = 1200) {
  return Math.min(maxWidth, Math.max(RIGHTBAR_MIN, Math.round(width)))
}

function readSavedRightbarWidth() {
  try {
    const raw = Number(localStorage.getItem(RIGHTBAR_WIDTH_KEY))
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null
  } catch {
    return null
  }
}

const noopRightbarLayout = { openRightbar() {}, closeRightbar() {} }
const draftConfigsStorageKey = 'dsh-direct-chat.draft-session-configs'


function readDraftConfigs(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(draftConfigsStorageKey) ?? 'null')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? Object.fromEntries(Object.entries(saved)) : {}
  } catch { return {} }
}

export function DirectChat({ bloomSwitcher, navigation, startNative, instantHandoff, renderFactorySlot, useContextMenu, workspaceSource, engineSource, diffController, renderRightbar, performanceSettings, submissionSettings, queueDock, questionComposer, statusStore, nativeFailures, nativeSessions, useSessions, useSessionStatus, useWorkspaces, usePanelInfo, openDirect, openNative, t }: DirectChatProps) {
  const BloomSwitcher = useSyncExternalStore(bloomSwitcher.subscribe, bloomSwitcher.getSnapshot)
  const target = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
  const { engines, status: engineStatus } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const [draftConfigs, setDraftConfigs] = useState(readDraftConfigs)
  const selectDraftConfig = (engine: string | undefined, cwd: string | undefined, configId: string) => {
    const key = draftConfigKey(engine, cwd, target.groupId && sameCwd(target.cwd ?? '', cwd ?? '') ? target.groupId : undefined)
    setDraftConfigs(previous => {
      const next = { ...previous }
      if (configId === 'default') delete next[key]
      else next[key] = configId
      try { sessionStorage.setItem(draftConfigsStorageKey, JSON.stringify(next)) } catch {}
      return next
    })
  }
  const diffState = useSyncExternalStore(diffController.subscribe, diffController.getSnapshot)
  const [column, setColumn] = useState<HTMLDivElement | null>(null)
  const [metadata, setMetadata] = useState<Metadata | null>(null)
  const parent = useRef<Metadata | null>(null)
  const [agentSummary, setAgentSummary] = useState<AgentSummary | null>(null)
  const [runtimeSummary, setRuntimeSummary] = useState<RuntimeSummary | null>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  const [shellWidth, setShellWidth] = useState(() => typeof window !== 'undefined' ? window.innerWidth : 1200)
  const [rightbarWidth, setRightbarWidth] = useState(readSavedRightbarWidth)
  const [draggingSplit, setDraggingSplit] = useState(false)
  const dragOriginRef = useRef<{ x: number; width: number } | null>(null)
  const latestRightbarWidthRef = useRef(rightbarWidth)

  useLayoutEffect(() => {
    const node = shellRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const next = node.getBoundingClientRect().width
      if (next > 0) setShellWidth(next)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : shellWidth
  const canShowSplit = Boolean(renderRightbar) && viewportWidth >= 768 && shellWidth >= 760
  const maxSplitWidth = Math.max(
    RIGHTBAR_MIN,
    Math.min(Math.floor(viewportWidth * RIGHTBAR_MAX_RATIO), shellWidth - RIGHTBAR_CENTER_MIN),
  )
  const preferredRightbarWidth = rightbarWidth ?? Math.round(viewportWidth * RIGHTBAR_DEFAULT_RATIO)
  const resolvedRightbarWidth = clampRightbarWidth(preferredRightbarWidth, maxSplitWidth)
  latestRightbarWidthRef.current = resolvedRightbarWidth

  useLayoutEffect(() => {
    if (!diffController) return
    diffController.useLayoutSeat(canShowSplit)
    return () => diffController.useLayoutSeat(false)
  }, [diffController, canShowSplit])

  const startSplitDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragOriginRef.current = { x: event.clientX, width: resolvedRightbarWidth }
    setDraggingSplit(true)
  }
  const moveSplitDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragOriginRef.current) return
    const next = clampRightbarWidth(dragOriginRef.current.width + (dragOriginRef.current.x - event.clientX), maxSplitWidth)
    latestRightbarWidthRef.current = next
    setRightbarWidth(next)
  }
  const endSplitDrag = () => {
    if (!dragOriginRef.current) return
    dragOriginRef.current = null
    setDraggingSplit(false)
    try { localStorage.setItem(RIGHTBAR_WIDTH_KEY, String(latestRightbarWidthRef.current)) } catch {}
  }

  const current = metadata?.id === target.id ? metadata : null
  const currentAgents = agentSummary?.id === target.id ? agentSummary : null
  const currentRuntime = runtimeSummary?.id === target.id ? runtimeSummary : null
  const engine = engineStatus === 'ready' && !engines.some(item => item.id === target.engine && item.status?.installed !== false)
    ? undefined : target.engine
  const savedConfig = draftConfigs[draftConfigKey(target.engine, target.cwd, target.groupId)]
  const draftConfigId = !target.id && typeof savedConfig === 'string' && savedConfig ? savedConfig : 'default'
  const engineMeta = engines.find(item => item.id === engine)?.meta
  const showSplitPane = canShowSplit && Boolean(diffState?.open)
  const [animatingSplit, setAnimatingSplit] = useState(0)
  const prevShowSplitRef = useRef(showSplitPane)
  const prevShellWidthRef = useRef(shellWidth)
  useLayoutEffect(() => {
    const widthChanged = prevShellWidthRef.current !== shellWidth
    prevShellWidthRef.current = shellWidth
    if (prevShowSplitRef.current === showSplitPane) return
    prevShowSplitRef.current = showSplitPane
    if (widthChanged) return
    setAnimatingSplit(token => token + 1)
  }, [showSplitPane, shellWidth])
  useEffect(() => {
    if (animatingSplit === 0) return
    const node = shellRef.current
    if (!node) return
    const settle = () => setAnimatingSplit(0)
    const onEnd = (event: TransitionEvent) => {
      if (event.target === node && event.propertyName === 'grid-template-columns') settle()
    }
    node.addEventListener('transitionend', onEnd)
    const timer = setTimeout(settle, 600)
    return () => {
      node.removeEventListener('transitionend', onEnd)
      clearTimeout(timer)
    }
  }, [animatingSplit])

  const headerTitle = <div className="dchat-title">
    {target.id && <>
      {current?.parentId && <Button size="sm" className="dchat-parent" aria-label={t('parallel.parent')}
        title={t('parallel.parent')} onClick={() => current.parentId && navigation.open(current.parentId)}>
        <IconChevronLeftOutlineRegular size={16} />
        <span>{parent.current?.id === current.parentId ? parent.current.title : t('agents.parent')}</span>
      </Button>}
      <span className="dchat-title-text" title={current?.title}>{current?.title || t('panel')}</span>
      {current && (() => {
        const engStatus = engines.find(item => item.id === current.engine)?.status
        if (!engStatus?.updateAvailable) return null
        return <span className="dchat-engine-pill" data-tone="update">
          {t('engine.updateAvailable', { version: engStatus.latestVersion ?? '' })}
        </span>
      })()}
      {current?.handoffFrom && <HandoffOriginBadge handoffFrom={current.handoffFrom} handoffContext={current.handoffContext} engines={engines}
        openDirect={openDirect} openNative={openNative} t={t} />}
      <SubagentCatalog key={target.id} summary={currentAgents} openChild={id => {
        parent.current = current
        navigation.open(id)
      }} t={t} />
    </>}
  </div>
  const headerActions = <div className="dchat-header-actions">
    {BloomSwitcher && <BloomSwitcher />}
    {target.id && supportsNativeSync(current?.engine ?? target.engine) && <NativeSyncAction
      key={`native-sync-${target.id}`} id={target.id} summary={currentRuntime} refreshHistory={navigation.refreshHistory} t={t} />}
    {target.id && <RunningJobsAction key={target.id} sessionId={target.id} summary={currentRuntime} t={t} />}
    {diffController && <WorkspaceDiff controller={diffController} t={t} />}
    {statusStore && <SessionPet variant="header" statusStore={statusStore} nativeSessions={nativeSessions} nativeFailures={nativeFailures}
      useSessions={useSessions} useSessionStatus={useSessionStatus} useWorkspaces={useWorkspaces} usePanelInfo={usePanelInfo}
      engineSource={engineSource} openDirect={openDirect || (sessionId => navigation.open(sessionId))} openNative={openNative} t={t} />}
  </div>

  return <div ref={shellRef} className="dchat-shell"
    style={canShowSplit ? { gridTemplateColumns: `minmax(0, 1fr) ${showSplitPane ? resolvedRightbarWidth : 0}px` } : undefined}
    data-animating-split={animatingSplit > 0 || undefined}
    data-dragging-split={draggingSplit || undefined}>
    <section className={conversationLayout.root + ' dchat'} data-blank={!target.id || undefined} data-hero-engine={!target.id ? engine : undefined}
      style={!target.id && engineMeta?.accentColor ? { '--dchat-hero-accent': engineMeta.accentColor } as CSSProperties : undefined} aria-label={t('panel')}>
      <ChatHeader sessionId={target.id || undefined}
        useSession={select => select(target.id ? { blank: false } : undefined)}
        useConversation={select => select(target.id ? current ?? target : undefined)}
        renderSlot={name => {
          if (name === 'conversation.header.leading') return target.id ? headerTitle : headerActions
          if (name === 'conversation.session.header') return headerActions
          return null
        }} />
      <div ref={setColumn} className={conversationLayout.body} data-conversation-region="chat" data-conversation-content="">
        <div className={conversationLayout.scrollBody + ' dchat-scroll-body'}>
          <SessionPane key={target.key ?? target.id ?? target.engine} target={target} navigation={navigation} startNative={startNative} instantHandoff={instantHandoff} openDirect={openDirect} openNative={openNative} performanceSettings={performanceSettings} submissionSettings={submissionSettings}
            engine={engine} engines={engines} engineStatus={engineStatus} engineSource={engineSource} reloadEngines={engineSource.refresh} diffController={diffController} canAutoOpenPlan={canShowSplit}
            configId={draftConfigId} selectDraftConfig={selectDraftConfig}
            queueDock={queueDock} questionComposer={questionComposer} onAgentSummary={setAgentSummary} onRuntimeSummary={setRuntimeSummary} onSession={setMetadata}
            renderFactorySlot={renderFactorySlot} workspaceSource={workspaceSource} t={t} />
        </div>
        <WidthControls container={column} phase={target.id ? 'active' : 'hero'} />
      </div>
    </section>
    {canShowSplit && <div className="dchat-split-rightbar" data-open={showSplitPane || undefined}>
      {renderRightbar({ useContextMenu, width: resolvedRightbarWidth, viewportWidth, canShow: true, layout: noopRightbarLayout })}
    </div>}
    {showSplitPane && <div className="dchat-split-handle" role="separator" aria-orientation="vertical"
      style={{ right: `${resolvedRightbarWidth}px` }}
      onPointerDown={startSplitDrag} onPointerMove={moveSplitDrag} onPointerUp={endSplitDrag} onPointerCancel={endSplitDrag} />}
  </div>
}
