import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  Button, Checkbox, DiffBlock, focusWithoutRing, IconSlidersTwoOutlineRegular, IconBranchOutlineRegular, IconCheckOutlineRegular,
  IconChevronDownOutlineRegular, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular,
  IconCloseFillRegular, IconCloseOutlineRegular, IconCompactOutlineRegular, IconDataOutlineRegular,
  IconDownloadOutlineRegular, IconGoalOutlineRegular, IconPaperPlaneOutlineRegular, IconPlanOutlineRegular,
  IconNewChatOutlineRegular, IconPaperclipOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular, IconSendOutlineRegular,
  IconStopFillRegular, Input, isMobileDevice, MarkdownDelegateProvider, MarkdownText,
  IconLinkOutlineRegular, IconUsersOutlineRegular, Menu, MenuGroup, MenuSurface, Modal, observeStickyMenuGroups,
  UserMessageBubble, PermissionIconFullAccessRegular, rankByName, StateDot, Tag, TextShimmer, Toast, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { AttachmentRail } from '@deepseek-ai/dsh-client-ui-attachment/src/AttachmentRail.tsx'
import { TurnNavigator } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnNavigator.tsx'
import { RunningStatus } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/RunningStatus.tsx'
import { formatDuration } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx'
import { ConversationHeader } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationHeader.tsx'
import { ConversationWidthControls } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationWidthControls.tsx'
import bubbleLayout from './user-message.module.css'
import inputLayout from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/InputBar.module.css'
import conversationLayout from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css'
import { TodoPanel } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/TodoPanel.tsx'
import {
  accountChoiceLabel, applyEvent, attachmentIssue, buildElicitationContent, dshDraftSelection, composerAccount, configGroups, createSession, elicitationQuestions, encodeAttachment, engineLabel, fileUriReference, getGitBranches, inlineFileReference,
  hasDraggedFiles, markdownFileReference, normalizeMarkdownFileUrls, openEvents, permissionId,
  projectActivity, pendingSteerText, promptDelivery, resolvePreviewChoice, sessionAction,
  clearDirectHandoff, stripClientHandoffEnvelope,
} from './chat-state.mjs'
import { AgentSwitchControl, HandoffHistorySection, HandoffOriginBadge } from './HandoffModal.jsx'
import { connectionGroup, connectionOrder, orderedChoices } from './connection-menu.mjs'
import { createWorktreePrompt } from './worktree-prompt.mjs'
import { avoidComposerOverlap } from './eva-composer-layout.mjs'
import { WorktreeToggle } from './WorktreeToggle.jsx'
import { useComposerCommands } from './ComposerCommands.jsx'
import { commandEntries } from './composer-commands.mjs'
import { EngineDropdown, EngineLogo } from './EngineHero.jsx'
import { EngineSettings } from './EngineSettings.jsx'
import { ReviewCommand } from './ReviewCommand.jsx'
import { codexPromptCommand } from './review-command.mjs'
import { MessageQueue, pendingQueueSubmission } from './MessageQueue.jsx'
import { NativeQuestion } from './NativeQuestion.jsx'
import { DirectPlanReview } from './PlanReview.jsx'
import { elicitationPlanReview, planReviewContent } from './plan-review.mjs'
import { AgyArtifactCards, AgyPendingReviewCard } from './AgyReview.jsx'
import {
  buildAgyFeedbackText, buildAgyProceedText, pendingAgyReviewArtifacts, placeAgyReviewArtifacts,
} from './agy-review.mjs'
import { SessionStatus } from './SessionStatus.jsx'
import { SessionPet } from './SessionPet.jsx'
import { RunningJobsAction } from './RunningJobs.jsx'
import { TranscriptActivity, diffBlockLabels, toolIcons } from './TranscriptActivity.jsx'
import { WorkspaceDiff } from './WorkspaceDiff.jsx'
import { appendReviewQuote } from './workspace-diff-view.mjs'
import { questionReply } from './codex-transcript.mjs'
import { sameCwd } from './sidebar-history.mjs'
import { WorkspacePicker } from './WorkspacePicker.jsx'
import { createTranscriptFollow, isNearTranscriptBottom, transcriptTurnItems } from './transcript-scroll.mjs'
import { sessionInputHistory, stepInputHistory } from './input-history.mjs'

const noAgents = []
const noTools = []
const nativeSyncEngines = new Set(['codex', 'agy', 'claude'])
const nativeSyncStatuses = new Set(['synced', 'current', 'busy', 'conflict', 'unavailable'])

const isBackgroundTool = tool => {
  if (!tool) return false
  if (tool.execution?.background || tool._meta?.background) return true
  const text = `${tool.execution?.output ?? ''}\n${tool.execution?.outputTail ?? ''}\n${tool.execution?.stdout ?? ''}`
  return /running as a background task|background task with task id:/i.test(text)
}

const isActiveTool = tool => tool?.status === 'pending' || tool?.status === 'in_progress'
const defaultSubmissionSettings = { getSnapshot: () => undefined, subscribe: () => () => {} }
const INITIAL_VISIBLE_MESSAGES = 24
const LOAD_MORE_MESSAGES_STEP = 32
const commandIcons = new Map([
  ['compact', IconCompactOutlineRegular],
  ['permission', PermissionIconFullAccessRegular],
  ['model', IconDataOutlineRegular],
  ['goal', IconGoalOutlineRegular],
  ['plan', IconPlanOutlineRegular],
  ['feedback', IconPaperPlaneOutlineRegular],
  ['export', IconDownloadOutlineRegular],
])

const RIGHTBAR_MIN = 300
const RIGHTBAR_DEFAULT_RATIO = 0.45
const RIGHTBAR_MAX_RATIO = 0.7
const RIGHTBAR_CENTER_MIN = 360
const RIGHTBAR_WIDTH_KEY = 'dsh-direct-chat.rightbar-width'

// Earlier DSH hosts keep the user bubble private to MessageItem.
function MessageBubble({ children }) {
  return UserMessageBubble
    ? <UserMessageBubble data-message-bubble="">{children}</UserMessageBubble>
    : <div className={bubbleLayout.bubble} data-message-bubble="">{children}</div>
}

