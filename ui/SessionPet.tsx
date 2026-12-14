import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from 'react'
import { Button, FishLogo, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular, Modal, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ChatViewSlotProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { createEngineCatalog } from './engine-catalog.mts'
import type { createDirectStatusStore } from './direct-status-store.mts'
import type { createNavigation } from './navigation.mts'
import type { QuestionTranslate } from './NativeQuestion.tsx'
import { sessionAction } from './chat-api.mts'
import { schemaContentToNativeQuestionAnswer } from './elicitation.mts'
import { createNativeFailures, petMood, petTerminalKey } from './pet-failures.mts'
import { buildPetTaskEntries } from './pet-task-entries.mts'
import { EngineLogo } from './EngineHero.tsx'
import { PET_SIZES, petAlertStore } from './session-pet-alerts.mts'
import { PetElicitationCard, type FormContent } from './session-pet-elicitation.tsx'
import { sessionPetTasks, sessionPetCounts, type NativeSessions, type NativeStatus, type PetTask } from './session-pet-tasks.mts'

type Store<T> = { subscribe(listener: () => void): () => void; getSnapshot(): T }
type PanelInfo = { activePanelId?: string | null }
type Props = Partial<Pick<ChatViewSlotProps, 'useSessions' | 'useSessionStatus' | 'useWorkspaces' | 'usePanelInfo'>> & {
  variant?: 'floating' | 'header'
  statusStore: Pick<ReturnType<typeof createDirectStatusStore>, 'subscribe' | 'getSnapshot' | 'ack'>
  nativeApprovalBridge?: () => boolean
  nativeFailures?: Pick<ReturnType<typeof createNativeFailures>, 'subscribe' | 'getSnapshot' | 'clear'>
  nativeSessions?: Store<NativeSessions>
  engineSource: Pick<ReturnType<typeof createEngineCatalog>, 'subscribe' | 'getSnapshot'>
  navigation?: Pick<ReturnType<typeof createNavigation>, 'subscribe' | 'getSnapshot'>
  panelInfo?: Store<PanelInfo | null | undefined>
  panelId?: string
  openDirect(id: string): void
  openNative?(id: string): void
  t: QuestionTranslate
}
type Drag = { pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean }
type Entry = ReturnType<typeof buildPetTaskEntries>[number] | { key: string; kind: 'error'; kindLabel: string; item: PetTask }
type Bubble = { entry: Entry; item: PetTask }

const PET_POS_KEY = 'dsh-direct-chat.pet-pos'
const emptyNative: NativeSessions = { byId: {} }
const emptyNativeStore = { getSnapshot: () => emptyNative, subscribe: () => () => {} }
const emptyFailures = createNativeFailures()
const emptyNativeStatus = new Map<string, NativeStatus>()
const useEmptyNativeSessions = () => emptyNative
const useEmptyNativeStatus = () => emptyNativeStatus
const useEmptyWorkspaces = () => undefined
const useEmptyPanelInfo = () => undefined
const mobileViewport = '(max-width: 767px)'

function SoundIcon({ enabled, size = 16 }: { enabled: boolean; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor"
    strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M2.5 6.2H5l3.5-2.7v9L5 9.8H2.5a.5.5 0 0 1-.5-.5V6.7a.5.5 0 0 1 .5-.5Z" />
    {enabled
      ? <>
        <path d="M10.8 5.6a3.3 3.3 0 0 1 0 4.8" />
        <path d="M12.7 3.9a5.7 5.7 0 0 1 0 8.2" />
      </>
      : <path d="m11 5.8 3.4 4.4m0-4.4L11 10.2" />}
  </svg>
}

function readSavedPos() {
  try {
    const raw = localStorage.getItem(PET_POS_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && 'x' in parsed && 'y' in parsed &&
      typeof parsed.x === 'number' && Number.isFinite(parsed.x) &&
      typeof parsed.y === 'number' && Number.isFinite(parsed.y)) return clampPos(parsed.x, parsed.y)
  } catch {}
  return null
}

function clampPos(x: number, y: number) {
  const maxX = Math.max(16, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 72)
  const maxY = Math.max(16, (typeof window !== 'undefined' ? window.innerHeight : 800) - 72)
  return {
    x: Math.max(12, Math.min(maxX, x)),
    y: Math.max(12, Math.min(maxY, y)),
  }
}

function PetSprite({ mood }: { mood: ReturnType<typeof petMood> }) {
  const fallen = mood === 'fallen'
  const cycling = mood === 'running'
  return <svg className="dchat-pet-svg" width="32" height="32" viewBox="0 0 40 40"
    fill="none" stroke="#293746" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {(cycling || fallen) && <g transform={fallen ? "translate(-2 -4) rotate(-27 13 24) scale(.67)" : undefined}>
      {[9, 31].map(x => <g key={x} transform={`translate(${x} 31)`}>
        <circle r="6" fill="#d6f5e8" strokeWidth="2.6" />
        <path className={cycling ? "dchat-pet-wheel" : undefined} d="M0-4V0l3.5 2M0 0l-3.5 2" stroke="#599887" strokeWidth="1.4" />
      </g>)}
      <path d="M9 31l7-10 5 10H9m12 0 6-12 4 12m-7-12h4" stroke="#197969" strokeWidth="2.8" />
    </g>}
    {fallen && <g>
      <path d="M5 36h29" stroke="#9a8073" strokeWidth="1.3" />
      <path d="m29 28 2-4 1 4 4-1-2 4" stroke="#c05a39" strokeWidth="1.8" />
    </g>}
    <g transform={fallen ? 'translate(5 4) rotate(78 17 18)' : cycling ? 'translate(4 -2) scale(.87)' : 'translate(0 2)'}>
      {cycling ? <path d="m12 25 2 5 5 1" stroke="#b36530" strokeWidth="2.4" /> : <g fill="#ffb14c" strokeWidth="1.4">
        <path d="m10 26 1 7-4 2 8-.4-2-2-1-7Z" />
        <path d="m16 26 1 6-2 2 8-.5-4-2-1-6Z" />
      </g>}
      <path fill="#fff5dc" d="M3 19q4 2 8 0 4-3 4-9 0-7 6-7 6 0 7 6l-5 6q1 12-8 14Q5 31 3 19Z" />
      <path fill="#ffb14c" d="m23 10 14 1q-4 9-11 8-4-1-5-6Z" />
      <path d="m24 11 11 1" stroke="#975829" strokeWidth="1.2" />
      {fallen ? <path d="m19 7 3 3m0-3-3 3" /> : mood === 'idle' ? <path d="M18 9q2 2 4 0" /> : <circle cx="21" cy="8.5" r="1.45" fill="#293746" stroke="none" />}
      {mood !== 'idle' && mood !== 'attention' && <path d={cycling ? 'M9 20q5 8 15 1' : 'M7 22q5 6 11 0'} stroke="#9a8073" />}
    </g>
    {cycling && <path className="dchat-pet-leg" d="m15 22 6 2-2 4 4 1" stroke="#b36530" strokeWidth="2.6" />}
    {mood === 'idle' && <g className="dchat-pet-cup">
      <path d="M32 26h2q5 0 2 5l-4 1" fill="#ffe0a2" />
      <path d="M21 25h12v6q0 5-6 5t-6-5Z" fill="#ef885d" />
      <path className="dchat-pet-steam" d="M27 22q-2-2 0-4" stroke="#a96c50" />
      <path d="M10 22q5 1 11 5l2 1q-7 4-13-2" fill="#fff5dc" stroke="#9a8073" strokeWidth="1.5" />
    </g>}
    {mood === 'attention' && <g className="dchat-pet-flag">
      <path d="m22 36 1-14" strokeWidth="2.5" />
      <path d="m23 22 13-2-3 6 3 3-13 2Z" fill="#ff9d62" />
      <path d="M10 22q5 1 11 5l2 1q-7 4-13-2" fill="#fff5dc" stroke="#9a8073" strokeWidth="1.5" />
    </g>}
    {mood === 'done' && <g className="dchat-pet-check">
      <circle cx="29" cy="29" r="8" fill="#70d7a2" />
      <path d="m25 29 3 3 5-6" strokeWidth="2.6" />
    </g>}
  </svg>
}

const noopSubscribe = () => () => {}
const noopSnapshot = () => undefined

export function SessionPet(props: Props) {
  const enabled = useSyncExternalStore(props.statusStore.subscribe, () => props.statusStore.getSnapshot().petEnabled === true)
  return enabled ? <EnabledSessionPet {...props} /> : null
}

function EnabledSessionPet(props: Props) {
  const {
    variant = 'floating', statusStore, nativeApprovalBridge, nativeFailures = emptyFailures, nativeSessions = emptyNativeStore,
    useSessions = useEmptyNativeSessions, useSessionStatus = useEmptyNativeStatus,
    useWorkspaces = useEmptyWorkspaces, usePanelInfo = useEmptyPanelInfo,
    engineSource, navigation, panelInfo, panelId, openDirect, openNative, t,
  } = props
  if (typeof nativeApprovalBridge === 'function') petAlertStore.setApprovalBridge(nativeApprovalBridge)
  const directSnap = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot)
  const failures = useSyncExternalStore(nativeFailures.subscribe, nativeFailures.getSnapshot)
  const nativeSnap = useSyncExternalStore(nativeSessions.subscribe, nativeSessions.getSnapshot)
  const nativeLiveSessions: NativeSessions = useSessions(snapshot => snapshot)
  const nativeStatus = useSessionStatus(snapshot => snapshot)
  const archivedNativeIds = useWorkspaces(snapshot => snapshot?.archivedSessionIds)
  const slotPanelSnap = usePanelInfo(snapshot => snapshot)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const navSnap = useSyncExternalStore(navigation?.subscribe ?? noopSubscribe, navigation?.getSnapshot ?? noopSnapshot)
  const layoutSnap = useSyncExternalStore(panelInfo?.subscribe ?? noopSubscribe, panelInfo?.getSnapshot ?? noopSnapshot)
  const { soundEnabled, petSize, seenRevision } = useSyncExternalStore(petAlertStore.subscribe, petAlertStore.getSnapshot)
  const [open, setOpen] = useState(false)
  const [approvingKey, setApprovingKey] = useState<string | null>(null)
  const [failedApprovalKey, setFailedApprovalKey] = useState<string | null>(null)
  const [dismissedBubbleKeys, setDismissedBubbleKeys] = useState(() => new Set<string>())
  const [expandedBubbleKey, setExpandedBubbleKey] = useState<string | null>()
  const [pos, setPos] = useState(() => readSavedPos())
  const dragRef = useRef<Drag | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const isHeader = variant === 'header'
  const closePanel = () => setOpen(false)
  const activePanelSnap = layoutSnap ?? slotPanelSnap

  useEffect(() => {
    const onResize = () => setPos(prev => prev ? clampPos(prev.x, prev.y) : prev)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    if (!open || isHeader) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null
      const inRoot = rootRef.current?.contains(target)
      const inPanel = panelRef.current?.contains(target)
      if (!inRoot && !inPanel) setOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => window.removeEventListener('pointerdown', onPointerDown)
  }, [open, isHeader])

  useEffect(() => {
    if (!open || !isHeader) return
    const viewport = window.matchMedia(mobileViewport)
    const onChange = (event: MediaQueryListEvent) => { if (!event.matches) setOpen(false) }
    viewport.addEventListener('change', onChange)
    return () => viewport.removeEventListener('change', onChange)
  }, [open, isHeader])

  const tasks = useMemo(() => sessionPetTasks({
    direct: directSnap.list ?? [], native: nativeSnap, live: nativeLiveSessions, status: nativeStatus,
    archived: archivedNativeIds, engines, failures,
  }), [directSnap.list, nativeSnap, nativeLiveSessions, nativeStatus, archivedNativeIds, engines, failures])
  const counts = useMemo(() => sessionPetCounts(tasks, petAlertStore.seen), [tasks, seenRevision])

  useEffect(() => {
    petAlertStore.syncTasks(tasks, { completed: directSnap.lastCompleted })
  }, [tasks, directSnap.lastCompleted])

  useEffect(() => {
    if (open) petAlertStore.markTerminalSeen(tasks)
  }, [open, tasks])

  const mood = petMood(counts)

  const badgeMood = counts.attention > 0 ? 'attention'
    : counts.unseenError > 0 ? 'error'
    : counts.unseenDone > 0 ? 'done'
    : null
  const badgeCount = counts.attention > 0 ? counts.attention
    : counts.unseenError > 0 ? counts.unseenError
    : counts.unseenDone
  const onDirectPanel = !panelId || activePanelSnap?.activePanelId === panelId
  const activeDirectId = onDirectPanel ? navSnap?.id : null
  const activeNativeId = !onDirectPanel && activePanelSnap?.activePanelId == null
    ? (Object.values(nativeLiveSessions?.byId ?? {}).find(row => (row?.retainedBy?.mainView ?? 0) > 0)?.id ?? null)
    : null

  const bubbleEntries = useMemo(() => {
    if (isHeader) return []
    const list: Bubble[] = []
    for (const item of tasks) {
      if (item.kind === 'direct' && activeDirectId && item.id === activeDirectId) continue
      if (item.kind === 'native' && activeNativeId && item.id === activeNativeId) continue
      if (item.state === 'error') {
        const key = petTerminalKey(item)
        if (key !== null && !dismissedBubbleKeys.has(key) && !petAlertStore.seen.has(key)) {
          list.push({ item, entry: { key, item, kind: 'error', kindLabel: t('sidebar.status.error') } })
        }
        continue
      }
      if (item.state !== 'attention') continue
      for (const entry of buildPetTaskEntries(item, t)) {
        if (!dismissedBubbleKeys.has(entry.key)) list.push({ item, entry })
      }
    }
    return list
  }, [isHeader, tasks, activeDirectId, activeNativeId, dismissedBubbleKeys, seenRevision, t])

  useEffect(() => {
    if (bubbleEntries.length === 0) setExpandedBubbleKey(undefined)
  }, [bubbleEntries.length])

  const activeBubbleKey = expandedBubbleKey === null
    ? null
    : (bubbleEntries.some(({ entry }) => entry.key === expandedBubbleKey)
      ? expandedBubbleKey
      : (bubbleEntries.find(({ entry }) => entry.kind !== 'plan-review')?.entry.key ?? null))
  const openBelow = !pos || pos.y < (typeof window !== 'undefined' ? window.innerHeight / 2 : 400)
  const alignLeft = pos ? pos.x < (typeof window !== 'undefined' ? window.innerWidth / 2 : 360) : false

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return
    const rect = event.currentTarget.getBoundingClientRect()
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pos?.x ?? rect.left,
      originY: pos?.y ?? rect.top,
      moved: false,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < 5) return
    drag.moved = true
    setPos(clampPos(drag.originX + dx, drag.originY + dy))
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch {}
    if (drag.moved) {
      const next = clampPos(drag.originX + (event.clientX - drag.startX), drag.originY + (event.clientY - drag.startY))
      setPos(next)
      try { localStorage.setItem(PET_POS_KEY, JSON.stringify(next)) } catch {}
    } else {
      setOpen(v => !v)
    }
  }

  const style = !isHeader && pos ? {
    '--dchat-pet-x': `${pos.x}px`,
    left: `${pos.x}px`,
    '--dchat-pet-y': `${pos.y}px`,
    right: 'auto',
    bottom: 'auto',
  } : undefined
  const runAction = async (key: string, run: () => unknown) => {
    if (approvingKey) return
    setApprovingKey(key)
    setFailedApprovalKey(null)
    try {
      await run()
    } catch {
      setFailedApprovalKey(key)
    } finally {
      setApprovingKey(null)
    }
  }
  const approveEntry = (entry: Extract<Entry, { kind: 'permission' | 'native-review' }>, optionId: string) => runAction(entry.key, () => {
    if (entry.ownerKind === 'native') {
      if (!entry.nativePending.answer) throw new Error('Approval unavailable')
      return entry.nativePending.answer(optionId)
    }
    return sessionAction(entry.item.id, 'approve', { id: entry.perm.id, option: optionId })
  })
  const answerElicitationEntry = (
    entry: Extract<Entry, { kind: 'elicitation' }>, ...[action, content]: ['accept', FormContent] | ['decline']
  ) => runAction(entry.key, () => {
    if (entry.ownerKind === 'native') {
      if (!entry.nativePending.answer) throw new Error('Question unavailable')
      if (action === 'accept') {
        return entry.nativePending.answer(schemaContentToNativeQuestionAnswer(entry.nativePending.questions, content))
      }
      return typeof entry.nativePending.cancel === 'function'
        ? entry.nativePending.cancel()
        : entry.nativePending.answer({ answers: [] })
    }
    return sessionAction(entry.item.id, 'elicit', { id: entry.elicit.id, action, ...(content !== undefined ? { content } : {}) })
  })
  const openEntrySession = (item: Entry['item'], closeAfter = false) => {
    if (item.kind === 'direct') openDirect(item.id)
    else {
      openNative?.(item.id)
      if (item.state === 'error') nativeFailures.clear(item.id)
    }
    if (closeAfter) closePanel()
  }
  const renderEntryCard = (entry: Entry, { showOpen = true, closeAfterOpen = false } = {}) => {
    if (entry.kind === 'error') return <div role="status" className="dchat-pet-approval-detail">{entry.item.error || entry.kindLabel}</div>
    if (entry.kind === 'plan-review') {
      return <div key={entry.key} className="dchat-pet-approval-card">
        <div className="dchat-pet-approval-actions">
          <Button size="sm" variant="outline" onClick={() => openEntrySession(entry.item, closeAfterOpen)}>
            {entry.kindLabel}
          </Button>
        </div>
      </div>
    }
    if (entry.kind === 'elicitation') {
      return <PetElicitationCard key={entry.key} elicit={entry.elicit}
        submitting={Boolean(approvingKey)} failed={failedApprovalKey === entry.key}
        showOpen={showOpen}
        onAnswer={content => answerElicitationEntry(entry, 'accept', content)}
        onDecline={() => answerElicitationEntry(entry, 'decline')}
        onOpen={() => openEntrySession(entry.item, closeAfterOpen)}
        t={t} />
    }
    return <div key={entry.key} className="dchat-pet-approval-card">
      <div className="dchat-pet-approval-title">{entry.perm.title || t('permission.tool')}</div>
      {Boolean(entry.perm.detail) && <div className="dchat-pet-approval-detail" title={String(entry.perm.detail)}>
        {String(entry.perm.detail)}
      </div>}
      {entry.kind === 'native-review' ? (showOpen && <div className="dchat-pet-approval-actions">
        <Button size="sm" variant="outline" onClick={() => openEntrySession(entry.item, closeAfterOpen)}>
          {t('pet.questionGo')}
        </Button>
      </div>) : <>
        {failedApprovalKey === entry.key && <div role="alert">{t('pet.approvalFailed')}</div>}
        <div className="dchat-pet-approval-actions">
          {entry.perm.options.map(option => <Button key={option.optionId} size="sm"
            variant={option.kind?.startsWith('allow') ? 'primary' : 'outline'}
            disabled={Boolean(approvingKey)}
            onClick={() => approveEntry(entry, option.optionId)}>{option.name}</Button>)}
        </div>
      </>}
    </div>
  }
  const hasDirectCompletion = tasks.some(item => item.kind === 'direct' && (item.state === 'done' || item.state === 'error'))
  const hasNativeCompletion = tasks.some(item => item.kind === 'native' && (item.state === 'done' || item.state === 'error'))
  const panel = <>
    <header className="dchat-pet-panel-header">
      <h2 className="dchat-pet-panel-title">{t('pet.title')}</h2>
      <div className="dchat-pet-panel-actions">
        {hasDirectCompletion && <button type="button" className="dchat-pet-ack" onClick={() => {
          if (isHeader) closeRef.current?.focus()
          void statusStore.ack()
        }}>
          {t(hasNativeCompletion ? 'pet.clearDirectDone' : 'pet.clearDone')}
        </button>}
        {!isHeader && <div className="dchat-pet-size-group" role="group" aria-label={t('pet.sizeLabel')} title={t('pet.sizeLabel')}>
          {PET_SIZES.map(size => <button key={size} type="button" className="dchat-pet-size-btn"
            data-active={petSize === size || undefined}
            aria-pressed={petSize === size}
            onClick={() => petAlertStore.setPetSize(size)}>
            {t(`pet.size.${size}`)}
          </button>)}
        </div>}
        <button type="button" className="dchat-pet-sound" data-enabled={soundEnabled || undefined}
          aria-pressed={soundEnabled}
          aria-label={t(soundEnabled ? 'pet.soundOn' : 'pet.soundOff')}
          title={t(soundEnabled ? 'pet.soundOn' : 'pet.soundOff')}
          onClick={() => petAlertStore.toggleSound()}>
          <SoundIcon enabled={soundEnabled} size={isHeader ? 18 : 15} />
        </button>
        <button type="button" ref={closeRef} className="dchat-pet-close" aria-label={t('close')} onClick={closePanel}
          data-modal-autofocus={isHeader ? '' : undefined}>
          <IconCloseOutlineRegular size={isHeader ? 20 : 16} />
        </button>
      </div>
    </header>
    {tasks.length === 0 ? <div className="dchat-pet-empty">
      {isHeader && <PetSprite mood="idle" />}
      <p>{t('pet.empty')}</p>
    </div> : <ul className="dchat-pet-list">
      {tasks.map(item => {
        const itemEntries = buildPetTaskEntries(item, t)
        return <li key={item.key}>
          <button type="button" className="dchat-pet-item" data-live-state={item.state} onClick={() => {
            openEntrySession(item, true)
            if (item.kind === 'direct' && (item.state === 'done' || item.state === 'error')) void statusStore.ack(item.id)
          }}>
            <span className="dchat-pet-item-logo" aria-hidden="true">
              {item.kind === 'direct'
                ? <EngineLogo engine={item.engine} label={item.source} size={16} />
                : <FishLogo size={16} />}
            </span>
            <span className="dchat-pet-item-body">
              <span className="dchat-pet-item-title">{item.title}</span>
              <span className="dchat-pet-item-meta">{item.source}{!isHeader && ` · ${t(`sidebar.status.${item.state}`)}`}</span>
            </span>
            {isHeader && <>
              <span className="dchat-pet-item-status">
                <StateDot size={item.state === 'running' ? 12 : 7}
                  state={item.state === 'running' ? 'ongoing' : item.state === 'attention' ? 'warning' : item.state === 'error' ? 'error' : 'done'} />
                {t(item.kind === 'native' && item.state === 'attention' ? 'pet.nativeAttention' : `sidebar.status.${item.state}`)}
              </span>
              <IconChevronRightOutlineRegular className="dchat-pet-item-chevron" size={16} aria-hidden="true" />
            </>}
          </button>
          {itemEntries.length > 0 && (
            <div className="dchat-pet-approval" onClick={event => event.stopPropagation()}>
              {itemEntries.map(entry => renderEntryCard(entry, { showOpen: true, closeAfterOpen: true }))}
            </div>
          )}
        </li>
      })}
    </ul>}
  </>

  return <div ref={rootRef} className={isHeader ? 'dchat-pet-header-slot' : 'dchat-pet-root'}
    data-mood={mood} data-size={!isHeader ? petSize : undefined} data-positioned={style ? '' : undefined} style={style}>
    {isHeader ? <Modal open={open} onClose={closePanel} title={t('pet.title')} headless backdropBlur={false}
      className="dchat-pet-panel-fullscreen">{panel}</Modal> : open ? (
      <div ref={panelRef} className="dchat-pet-panel" data-below={openBelow || undefined}
        data-align-left={alignLeft || undefined} role="dialog" aria-label={t('pet.title')}>{panel}</div>
    ) : null}
    {!isHeader && bubbleEntries.length > 0 && (
      <div className="dchat-pet-bubble" hidden={open} data-below={openBelow || undefined}
        data-align-left={alignLeft || undefined} role="region" aria-label={t('pet.title')}>
        {bubbleEntries.map(({ entry, item }) => {
          const opensConversation = entry.kind === 'plan-review'
          const isExpanded = entry.key === activeBubbleKey
          return <section key={entry.key} className="dchat-pet-bubble-entry" data-expanded={isExpanded || undefined}>
            <div className="dchat-pet-bubble-head">
              <button type="button" className="dchat-pet-bubble-task"
                aria-expanded={opensConversation ? undefined : isExpanded}
                onClick={() => opensConversation ? openEntrySession(entry.item) : setExpandedBubbleKey(isExpanded ? null : entry.key)}>
                {!opensConversation && <span className="dchat-pet-bubble-chevron" aria-hidden="true">
                  {isExpanded ? <IconChevronDownOutlineRegular size={13} /> : <IconChevronRightOutlineRegular size={13} />}
                </span>}
                {item.kind === 'direct'
                  ? <EngineLogo engine={item.engine} label={item.source} size={14} />
                  : <FishLogo size={14} />}
                <span className="dchat-pet-bubble-task-title">{item.title}</span>
                <span className="dchat-pet-bubble-kind">{entry.kindLabel}</span>
              </button>
              {isExpanded && <button type="button" className="dchat-pet-bubble-go"
                onClick={() => openEntrySession(entry.item)}>
                {t('pet.questionGo')}
              </button>}
              <button type="button" className="dchat-pet-bubble-close" aria-label={t('pet.dismissBubble')} title={t('pet.dismissBubble')}
                onClick={() => setDismissedBubbleKeys(prev => {
                  const next = new Set(prev)
                  next.add(entry.key)
                  return next
                })}>
                <IconCloseOutlineRegular size={14} />
              </button>
            </div>
            {!opensConversation && <div className="dchat-pet-bubble-body" hidden={!isExpanded}>
              {renderEntryCard(entry, { showOpen: false })}
            </div>}
          </section>
        })}
      </div>
    )}
    {isHeader ? <button type="button" className="dchat-pet-header-btn" title={t('pet.title')} aria-label={t('pet.title')}
      aria-expanded={open} aria-haspopup="dialog" onClick={event => {
        event.currentTarget.focus()
        setOpen(true)
      }}>
      <PetSprite mood={mood} />
      {badgeCount > 0 && <span className="dchat-pet-badge" data-mood={badgeMood}>{badgeCount > 99 ? '99+' : badgeCount}</span>}
    </button> : <button type="button" className="dchat-pet-fab" title={t('pet.title')} aria-label={t('pet.title')}
      aria-expanded={open} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
      onClick={event => {
        // Pointer activation is already handled by onPointerUp to distinguish drags.
        if (event.detail === 0) setOpen(value => !value)
      }}>
      <PetSprite mood={mood} />
      {badgeCount > 0 && <span className="dchat-pet-badge" data-mood={badgeMood}>{badgeCount > 99 ? '99+' : badgeCount}</span>}
    </button>}
  </div>
}