function clampRightbarWidth(width, maxWidth = 1200) {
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

export function DirectChat({ bloomSwitcher, navigation, startNative, instantHandoff, renderFactorySlot, useContextMenu, workspaceSource, engineSource, diffController, renderRightbar, performanceSettings, submissionSettings, queueDock, questionComposer, statusStore, nativeFailures, nativeSessions, useSessions, useSessionStatus, useWorkspaces, usePanelInfo, openDirect, openNative, t }) {
  const BloomSwitcher = useSyncExternalStore(bloomSwitcher.subscribe, bloomSwitcher.getSnapshot)
  const target = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
  const { engines, status: engineStatus } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const diffState = useSyncExternalStore(
    diffController?.subscribe ?? defaultSubmissionSettings.subscribe,
    diffController?.getSnapshot ?? (() => ({ open: false })),
  )
  const [column, setColumn] = useState(null)
  const [metadata, setMetadata] = useState(null)
  const parent = useRef(null)
  const [agentSummary, setAgentSummary] = useState(null)
  const [runtimeSummary, setRuntimeSummary] = useState(null)
  const shellRef = useRef(null)
  const [shellWidth, setShellWidth] = useState(() => typeof window !== 'undefined' ? window.innerWidth : 1200)
  const [rightbarWidth, setRightbarWidth] = useState(readSavedRightbarWidth)
  const [draggingSplit, setDraggingSplit] = useState(false)
  const dragOriginRef = useRef(null)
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

  const startSplitDrag = event => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragOriginRef.current = { x: event.clientX, width: resolvedRightbarWidth }
    setDraggingSplit(true)
  }
  const moveSplitDrag = event => {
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
    const onEnd = event => {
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
        title={t('parallel.parent')} onClick={() => navigation.open(current.parentId)}>
        <IconChevronLeftOutlineRegular size={16} />
        <span>{parent.current?.id === current.parentId ? parent.current.title : t('agents.parent')}</span>
      </Button>}
      <span className="dchat-title-text" title={current?.title}>{current?.title || t('panel')}</span>
      {current && (() => {
        const engStatus = engines.find(item => item.id === current.engine)?.status
        if (!engStatus?.updateAvailable) return null
        return <span className="dchat-engine-pill" data-tone="update">
          {t('engine.updateAvailable', { version: engStatus.latestVersion })}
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
    {target.id && nativeSyncEngines.has(current?.engine ?? target.engine) && <NativeSyncAction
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
      style={!target.id && engineMeta?.accentColor ? { '--dchat-hero-accent': engineMeta.accentColor } : undefined} aria-label={t('panel')}>
      <ConversationHeader sessionId={target.id || undefined}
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
            queueDock={queueDock} questionComposer={questionComposer} onAgentSummary={setAgentSummary} onRuntimeSummary={setRuntimeSummary} onSession={setMetadata}
            renderFactorySlot={renderFactorySlot} workspaceSource={workspaceSource} t={t} />
        </div>
        <ConversationWidthControls container={column} phase={target.id ? 'active' : 'hero'} />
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

function NativeSyncAction({ id, summary, refreshHistory, t }) {
  const [syncing, setSyncing] = useState(false)
  const [notice, setNotice] = useState(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const request = useRef(false)
  const noticeSequence = useRef(0)
  const conflict = summary?.nativeConflict || notice?.status === 'conflict'
  const busy = summary?.busy || summary?.pending
  const disabled = syncing || (!conflict && (!summary?.ready || busy))
  const label = t(syncing ? 'nativeSync.syncing' : conflict ? 'nativeSync.view' : busy ? 'nativeSync.busy' : 'nativeSync.action')

  const activate = async () => {
    if (disabled || request.current) return
    if (conflict) {
      setPreviewOpen(true)
      return
    }
    request.current = true
    setSyncing(true)
    setNotice(null)
    let status = 'failed'
    try {
      const result = await sessionAction(id, 'sync-native', {})
      if (nativeSyncStatuses.has(result?.status)) status = result.status
    } catch {}
    request.current = false
    setSyncing(false)
    setNotice({ status, sequence: ++noticeSequence.current })
    if (status === 'synced') void refreshHistory?.()
  }

  return <>
    <Tooltip label={label} side="bottom" align="end" portal>
      <Button className="dchat-native-sync" size="sm" aria-label={label} aria-disabled={disabled || undefined}
        aria-haspopup={conflict ? 'dialog' : undefined} aria-busy={syncing || undefined} onClick={activate}>
        {syncing ? <StateDot state="ongoing" /> : conflict
          ? <IconBranchOutlineRegular size={16} />
          : <IconRefreshOutlineRegular size={16} />}
      </Button>
    </Tooltip>
    {notice && <Toast key={notice.sequence} text={t(`nativeSync.${notice.status}`)}
      tone={['synced', 'current'].includes(notice.status) ? 'success' : undefined} onDone={() => setNotice(null)} />}
    {previewOpen && <NativeHistoryPreview id={id} close={() => setPreviewOpen(false)} t={t} />}
  </>
}

function NativeHistoryPreview({ id, close, t }) {
  const [messages, setMessages] = useState(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    sessionAction(id, 'native-preview', {}).then(result => {
      if (!active) return
      if (Array.isArray(result?.messages)) {
        setMessages(result.messages.filter(message => message?.role === 'user' || message?.role === 'assistant'))
      } else {
        setFailed(true)
      }
    }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [id])

  return <Modal open title={t('nativeSync.previewTitle')} description={t('nativeSync.previewDescription')}
    closeLabel={t('close')} onClose={close} className="dchat-native-preview"
    footer={<Button variant="outline" data-modal-autofocus onClick={close}>{t('close')}</Button>}>
    {failed ? <p className="dchat-error" role="alert">{t('nativeSync.previewFailed')}</p>
      : messages === null ? <p className="dchat-status" role="status">{t('nativeSync.previewLoading')}</p>
      : !messages.length ? <p className="dchat-status" role="status">{t('nativeSync.previewEmpty')}</p>
      : <div className="dchat-native-preview-transcript" tabIndex={0} aria-label={t('transcript')}>
        {messages.map((message, index) => <NativePreviewMessage key={index} message={message} t={t} />)}
      </div>}
  </Modal>
}

function localizeError(t, value, code) {
  if (typeof value !== 'string' || !value) return ''
  const key = typeof code === 'string' && code ? code : value
  const translated = t(key)
  return translated === key ? value : translated
}

function NativePreviewMessage({ message, t }) {
  const { text, role, thought, tools } = message
  return <article className="dchat-native-preview-message" aria-label={t(role === 'user' ? 'you' : 'nativeSync.assistant')}>
    <h3>{t(role === 'user' ? 'you' : 'nativeSync.assistant')}</h3>
    {typeof thought === 'string' && thought && <details>
      <summary>{t('thought')}</summary>
      <p>{thought}</p>
    </details>}
    {Array.isArray(tools) && tools.length > 0 && <details>
      <summary>{t('nativeSync.tools', { count: tools.length })}</summary>
      <ul>{tools.map((tool, index) => <li key={index}>
        {t(Object.hasOwn(toolIcons, tool?.kind) ? `activity.${tool.kind}` : 'permission.tool')}
        {['pending', 'in_progress', 'completed', 'failed'].includes(tool?.status) && ` · ${t(tool.status)}`}
      </li>)}</ul>
    </details>}
    {typeof text === 'string' && text && <p>{text}</p>}
  </article>
}

function SessionPane({ queueDock, questionComposer, onAgentSummary, onRuntimeSummary, target, navigation, startNative, instantHandoff, openDirect, openNative, performanceSettings, submissionSettings = defaultSubmissionSettings, onSession, renderFactorySlot, workspaceSource, engine, engines, engineStatus, engineSource, reloadEngines, diffController, canAutoOpenPlan = false, t }) {
  const blank = !target.id
  const instantState = useSyncExternalStore(
    instantHandoff?.subscribe ?? defaultSubmissionSettings.subscribe,
    instantHandoff?.getSnapshot ?? (() => ({ busy: false, sourceKey: '', summarizing: false })),
    instantHandoff?.getSnapshot ?? (() => ({ busy: false, sourceKey: '', summarizing: false })),
  )
  const [accountSettingsOpen, setAccountSettingsOpen] = useState(false)
  const cwd = target.cwd ?? ''
  const [draftProfiles, setDraftProfiles] = useState(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem('dsh-direct-chat.draft-profiles') ?? 'null')
      return saved && typeof saved === 'object' ? saved : {}
    } catch { return {} }
  })
  const selectDraftProfile = (targetEngine, profileId) => {
    setDraftProfiles(prev => {
      const defaultId = engines.find(item => item.id === targetEngine)?.defaultProfileId ?? 'default'
      const next = { ...prev, [targetEngine]: { profileId, defaultId } }
      try { sessionStorage.setItem('dsh-direct-chat.draft-profiles', JSON.stringify(next)) } catch {}
      return next
    })
  }
  const draftEngineInfo = blank ? engines.find(item => item.id === engine) : undefined
  const defaultId = draftEngineInfo?.defaultProfileId ?? 'default'
  const savedSource = draftProfiles[engine]
  // A changed engine default supersedes an older tab's draft preference.
  const requestedProfileId = typeof savedSource === 'string'
    ? (defaultId === 'default' ? savedSource : undefined)
    : savedSource?.defaultId === defaultId ? savedSource.profileId : undefined
  const draftSelection = dshDraftSelection(draftEngineInfo, requestedProfileId)
  const { model: draftModel, legacyModelId } = draftSelection
  const profileId = draftSelection.profileId ?? draftEngineInfo?.defaultProfileId
  const waitingForDraftProfile = !draftEngineInfo && (engineStatus === 'idle' || engineStatus === 'loading')
  const [prepared, setPrepared] = useState(null)
  const [prepareAttempt, setPrepareAttempt] = useState(0)
  const [gitBranches, setGitBranches] = useState(null)
  const [worktreeDraft, setWorktreeDraft] = useState({ cwd: '', enabled: false, from: undefined })
  const gitInfo = gitBranches?.cwd === cwd ? gitBranches.info : null
  const worktreeEnabled = worktreeDraft.cwd === cwd && worktreeDraft.enabled
  const worktreeFrom = worktreeDraft.cwd === cwd ? worktreeDraft.from : undefined
  const worktreeBase = worktreeFrom === undefined ? gitInfo?.current : worktreeFrom
  const sendWorktree = useMemo(() => createWorktreePrompt(cwd, worktreeBase), [cwd, worktreeBase])
  const preparation = prepared?.engine === engine && prepared?.cwd === cwd && prepared.profileId === profileId &&
    prepared.legacyModelId === legacyModelId && prepared.attempt === prepareAttempt ? prepared : null
  const id = target.id ?? preparation?.session?.id
  const [feed, setFeed] = useState(null)
  const session = feed?.id === id ? feed : preparation?.session ?? null
  const [stream, setStream] = useState(null)
  const connection = stream && stream.id === id ? stream.phase : 'connecting'
  const [connectAttempt, setConnectAttempt] = useState(0)
  const composer = navigation.draftFor(target, engine)
  const { text: draft, command: stagedCommand, attachments, sending, error: sendError } =
    useSyncExternalStore(composer.subscribe, composer.getSnapshot)
  const { setText: setDraft, setCommand: setStagedCommand, setAttachments } = composer
  const [draggingFiles, setDraggingFiles] = useState(false)
  const fileDragDepth = useRef(0)
  const [error, setError] = useState('')
  const [invalidEvent, setInvalidEvent] = useState(false)
  const modelSave = useRef(null)
  useLayoutEffect(() => () => { modelSave.current = null }, [id])
  const [pendingAction, setPending] = useState(null)
  const pending = sending ? 'prompt' : pendingAction
  const [steerEcho, setSteerEcho] = useState(null)
  const [queueEcho, setQueueEcho] = useState(null)
  const [deliveryMenuOpen, setDeliveryMenuOpen] = useState(false)
  const subscribeSubmission = useCallback(listener => submissionSettings.subscribe(listener), [submissionSettings])
  const readSubmission = useCallback(() => submissionSettings.getSnapshot()?.value?.busyEnter, [submissionSettings])
  const nativeComposerHooks = !useSyncExternalStore(subscribeClaudeStyle, hasClaudeStyle, () => false)
  const busyEnter = useSyncExternalStore(subscribeSubmission, readSubmission, readSubmission)
  const [mobileOptionsOpen, setMobileOptionsOpen] = useState(false)
  const optionsRowId = useId()
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const [parallelOpen, setParallelOpen] = useState(false)
  const [visibleWindow, setVisibleWindow] = useState({ id: null, count: INITIAL_VISIBLE_MESSAGES })
  const [followingTail, setFollowingTail] = useState(true)
  const [follow] = useState(() => createTranscriptFollow(setFollowingTail))
  const [activeTurn, setActiveTurn] = useState(null)
  const [expandedTools, setExpandedTools] = useState({ id: null, tools: new Set() })
  const pendingTurnJumpRef = useRef(null)
  const scrollAnchorRef = useRef(null)
  const lastScrollTopRef = useRef(0)
  const scrollRafRef = useRef(0)
  const modelTriggerRef = useRef(null)
  const [commandDialog, setCommandDialog] = useState(null)
  const transcript = useRef(null)
  const transcriptContent = useRef(null)
  const inputRegion = useRef(null)
  useLayoutEffect(() => avoidComposerOverlap(inputRegion.current), [])
  const input = useRef(null)
  useLayoutEffect(() => {
    const el = input.current
    if (!el || globalThis.CSS?.supports?.('field-sizing', 'content')) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [draft, blank])
  const fileInput = useRef(null)
  const reviewInput = useRef(null)
  const focusReviewInput = useRef(false)
  const agyReviewRef = useRef({ approve: async () => false, sendFeedback: async () => false })
  const [dismissedReviews, setDismissedReviews] = useState({})
  const nextAttachment = useRef(Math.max(-1,...attachments.map(item => item.id)) + 1)
  const diffId = blank && !cwd ? undefined : id
  const diffCwd = diffId ? session?.cwd || (blank ? cwd : diffController?.knownCwd(diffId)) : undefined

  reviewInput.current = format => {
    if (!input.current || pending === 'prompt' || stagedCommand || draft.trimStart().startsWith('/')) return false
    focusReviewInput.current = true
    setDraft(current => appendReviewQuote(current, format))
    return true
  }
  useLayoutEffect(() => {
    if (!focusReviewInput.current) return
    focusReviewInput.current = false
    input.current?.focus({ preventScroll: true })
    input.current?.setSelectionRange(draft.length, draft.length)
  }, [draft])

  useEffect(() => {
    if (!blank || !cwd) {
      setGitBranches(null)
      return
    }
    const controller = new AbortController()
    getGitBranches(cwd, controller.signal).then(info => {
      if (!controller.signal.aborted) setGitBranches({ cwd, info })
    }).catch(() => {
      if (!controller.signal.aborted) setGitBranches({ cwd, info: null })
    })
    return () => controller.abort()
  }, [blank, cwd])

  const refreshGitBranches = useCallback(async () => {
    if (!cwd) return
    try {
      const info = await getGitBranches(cwd)
      setGitBranches({ cwd, info })
    } catch {}
  }, [cwd])

  useEffect(() => {
    if (!blank || !engine || waitingForDraftProfile) return
    let current = true
    createSession(engine, cwd, profileId, legacyModelId).then(session => {
      if (current) setPrepared({ engine, profileId, legacyModelId, cwd, attempt: prepareAttempt, session })
    }, error => {
      if (current) setPrepared({ engine, profileId, legacyModelId, cwd, attempt: prepareAttempt, error: error.message })
    })
    return () => { current = false }
  }, [blank, engine, cwd, profileId, legacyModelId, prepareAttempt, waitingForDraftProfile])

  useEffect(() => {
    if (!id) return
    setStream({ id, phase: 'connecting' })
    const source = openEvents(id)
    source.onerror = () => setStream({ id, phase: 'disconnected' })
    source.onmessage = ({ data }) => {
      try {
        const event = JSON.parse(data)
        if (event.type === 'snapshot') {
          const { engine, cwd, title, parentId, handoffFrom, handoffContext } = event.data
          onSession({ id, engine, cwd, title, parentId, handoffFrom, handoffContext })
          setStream({ id, phase: 'ready' })
          setInvalidEvent(false)
        }
        setFeed(previous => applyEvent(previous?.id === id ? previous : null, event))
        if (event.type === 'done' || event.type === 'error') void navigation.refreshHistory?.()
      } catch {
        setInvalidEvent(true)
      }
    }
    return () => source.close()
  }, [id, connectAttempt, onSession, navigation])

  useLayoutEffect(() => {
    follow.setFollowing(true)
    lastScrollTopRef.current = 0
    scrollAnchorRef.current = null
    pendingTurnJumpRef.current = null
    setActiveTurn(null)
    return () => {
      follow.cancelSample()
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = 0
    }
  }, [follow, id])

  useLayoutEffect(() => {
    const node = transcript.current
    if (!node || blank) return
    const settle = () => follow.settle(node)
    node.addEventListener('scrollend', settle)
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      if (follow.following && !follow.pending) lastScrollTopRef.current = follow.toBottom(node)
    }) : null
    observer?.observe(node)
    if (transcriptContent.current) observer?.observe(transcriptContent.current)
    return () => {
      observer?.disconnect()
      node.removeEventListener('scrollend', settle)
    }
  }, [blank, follow, id])

  useLayoutEffect(() => {
    const node = transcript.current
    if (!node || blank) return
    if (pendingTurnJumpRef.current !== null) {
      const targetIdx = pendingTurnJumpRef.current
      const el = node.querySelector(`[data-message-index="${targetIdx}"]`)
      if (el) {
        pendingTurnJumpRef.current = null
        scrollAnchorRef.current = null
        const top = Math.max(0, node.scrollTop + el.getBoundingClientRect().top - node.getBoundingClientRect().top - 16)
        node.scrollTop = top
        lastScrollTopRef.current = node.scrollTop
        follow.setFollowing(isNearTranscriptBottom(node))
        return
      }
    }
    if (scrollAnchorRef.current) {
      const { prevHeight, prevTop } = scrollAnchorRef.current
      scrollAnchorRef.current = null
      const nextTop = Math.max(0, prevTop + (node.scrollHeight - prevHeight))
      node.scrollTop = nextTop
      lastScrollTopRef.current = node.scrollTop
      return
    }
    if (follow.following && !follow.pending) lastScrollTopRef.current = follow.toBottom(node)
  }, [blank, follow, id, session, visibleWindow])

  const perform = async (action, data, onError = setError) => {
    if (!id || pending || connection !== 'ready') return false
    setPending(action)
    setError('')
    try {
      const savedModel = modelSave.current && await modelSave.current
      const payload = typeof data === 'function' ? await data(savedModel?.capabilities) : data
      if (session?.engine === 'agy') {
        if (action === 'prompt' && payload?.delivery === 'steer') {
          setSteerEcho({ id, text: payload.text, start: session.messages.length })
        } else if (action === 'queue' && ['steer', 'steer-all'].includes(payload?.action)) {
          const ids = payload.action === 'steer' ? [payload.id] : session.queue.map(item => item.id)
          setSteerEcho({ id, ids })
        }
      }
      const result = await sessionAction(id, action, payload)
      if (result && result.id === id && Array.isArray(result.messages)) {
        setFeed(previous => previous?.id && previous.id !== id ? previous
          : applyEvent(previous?.id === id ? previous : null, { type: 'snapshot', data: result }))
      }
      return true
    } catch (error) {
      const translated = error.code ? t(error.code) : ''
      onError(translated && translated !== error.code ? translated : error.message || t('request.failed'))
      return false
    } finally {
      setSteerEcho(null)
      setPending(null)
    }
  }

  const performReviewAction = async (action, data) => {
    let failure = ''
    const ok = await perform(action, data, message => { failure = message })
    if (!ok) throw new Error(failure || t('request.failed'))
  }

  const busy = Boolean(session?.busy)
  const promptBusy = busy && pendingAction !== 'configure'
  const [fallbackStartedAt, setFallbackStartedAt] = useState(undefined)
  useEffect(() => {
    setFallbackStartedAt(busy && !session?.runStartedAt ? Date.now() : undefined)
  }, [busy, session?.runStartedAt, id])
  const runStartedAt = busy ? (session?.runStartedAt ?? fallbackStartedAt) : undefined
  const ready = connection === 'ready'
  const capabilities = session?.capabilities ?? {}
  const currentEngine = session?.engine ?? (blank ? engine : undefined)
  const engineInfo = engines.find(item => item.id === currentEngine)
  const displayedAccount = composerAccount(session?.account, engineInfo, blank && engine, profileId)
  const currentCapabilities = engineInfo?.capabilities
  const readOnly = capabilities.readOnly === true
  const needsEngine = blank && !engine
  const agyArtifacts = session?.engine === 'agy' ? (session?.reviewArtifacts ?? noAgents) : noAgents
  const canActAgyReview = ready && !busy && !pending && !readOnly
  const sendAgyReviewPrompt = async text => {
    if (!text || !ready || busy || pending || readOnly) throw new Error(t('request.failed'))
    let failure = ''
    const ok = await perform('prompt', { text }, message => { failure = message })
    if (!ok) throw new Error(failure || t('request.failed'))
    follow.setFollowing(true)
    navigation.refreshHistory?.()
    return true
  }
  const approveAgyArtifact = artifact => sendAgyReviewPrompt(buildAgyProceedText(artifact, t))
  const feedbackAgyArtifact = (artifact, note) => sendAgyReviewPrompt(buildAgyFeedbackText(artifact, note, t))
  const dismissAgyArtifact = artifact => {
    if (!id || !artifact?.path) return
    setDismissedReviews(current => ({
      ...current,
      [id]: { ...current[id], [artifact.path]: artifact.updatedAt },
    }))
    void sessionAction(id, 'dismiss-review', { dismissedAt: artifact.updatedAt }).catch(() => {})
  }
  agyReviewRef.current = { approve: approveAgyArtifact, sendFeedback: feedbackAgyArtifact }
  const agyReviewControl = useMemo(() => ({
    canAct: canActAgyReview,
    busy,
    readOnly,
    approve: artifact => agyReviewRef.current.approve(artifact),
    sendFeedback: (artifact, note) => agyReviewRef.current.sendFeedback(artifact, note),
  }), [canActAgyReview, busy, readOnly])
  useLayoutEffect(() => diffController?.bindTarget(diffId && diffCwd ? {
    id: diffId,
    cwd: diffCwd,
    addReviewToInput: format => reviewInput.current(format),
    ...(session?.engine === 'agy' ? { reviewArtifacts: agyArtifacts, reviewControl: agyReviewControl } : {}),
  } : null),
    [diffController, diffId, diffCwd, session?.engine, agyArtifacts, agyReviewControl])
  const commandKey = stagedCommand && `cmd.${stagedCommand}`
  const commandTitle = commandKey && t(commandKey)
  const stagedTitle = commandTitle === commandKey ? null : commandTitle
  const hasDraft = Boolean(draft.trim()) || attachments.length > 0 || Boolean(stagedCommand)
  const canSendPrompt = ready && !pending && hasDraft
  const steeringActive = Boolean(session?.steering) || Boolean(steerEcho && steerEcho.id === id)
  const canSteer = busy && capabilities.steer === true && !steeringActive
  const canSteerDraft = canSteer && !stagedCommand && !attachments.length && !draft.trimStart().startsWith('/')
  const queue = session?.queue ?? noAgents
  const canSteerQueue = ready && !pending && !hasDraft && canSteer && queue.length > 0
  const deliveryFor = alternate => promptDelivery(busy, canSteerDraft, busyEnter, alternate, queue.length > 0)
  const primaryDelivery = deliveryFor(false)
  const sendLabel = t(primaryDelivery ? `send.${primaryDelivery}` : 'send')
  useEffect(() => { if (!canSteerDraft || !hasDraft) setDeliveryMenuOpen(false) }, [canSteerDraft, hasDraft])
  const imageIssue = (files, media) => {
    if (!dshProvider) return ''
    const images = files.filter(file => file.type.startsWith('image/'))
    if (images.length && !media.image) return 'attachment.visionRequired'
    if (images.some(file => media.imageMimeTypes && !media.imageMimeTypes.includes(file.type))) return 'attachment.imageFormat'
    return ''
  }
  const stage = files => {
    if (!files.length || pending === 'prompt') return
    const issue = attachmentIssue([...attachments.map(item => item.file), ...files]) || (!modelSave.current && imageIssue(files, capabilities))
    if (issue) { setError(t(issue)); return }
    setError('')
    setAttachments([...attachments, ...files.map(file => ({ id: nextAttachment.current++, file }))])
  }
  const submitPrompt = async data => {
    const settle = composer.beginSend()
    if (!settle) return
    follow.setFollowing(true)
    let failure = ''
    if (blank && worktreeEnabled && gitInfo?.isGit && gitInfo.commit) {
      setPending('prompt')
      setError('')
      try {
        const savedModel = modelSave.current && await modelSave.current
        const options = savedModel?.options ?? configOptions
        const payload = typeof data === 'function' ? await data(savedModel?.capabilities) : data
        const boundProfileId = session?.account?.id ?? profileId
        const dshModel = boundProfileId?.startsWith('dsh:')
          ? options.find(option => option.category === 'model')?.currentValue : undefined
        await sendWorktree({ engine, profileId: boundProfileId, dshModel, options, payload, navigation, target })
        settle(true, '')
        const editor = input.current
        if (editor?.form && editor.ownerDocument.activeElement === editor && isMobileDevice()) {
          focusWithoutRing(editor.form, { preventScroll: true })
        }
        setWorktreeDraft({ cwd: '', enabled: false, from: undefined })
        return
      } catch (err) {
        const translated = err?.code ? t(err.code) : ''
        failure = translated && translated !== err?.code ? translated : err?.message || t('request.failed')
        setError(failure)
        settle(false, failure)
        return
      } finally {
        setPending(null)
      }
    }
    const sent = await perform('prompt', data, message => { failure = message })
    settle(sent, failure)
    if (sent) {
      const editor = input.current
      if (editor?.form && editor.ownerDocument.activeElement === editor && isMobileDevice()) {
        focusWithoutRing(editor.form, { preventScroll: true })
      }
      if (blank) navigation.open(id, target)
      else navigation.refreshHistory?.()
    }
  }
  const executeImmediateCommand = async commandText => {
    if (!ready || busy || pending) return
    if (attachments.length) { setError(t('composer.commandNoAttachments')); return }
    if (!stagedCommand && commandText.startsWith(draft.trim().toLowerCase())) setDraft(commandText)
    await submitPrompt({ text: commandText })
  }
  const send = async (delivery = primaryDelivery) => {
    if (!canSendPrompt) return
    const effectiveText = stagedCommand
      ? `/${stagedCommand}${draft.trim() ? ` ${draft.trim()}` : ''}`
      : (draft.trim() ? draft : '')
    const promptCommand = codexPromptCommand(effectiveText)
    const commandDialogs = capabilities.commandDialogs ?? currentCapabilities?.commandDialogs
    const hasCommandDialog = commandDialogs?.includes(promptCommand)
    if (hasCommandDialog && promptCommand === 'review' && effectiveText.trim() === '/review') {
      if (entries.some(entry => entry.name === 'review')) setCommandDialog('review')
      else setError(t('composer.reviewUnavailable'))
      return
    }
    const isCompactCommand = promptCommand === 'compact' && entries.some(entry => entry.name === 'compact')
    if ((hasCommandDialog || isCompactCommand) && attachments.length) {
      setError(t('composer.commandNoAttachments'))
      return
    }
    const files = attachments.map(item => item.file)
    const echo = delivery === 'queue' ? pendingQueueSubmission(effectiveText, files, capabilities) : null
    if (echo) setQueueEcho(echo)
    await submitPrompt(async (media = capabilities) => {
      const payload = { text: effectiveText, delivery, clientRequestId: echo?.requestId }
      if (!files.length) return payload
      const issue = attachmentIssue(files) || imageIssue(files, media)
      if (issue) throw new Error(t(issue))
      return { ...payload, attachments: await Promise.all(files.map(file => encodeAttachment(file, media))) }
    })
    if (echo) {
      setQueueEcho(null)
      for (const file of echo.attachments) if (file.type === 'image') URL.revokeObjectURL(file.value.previewUrl)
    }
  }

  const activity = useMemo(() => projectActivity(session?.updates ?? []), [session?.updates])
  const hasLiveActivity = activity.steps.length > 0
  const toggleExecution = useCallback(toolId => setExpandedTools(previous => {
    const tools = new Set(previous.id === id ? previous.tools : undefined)
    if (tools.has(toolId)) tools.delete(toolId)
    else tools.add(toolId)
    return { id, tools }
  }), [id])
  const activeExpandedTools = expandedTools.id === id ? expandedTools.tools : undefined
  const footnotes = t('footnotes')
  const copyLabel = t('copy')
  const copiedLabel = t('copied')
  const markdownLabels = useMemo(() => ({ footnotes, code: { copyLabel, copiedLabel } }), [footnotes, copyLabel, copiedLabel])
  const openFile = useCallback((path, { line } = {}) => {
    if (id && typeof path === 'string' && path) diffController.openFile(id, { path, line })
  }, [diffController, id])
  const openMarkdownFile = useCallback((path, { line } = {}) => {
    const location = markdownFileReference(path, line)
    openFile(location.path, location)
  }, [openFile])
  const openMarkdownExternalLink = useCallback(href => {
    const file = fileUriReference(href)
    if (file) {
      openFile(file.path, { line: file.line })
      return
    }
    window.open(href, '_blank', 'noopener,noreferrer')
  }, [openFile])
  const fileMentions = useMemo(() => ({
    resolve(value) {
      const file = inlineFileReference(value)
      if (!file) return
      return { open: () => openFile(file.path, { line: file.line }), label: t('file.open', { path: value }), title: value }
    },
  }), [openFile, t])
  const reasoningMarkdown = useMemo(() => ({ labels: markdownLabels, fileMentions }), [markdownLabels, fileMentions])
  const planPreview = { ...reasoningMarkdown, openFile: openMarkdownFile, openExternalLink: openMarkdownExternalLink }
  const connectionError = preparation?.error || (connection === 'disconnected' ? t('disconnected') : '')
  const sessionError = localizeError(t, session?.error, session?.errorCode)
  // A failed open keeps the event stream alive, so surface it with the same
  // reconnect affordance as a dropped stream.
  const openFailure = session?.errorCode ? sessionError : ''
  const configOptions = useMemo(() =>
    Array.isArray(session?.options) ? session.options.filter(item => item?.type === 'select' && configGroups(item).length > 0) : [],
  [session?.options])
  const sessionModel = configOptions.find(option => option.category === 'model')
  const model = sessionModel ?? draftModel
  const effort = configOptions.find(option => option.category === 'thought_level')
  const titleModel = configOptions.find(option => option.id === 'dsh_title_model')
  const otherOptions = configOptions.filter(option => option !== sessionModel && option !== effort && option !== titleModel)
  const changeConfig = (id, value) => perform('configure', { id, value })
  const dshProvider = displayedAccount?.id?.startsWith('dsh:')
  const changeModel = async (optionId, value) => {
    if (!dshProvider) return changeConfig(optionId, value)
    if (!id || !ready || pending || busy || modelSave.current) return false
    setError('')
    const save = sessionAction(id, 'configure', { id: optionId, value })
    modelSave.current = save
    try {
      const result = await save
      if (modelSave.current !== save) return false
      setFeed(previous => {
        if (previous?.id !== id) return previous
        const hasLiveSelection = previous.options !== session?.options &&
          previous.options?.some(option => option.id === optionId && option.currentValue === value)
        const options = hasLiveSelection ? previous.options : result.options
        const capabilities = previous.capabilities === session?.capabilities
          ? result.capabilities ?? previous.capabilities : previous.capabilities
        return options === previous.options && capabilities === previous.capabilities
          ? previous : { ...previous, options, capabilities }
      })
      return true
    } catch (error) {
      if (modelSave.current === save) setError(error.message || t('request.failed'))
      return false
    } finally {
      if (modelSave.current === save) modelSave.current = null
    }
  }
  const configDisabled = !ready || busy || Boolean(pending)
  const canStartParallel = !blank && capabilities.parallel === true
  const commands = session?.updates?.some(item => item.update?.sessionUpdate === 'available_commands_update')
    ? activity.commands : projectActivity(preparation?.session?.updates ?? []).commands
  const entries = commandEntries(commands)
  const modeOption = otherOptions.find(option => option.category === 'mode')
  const teamCommands = ['teamwork', 'swarm'].map(name => entries.find(command => command.name === name)).filter(Boolean)
  const addItems = [
    ...(!needsEngine && !readOnly ? [{
      id: 'ui:attachment', name: 'file', title: t('plus.file'), icon: IconPaperclipOutlineRegular,
      onSelect: () => fileInput.current?.click(),
    }] : []),
    ...(canStartParallel ? [{
      id: 'ui:parallel', name: 'parallel', title: t('parallel.title'), icon: IconBranchOutlineRegular,
      onSelect: () => setParallelOpen(true),
    }] : []),
  ]
  const localizeCommand = entry => {
    const key = `cmd.${entry.name}`
    const translated = t(key)
    return { ...entry, title: translated && translated !== key ? translated : undefined, icon: commandIcons.get(entry.name) }
  }
  const pickerEntries = [
    ...(modeOption ? [{
      id: 'ui:permission', name: 'permission', label: '/permission', title: t('cmd.permission'),
      icon: PermissionIconFullAccessRegular, description: modeOption.name, onSelect: () => { setMobileOptionsOpen(true); setModeMenuOpen(true) },
    }] : []),
    ...(model ? [{
      id: 'ui:model', name: 'model', label: '/model', title: t('cmd.model'),
      icon: IconDataOutlineRegular, description: t('plus.model'), onSelect: () => modelTriggerRef.current?.click(),
    }] : []),
    ...entries.map(localizeCommand),
  ]
  const chooseNative = (entry, remainingDraft = draft) => {
    if (entry.name === 'mcp') {
      if (remainingDraft !== draft) setDraft(remainingDraft)
      input.current?.focus({ preventScroll: true })
      setCommandDialog('mcp')
      return true
    }
    if (entry.name === 'compact') {
      const text = remainingDraft.trim()
      if (!text || '/compact'.startsWith(text.toLowerCase())) {
        void executeImmediateCommand('/compact')
      } else {
        input.current?.focus({ preventScroll: true })
        setCommandDialog('compact')
      }
      return true
    }
    if (entry.name === 'review' && currentCapabilities?.commandDialogs?.includes('review')) {
      if (remainingDraft !== draft) setDraft(remainingDraft)
      input.current?.focus({ preventScroll: true })
      setCommandDialog('review')
      return true
    }
    setStagedCommand(entry.name)
    if (remainingDraft !== draft) setDraft(remainingDraft)
    input.current?.focus({ preventScroll: true })
    return true
  }
  const commandPicker = useComposerCommands({ input, draft, onDraft: setDraft, onNativeChoice: chooseNative,
    entries: pickerEntries, addItems, sessionId: id, disabled: readOnly || needsEngine || pending === 'prompt', t })
  const agents = session?.agents ?? noAgents
  const allMessages = session?.messages ?? noAgents
  const activeSteerEcho = steerEcho ?? (session?.steering ? { id, ...session.steering } : null)
  const waitingText = pendingSteerText(activeSteerEcho, session)
  const inputHistory = useMemo(() => sessionInputHistory(allMessages), [allMessages])
  const historyIndexRef = useRef(null)
  useEffect(() => { historyIndexRef.current = null }, [id, target.key])
  const visibleCount = visibleWindow.id === id ? visibleWindow.count : INITIAL_VISIBLE_MESSAGES
  const hiddenMessageCount = Math.max(0, allMessages.length - visibleCount)
  const visibleMessages = hiddenMessageCount > 0 ? allMessages.slice(hiddenMessageCount) : allMessages
  const agyPlacement = useMemo(() => placeAgyReviewArtifacts(allMessages, agyArtifacts), [allMessages, agyArtifacts])
  const agyFallbackArtifacts = useMemo(() => {
    const hidden = []
    for (const [messageIndex, items] of agyPlacement.byMessage.entries()) {
      if (messageIndex < hiddenMessageCount) hidden.push(...items)
    }
    return [...hidden, ...agyPlacement.unplaced]
  }, [agyPlacement, hiddenMessageCount])
  const hasElicitations = !readOnly && (session?.elicitations?.length ?? 0) > 0
  const agyPendingArtifacts = useMemo(() => pendingAgyReviewArtifacts(agyArtifacts, {
    busy,
    readOnly,
    hasElicitations,
    dismissed: id ? dismissedReviews[id] : undefined,
  }), [agyArtifacts, busy, readOnly, hasElicitations, id, dismissedReviews])
  const turnItems = useMemo(() => transcriptTurnItems(allMessages, hiddenMessageCount), [allMessages, hiddenMessageCount])

  const jumpToTurn = useCallback(item => {
    const node = transcript.current
    if (!node) return
    const messageIndex = item.anchor.kind === 'loaded' ? Number(item.anchor.key) : item.anchor.seq
    follow.setFollowing(false)
    setActiveTurn(item.turn)
    const el = node.querySelector(`[data-message-index="${messageIndex}"]`)
    if (el) {
      const top = Math.max(0, node.scrollTop + el.getBoundingClientRect().top - node.getBoundingClientRect().top - 16)
      node.scrollTop = top
      lastScrollTopRef.current = node.scrollTop
      follow.setFollowing(isNearTranscriptBottom(node))
      return
    }
    pendingTurnJumpRef.current = messageIndex
    const neededCount = allMessages.length - messageIndex + 4
    setVisibleWindow({ id, count: Math.min(allMessages.length, Math.max(visibleCount, neededCount)) })
  }, [allMessages.length, follow, id, visibleCount])

  const returnToBottom = useCallback(() => {
    const node = transcript.current
    if (!node) return
    pendingTurnJumpRef.current = null
    scrollAnchorRef.current = null
    lastScrollTopRef.current = follow.toBottom(node)
    if (turnItems.length) setActiveTurn(turnItems.at(-1).turn)
  }, [follow, turnItems])

  const loadEarlierMessages = useCallback(() => {
    if (hiddenMessageCount <= 0 || scrollAnchorRef.current || pendingTurnJumpRef.current !== null) return
    const node = transcript.current
    if (node) {
      scrollAnchorRef.current = { prevHeight: node.scrollHeight, prevTop: node.scrollTop }
    }
    setVisibleWindow(current => {
      const base = current.id === id ? current.count : INITIAL_VISIBLE_MESSAGES
      return { id, count: Math.min(allMessages.length, base + LOAD_MORE_MESSAGES_STEP) }
    })
  }, [hiddenMessageCount, id, allMessages.length])

  const seenLiveToolsRef = useRef(new Set())
  const runtimeTools = useMemo(() => {
    const byId = new Map()
    for (const tool of activity.tools) {
      const idKey = tool.toolCallId ?? `live-${byId.size}`
      if (isActiveTool(tool) && (tool.kind === 'execute' || tool.execution)) {
        seenLiveToolsRef.current.add(idKey)
      }
      if (isBackgroundTool(tool) || seenLiveToolsRef.current.has(idKey)) {
        byId.set(idKey, tool)
      }
    }
    for (const msg of session?.messages ?? noTools) {
      for (const tool of msg?.tools ?? noTools) {
        const idKey = tool?.toolCallId
        if (idKey && (isBackgroundTool(tool) || seenLiveToolsRef.current.has(idKey)) && !byId.has(idKey)) {
          byId.set(idKey, tool)
        }
      }
    }
    return byId.size ? [...byId.values()] : noTools
  }, [session?.messages, activity.tools])
  const performRef = useRef(perform)
  performRef.current = perform
  const stopCurrentTurn = useCallback(() => { void performRef.current('cancel') }, [])
  const nativeConflict = session?.nativeConflict === true

  useEffect(() => {
    if (!blank && id) onAgentSummary({ id, agents, ready, error: connectionError })
  }, [blank, id, agents, ready, connectionError, onAgentSummary])

  useEffect(() => {
    if (!blank && id && onRuntimeSummary) {
      onRuntimeSummary({
        id,
        tools: runtimeTools,
        ready,
        busy,
        pending,
        nativeConflict,
        stop: busy && ready && !pending ? stopCurrentTurn : null,
      })
    }
  }, [blank, id, runtimeTools, busy, ready, pending, nativeConflict, stopCurrentTurn, onRuntimeSummary])

  const resolvedActiveTurn = activeTurn ?? turnItems.at(-1)?.turn ?? null

  return <>
    <div className="dchat-transcript-area" hidden={blank}
      data-has-content={!blank && Boolean(allMessages.length || session?.handoffContext || session?.handoffFrom || waitingText || hasLiveActivity || busy) || undefined}>
      {!blank && turnItems.length >= 2 && <TurnNavigator items={turnItems} activeTurn={resolvedActiveTurn}
        busyTurn={null} onNavigate={jumpToTurn} t={t} />}
      <div className="dchat-transcript" data-conversation-scroll="" ref={transcript} tabIndex={0} aria-label={t('transcript')} onScroll={event => {
        const node = event.currentTarget
        const currentTop = node.scrollTop
        const previousTop = lastScrollTopRef.current
        lastScrollTopRef.current = currentTop
        if (currentTop !== previousTop) follow.observe(node)
        if (currentTop < previousTop && currentTop < 160 && hiddenMessageCount > 0 && !scrollAnchorRef.current && pendingTurnJumpRef.current === null) {
          loadEarlierMessages()
        }
        if (!scrollRafRef.current) {
          scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = 0
            const elNode = transcript.current
            if (!elNode) return
            if (isNearTranscriptBottom(elNode) && turnItems.length) {
              const lastTurn = turnItems.at(-1).turn
              setActiveTurn(prev => (prev === lastTurn ? prev : lastTurn))
            } else if (turnItems.length >= 2) {
              const threshold = elNode.getBoundingClientRect().top + 140
              let currentTurn = turnItems[0].turn
              for (const item of turnItems) {
                if (item.anchor.kind === 'unloaded') continue
                const el = elNode.querySelector(`[data-message-index="${item.anchor.key}"]`)
                if (el && el.getBoundingClientRect().top <= threshold) currentTurn = item.turn
              }
              setActiveTurn(prev => (prev === currentTurn ? prev : currentTurn))
            }
          })
        }
      }}>
        <MarkdownDelegateProvider openFile={openMarkdownFile} openExternalLink={openMarkdownExternalLink}><div ref={transcriptContent} className="dchat-transcript-content">
          {session?.historyNotice && <p className="dchat-history-notice" role="status">{session.historyNotice}</p>}
          {!blank && (session?.handoffContext || session?.handoffFrom) && (
            <HandoffHistorySection
              handoffId={session.handoffFrom?.id || session.handoffContext?.id}
              handoffContext={session.handoffContext}
              handoffFrom={session.handoffFrom}
              pendingPrompt={session.pendingHandoff?.prompt}
              pending={Boolean(session.pendingHandoff)}
              onClearPending={session.pendingHandoff ? () => clearDirectHandoff(id) : undefined}
              targetEngine={session.engine || currentEngine}
              engines={engines}
              openDirect={openDirect}
              openNative={openNative}
              t={t}
            />
          )}
          {visibleMessages.map((message, index) => {
            const i = hiddenMessageCount + index
            const isLastAssistant = message.role === 'assistant' && i === allMessages.length - 1
            const settleTool = tool => (!busy && tool && (tool.status === 'in_progress' || tool.status === 'pending')
              ? { ...tool, status: 'interrupted' }
              : tool)
            const settleStep = step => {
              if (step?.kind === 'tool') return { ...step, tool: settleTool(step.tool) }
              if (!busy && step?.kind === 'question' && step.question?.status === 'pending') {
                return { ...step, question: { ...step.question, status: 'interrupted' } }
              }
              return step
            }
            const savedActivity = (message.thought || message.tools?.length || message.plan?.length || message.steps?.length)
              ? {
                  thought: message.thought || '',
                  plan: message.plan || [],
                  tools: (message.tools || []).map(settleTool),
                  steps: message.steps?.map(settleStep),
                }
              : null
            return <article className="dchat-message" key={i} data-role={message.role} data-message-index={i}
              aria-label={message.role === 'user' ? t('you') : engineLabel(engines, session.engine)}>
              {message.role === 'assistant' ? <>
                {savedActivity && <TranscriptActivity activity={savedActivity} openFile={openFile} markdown={reasoningMarkdown}
                  expandedTools={activeExpandedTools} toggleExecution={toggleExecution} t={t} />}
                <AssistantMessage message={message} labels={markdownLabels} fileMentions={fileMentions}
                  streaming={busy && isLastAssistant && !hasLiveActivity} />
                {diffController && agyPlacement.byMessage.get(i)?.length > 0 && (
                  <AgyArtifactCards artifacts={agyPlacement.byMessage.get(i)} onOpen={file => openFile(file.path)} t={t} />
                )}
              </> : <MessageBubble>
                <UserMessage text={stripClientHandoffEnvelope(message.text)} structuredReply={Boolean(currentCapabilities?.structuredUserReply)} />
                {message.attachments?.length > 0 && <Attachments items={message.attachments} t={t}
                  open={diffController && (item => diffController.openFile(id, { path: item.name, attachmentId: item.previewId }))} />}
              </MessageBubble>}
              {message.dshRoutes?.length > 0 && <MessageRouteDetails routes={message.dshRoutes} t={t} />}
            </article>
          })}
          {waitingText && <article className="dchat-message" data-role="user" aria-label={t('you')}>
            <MessageBubble><UserMessage text={waitingText} />
            <span className="dchat-status" role="status"><StateDot state="ongoing" />{t('send.awaitingAgy')}</span></MessageBubble>
          </article>}
          {hasLiveActivity && <TranscriptActivity activity={activity} openFile={openFile} markdown={reasoningMarkdown} streaming={busy}
            expandedTools={activeExpandedTools} toggleExecution={toggleExecution} t={t} />}
          {busy && (TextShimmer ? <RunningStatus startTime={runStartedAt} paused={false} t={t} />
            : <span className="dchat-status" role="status">{t('chat.deepDiving')}</span>)}
          {!busy && diffController && agyFallbackArtifacts.length > 0 && (
            <AgyArtifactCards artifacts={agyFallbackArtifacts} onOpen={file => openFile(file.path)} t={t} />
          )}
          {session?.stopReason === 'cancelled' && <span className="dchat-status" role="status">{t('cancelled')}</span>}
        </div></MarkdownDelegateProvider>
      </div>
    </div>
    {!blank && !followingTail && <div className="dchat-to-bottom-slot">
      <button type="button" className="dchat-to-bottom" aria-label={t('transcript.toBottom')} onClick={returnToBottom}>
        <IconChevronDownOutlineRegular />
      </button>
    </div>}
    <div ref={inputRegion} className={[conversationLayout.composerStack, !blank && conversationLayout.composerSeat, blank && inputLayout.hero, 'dchat-input-region'].filter(Boolean).join(' ')}
      data-conversation-region="composer" data-composer-seat={blank ? undefined : ''} data-centered={blank || undefined}>
      {blank && <>
        <div className="dchat-engine-hero">
          <h1 className="dchat-engine-headline">
            <span className="dchat-engine-headline-button">
              <EngineLogo engine={engine} label={engineLabel(engines, engine)} icon={engines.find(item => item.id === engine)?.meta?.icon} size={38} />
              <span>{engineLabel(engines, engine)}</span>
            </span>
          </h1>
        </div>
        <div className="dchat-workspace-row">
          {engine && <WorkspacePicker value={cwd} onChange={path => {
            if (path !== cwd) {
              const nextComposer = navigation.draftFor({ ...target, cwd: path }, engine)
              const nextSnap = nextComposer.getSnapshot()
              if (!nextSnap.sending && !nextSnap.text && !nextSnap.attachments.length && (draft || attachments.length)) {
                if (draft) nextComposer.setText(draft)
                if (attachments.length) nextComposer.setAttachments(attachments)
              }
            }
            navigation.rememberCwd(path)
            navigation.start(engine, path)
          }} disabled={Boolean(pending)} t={t}
            renderFactorySlot={renderFactorySlot} workspaceSource={workspaceSource} />}
          {!engine && <EngineDropdown selected={engine} engines={engines} status={engineStatus} reload={reloadEngines}
            disabled={Boolean(pending)} onSelect={async next => {
              if (next && next === engine) return
              if (next === null) {
                const workspace = workspaceSource.getSnapshot().items.find(item => sameCwd(item.path, cwd))
                const effectiveDraft = stagedCommand
                  ? `/${stagedCommand}${draft.trim() ? ` ${draft.trim()}` : ''}`
                  : draft
                try {
                  navigation.selectNative()
                  const transferred = await startNative(workspace?.workspaceId, cwd, effectiveDraft)
                  if (transferred && effectiveDraft && !composer.getSnapshot().sending) {
                    setDraft('')
                    if (stagedCommand) setStagedCommand(null)
                  }
                }
                catch (reason) { navigation.rememberEngine(engine); setError(reason.message || t('request.failed')) }
              } else {
                const nextComposer = navigation.draftFor(target, next)
                const nextSnap = nextComposer.getSnapshot()
                if (!nextSnap.sending && !nextSnap.text && !nextSnap.attachments.length && (draft || attachments.length)) {
                  if (draft) {
                    nextComposer.setText(draft)
                    if (!composer.getSnapshot().sending) setDraft('')
                  }
                  if (attachments.length) {
                    nextComposer.setAttachments(attachments)
                    if (!composer.getSnapshot().sending) setAttachments([])
                  }
                }
                if (stagedCommand && !nextSnap.sending && !nextSnap.command) {
                  nextComposer.setCommand(stagedCommand)
                  if (!composer.getSnapshot().sending) setStagedCommand(null)
                }
                navigation.start(next, cwd)
              }
            }} t={t} />}
          {engine && gitInfo?.isGit && <div className="dchat-worktree-slot">
            <WorktreeToggle
              gitInfo={gitInfo}
              enabled={worktreeEnabled}
              from={worktreeFrom}
              disabled={Boolean(pending)}
              onToggle={(checked, currentBranch) => setWorktreeDraft({
                cwd,
                enabled: checked,
                from: checked ? (worktreeFrom !== undefined ? worktreeFrom : currentBranch ?? null) : undefined,
              })}
              onSelectBase={branch => setWorktreeDraft({ cwd, enabled: true, from: branch })}
              onRefreshBranches={refreshGitBranches}
              t={t}
            />
          </div>}
        </div>
      </>}
      {needsEngine && engines.some(item => item.id === target.engine && item.status?.installed === false) && <p role="alert" className="dchat-error">
        {t('engine.cliMissing', { engine: target.engine })}
      </p>}
      {needsEngine && (engineStatus !== 'ready' || !engines.some(item => item.status?.installed !== false)) && <div className="dchat-connection" role="status">
        <span>{t(engineStatus === 'ready' ? 'engine.empty' : engineStatus === 'error' ? 'engine.failed' : 'engine.loading')}</span>
        {engineStatus === 'error' && <Button size="sm" onClick={() => void reloadEngines()}>{t('engine.retry')}</Button>}
      </div>}
      {!readOnly && (session?.permissions?.length ?? 0) > 0 && <div className="dchat-approvals">
        {(session?.permissions ?? []).map(permission => <PermissionCard key={permissionId(permission)} request={permission} t={t}
          openFile={openFile}
          disabled={!ready || Boolean(pending)} select={option => perform('approve', { id: permissionId(permission), option })} />)}
      </div>}
      {!readOnly && (session?.elicitations?.length ?? 0) > 0 && (session?.elicitations ?? []).map(elicitation => {
        const submitElicitation = (action, content) => performReviewAction('elicit', {
          id: elicitation.id, action, ...(content !== undefined ? { content } : {}),
        })
        const plan = elicitationPlanReview(elicitation)
        if (plan) return <DirectPlanReview key={elicitation.id} source={questionComposer} sessionId={id} requestKey={elicitation.id}
          plan={plan} preview={planPreview} t={t} disabled={!ready || Boolean(pending)}
          openSidebar={diffController && diffId && diffCwd ? () => diffController.openPlan(id, {
            key: elicitation.id, title: plan.title || t('planReview.title'), markdown: plan.markdown,
          }) : undefined}
          autoOpen={Boolean(canAutoOpenPlan && diffId && diffCwd)}
          submit={(value, feedback) => submitElicitation('accept', planReviewContent(plan, value, feedback))} />
        const renderFallback = () => <div className="dchat-approvals">
          <ElicitationCard request={elicitation} t={t}
            disabled={!ready || Boolean(pending)}
            submit={content => void submitElicitation('accept', content).catch(() => {})}
            decline={() => void submitElicitation('decline').catch(() => {})} />
        </div>
        if (!questionComposer) return <div key={elicitation.id}>{renderFallback()}</div>
        return <NativeQuestion key={elicitation.id} source={questionComposer} sessionId={id} request={elicitation}
          disabled={!ready || Boolean(pending)}
          submit={content => submitElicitation('accept', content)}
          decline={() => submitElicitation('decline')}
          fallbackT={t}
          fallback={renderFallback} />
      })}
      {agyPendingArtifacts.length > 0 && <AgyPendingReviewCard
        artifacts={agyPendingArtifacts}
        sessionId={id}
        onOpen={diffController ? file => openFile(file.path) : undefined}
        autoOpen={Boolean(canAutoOpenPlan && diffId && diffCwd)}
        onApprove={approveAgyArtifact}
        onSubmitFeedback={feedbackAgyArtifact}
        onDismiss={dismissAgyArtifact}
        disabled={!ready || Boolean(pending)}
        t={t} />}
      {session?.busy && session?.retry?.detail && <p role="status" className="dchat-retry">
        {session.retry.attempt && session.retry.maxAttempts
          ? t('session.retryingCount', { attempt: session.retry.attempt, max: session.retry.maxAttempts, detail: session.retry.detail })
          : t('session.retrying', { detail: session.retry.detail })}
      </p>}
      {(error || sendError || (sessionError && !openFailure) || invalidEvent) && <p role="alert" className="dchat-error">
        {error || sendError || sessionError || t('stream.invalid')}
      </p>}
      {(connectionError || openFailure) && <div className="dchat-connection dchat-error" role="alert">
        <span>{connectionError || openFailure}</span>
        <Button size="sm" onClick={() => {
          if (id) setConnectAttempt(value => value + 1)
          else setPrepareAttempt(value => value + 1)
        }}>{t('reconnect')}</Button>
      </div>}
      {readOnly && <p className="dchat-history-notice" role="status">{t(session?.archived ? 'session.archived' : 'session.readOnly')}</p>}
      {!needsEngine && !readOnly && (() => {
        const planItems = activity.plan.length ? activity.plan : (session?.messages?.at(-1)?.plan ?? [])
        const todos = planItems.map(item => ({
          content: String(item.content ?? ''),
          status: ['completed', 'in_progress', 'pending'].includes(item.status) ? item.status : 'pending',
        })).filter(item => item.content)
        return todos.length > 0 ? <TodoPanel todos={todos} t={queueDock?.t ?? t} /> : null
      })()}
      {session?.queuePaused && queue.length > 0 && !readOnly &&
        <Button size="sm" disabled={!ready || busy || Boolean(pending)} onClick={() => void perform('queue', {action:'resume'})}>{t('queue.resume')}</Button>}
      {!needsEngine && !readOnly && (queue.length > 0 || queueEcho) && <MessageQueue source={queueDock} renderFactorySlot={renderFactorySlot}
        id={id} queue={queue} pending={queueEcho} canSteer={canSteer} enabled={ready && !pending}
        change={async (action, queuedId, text) => {
          const ok = await perform('queue', { action, id: queuedId, text })
          if (!ok) throw new Error('Queue action was not applied')
        }}
        fallback={<QueuedMessages queue={queue} canSteer={canSteer} disabled={!ready || Boolean(pending)}
          activeSteerIds={session?.steering?.ids}
          change={(action, queuedId) => perform('queue', { action, id: queuedId })} t={t} />} />}
      {!needsEngine && !readOnly && (() => {
        const hasElicitations = (session?.elicitations?.length ?? 0) > 0
        return <form key={String(nativeComposerHooks)} tabIndex={-1}
          hidden={hasElicitations} style={hasElicitations ? { display: 'none' } : undefined}
          onSubmit={event => { event.preventDefault(); void send() }}>
        <div className={inputLayout.card + ' dchat-composer'} data-composer-card={nativeComposerHooks ? '' : undefined}
        data-files-hover={draggingFiles || undefined}
        onDragEnter={event => {
          if (!hasDraggedFiles(event.dataTransfer)) return
          event.preventDefault()
          if (pending === 'prompt') return
          fileDragDepth.current++
          setDraggingFiles(true)
        }}
        onDragOver={event => {
          if (!hasDraggedFiles(event.dataTransfer)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = pending === 'prompt' ? 'none' : 'copy'
        }}
        onDragLeave={() => {
          if (!fileDragDepth.current) return
          fileDragDepth.current--
          if (!fileDragDepth.current) setDraggingFiles(false)
        }}
        onDrop={event => {
          if (!hasDraggedFiles(event.dataTransfer)) return
          event.preventDefault()
          fileDragDepth.current = 0
          setDraggingFiles(false)
          if (Array.from(event.dataTransfer.items ?? []).some(item => item.webkitGetAsEntry?.()?.isDirectory)) {
            setError(t('attachment.directory'))
            return
          }
          stage(Array.from(event.dataTransfer.files))
        }}>
        {commandPicker.dropdown}
        {attachments.length > 0 && <Attachments items={attachments.map(({ id, file }) => ({ id, name: file.name }))}
          disabled={pending === 'prompt'} remove={id => {
            setError('')
            setAttachments(items => items.filter(item => item.id !== id))
          }} t={t} />}
        {stagedCommand && <div className="dchat-staged-commands">
          <span className="dchat-staged-command">
            <span className="dchat-staged-command-label">
              /{stagedTitle || stagedCommand}
              {stagedTitle && <code>/{stagedCommand}</code>}
            </span>
            <button type="button" className="dchat-staged-command-remove"
              aria-label={t('cmd.remove', { name: stagedTitle || `/${stagedCommand}` })} disabled={sending}
              onClick={() => {
                setStagedCommand(null)
                input.current?.focus({ preventScroll: true })
              }}>
              <IconCloseOutlineRegular size={12} />
            </button>
          </span>
        </div>}
        <div className={inputLayout.scroll + ' dchat-composer-scroll'}>
          <div className={inputLayout.grow + ' dchat-composer-input-wrap'}>
            <textarea data-composer-input className={inputLayout.input} ref={input} value={draft} {...commandPicker.inputProps} aria-label={t('message')}
              rows={blank ? 2 : 1} readOnly={pending === 'prompt'} onBlur={event => {
              historyIndexRef.current = null
              commandPicker.inputProps.onBlur?.(event)
            }} onPaste={event => {
              if (!capabilities.image && !dshProvider) return
              const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'))
              stage(files)
            }} onKeyDown={event => {
              if (commandPicker.handleInputKey(event)) {
                historyIndexRef.current = null
                return
              }
              const step = stepInputHistory({
                history: inputHistory,
                index: historyIndexRef.current,
                draft,
                key: event.key,
                shiftKey: event.shiftKey,
                ctrlKey: event.ctrlKey,
                altKey: event.altKey,
                metaKey: event.metaKey,
                disabled: readOnly || pending === 'prompt' || Boolean(stagedCommand),
              })
              historyIndexRef.current = step.nextIndex
              if (step.handled) {
                event.preventDefault()
                if (step.nextText !== draft) commandPicker.stageText(step.nextText)
                return
              }
              if (event.key === 'Backspace' && stagedCommand && event.currentTarget.selectionStart === 0 && event.currentTarget.selectionEnd === 0) {
                event.preventDefault()
                setStagedCommand(null)
                return
              }
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                if (canSteerQueue && (event.ctrlKey || event.metaKey)) void perform('queue', {action:'steer-all'})
                else void send(deliveryFor(event.ctrlKey || event.metaKey))
              }
            }} />
            {!draft && <span className={inputLayout.placeholder + ' dchat-composer-placeholder'} aria-hidden="true">
              {canSteerQueue ? queueDock.t('placeholder.steerQueue') : t(blank ? 'message.hero' : 'message')}
            </span>}
          </div>
        </div>
        <div className={inputLayout.row + ' dchat-composer-bar'}>
          <div className={inputLayout.tools + ' dchat-composer-tools'}>
            <input type="file" hidden multiple ref={fileInput} onChange={event => {
              stage(Array.from(event.target.files))
              event.target.value = ''
            }} />
            {commandPicker.plus}
            {(otherOptions.length > 0 || displayedAccount) && <button type="button" className="dchat-mobile-options"
              aria-label={t('composer.sessionOptions')} aria-controls={optionsRowId} aria-expanded={mobileOptionsOpen}
              onClick={() => setMobileOptionsOpen(value => !value)}>
              <IconSlidersTwoOutlineRegular size={18} />
            </button>}
          </div>
          <div id={optionsRowId} className={inputLayout.modes + ' dchat-composer-options'} data-expanded={mobileOptionsOpen || undefined}>
            {otherOptions.map(option => <ConfigMenu nativeComposerHooks={nativeComposerHooks} key={option.id} option={option} change={changeConfig}
              open={option.category === 'mode' ? modeMenuOpen : undefined}
              onOpenChange={option.category === 'mode' ? setModeMenuOpen : undefined}
              disabled={configDisabled} t={t} />)}
            {displayedAccount && <SessionAccount engine={currentEngine} account={displayedAccount}
              disabled={blank ? Boolean(pending) || busy : configDisabled || readOnly}
              change={id => blank ? selectDraftProfile(engine, id) : perform('account', { profileId: id })}
              manage={() => setAccountSettingsOpen(true)} t={t} />}
          </div>
          <div className={inputLayout.trailing + ' dchat-composer-trailing'}>
            {currentEngine && (
              <AgentSwitchControl
                currentEngine={currentEngine}
                engines={engines}
                hasMessages={!blank && Boolean((session?.messages?.length ?? 0) > 0 || session?.pendingHandoff || session?.handoffContext)}
                disabled={Boolean(pending) || busy}
                switching={Boolean(instantState.busy && instantState.sourceKey === `${currentEngine}:${id}`)}
                summarizing={Boolean(instantState.summarizing)}
                onSelectTarget={async (next, opts) => {
                  const hasHandoffSource = !blank && Boolean((session?.messages?.length ?? 0) > 0 || session?.pendingHandoff || session?.handoffContext)
                  if (hasHandoffSource && instantHandoff) {
                    void instantHandoff.run({
                      sourceEngine: currentEngine,
                      sourceSessionId: id,
                      sourceTitle: session?.title,
                      cwd: session?.cwd || cwd,
                      targetEngine: next,
                      summarize: Boolean(opts?.summarize),
                    })
                    return
                  }
                  if (next === 'native') {
                    const targetCwd = session?.cwd || cwd
                    const workspace = workspaceSource.getSnapshot().items.find(item => sameCwd(item.path, targetCwd))
                    const effectiveDraft = stagedCommand
                      ? `/${stagedCommand}${draft.trim() ? ` ${draft.trim()}` : ''}`
                      : draft
                    navigation.selectNative()
                    try {
                      if (await startNative(workspace?.workspaceId, targetCwd, effectiveDraft)) {
                        composer.clearText()
                        setStagedCommand(null)
                      }
                    } catch (err) {
                      setError(err?.message || t('request.failed'))
                    }
                    return
                  }
                  const nextCwd = session?.cwd || cwd
                  const nextComposer = navigation.draftFor(target, next)
                  const nextSnap = nextComposer.getSnapshot()
                  if (!nextSnap.sending && !nextSnap.text && !nextSnap.attachments.length && (draft || attachments.length)) {
                    if (draft) {
                      nextComposer.setText(draft)
                      if (!composer.getSnapshot().sending) setDraft('')
                    }
                    if (attachments.length) {
                      nextComposer.setAttachments(attachments)
                      if (!composer.getSnapshot().sending) setAttachments([])
                    }
                  }
                  if (stagedCommand && !nextSnap.sending && !nextSnap.command) {
                    nextComposer.setCommand(stagedCommand)
                    if (!composer.getSnapshot().sending) setStagedCommand(null)
                  }
                  navigation.start(next, nextCwd)
                }}
                t={t}
              />
            )}
            {model || effort ? <ModelConfigMenu titleModel={titleModel} engine={currentEngine} dshProvider={dshProvider}
              nativeComposerHooks={nativeComposerHooks} model={model} effort={effort} commands={teamCommands}
              chooseCommand={commandPicker.stageNative} change={changeModel} triggerRef={modelTriggerRef}
              disabled={configDisabled} t={t} /> :
              !connectionError && (ready
                ? <Button size="sm" className="dchat-option-trigger" title={t('model.reload')}
                    aria-label={t('model.reload')} disabled={configDisabled}
                    onClick={() => setConnectAttempt(value => value + 1)}>
                    <IconDataOutlineRegular size={16} /><span>{t('model.pending')}</span>
                  </Button>
                : <span className="dchat-status" role="status"><StateDot state="ongoing" />{t('connecting')}</span>)}
            {promptBusy && <button type="button" className={inputLayout.primary + ' dchat-send'} data-secondary={hasDraft || undefined}
              title={t('stop.current')} aria-label={t('stop.current')}
              disabled={!ready || Boolean(pending)} onClick={() => perform('cancel')}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
              </svg>
            </button>}
            {(!promptBusy || hasDraft) && <>
              {canSteerDraft && <Menu open={deliveryMenuOpen && canSendPrompt} portal side="top" align="end"
                onClose={() => setDeliveryMenuOpen(false)} items={['queue','steer'].map(id => ({ id, label: t(`send.${id}`) }))}
                selectedId={primaryDelivery} onSelect={delivery => { setDeliveryMenuOpen(false); void send(delivery) }}
                anchor={<Button size="sm" aria-label={t('send.options')} title={t('send.options')}
                  disabled={!canSendPrompt} onClick={() => setDeliveryMenuOpen(open => !open)}>
                  <IconChevronDownOutlineRegular size={14} />
                </Button>} />}
              <button type="submit" className={inputLayout.primary + ' dchat-send'} title={sendLabel} aria-label={sendLabel}
                aria-busy={pending === 'prompt'} data-sending={pending === 'prompt' ? '' : undefined} disabled={!canSendPrompt}>
                {pending === 'prompt' ? (
                  <svg className={inputLayout.sendingSpinner} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="2" />
                    <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                    <path d="M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z" fill="currentColor" />
                  </svg>
                )}
              </button>
            </>}
          </div>
        </div>
        </div>
      </form>
      })()}
      <div className="dchat-session-footer">
        {(needsEngine || readOnly) && displayedAccount && <SessionAccount engine={currentEngine} account={displayedAccount}
          disabled={blank ? Boolean(pending) || busy : configDisabled || readOnly}
          change={id => blank ? selectDraftProfile(engine, id) : perform('account', { profileId: id })}
          manage={() => setAccountSettingsOpen(true)} t={t} />}
        <SessionStatus sessionId={id} engine={currentEngine} profileId={session?.account?.id} engineCapabilities={currentCapabilities}
          messages={session?.messages} model={model?.currentValue}
          modelName={configGroups(model).flatMap(group => group.choices).find(choice => choice.value === model?.currentValue)?.name} effort={effort?.currentValue} agentCount={session?.agents?.length}
          createdAt={session?.createdAt} updatedAt={session?.updatedAt} usage={activity.usage} metrics={session?.metrics} settings={performanceSettings} t={t} />
      </div>
    </div>
    {commandDialog === 'review' && <ReviewCommand t={t}
      replaceDraft={Boolean(stagedCommand || (draft.trim() && !'/review'.startsWith(draft.trim().toLowerCase())))}
      close={() => setCommandDialog(null)} stage={text => {
        setCommandDialog(null)
        setStagedCommand(null)
        commandPicker.stageText(text)
      }} />}
    {commandDialog === 'compact' && <Modal open title={t('composer.compactTitle')} description={t('composer.compactDescription')}
      closeLabel={t('close')} onClose={() => setCommandDialog(null)} footer={<>
        <Button variant="outline" data-modal-autofocus onClick={() => setCommandDialog(null)}>{t('cancel')}</Button>
        <Button variant="primary" onClick={() => { setCommandDialog(null); void executeImmediateCommand('/compact') }}>{t('composer.stageCommand')}</Button>
      </>} />}
    {commandDialog === 'mcp' && <McpStatusDialog id={id} close={() => setCommandDialog(null)} t={t} />}
    {!readOnly && parallelOpen && <ParallelTasks id={id} ready={ready && canStartParallel}
      launched={() => navigation.refreshHistory?.()} close={() => setParallelOpen(false)} t={t} />}
    {accountSettingsOpen && <Modal open title={t('engine.manageAccountsTitle')} closeLabel={t('close')}
      className="dchat-account-modal" contentClassName="dchat-account-modal-body"
      onClose={() => setAccountSettingsOpen(false)}>
      <EngineSettings engineSource={engineSource} focusedEngine={currentEngine} t={t} />
    </Modal>}
  </>
}

function McpStatusDialog({ id, close, t }) {
  const [state, setState] = useState({ loading: true })
  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    fetch(`/api/direct-chat/sessions/${encodeURIComponent(id)}/mcp`, { signal: controller.signal, credentials: 'same-origin' })
      .then(async response => {
        const data = await response.json().catch(() => undefined)
        if (!response.ok || !data) throw new Error(data?.message || `HTTP ${response.status}`)
        return data
      })
      .then(data => { if (!controller.signal.aborted) setState({ loading: false, ...data }) },
        error => { if (!controller.signal.aborted) setState({ loading: false, error: error.message }) })
    return () => controller.abort()
  }, [id])
  return <Modal open title={t('composer.mcpTitle')} closeLabel={t('close')} onClose={close}
    footer={<Button variant="primary" data-modal-autofocus onClick={close}>{t('close')}</Button>}>
    {state.loading ? <p className="dchat-status" role="status"><StateDot state="ongoing" />{t('composer.mcpLoading')}</p>
      : state.error ? <p className="dchat-error" role="alert">{state.error}</p>
      : state.status !== 'available' || !state.text ? <p className="dchat-status">{t('composer.mcpUnavailable')}</p>
      : <div className="dchat-mcp-body"><MarkdownText text={state.text} /></div>}
  </Modal>
}

function QueuedMessages({ queue, paused, busy, canSteer, disabled, activeSteerIds, change, t }) {
  const lockedIds = activeSteerIds?.length ? new Set(activeSteerIds) : null
  return <section className="dchat-queue" aria-label={t('queue.title')}>
    <div className="dchat-queue-heading">
      <span>{t('queue.count', { count: queue.length })}</span>
      {paused && <Button size="sm" disabled={disabled || busy} onClick={() => void change('resume')}>{t('queue.resume')}</Button>}
    </div>
    <ol className="dchat-queue-list">
      {queue.map(item => {
        const text = [item.text, ...(item.attachments ?? []).map(file => file.name)].filter(Boolean).join(' · ')
        const steerable = canSteer && !item.attachments?.length && item.text?.trim() && !item.text.trimStart().startsWith('/')
        const sending = lockedIds?.has(item.id)
        return <li key={item.id}>
          <span className="dchat-queue-text" title={text}>{text}</span>
          {steerable && <Button size="sm" disabled={disabled} title={t('send.steer')} aria-label={t('send.steer')}
            onClick={() => void change('steer', item.id)}><IconSendOutlineRegular size={14} /></Button>}
          <Button size="sm" disabled={disabled || sending} title={t('queue.remove')} aria-label={t('queue.remove')}
            onClick={() => void change('remove', item.id)}><IconCloseOutlineRegular size={14} /></Button>
        </li>
      })}
    </ol>
  </section>
}

function Attachments({ items, open, remove, disabled, t }) {
  return <div className="dchat-attachments">
    <AttachmentRail items={items.map((item, index) => ({ id: String(remove ? item.id : index), item }))}
      labels={{ group: t('attachments'), scrollLeft: t('attachment.scrollLeft'), scrollRight: t('attachment.scrollRight') }}
      renderItem={({ item }) => <div className="dchat-attachment">
        <IconPaperclipOutlineRegular size={14} />
        {open && item.previewId ? <button type="button" className="dchat-attachment-preview"
          title={item.name} aria-label={t('file.open', { path: item.name })} onClick={() => open(item)}>{item.name}</button>
          : <span title={item.name}>{item.name}</span>}
        {remove && <Button type="button" size="sm" aria-label={t('attachment.remove', { name: item.name })}
          disabled={disabled} onClick={() => remove(item.id)}><IconCloseOutlineRegular size={12} /></Button>}
      </div>} />
  </div>
}

function MessageRouteDetails({ routes, t }) {
  const error = routes.findLast(route => route.lastHttpError)?.lastHttpError
  const converted = routes.some(route => route.routeMode === 'converted')
  if (!error && !converted) return null
  return <details className="dchat-message-route" data-tone={error ? 'danger' : 'neutral'}>
    <summary title={t('model.route.used')}>
      <Tag tone={error ? 'danger' : 'neutral'} className="dchat-message-route-tag">
        <span>{error ? t('model.route.httpError', { status: error }) : t('model.route.converted')}</span>
        <IconChevronRightOutlineRegular size={11} className="dchat-message-route-chevron" />
      </Tag>
    </summary>
    <div className="dchat-message-route-list">
      {routes.map((route, index) => <div className="dchat-message-route-item" key={index}>
        {[route.provider, route.model, t('model.route.' + route.routeMode),
          route.lastHttpError && t('model.route.httpError', { status: route.lastHttpError })].filter(Boolean).join(' · ')}
      </div>)}
    </div>
  </details>
}

function SessionAccount({ engine, account, disabled, change, manage, t }) {
  const [open, setOpen] = useState(false)
  const canSwitch = account.canSwitch && !disabled && account.choices?.some(choice => choice.id !== account.id)
  const blocked = account.switchBlockedReason
  const canManage = Boolean(manage) && !disabled && !blocked
  const selectable = canSwitch || canManage
  useEffect(() => { if (!selectable) setOpen(false) }, [selectable])
  const baseLabel = item => accountChoiceLabel(item, t('engine.defaultAccount'))
  const profileLabel = item => {
    const label = baseLabel(item)
    if (engine !== 'agy' || !account.choices?.some(other => other.id !== item.id && baseLabel(other) === label)) return label
    if (item.id === 'default') return label + ' · ' + t('engineSettings.agyNative')
    const suffix = account.choices.filter(other => other.id !== 'default' && baseLabel(other) === label).length > 1 ? ' ' + item.id : ''
    return label + ' · ' + t('engineSettings.agyIsolated') + suffix
  }
  const label = profileLabel(account)
  const reason = ['busy', 'history', 'readOnly', 'unavailable'].includes(blocked) ? t('engine.switch.' + blocked) : ''
  const title = [t('engine.profileLabel') + ' · ' + label, reason].filter(Boolean).join(' — ')
  const choices = account.choices?.length ? account.choices : [account]
  const order = useRef(null)
  const items = []
  for (const group of ['dsh','native','isolated','env']) {
    const rows = orderedChoices(choices.filter(choice => connectionGroup(choice) === group),order.current)
    if (!rows.length) continue
    items.push({type:'label',id:'group-' + group,text:t('engine.sources.' + group)}, ...rows.map(choice => ({
      id: choice.id,
      label: <span className="dchat-menu-item-row" title={choice.routeMode === 'converted' ? t('model.route.note.' + engine) : undefined}>
        <span className="dchat-menu-item-name">{profileLabel(choice)}</span>
        {choice.routeMode === 'converted' && <Tag tone="neutral" className="dchat-route-tag">{t('model.route.converted')}</Tag>}
      </span>,
      disabled: !canSwitch && choice.id !== account.id,
    })))
  }
  if (canManage) {
    items.push(
      { type: 'separator', id: 'manage-sep' },
      { id: '__manage__', label: t('engine.manageAccounts'), icon: <IconPlusOutlineRegular size={14} /> },
    )
  }
  return <Menu open={selectable && open} portal side="top" align="start" dense onClose={() => setOpen(false)}
    selectedId={account.id} items={items} onSelect={id => {
      setOpen(false)
      if (id === '__manage__') {
        manage()
        return
      }
      if (canSwitch && id !== account.id) void change(id)
    }} anchor={<Button type="button" size="sm" className="dchat-session-account" disabled={!selectable}
      title={title} aria-label={title} aria-haspopup={selectable ? 'menu' : undefined}
      aria-expanded={selectable ? open : undefined} onClick={() => {
        if (!open) order.current = connectionOrder(choices,account.id)
        setOpen(!open)
      }}>
      <IconLinkOutlineRegular size={14} /><span>{label}</span><IconChevronDownOutlineRegular size={12} />
    </Button>} />
}

// Claude Style mounts interactive host controls into native composer slots.
function hasClaudeStyle() {
  return document.body.hasAttribute('data-dsh-claude-style')
}

function subscribeClaudeStyle(listener) {
  const observer = new MutationObserver(listener)
  observer.observe(document.body, { attributes: true, attributeFilter: ['data-dsh-claude-style'] })
  return () => observer.disconnect()
}

function ConfigMenu({ nativeComposerHooks, option, change, open: controlledOpen, onOpenChange, disabled, t }) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const open = controlledOpen ?? uncontrolledOpen
  const setOpen = onOpenChange ?? setUncontrolledOpen
  const label = ['model', 'thought_level', 'mode'].includes(option.category) ? t(option.category) : option.name
  const groups = configGroups(option)
  const selected = groups.flatMap(group => group.choices).find(choice => choice.value === option.currentValue)
  const rows = groups.flatMap(({ name, choices }, index) => [
    ...(name ? [{ type: 'label', id: `group:${index}`, text: name }] : []),
    ...choices.map(choice => ({ id: choice.value, label: <span title={choice.description}>{choice.name}</span> })),
  ])
  const menu = <Menu open={open} portal autoFocus side="top" align="end" dense onClose={() => setOpen(false)}
    listClassName="dchat-config-menu" className="dchat-config-anchor" items={rows} selectedId={selected?.value}
    onSelect={value => {
      setOpen(false)
      if (value !== option.currentValue) change(option.id, value)
    }}
    anchor={<Button size="sm" className="dchat-option-trigger" disabled={disabled}
      aria-label={label} title={selected?.name ?? label} aria-haspopup="menu" aria-expanded={open}
      onClick={() => setOpen(!open)}>
      <span className="dchat-option-selection">{selected?.name ?? label}</span>
      <IconChevronDownOutlineRegular size={12} />
    </Button>} />
  return option.category === 'mode'
    ? <span data-slot={nativeComposerHooks ? 'conversation.input.permission' : undefined}>{menu}</span>
    : menu
}

function ModelConfigMenu({ titleModel, engine, dshProvider, nativeComposerHooks, model, effort, commands, chooseCommand, change, triggerRef, disabled, t }) {
  const [pane, setPane] = useState(null)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(null)
  const [selection, setSelection] = useState(null)
  const selecting = selection !== null
  const root = useRef(null)
  const trigger = useRef(null)
  const setTriggerRef = node => {
    trigger.current = node
    if (triggerRef) triggerRef.current = node
  }
  const menu = useRef(null)
  const search = useRef(null)
  const scroll = useRef(null)
  const returnTo = useRef(null)
  const id = useId().replace(/[^a-z\d-]/gi, '')
  const anchor = { '--dchat-model-anchor': `--dchat-model-${id}` }
  const modelGroups = useMemo(() => configGroups(model), [model])
  const effortGroups = useMemo(() => configGroups(effort), [effort])
  const models = useMemo(() => modelGroups.flatMap(group => group.choices), [modelGroups])
  const titleGroups = useMemo(() => configGroups(titleModel).map(group => ({...group,
    choices: group.choices.map(choice => choice.value === 'session' ? {...choice,name:t('model.titleDefault')} : choice),
  })), [titleModel,t])
  const selectedValue = option => dshProvider && selection && selection.id === option?.id ? selection.value : option?.currentValue
  const currentChoice = models.find(choice => choice.value === selectedValue(model))
  const currentModel = currentChoice?.name
  const routeLabel = currentChoice?.routeMode === 'converted' && t('model.route.converted')
  const routeHint = currentChoice?.routeMode && t('model.route.' + currentChoice.routeMode)
  const currentEffort = effortGroups.flatMap(group => group.choices).find(choice => choice.value === selectedValue(effort))?.name
  const modelLabel = model && (currentModel ?? t('model.choose'))
  const effortLabel = effort && (currentEffort ?? t('model.effort'))
  const label = currentModel && currentEffort ? t('model.currentEffort', { model: currentModel, effort: currentEffort })
    : currentModel ? t('model.current', { model: currentModel }) : modelLabel ?? effortLabel
  const titleChoice = titleGroups.flatMap(group => group.choices).find(choice => choice.value === selectedValue(titleModel))
  const showSearch = (pane === 'model' || pane === 'title') && models.length > 4
  const menuOrder = useRef(null)
  const groups = useMemo(() => {
    if (pane === 'effort') return effortGroups
    if (pane !== 'model' && pane !== 'title') return []
    const source = (pane === 'title' ? titleGroups : modelGroups).map(group => ({...group,
      choices: orderedChoices(group.choices,menuOrder.current?.[pane],'value'),
    }))
    if (!showSearch || !query.trim()) return source
    return source.map(group => ({ ...group, choices: rankByName(group.choices, query.trim()) }))
      .filter(group => group.choices.length > 0)
  }, [pane, effortGroups, modelGroups, titleGroups, showSearch, query])
  const choices = useMemo(() => groups.flatMap(group => group.choices), [groups])
  const activeOption = pane === 'effort' ? effort : pane === 'title' ? titleModel : model
  const selectedIndex = choices.findIndex(choice => choice.value === activeOption?.currentValue)
  const activeIndex = Math.min(highlight ?? Math.max(0, selectedIndex), choices.length - 1)
  const open = pane !== null
  const hasRoot = Boolean(currentModel) || commands.length > 0

  const close = restoreFocus => {
    if (restoreFocus && trigger.current) focusWithoutRing(trigger.current, { preventScroll: true })
    setPane(null)
  }
  const show = next => {
    if (!pane) menuOrder.current = dshProvider ? {
      model:connectionOrder(models,model?.currentValue,'value'),
      title:connectionOrder(titleGroups.flatMap(group => group.choices),titleModel?.currentValue,'value'),
    } : null
    setQuery('')
    setHighlight(null)
    returnTo.current = null
    setPane(next)
  }
  const back = () => {
    if (!hasRoot || pane === 'root') {
      close(true)
    } else {
      returnTo.current = pane
      setPane('root')
    }
  }
  const openPane = hasRoot ? 'root' : model ? 'model' : 'effort'

  useEffect(() => {
    if (!open) return
    const onPointerDown = event => {
      if (!root.current?.contains(event.target) && !menu.current?.contains(event.target)) setPane(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [open])
  useEffect(() => {
    if (disabled && !selecting) setPane(null)
  }, [disabled, selecting])
  useLayoutEffect(() => {
    if (!pane) return
    if (pane === 'root') {
      if (returnTo.current) menu.current?.querySelector(`[data-pane="${returnTo.current}"]`)?.focus({ preventScroll: true })
      returnTo.current = null
    } else if (showSearch && !isMobileDevice()) {
      search.current?.focus({ preventScroll: true })
    } else {
      const checked = menu.current?.querySelector('[aria-checked="true"]')
      const first = menu.current?.querySelector('[role="menuitemradio"]')
      const initial = checked ?? first ?? trigger.current
      initial?.focus({ preventScroll: true })
    }
  }, [pane, showSearch])
  useEffect(() => {
    if (scroll.current && groups.some(group => group.name)) return observeStickyMenuGroups(scroll.current)
  }, [groups])
  useLayoutEffect(() => {
    if (showSearch && activeIndex >= 0) {
      scroll.current?.querySelector(`[data-choice="${activeIndex}"]`)?.scrollIntoView({ block: 'nearest' })
    }
  }, [showSearch, activeIndex, choices])

  const choose = async choice => {
    if (disabled || selecting || !activeOption) return
    if (choice.value === activeOption.currentValue) {
      close(true)
      return
    }
    focusWithoutRing(trigger.current, { preventScroll: true })
    setSelection({ id: activeOption.id, value: choice.value })
    if (dshProvider) close(true)
    try {
      const applied = await change(activeOption.id, choice.value)
      if (!dshProvider && applied) close(true)
    } finally {
      setSelection(null)
    }
  }
  const onKeyDown = event => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.ctrlKey || event.altKey || event.metaKey) return
    const { key, shiftKey, target } = event
    if (!open) {
      if (key === 'ArrowDown' && !disabled) {
        event.preventDefault()
        show(openPane)
      }
      return
    }
    if (key === 'Escape' || (key === 'Tab' && shiftKey)) {
      event.preventDefault()
      if (!event.repeat) back()
      return
    }
    const rows = Array.from(menu.current?.querySelectorAll('button[role]:not(:disabled)') ?? [])
    const hasSearchFocus = showSearch && target === search.current
    if (key === 'Tab' || (key === 'Enter' && hasSearchFocus)) {
      if (hasSearchFocus && !choices[activeIndex]) return
      const row = rows.includes(target) ? target : null
      if (hasSearchFocus || row || target === trigger.current) {
        event.preventDefault()
        if (hasSearchFocus) choose(choices[activeIndex])
        else if (row) row.click()
        else (showSearch ? search.current : rows.find(item => item.getAttribute('aria-checked') === 'true') ?? rows[0])?.focus()
      }
      return
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return
    event.preventDefault()
    const step = key === 'ArrowDown' ? 1 : -1
    if (showSearch && choices.length > 0 && !disabled) {
      setHighlight((activeIndex + step + choices.length) % choices.length)
      search.current?.focus({ preventScroll: true })
    } else if (rows.length > 0) {
      const from = rows.indexOf(target)
      const next = from < 0 ? (step > 0 ? 0 : rows.length - 1) : (from + step + rows.length) % rows.length
      rows[next].focus()
    }
  }
  const changeQuery = value => {
    setQuery(value)
    setHighlight(0)
  }
  const menuLabel = model && effort ? t('model.menu') : t(model ? 'model' : 'thought_level')
  let choiceIndex = 0
  return <div ref={root} data-slot={nativeComposerHooks ? 'conversation.input.model' : undefined} className="dchat-model" onKeyDown={onKeyDown} onBlur={event => {
    if (event.relatedTarget && !root.current?.contains(event.relatedTarget) && !menu.current?.contains(event.relatedTarget)) close()
  }} onMouseDown={event => {
    if (event.target.closest('button')) event.preventDefault()
  }}>
    <button ref={setTriggerRef} className="dchat-model-trigger" style={anchor} type="button"
      disabled={disabled && !selecting} aria-disabled={selecting || undefined} aria-busy={selecting}
      aria-label={[label, routeLabel].filter(Boolean).join(' · ')} title={[modelLabel, effortLabel, routeHint].filter(Boolean).join(' · ')}
      aria-haspopup="menu" aria-expanded={open} aria-controls={open ? `dchat-model-menu-${id}` : undefined}
      onClick={() => {
        if (disabled || selecting) return
        trigger.current.focus()
        if (open) close(true)
        else show(openPane)
      }}>
      <IconDataOutlineRegular className="dchat-model-icon" size={16} />
      {modelLabel && <span className="dchat-model-name">{modelLabel}</span>}
      {routeLabel && <Tag tone="neutral" className="dchat-route-mode">{routeLabel}</Tag>}
      {effortLabel && <span className="dchat-model-effort">{effortLabel}</span>}
      {selecting && !dshProvider ? <StateDot state="ongoing" /> : <IconChevronDownOutlineRegular className="dchat-model-chevron" size={12} />}
    </button>
    {open && createPortal(<MenuSurface ref={menu} className="dchat-model-menu" style={anchor}
      id={`dchat-model-menu-${id}`} role={showSearch ? 'group' : 'menu'} aria-label={menuLabel}
      aria-busy={selecting}>
      {pane === 'root' ? <>
        {model && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="model" onClick={() => show('model')}>
          <span>{t('model')}</span><span>{[modelLabel, routeLabel].filter(Boolean).join(' · ')}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {effort && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="effort" onClick={() => show('effort')}>
          <span>{t('model.effort')}</span><span>{effortLabel}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {titleModel && <button className="dchat-model-cell" type="button" role="menuitem" data-pane="title" onClick={() => show('title')}>
          <span>{t('model.titleModel')}</span><span>{titleChoice?.name}</span><IconChevronRightOutlineRegular size={12} />
        </button>}
        {currentChoice?.routeMode === 'converted' && ['claude','codex','agy'].includes(engine) && <p className="dchat-route-note">{t('model.route.note.' + engine)}</p>}
        {commands.map(command => <button className="dchat-model-cell dchat-model-command" key={command.name}
          type="button" role="menuitem" title={command.description} onClick={() => {
            close()
            chooseCommand(command.name)
          }}>
          <span>{t(`model.${command.name}`)}</span>
          <span>
            {command.name === 'swarm' && <small>{t('model.swarmUsage')}</small>}
            <code>/{command.name}</code>
          </span>
        </button>)}
      </> : <>
        {showSearch && <div className="dchat-model-search" data-query={Boolean(query) || undefined}>
          <Input ref={search} type="text" role="searchbox" className="dchat-model-search-input" value={query}
            aria-label={t('model.search')} placeholder={t('model.search')} readOnly={disabled}
            aria-controls={`dchat-model-results-${id}`}
            aria-activedescendant={activeIndex < 0 ? undefined : `dchat-model-${id}-${activeIndex}`}
            onChange={event => changeQuery(event.target.value)} />
          {query && <button type="button" aria-label={t('model.clearSearch')} disabled={disabled} onClick={() => {
            changeQuery('')
            search.current?.focus()
          }}><IconCloseFillRegular size={16} /></button>}
        </div>}
        <div ref={scroll} id={`dchat-model-results-${id}`} className="dchat-model-choices scrollable"
          data-searchable={showSearch || undefined}
          role={showSearch ? 'menu' : undefined} aria-label={showSearch ? t('model') : undefined}>
          {groups.map(({ name, choices: groupChoices }, groupIndex) => {
            const rows = groupChoices.map(choice => {
              const index = choiceIndex++
              const selected = index === selectedIndex
              return <button key={choice.value} type="button" role="menuitemradio" aria-checked={selected}
                id={`dchat-model-${id}-${index}`} data-choice={index}
                data-highlighted={showSearch && index === activeIndex ? '' : undefined} className="dchat-model-option"
                disabled={disabled || selecting} tabIndex={showSearch ? -1 : 0}
                onMouseMove={showSearch ? () => setHighlight(index) : undefined} onClick={() => choose(choice)}>
                <span title={[choice.description || choice.name, choice.routeMode && t('model.route.' + choice.routeMode)].filter(Boolean).join(' · ')}>{choice.name}</span>
                {pane !== 'effort' && choice.routeMode === 'converted' && <Tag tone="neutral" className="dchat-route-mode">{t('model.route.' + choice.routeMode)}</Tag>}
                {selection?.value === choice.value ? <StateDot state="ongoing" /> : selected && <IconCheckOutlineRegular size={14} />}
              </button>
            })
            return name ? <MenuGroup key={groupIndex} label={name}>{rows}</MenuGroup> : rows
          })}
        </div>
        {showSearch && choices.length === 0 && <span className="dchat-model-empty" role="status">{t('model.noMatches')}</span>}
      </>}
    </MenuSurface>, document.body)}
  </div>
}

function ParallelTasks({ id, ready, launched, close, t }) {
  const formId = useId()
  const form = useRef(null)
  const nextId = useRef(2)
  const focusTask = useRef(null)
  const lastRequest = useRef(null)
  const [items, setItems] = useState([{ id: 0, text: '' }, { id: 1, text: '' }])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const tasks = items.map(item => item.text.trim()).filter(Boolean)

  useLayoutEffect(() => {
    if (focusTask.current === null) return
    form.current?.querySelector(`[data-task-id="${focusTask.current}"]`)?.focus()
    focusTask.current = null
  }, [items.length])
  const submit = async event => {
    event.preventDefault()
    if (pending || !ready || tasks.length === 0) return
    const key = JSON.stringify(tasks)
    if (lastRequest.current?.key !== key) {
      const requestId = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-')
      lastRequest.current = { key, requestId }
    }
    setPending(true)
    setError('')
    try {
      await sessionAction(id, 'parallel', { tasks, requestId: lastRequest.current.requestId })
      launched()
      close()
    } catch (error) {
      setError(error.message || t('request.failed'))
    } finally {
      setPending(false)
    }
  }
  const dismiss = () => { if (!pending) close() }

  return <Modal open onClose={dismiss} title={t('parallel.title')} closeLabel={t('close')}
    description={t('parallel.description')} className="dchat-parallel-dialog"
    contentClassName="dchat-parallel-content"
    footer={<>
      <Button size="sm" onClick={dismiss} disabled={pending}>{t('cancel')}</Button>
      <Button size="sm" variant="primary" type="submit" form={formId} disabled={pending || !ready || tasks.length === 0}>
        {t(pending ? 'parallel.starting' : 'parallel.start')}
      </Button>
    </>}>
    <form id={formId} ref={form} className="dchat-parallel-form" onSubmit={submit}>
      {items.map((item, index) => <div className="dchat-parallel-task" key={item.id}>
        <div className="dchat-parallel-task-header">
          <label htmlFor={`${formId}-task-${item.id}`} className="dchat-parallel-badge">{index + 1}</label>
          <span className="dchat-parallel-task-title">{t('parallel.task', { index: index + 1 })}</span>
          {items.length > 1 && <Button size="sm" className="dchat-parallel-remove" disabled={pending}
            aria-label={t('parallel.remove', { index: index + 1 })}
            onClick={() => {
              focusTask.current = items[index + 1]?.id ?? items[index - 1]?.id
              setItems(items.filter(task => task.id !== item.id))
            }}>
            <IconCloseOutlineRegular size={12} />
          </Button>}
        </div>
        <textarea id={`${formId}-task-${item.id}`} data-task-id={item.id} rows={2} maxLength={16000}
          data-modal-autofocus={index === 0 ? '' : undefined} value={item.text} readOnly={pending}
          onKeyDown={event => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void submit()
            }
          }}
          onChange={event => setItems(items.map(task => task.id === item.id ? { ...task, text: event.target.value } : task))} />
      </div>)}
      {items.length < 4 && <Button size="sm" className="dchat-parallel-add" icon={<IconPlusOutlineRegular size={14} />}
        disabled={pending} onClick={() => {
          const task = { id: nextId.current++, text: '' }
          focusTask.current = task.id
          setItems([...items, task])
        }}>{t('parallel.add')}</Button>}
      {error && <p role="alert" className="dchat-error">{error}</p>}
      {!ready && !error && <p role="status" className="dchat-status">{t('disconnected')}</p>}
    </form>
  </Modal>
}

function SubagentCatalog({ summary, openChild, t }) {
  const [open, setOpen] = useState(false)
  const root = useRef(null)
  const trigger = useRef(null)
  const count = useRef(null)
  const panel = useRef(null)
  const hover = useRef(null)
  const pinned = useRef(false)
  const nextFocus = useRef(null)
  const id = useId()
  const anchorName = `--dchat-subagents-${id.replace(/[^a-z\d-]/gi, '')}`
  const agents = summary?.agents ?? noAgents
  const running = agents.filter(agent => agent.status === 'running' || agent.status === 'in_progress').length
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!open || running === 0) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [open, running])
  const label = summary?.ready || agents.length
    ? t(agents.length === 1 ? 'agents.count.one' : 'agents.count.other', { count: agents.length })
    : t('agents.title')
  const rows = () => Array.from(panel.current?.querySelectorAll('[role="treeitem"]:not([aria-disabled="true"])') ?? [])
  const close = useCallback((restoreFocus = false) => {
    clearTimeout(hover.current)
    pinned.current = false
    nextFocus.current = null
    setOpen(false)
    if (restoreFocus && trigger.current) focusWithoutRing(trigger.current)
  }, [])

  useEffect(() => {
    if (!open) return
    const inside = node => root.current?.contains(node) || panel.current?.contains(node)
    const pointerDown = event => {
      if (!inside(event.target)) close()
    }
    const onEscape = event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const restoreFocus = inside(document.activeElement)
      if (restoreFocus) event.preventDefault()
      close(restoreFocus)
    }
    document.addEventListener('pointerdown', pointerDown)
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('pointerdown', pointerDown)
      document.removeEventListener('keydown', onEscape)
    }
  }, [open, close])
  useEffect(() => () => clearTimeout(hover.current), [])
  useLayoutEffect(() => {
    if (!open || !nextFocus.current) return
    const destination = nextFocus.current === 'first' ? rows()[0] ?? panel.current : panel.current
    nextFocus.current = null
    destination?.focus()
  }, [open])

  const show = focus => {
    clearTimeout(hover.current)
    pinned.current = true
    if (open && panel.current) {
      const destination = focus === 'first' ? rows()[0] ?? panel.current : panel.current
      destination.focus()
    } else {
      nextFocus.current = focus
      setOpen(true)
    }
  }
  const hoverShow = event => {
    clearTimeout(hover.current)
    if (open || event.pointerType === 'touch' || getComputedStyle(count.current).display === 'none') return
    hover.current = setTimeout(() => setOpen(true), 150)
  }
  const hoverClose = () => {
    clearTimeout(hover.current)
    if (!pinned.current) hover.current = setTimeout(() => close(), 120)
  }
  const navigate = event => {
    if (event.target === trigger.current && event.key === 'ArrowDown') {
      event.preventDefault()
      show('first')
      return
    }
    if (!open || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = rows()
    if (!items.length) return
    event.preventDefault()
    const current = items.indexOf(document.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? current + 1 : current < 0 ? items.length - 1 : current - 1
    items[(next + items.length) % items.length].focus()
  }
  return <div className="dchat-agent-catalog" ref={root} onKeyDown={navigate} onPointerLeave={hoverClose}>
    <Tooltip label={label} disabled={open} delayMs={500} portal side="bottom">
      <button type="button" className="dchat-agent-trigger" ref={trigger} style={{ anchorName }}
        aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? `${id}-catalog` : undefined}
        aria-describedby={running ? `${id}-running` : undefined}
        onPointerEnter={hoverShow} onClick={() => {
          if (open && pinned.current) close(true)
          else show('panel')
        }}>
        <span className="dchat-agent-glyph" aria-hidden>
          <IconUsersOutlineRegular size={14} className={running ? 'dchat-agent-compact-icon' : undefined} />
          {running > 0 && <StateDot state="ongoing" className="dchat-agent-trigger-spinner" />}
        </span>
        <span className="dchat-agent-count" ref={count}>{label}</span>
      </button>
    </Tooltip>
    {running > 0 && <span id={`${id}-running`} hidden>{t('agents.activity', { count: running })}</span>}
    {open && createPortal(<MenuSurface ref={panel} id={`${id}-catalog`} className="dchat-agent-panel"
      role="dialog" aria-label={t('agents.catalog')} tabIndex={-1} style={{ positionAnchor: anchorName }}
      onPointerEnter={() => clearTimeout(hover.current)} onPointerLeave={hoverClose}>
      <div className="dchat-agent-panel-body">
        {summary?.error && <p className="dchat-agent-notice" role="alert">{summary.error}</p>}
        {agents.length > 0 ? <div role="tree" aria-label={t('agents.catalog')}>
          {agents.map(agent => <SubagentRow key={agent.id} agent={agent} now={now} openChild={id => {
            close()
            openChild(id)
          }} t={t} />)}
        </div> : !summary?.error && <p className="dchat-agent-notice" role="status">
          {t(summary?.ready ? 'agents.empty' : 'agents.loading')}
        </p>}
      </div>
    </MenuSurface>, document.body)}
  </div>
}

function SubagentRow({ agent, now, openChild, t }) {
  const labels = {
    idle: 'agents.idle', unknown: 'agents.unknown', queued: 'agents.queued', running: 'agents.running', waiting: 'agents.waiting',
    cancelled: 'agents.cancelled', interrupted: 'agents.interrupted',
    pending: 'pending', in_progress: 'in_progress', completed: 'completed', failed: 'failed',
  }
  const states = {
    running: 'ongoing', in_progress: 'ongoing', waiting: 'warning', completed: 'done', failed: 'error',
  }
  const name = agent.name || agent.id
  const parallel = agent.kind === 'parallel' || (!agent.kind && agent.sessionId)
  const caption = [parallel ? t('agents.parallel') : null, agent.detail].filter(Boolean).join(' · ')
  const active = agent.status === 'running' || agent.status === 'in_progress'
  const elapsed = active && Number.isFinite(agent.createdAt) && agent.createdAt > 0
    ? formatDuration(Math.max(0, now - agent.createdAt), t)
    : ''
  const statusBase = Object.hasOwn(labels, agent.status) ? t(labels[agent.status]) : agent.status
  const status = [statusBase, elapsed].filter(Boolean).join(' · ')
  const launch = agent.sessionId ? () => openChild(agent.sessionId) : undefined
  return <div className="dchat-agent-row" role="treeitem" tabIndex={launch ? 0 : -1} aria-level={1}
    aria-disabled={!launch || undefined} aria-label={[name, caption, status].filter(Boolean).join(' · ')}
    onClick={launch} onKeyDown={event => {
      if (!launch || (event.key !== 'Enter' && event.key !== ' ')) return
      event.preventDefault()
      launch()
    }}>
    <span className="dchat-agent-glyph"><StateDot state={Object.hasOwn(states, agent.status) ? states[agent.status] : 'idle'} /></span>
    <span className="dchat-agent-name">
      <span>{name}</span>
      {caption && <small>{caption}</small>}
    </span>
    {status && <small className="dchat-agent-status">{status}</small>}
    <span className="dchat-agent-open" aria-hidden>
      {launch && <IconChevronRightOutlineRegular size={14} />}
    </span>
  </div>
}

function ToolLocations({ tool, openFile, t }) {
  const locations = new Map()
  const add = (rawPath, line) => {
    if (typeof rawPath !== 'string' || !rawPath) return
    const uri = fileUriReference(rawPath)
    const path = uri ? uri.path : rawPath
    const sourceLine = Number.isSafeInteger(line) && line > 0 ? line : uri?.line
    if (!locations.has(path) || sourceLine !== undefined) locations.set(path, sourceLine)
  }
  for (const location of tool.locations ?? []) add(location?.path ?? location?.uri, location?.line)
  for (const content of tool.content ?? []) {
    if (content?.type === 'diff') add(content.path)
  }
  if (Array.isArray(tool.rawInput?.paths)) tool.rawInput.paths.forEach(path => add(path))
  for (const candidate of [
    tool.rawInput?.input?.file_path, tool.rawInput?.input?.notebook_path, tool.rawInput?.file_path, tool.rawInput?.path,
    tool.rawInput?.TargetFile, tool.rawInput?.AbsolutePath, tool.rawInput?.Path, tool.rawInput?.uri,
  ]) add(candidate)
  if (locations.size === 0) return null
  return <ul className="dchat-tool-paths">
    {[...locations].map(([path, line]) => {
      const label = line === undefined ? path : `${path}:${line}`
      return <li key={path}><button className="dchat-tool-path" type="button" title={label}
        aria-label={t('file.open', { path: label })} onClick={() => openFile(path, { line })}>{label}</button></li>
    })}
  </ul>
}

function PermissionCard({ request, select, disabled, openFile, t }) {
  const { toolCall, options } = request
  const diffLabels = useMemo(() => diffBlockLabels(t), [t])
  const diffs = Array.isArray(toolCall.diffs) && toolCall.diffs.length ? toolCall.diffs : null
  const text = toolCall.content?.flatMap(item => {
    if (item.type === 'content' && item.content.type === 'text') return [item.content.text]
    return []
  }).join('\n')
  const reason = typeof toolCall.rawInput?.reason === 'string' && toolCall.rawInput.reason.trim()
    ? toolCall.rawInput.reason.trim() : ''
  const detail = !diffs ? (text || (toolCall.rawInput != null ? JSON.stringify(toolCall.rawInput, null, 2) : '')) : ''
  return <section className="dchat-approval" aria-label={t('permission.title')}>
    <h3>{t('permission.title')}</h3>
    <p>{toolCall.title || t('permission.tool')}</p>
    <ToolLocations tool={toolCall} openFile={openFile} t={t} />
    {reason && <p className="dchat-approval-reason">{reason}</p>}
    {diffs && <DiffBlock diffs={diffs} maxLines={12} labels={diffLabels} className="dchat-flow-diff" />}
    {detail && <pre>{detail}</pre>}
    <div className="dchat-approval-actions">
      {options.map(option => <Button key={option.optionId} size="sm" variant="outline" disabled={disabled}
        onClick={() => select(option.optionId)}>{option.name}</Button>)}
    </div>
  </section>
}

function ElicitationQuestionField({
  q, index, total, stepped, values, disabled, activePreviewValue,
  toggleSingle, toggleMulti, setField, setHoverPreview, setFocusPreview, onInputKeyDown, t,
}) {
  const hasChoices = q.kind === 'single' || q.kind === 'multi'
  const previews = useMemo(() => q.choices.filter(choice => choice.preview), [q.choices])
  const hasPreview = previews.length > 0
  const hasRichOptions = hasPreview || q.choices.some(choice => choice.description)
  const previewChoice = hasPreview
    ? (previews.find(choice => choice.value === activePreviewValue) || previews[0])
    : null
  const showLegendNumber = !stepped && total > 1

  const controls = <>
    {hasChoices && <div
      className="dchat-elicitation-choices"
      data-stacked={hasRichOptions || undefined}
      role={q.kind === 'single' ? 'radiogroup' : 'group'}
      aria-label={q.title}
      onMouseLeave={hasPreview ? () => setHoverPreview(q.key, undefined) : undefined}
      onBlur={hasPreview ? event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusPreview(q.key, undefined)
      } : undefined}>
      {q.choices.map((choice, choiceIndex) => {
        const selected = q.kind === 'single'
          ? values[q.key] === choice.value
          : Array.isArray(values[q.key]) && values[q.key].includes(choice.value)
        const previewing = Boolean(previewChoice && previewChoice.value === choice.value)
        const selectChoice = () => {
          setFocusPreview(q.key, undefined)
          if (q.kind === 'single') toggleSingle(q.key, choice.value)
          else toggleMulti(q.key, choice.value)
        }
        return <button key={choice.value} type="button"
          role={q.kind === 'single' ? 'radio' : undefined}
          aria-checked={q.kind === 'single' ? selected : undefined}
          aria-pressed={q.kind === 'multi' ? selected : undefined}
          className="dchat-elicitation-choice"
          data-selected={selected || undefined}
          data-previewing={previewing || undefined}
          data-rich={hasRichOptions || undefined}
          disabled={disabled}
          onMouseEnter={hasPreview ? () => setHoverPreview(q.key, choice.preview ? choice.value : undefined) : undefined}
          onFocus={choice.preview ? event => {
            if (event.currentTarget.matches?.(':focus-visible')) setFocusPreview(q.key, choice.value)
          } : undefined}
          onClick={selectChoice}>
          {hasRichOptions ? <>
            <span className="dchat-elicitation-badge" data-multi={q.kind === 'multi' || undefined} aria-hidden="true">
              {q.kind === 'multi' ? (selected ? <IconCheckOutlineRegular /> : null) : choiceIndex + 1}
            </span>
            <span className="dchat-elicitation-choice-copy">
              <span className="dchat-elicitation-choice-label">{choice.label}</span>
              {choice.description && <span className="dchat-elicitation-choice-desc">{choice.description}</span>}
            </span>
          </> : choice.label}
        </button>
      })}
    </div>}
    {q.kind === 'boolean' && <Checkbox label={q.title} checked={Boolean(values[q.key])} disabled={disabled}
      onChange={checked => setField(q.key, checked)} />}
    {(q.kind === 'text' || q.kind === 'number') && <input className="dchat-elicitation-input"
      type={q.secret ? 'password' : q.kind === 'number' ? 'number' : 'text'}
      step={q.integer ? '1' : 'any'}
      value={values[q.key] ?? ''}
      placeholder={t('question.textPlaceholder')}
      disabled={disabled}
      onKeyDown={onInputKeyDown}
      onChange={event => setField(q.key, event.target.value)} />}
    {q.otherKey && <input className="dchat-elicitation-input"
      type="text"
      value={values[q.otherKey] ?? ''}
      placeholder={t('question.otherPlaceholder')}
      aria-label={`${q.title} - ${q.otherTitle || t('question.other')}`}
      disabled={disabled}
      onKeyDown={onInputKeyDown}
      onChange={event => setField(q.otherKey, event.target.value)} />}
  </>

  return <fieldset className="dchat-elicitation-question">
    <legend>
      {q.header && <span className="dchat-elicitation-chip">{q.header}</span>}
      <span>{showLegendNumber ? `${index + 1}. ` : ''}{q.title}</span>
      {q.kind === 'multi' && <span className="dchat-elicitation-hint"> · {t('question.multiHint')}</span>}
    </legend>
    {q.description && <p className="dchat-elicitation-desc">{q.description}</p>}
    {previewChoice ? <div className="dchat-elicitation-split">
      <div className="dchat-elicitation-controls">{controls}</div>
      <div className="dchat-elicitation-preview-pane" aria-live="polite">
        <div className="dchat-elicitation-preview-head">
          <span className="dchat-elicitation-preview-tag">{t('question.preview')}</span>
          <strong className="dchat-elicitation-preview-title">{previewChoice.label}</strong>
        </div>
        <pre className="dchat-elicitation-preview-body">{previewChoice.preview}</pre>
      </div>
    </div> : <div className="dchat-elicitation-controls">{controls}</div>}
  </fieldset>
}

function ElicitationCard({ request, submit, decline, disabled, t }) {
  const questions = useMemo(() => elicitationQuestions(request.requestedSchema), [request.requestedSchema])
  const hasPreviews = useMemo(() => questions.some(q => q.choices.some(choice => choice.preview)), [questions])
  const [step, setStep] = useState(0)
  const [hoveredByKey, setHoveredByKey] = useState({})
  const [focusedByKey, setFocusedByKey] = useState({})
  const [values, setValues] = useState(() => {
    const initial = {}
    for (const q of questions) {
      if (Object.hasOwn(q, 'defaultValue')) initial[q.key] = q.defaultValue
    }
    return initial
  })
  const { content, valid } = useMemo(() => buildElicitationContent(questions, values), [questions, values])
  const stepped = hasPreviews && questions.length > 1
  const currentStep = stepped ? Math.min(step, questions.length - 1) : 0
  const visibleQuestions = stepped ? [questions[currentStep]] : questions
  const toggleSingle = (key, value) => setValues(prev => ({ ...prev, [key]: prev[key] === value ? '' : value }))
  const toggleMulti = (key, value) => setValues(prev => {
    const current = Array.isArray(prev[key]) ? prev[key] : []
    const next = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
    return { ...prev, [key]: next }
  })
  const setField = (key, value) => setValues(prev => ({ ...prev, [key]: value }))
  const setHoverPreview = (key, value) => setHoveredByKey(prev => (prev[key] === value ? prev : { ...prev, [key]: value }))
  const setFocusPreview = (key, value) => setFocusedByKey(prev => (prev[key] === value ? prev : { ...prev, [key]: value }))
  const onInputKeyDown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && valid && !disabled) {
      event.preventDefault()
      submit(content)
    }
  }
  const urlTarget = useMemo(() => {
    if (request.mode !== 'url' || typeof request.url !== 'string' || !request.url) return null
    try {
      const parsed = new URL(request.url)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
    } catch { return null }
  }, [request.mode, request.url])
  const showSummary = Boolean(request.message && !(questions.length === 1 && request.message === questions[0].title))
  return <section className="dchat-approval dchat-elicitation" data-has-previews={hasPreviews || undefined} aria-label={t('question.title')}>
    <div className="dchat-elicitation-head">
      <div className="dchat-elicitation-head-row">
        <h3>{t('question.title')}</h3>
        {stepped && <div className="dchat-elicitation-pager">
          <Button size="xs" variant="ghost" iconOnly disabled={disabled || currentStep === 0}
            aria-label={t('pet.questionPrev')} onClick={() => setStep(Math.max(0, currentStep - 1))}>
            <IconChevronLeftOutlineRegular />
          </Button>
          <span>{currentStep + 1} / {questions.length}</span>
          <Button size="xs" variant="ghost" iconOnly disabled={disabled || currentStep >= questions.length - 1}
            aria-label={t('pet.questionNext')} onClick={() => setStep(Math.min(questions.length - 1, currentStep + 1))}>
            <IconChevronRightOutlineRegular />
          </Button>
        </div>}
      </div>
      {showSummary && <p className="dchat-elicitation-summary">{request.message}</p>}
      {urlTarget && <p className="dchat-elicitation-desc">
        <a href={urlTarget} target="_blank" rel="noreferrer">{urlTarget}</a>
      </p>}
    </div>
    <div className="dchat-elicitation-questions">
      {visibleQuestions.map((q, index) => <ElicitationQuestionField key={q.key}
        q={q} index={stepped ? currentStep : index} total={questions.length} stepped={stepped}
        values={values} disabled={disabled}
        activePreviewValue={resolvePreviewChoice(q, values[q.key], hoveredByKey[q.key] ?? focusedByKey[q.key])?.value}
        toggleSingle={toggleSingle} toggleMulti={toggleMulti} setField={setField}
        setHoverPreview={setHoverPreview} setFocusPreview={setFocusPreview} onInputKeyDown={onInputKeyDown} t={t} />)}
    </div>
    <div className="dchat-elicitation-footer">
      <div className="dchat-approval-actions">
        {stepped && currentStep > 0 && <Button size="sm" variant="outline" disabled={disabled}
          onClick={() => setStep(Math.max(0, currentStep - 1))}>{t('pet.questionPrev')}</Button>}
        {stepped && currentStep < questions.length - 1 && <Button size="sm" variant="outline" disabled={disabled}
          onClick={() => setStep(Math.min(questions.length - 1, currentStep + 1))}>{t('pet.questionNext')}</Button>}
        <Button size="sm" variant="primary" disabled={disabled || !valid}
          onClick={() => submit(content)}>{t('question.submit')}</Button>
        <Button size="sm" variant="outline" disabled={disabled}
          onClick={decline}>{t('question.cancel')}</Button>
      </div>
    </div>
  </section>
}

function UserMessage({ text, structuredReply }) {
  const replies = structuredReply && questionReply(text)
  if (replies) return <dl className="dchat-question-reply">
    {replies.map(({question,answer},i)=><div key={i}><dt>{question}</dt><dd>{answer}</dd></div>)}
  </dl>
  return text ? <p>{text}</p> : null
}

function AssistantMessage({ message, ...props }) {
  const normalized = useMemo(() => normalizeMarkdownFileUrls(message.text), [message.text])
  return normalized ? <div className="dchat-response" data-chat-group-part="response"><MarkdownText text={normalized} {...props} /></div> : null
}

