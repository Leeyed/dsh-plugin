import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, focusWithoutRing, IconSlidersTwoOutlineRegular, IconBranchOutlineRegular, IconChevronDownOutlineRegular, IconCloseOutlineRegular, IconCompactOutlineRegular, IconDataOutlineRegular, IconDownloadOutlineRegular, IconGoalOutlineRegular, IconPaperPlaneOutlineRegular, IconPlanOutlineRegular, IconPaperclipOutlineRegular, IconSendOutlineRegular, isMobileDevice, MarkdownDelegateProvider, Modal, UserMessageBubble, PermissionIconFullAccessRegular, StateDot, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives'
import { MessageIconActions } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageIconActions.tsx'
import { TurnUsagePanel } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnUsagePanel.tsx'
import { assistantFooter } from './turn-footer.mts'
import footerStyles from './turn-footer.module.css'
import { TurnNavigator } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/TurnNavigator.tsx'
import chatLayout from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatView.module.css'
import { RunningStatus } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/RunningStatus.tsx'
import bubbleLayout from './user-message.module.css'
import inputLayout from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/InputBar.module.css'
import conversationLayout from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css'
import { TodoPanel } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/TodoPanel.tsx'
import { dshDraftSelection, composerAccount, engineLabel, draftSessionConfig, draftSessionKey, liveSessionConfig, sessionConfigAvailability } from './engine-catalog.mts'
import { configGroups, pendingSteerText, promptDelivery } from './composer-state.mts'
import { createSession, getGitBranches, openEvents, sessionAction } from './chat-api.mts'
import { applyEvent, applySessionConfigResponse, permissionId, projectActivity } from './session-events.mts'
import { stripHandoffEnvelope } from '../server/handoff.mjs'
import { attachmentIssue, encodeAttachment, hasDraggedFiles } from './attachments.mts'
import { useWorkspaceMarkdown } from './workspace-markdown.mts'
import { AgentSwitchControl, HandoffHistorySection } from './HandoffModal.tsx'
import { ManualHandoffAction, ManualHandoffMessageMeta, ManualHandoffModal } from './ManualHandoff.tsx'
import { canCreateRequestId, createRequestId } from './request-id.mts'
import { turnMessageText } from '../server/turn-reply.mjs'
import { createWorktreePrompt } from './worktree-prompt.mts'
import { WorktreeToggle } from './WorktreeToggle.tsx'
import { useComposerCommands } from './ComposerCommands.tsx'
import { commandEntries, type MenuEntry } from './composer-commands.mts'
import { EngineDropdown, EngineLogo } from './EngineHero.tsx'
import { EngineSettings } from './EngineSettings.tsx'
import { ReviewCommand } from './ReviewCommand.tsx'
import { codexPromptCommand } from './review-command.mts'
import { MessageQueue, pendingQueueSubmission } from './MessageQueue.tsx'
import { NativeQuestion } from './NativeQuestion.tsx'
import { DirectPlanReview } from './PlanReview.tsx'
import { elicitationPlanReview, planReviewContent } from './plan-review.mts'
import { AgyArtifactCards, AgyPendingReviewCard } from './AgyReview.tsx'
import { buildAgyFeedbackText, buildAgyProceedText, pendingAgyReviewArtifacts, placeAgyReviewArtifacts } from './agy-review.mts'
import { SessionStatus } from './SessionStatus.tsx'
import { SavedTranscriptActivity, TranscriptActivity, TurnProcessRow, WorkStepsHeader } from './TranscriptActivity.tsx'
import { forkTranscriptReply, groupTranscriptTurns, hasTranscriptActivity, messageTimestamp, transcriptPolicy, turnActivitySummary, turnMessageActions, turnPresentation, turnReplyIndices, turnWithoutReply } from './transcript-policy.mts'
import { agentPresentation } from './session-subagents.tsx'
import { appendReviewQuote } from './workspace-diff-view.mts'
import { sameCwd } from './sidebar-history.mts'
import { WorkspacePicker } from './WorkspacePicker.tsx'
import { inTranscriptRange, isNearTranscriptBottom, transcriptTurnItems, transcriptVisibleTurns } from './transcript-scroll.mts'
import { useTranscriptWindow } from './useTranscriptWindow.ts'
import { soleForegroundJob, transcriptJobs } from './transcript-jobs.mts'
import { openExternalLink } from './host-integration.mts'
import { sessionInputHistory, stepInputHistory } from './input-history.mts'
import { McpBindingConflict } from './McpBindingConflict.tsx'
import type { ComponentProps, ReactNode } from 'react'
import type { Session, ReviewArtifact } from './chat-api.mts'
import type { Capabilities, Tool, Message, SessionEvent } from './session-events.mts'
import type { SessionPaneProps } from './chat-panel.ts'
import { SessionAccount, hasClaudeStyle, subscribeClaudeStyle, ConfigMenu } from './session-config-menus.tsx'
import { ModelConfigMenu } from './session-model-menu.tsx'
import { McpStatusDialog, ParallelTasks, useSideQuestion } from './session-dialogs.tsx'
import { sideQuestionText } from '../shared/side-question.mts'
import { QueuedMessages, Attachments, MessageRouteDetails, UserMessage, AssistantMessage } from './session-messages.tsx'
import { PermissionCard } from './session-permission.tsx'
import { ElicitationCard } from './session-elicitation.tsx'
import { ChatSendApproval, ChatSendGrantNotice } from './ChatSend.tsx'

const noAgents: never[] = []
const noTools: never[] = []
const emptyTranscriptSettings = { getSnapshot: () => undefined, subscribe: () => () => {} }

function useTranscriptPolicy(settings: SessionPaneProps['performanceSettings']) {
  const store = settings ?? emptyTranscriptSettings
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store])
  const read = useCallback(() => store.getSnapshot()?.value, [store])
  const value = useSyncExternalStore(subscribe, read, read)
  return useMemo(() => transcriptPolicy(value), [value])
}
type Prompt = { text: string; delivery?: string }
type PromptInput = Prompt | ((media?: Capabilities) => Promise<Prompt>)
type Action = 'prepare' | 'configure' | 'cancel' | 'prompt' | 'queue' | 'account' | 'fork'
type TurnResponse = { action: 'approve' | 'elicit'; request: object; inFlight: boolean }
type ActionInput = PromptInput | { action?: string; id?: string; text?: string; value?: string; option?: string;
  profileId?: string; tail?: { index: number; text?: string }; content?: unknown }
type ActionError = (message: string) => void
type ActionArgs = [action: Action, data?: ActionInput, onError?: ActionError] |
  [action: 'config', data: { configId: string }, onError?: ActionError]
function requestError(error: unknown) {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : ''
  return { code, message: error instanceof Error ? error.message : '' }
}
const commandIcons = new Map<string, MenuEntry['icon']>([
  ['compact', IconCompactOutlineRegular],
  ['permission', PermissionIconFullAccessRegular],
  ['model', IconDataOutlineRegular],
  ['goal', IconGoalOutlineRegular],
  ['plan', IconPlanOutlineRegular],
  ['feedback', IconPaperPlaneOutlineRegular],
  ['export', IconDownloadOutlineRegular],
])

// Earlier DSH hosts keep the user bubble private to MessageItem.
function MessageBubble({ children }: { children: ReactNode }) {
  return UserMessageBubble
    ? <UserMessageBubble data-message-bubble="">{children}</UserMessageBubble>
    : <div className={bubbleLayout.bubble} data-message-bubble="">{children}</div>
}

// The keyboard can shrink the draft scrollport without resizing the textarea.
function observeDraftViewport(port: HTMLDivElement | null) {
  if (!port || typeof ResizeObserver !== 'function') return
  let height = port.clientHeight
  const observer = new ResizeObserver(() => {
    const previous = height
    height = port.clientHeight
    if (!height || height >= previous) return
    const editor = port.querySelector('textarea')
    if (!editor || editor !== document.activeElement || editor.selectionStart !== editor.value.length) return
    const gap = port.scrollHeight - port.scrollTop - previous
    if (gap < parseFloat(getComputedStyle(editor).lineHeight)) port.scrollTop = port.scrollHeight
  })
  observer.observe(port)
  return () => observer.disconnect()
}

function localizeError(t: SessionPaneProps['t'], value: unknown, code: unknown) {
  if (typeof value !== 'string' || !value) return ''
  const key = typeof code === 'string' && code ? code : value
  const translated = t(key)
  return translated === key ? value : translated
}

const configCatalogErrors = new Set(['config_mcp_binding_conflict', 'config_resources_unavailable', 'session_config_unsupported', 'config_source_changed'])


export function SessionPane({ queueDock, questionComposer, onAgentSummary, onRuntimeSummary, target, navigation, startNative, instantHandoff, openDirect, openNative, performanceSettings, submissionSettings, onSession, renderFactorySlot, workspaceSource, engine, engines, engineStatus, engineSource, reloadEngines, diffController, configId, selectDraftConfig, canAutoOpenPlan = false, t }: SessionPaneProps) {
  const blank = !target.id
  const instantState = useSyncExternalStore(instantHandoff.subscribe, instantHandoff.getSnapshot)
  const [accountSettingsOpen, setAccountSettingsOpen] = useState(false)
  const cwd = target.cwd ?? ''
  const groupId = blank ? target.groupId : undefined
  const [draftProfiles, setDraftProfiles] = useState<Record<string, string | { defaultId: string; profileId: string }>>(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem('dsh-direct-chat.draft-profiles') ?? 'null')
      return saved && typeof saved === 'object' ? saved : {}
    } catch { return {} }
  })
  const selectDraftProfile = (targetEngine: string | undefined, profileId: string) => {
    if (!targetEngine) return
    setDraftProfiles(prev => {
      const defaultId = engines.find(item => item.id === targetEngine)?.defaultProfileId ?? 'default'
      const next = { ...prev, [targetEngine]: { profileId, defaultId } }
      try { sessionStorage.setItem('dsh-direct-chat.draft-profiles', JSON.stringify(next)) } catch {}
      return next
    })
  }
  const draftEngineInfo = blank ? engines.find(item => item.id === engine) : undefined
  const defaultId = draftEngineInfo?.defaultProfileId ?? 'default'
  const savedSource = engine ? draftProfiles[engine] : undefined
  // A changed engine default supersedes an older tab's draft preference.
  const requestedProfileId = typeof savedSource === 'string'
    ? (defaultId === 'default' ? savedSource : undefined)
    : savedSource?.defaultId === defaultId ? savedSource.profileId : undefined
  const draftSelection = dshDraftSelection(draftEngineInfo, requestedProfileId)
  const { model: draftModel, legacyModelId } = draftSelection
  const profileId = draftSelection.profileId ?? draftEngineInfo?.defaultProfileId
  const waitingForDraftProfile = !draftEngineInfo && (engineStatus === 'idle' || engineStatus === 'loading')
  const { choices: sessionConfigs, blocked: draftConfigBlocked, conflict } = draftSessionConfig(draftEngineInfo, profileId, blank ? configId : 'default')
  const prepKey = draftSessionKey(engine, cwd, profileId, legacyModelId, configId)
  const [prepared, setPrepared] = useState<{key:string; attempt:number; session?:Session; error?:string; errorCode?:string} | null>(null)
  const [prepareAttempt, setPrepareAttempt] = useState(0)
  const [gitBranches, setGitBranches] = useState<{ cwd:string; info:Awaited<ReturnType<typeof getGitBranches>> | null } | null>(null)
  const [worktreeDraft, setWorktreeDraft] = useState<{ cwd: string; enabled: boolean; from?: string | null }>({ cwd: '', enabled: false, from: undefined })
  const gitInfo = gitBranches?.cwd === cwd ? gitBranches.info : null
  const worktreeEnabled = worktreeDraft.cwd === cwd && worktreeDraft.enabled
  const worktreeFrom = worktreeDraft.cwd === cwd ? worktreeDraft.from : undefined
  const worktreeBase = worktreeFrom === undefined ? gitInfo?.current : worktreeFrom
  const sendWorktree = useMemo(() => createWorktreePrompt(cwd, worktreeBase), [cwd, worktreeBase])
  const preparation = blank && !draftConfigBlocked && prepared?.key === prepKey && prepared.attempt === prepareAttempt ? prepared : null
  const id = target.id ?? preparation?.session?.id
  const [feed, setFeed] = useState<Session | null>(null)
  const session = feed?.id === id ? feed : preparation?.session ??
    (target.id && prepared?.session?.id === target.id ? prepared.session : null)
  const [stream, setStream] = useState<{ id:string; phase:'connecting' | 'ready' | 'disconnected' } | null>(null)
  const connection = stream && stream.id === id ? stream.phase : 'connecting'
  const [connectAttempt, setConnectAttempt] = useState(0)
  const composer = navigation.draftFor(target, engine)
  const { text: draft, command: stagedCommand, attachments, sending, error: sendError } =
    useSyncExternalStore(composer.subscribe, composer.getSnapshot)
  const { setText: setDraft, setCommand: setStagedCommand, setAttachments } = composer
  const switchToNative = async (targetCwd: string) => {
    if (blank && configId !== 'default') { setError(t('session_config_unsupported')); return }
    const workspace = workspaceSource.getSnapshot().items.find(item => sameCwd(item.path, targetCwd))
    if (composer.getSnapshot().sending) return
    navigation.selectNative()
    await startNative(workspace?.workspaceId, targetCwd, composer, target)
  }
  const [draggingFiles, setDraggingFiles] = useState(false)
  const fileDragDepth = useRef(0)
  const [error, setError] = useState('')
  const [invalidEvent, setInvalidEvent] = useState(false)
  const modelSave = useRef<Promise<Session> | null>(null)
  useLayoutEffect(() => () => { modelSave.current = null }, [id])
  const [pendingAction, setPending] = useState<string | null>(null)
  const [stoppingSteer, setStoppingSteer] = useState(false)
  const responseLock = useRef(false)
  const [turnResponse, setTurnResponse] = useState<TurnResponse | null>(null)
  const [steerEcho, setSteerEcho] = useState<Parameters<typeof pendingSteerText>[0] | null>(null)
  const waitingForSteer = Boolean(steerEcho && steerEcho.id === id)
  const responsePending = turnResponse && (turnResponse.inFlight || (turnResponse.action === 'approve'
    ? session?.permissions?.some(request => request === turnResponse.request)
    : session?.elicitations?.some(request => request === turnResponse.request))) ? turnResponse.action : null
  const mainPending = sending ? 'prompt' : stoppingSteer ? 'cancel' : pendingAction
  const pending = mainPending ?? responsePending
  const responseBlocked = connection !== 'ready' || stoppingSteer || Boolean(responsePending || (mainPending && !waitingForSteer))
  const stopBlocked = stoppingSteer || (Boolean(pending) && !waitingForSteer)
  const [queueEcho, setQueueEcho] = useState<ReturnType<typeof pendingQueueSubmission> | null>(null)
  const subscribeSubmission = useCallback((listener: () => void) => submissionSettings?.subscribe(listener) ?? (() => {}), [submissionSettings])
  const readSubmission = useCallback(() => submissionSettings?.getSnapshot()?.value?.busyEnter, [submissionSettings])
  const nativeComposerHooks = !useSyncExternalStore(subscribeClaudeStyle, hasClaudeStyle, () => false)
  const busyEnter = useSyncExternalStore(subscribeSubmission, readSubmission, readSubmission)
  const [mobileOptionsOpen, setMobileOptionsOpen] = useState(false)
  const optionsRowId = useId()
  const sessionConfigPickerRef = useRef<HTMLSelectElement>(null)
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const [parallelOpen, setParallelOpen] = useState(false)
  const allMessages = session?.messages ?? noAgents
  const { range, atTail, followingTail, viewportRef: transcript, contentRef: transcriptContent,
    onScroll: scrollTranscript, jumpToMessage, returnToBottom, loadEarlier, loadLater } = useTranscriptWindow({
    sessionKey: id, messageCount: allMessages.length, enabled: !blank,
  })
  const [activeTurn, setActiveTurn] = useState<number | null>(null)
  const [expandedTools, setExpandedTools] = useState<{ id?: string | null; tools: Set<string> }>({ id: null, tools: new Set() })
  const [turnOverrides, setTurnOverrides] = useState(() => new Map<number, 'open' | 'closed'>())
  const transcriptPolicyState = useTranscriptPolicy(performanceSettings)
  useEffect(() => { setTurnOverrides(current => current.size ? new Map<number, 'open' | 'closed'>() : current) }, [id])
  const toggleTurn = useCallback((key: number, open: boolean) => {
    setTurnOverrides(current => {
      const next = new Map(current)
      next.set(key, open ? 'closed' : 'open')
      return next
    })
  }, [])
  const scrollRafRef = useRef(0)
  const modelTriggerRef = useRef<HTMLButtonElement>(null)
  const [commandDialog, setCommandDialog] = useState<'mcp' | 'review' | 'compact' | null>(null)
  const [manualHandoffRequest, setManualHandoffRequest] = useState<ComponentProps<typeof ManualHandoffModal>['request'] | null>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = input.current
    if (!el || globalThis.CSS?.supports?.('field-sizing', 'content')) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [draft, blank])
  const fileInput = useRef<HTMLInputElement>(null)
  const reviewInput = useRef<(format: Parameters<typeof appendReviewQuote>[1]) => boolean>(() => false)
  const focusReviewInput = useRef(false)
  const agyReviewRef = useRef<{ approve(artifact: ReviewArtifact): Promise<boolean>; sendFeedback(artifact: ReviewArtifact, note: string): Promise<boolean> }>({ approve: async () => false, sendFeedback: async () => false })
  const [dismissedReviews, setDismissedReviews] = useState<Record<string, Record<string, number>>>({})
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
    if (draftConfigBlocked) { setPrepared(null); return }
    if (!blank || !engine || waitingForDraftProfile) return
    let current = true
    createSession(engine, cwd, profileId, legacyModelId, configId, groupId).then(session => {
      if (current) setPrepared({ key: prepKey, attempt: prepareAttempt, session })
    }, error => {
      if (current) {
        setPrepared({ key: prepKey, attempt: prepareAttempt, error: error.message, errorCode: error.code })
        if (configCatalogErrors.has(error.code)) void engineSource.refreshAfterChange()
      }
    })
    return () => { current = false }
  }, [blank, engine, cwd, profileId, legacyModelId, configId, groupId, prepKey, prepareAttempt, waitingForDraftProfile, draftConfigBlocked, engineSource])

  useEffect(() => {
    if (!id) return
    setStream({ id, phase: 'connecting' })
    const source = openEvents(id)
    source.onerror = () => setStream({ id, phase: 'disconnected' })
    source.onmessage = ({ data }) => {
      try {
        const event: SessionEvent<Session> = JSON.parse(data)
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
    setActiveTurn(null)
    return () => {
      if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = 0
    }
  }, [id])

  const perform = async (...[action, data, onError = setError]: ActionArgs) => {
    const interrupt = action === 'cancel' && waitingForSteer
    if (!id || (interrupt ? stopBlocked : pending) || connection !== 'ready') return false
    if (interrupt) setStoppingSteer(true)
    else setPending(action)
    setError('')
    try {
      // Leave the original request in charge of its draft and delivery state.
      if (interrupt) {
        await sessionAction(id, 'cancel')
        return true
      }
      const savedModel = modelSave.current && await modelSave.current
      if (action === 'config') {
        if (!session) return false
        const result = await sessionAction(id, action, { configId: data.configId })
        setFeed(previous => applySessionConfigResponse(previous, session, result))
        return true
      }
      const payload = typeof data === 'function' ? await data(savedModel?.capabilities) : data ?? {}
      if (session) {
        if (action === 'prompt' && 'delivery' in payload && payload.delivery === 'steer') {
          setSteerEcho({ id, text: payload.text, start: session.messages.length })
        } else if (action === 'queue' && 'action' in payload && (payload.action === 'steer' || payload.action === 'steer-all')) {
          const ids = payload.action === 'steer' ? (payload.id ? [payload.id] : []) : session.queue.map(item => item.id)
          setSteerEcho({ id, ids })
        }
      }
      const result = await sessionAction(id, action, payload)
      if ('messages' in result && result.id === id && Array.isArray(result.messages)) {
        setFeed(previous => previous?.id && previous.id !== id ? previous
          : applyEvent(previous?.id === id ? previous : null, { type: 'action_response', action, data: result }))
      }
      if (action === 'fork' && 'id' in result) {
        void navigation.refreshHistory?.()
        if (result?.id && navigation.getSnapshot()?.id === id) (openDirect ?? navigation.open)(result.id)
      }
      return true
    } catch (reason) {
      const error = requestError(reason)
      if ((action === 'config' || (blank && action === 'prompt')) && configCatalogErrors.has(error.code)) void engineSource.refreshAfterChange()
      const translated = error.code ? t(error.code) : ''
      onError(translated && translated !== error.code ? translated : error.message || t('request.failed'))
      return false
    } finally {
      if (interrupt) setStoppingSteer(false)
      else {
        setSteerEcho(null)
        setPending(null)
      }
    }
  }

  const respondToTurn = async (action: TurnResponse['action'], request: object, data: { id: string; option?: string; action?: string; content?: unknown }) => {
    if (!id || responseBlocked || responseLock.current) throw new Error(t('request.failed'))
    responseLock.current = true
    setTurnResponse({ action, request, inFlight: true })
    setError('')
    try {
      // SSE resolves or replaces the request; the POST snapshot can be stale.
      await sessionAction(id, action, data)
      setTurnResponse({ action, request, inFlight: false })
    } catch (reason) {
      setTurnResponse(null)
      const error = requestError(reason)
      const translated = error.code ? t(error.code) : ''
      throw new Error(translated && translated !== error.code ? translated : error.message || t('request.failed'))
    } finally {
      responseLock.current = false
    }
  }

  const busy = Boolean(session?.busy)
  const observed = !busy && session?.observedAgentStatus ? agentPresentation(session.observedAgentStatus, t) : undefined
  const promptBusy = busy && pendingAction !== 'configure'
  const [fallbackStartedAt, setFallbackStartedAt] = useState<number>()
  useEffect(() => {
    setFallbackStartedAt(busy && !session?.runStartedAt ? Date.now() : undefined)
  }, [busy, session?.runStartedAt, id])
  const runStartedAt = busy ? (session?.runStartedAt ?? fallbackStartedAt) : undefined
  const ready = connection === 'ready'
  const chatSend = session?.chatSend
  const capabilities = session?.capabilities ?? {}
  const currentEngine = session?.engine ?? (blank ? engine : undefined)
  const engineInfo = engines.find(item => item.id === currentEngine)
  const displayedAccount = composerAccount(session?.account, engineInfo, blank && Boolean(engine), profileId)
  const currentCapabilities = engineInfo?.capabilities
  const readOnly = capabilities.readOnly === true
  const nativeConflict = session?.nativeConflict === true
  const needsEngine = blank && !engine
  const agyArtifacts = session?.engine === 'agy' ? (session?.reviewArtifacts ?? noAgents) : noAgents
  const canActAgyReview = ready && !busy && !pending && !readOnly
  const sendAgyReviewPrompt = async (text: string) => {
    if (!text || !ready || busy || pending || readOnly) throw new Error(t('request.failed'))
    let failure = ''
    const ok = await perform('prompt', { text }, message => { failure = message })
    if (!ok) throw new Error(failure || t('request.failed'))
    returnToBottom()
    navigation.refreshHistory?.()
    return true
  }
  const approveAgyArtifact = (artifact: ReviewArtifact) => sendAgyReviewPrompt(buildAgyProceedText(artifact, t))
  const feedbackAgyArtifact = (artifact: ReviewArtifact, note: string) => sendAgyReviewPrompt(buildAgyFeedbackText(artifact, note, t))
  const dismissAgyArtifact = (artifact: ReviewArtifact) => {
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
    approve: (artifact: ReviewArtifact) => agyReviewRef.current.approve(artifact),
    sendFeedback: (artifact: ReviewArtifact, note: string) => agyReviewRef.current.sendFeedback(artifact, note),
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
  const side = useSideQuestion(id, t)
  const canAskSide = !blank && !nativeConflict && !readOnly && currentCapabilities?.sideQuestion === true
  const effectiveText = stagedCommand ? `/${stagedCommand}${draft.trim() ? ` ${draft.trim()}` : ''}` : draft.trim() ? draft : ''
  const question = sideQuestionText(effectiveText)
  const canSendPrompt = ready && !draftConfigBlocked && !pending && hasDraft
  const steeringActive = Boolean(session?.steering) || waitingForSteer
  const canSteer = busy && capabilities.steer === true && !steeringActive
  const canSteerDraft = canSteer && !stagedCommand && !attachments.length && !draft.trimStart().startsWith('/')
  const queue = session?.queue ?? noAgents
  const canSteerQueue = ready && !pending && !hasDraft && canSteer && queue.length > 0
  const deliveryFor = (alternate: boolean) => promptDelivery(busy, canSteerDraft, busyEnter, alternate, queue.length > 0)
  const primaryDelivery = deliveryFor(false)
  const sendLabel = t(question !== undefined ? 'cmd.btw' : primaryDelivery ? `send.${primaryDelivery}` : 'send')
  const imageIssue = (files: File[], media: Capabilities) => {
    if (!dshProvider) return ''
    const images = files.filter(file => file.type.startsWith('image/'))
    if (images.length && !media.image) return 'attachment.visionRequired'
    if (images.some(file => media.imageMimeTypes && !media.imageMimeTypes.includes(file.type))) return 'attachment.imageFormat'
    return ''
  }
  const stage = async (files: File[]) => {
    if (!files.length || pending === 'prompt') return
    const invalid = attachmentIssue([...attachments.map(item => item.file), ...files])
    if (invalid) { setError(t(invalid)); return }
    let media = capabilities
    if (id && ready && !busy && !pending && !readOnly && !session?.composerReady && files.some(file=>/^(image|audio)\//.test(file.type))) {
      setPending('prepare')
      try {
        const prepared = await sessionAction(id,'prepare')
        media = prepared.capabilities
        // Send can beat the stream snapshot. Never replace newer model capabilities.
        setFeed(previous => previous?.id === id && previous.capabilities === session?.capabilities
          ? { ...previous, capabilities: prepared.capabilities } : previous)
      } catch (reason) {
        setError(requestError(reason).message || t('request.failed'))
        return
      } finally { setPending(null) }
    }
    const current = composer.getSnapshot().attachments
    const issue = attachmentIssue([...current.map(item => item.file), ...files]) || (!modelSave.current && imageIssue(files, media))
    if (issue) { setError(t(issue)); return }
    setError('')
    const nextId = Math.max(-1,...current.map(item => item.id)) + 1
    setAttachments([...current, ...files.map((file,index) => ({ id: nextId + index, file }))])
  }
  const submitPrompt = async (data: PromptInput) => {
    if (draftConfigBlocked || !id) return
    const settle = composer.beginSend()
    if (!settle) return
    returnToBottom()
    let failure = ''
    if (blank && engine && worktreeEnabled && gitInfo?.isGit && gitInfo.commit) {
      setPending('prompt')
      setError('')
      try {
        const savedModel = modelSave.current && await modelSave.current
        const options = savedModel?.options ?? configOptions
        const payload = typeof data === 'function' ? await data(savedModel?.capabilities) : data
        const boundProfileId = session?.account?.id ?? profileId
        const dshModel = boundProfileId?.startsWith('dsh:')
          ? options.find(option => option.category === 'model')?.currentValue : undefined
        await sendWorktree({ engine, profileId: boundProfileId, dshModel, configId, options, payload, navigation, target })
        settle(true, '')
        selectDraftConfig(target.engine, cwd, 'default')
        const editor = input.current
        if (editor?.form && editor.ownerDocument.activeElement === editor && isMobileDevice()) {
          focusWithoutRing(editor.form, { preventScroll: true })
        }
        setWorktreeDraft({ cwd: '', enabled: false, from: undefined })
        return
      } catch (reason) {
        const err = requestError(reason)
        if (configCatalogErrors.has(err.code)) void engineSource.refreshAfterChange()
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
      if (blank) {
        selectDraftConfig(target.engine, cwd, 'default')
        navigation.open(id, target)
      }
      else navigation.refreshHistory?.()
    }
  }
  const executeImmediateCommand = async (commandText: string) => {
    if (!ready || busy || pending) return
    if (attachments.length) { setError(t('composer.commandNoAttachments')); return }
    if (!stagedCommand && commandText.startsWith(draft.trim().toLowerCase())) setDraft(commandText)
    await submitPrompt({ text: commandText })
  }
  const send = async (delivery = primaryDelivery) => {
    if (!canSendPrompt) return
    if (question !== undefined) {
      if (!canAskSide) return setError(t('btw.unavailable'))
      if (attachments.length) return setError(t('composer.commandNoAttachments'))
      if (!question) return setError(t('btw.empty'))
      setError('')
      const previous = composer.getSnapshot()
      return side.ask(question, () => {
        if (previous !== composer.getSnapshot()) return
        setDraft('')
        setStagedCommand(null)
      })
    }
    const promptCommand = codexPromptCommand(effectiveText)
    const commandDialogs = capabilities.commandDialogs ?? currentCapabilities?.commandDialogs
    const hasCommandDialog = promptCommand && commandDialogs?.includes(promptCommand)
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
    if (delivery === 'queue' && !canCreateRequestId()) {
      setError(t('request.randomUnavailable'))
      return
    }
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
  const toggleExecution = useCallback((toolId: string) => setExpandedTools(previous => {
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
  const { openFile, openMarkdownFile, openMarkdownExternalLink, fileMentions } = useWorkspaceMarkdown(diffController, id, t)
  const reasoningMarkdown = useMemo(() => ({ labels: markdownLabels, fileMentions }), [markdownLabels, fileMentions])
  const planPreview = { ...reasoningMarkdown, openFile: openMarkdownFile, openExternalLink: openMarkdownExternalLink }
  const connectionError = localizeError(t, preparation?.error, preparation?.errorCode) || (connection === 'disconnected' ? t('disconnected') : '')
  const sessionError = localizeError(t, session?.error, session?.errorCode)
  // A failed open keeps the event stream alive, so surface it with the same
  // reconnect affordance as a dropped stream.
  const openFailure = session?.errorCode ? sessionError : ''
  const configOptions = useMemo(() =>
    session?.options?.filter(item => item?.type === 'select' && configGroups(item).length > 0) ?? [],
  [session?.options])
  const sessionModel = configOptions.find(option => option.category === 'model')
  const model = sessionModel ?? draftModel
  const effort = configOptions.find(option => option.category === 'thought_level')
  const titleModel = configOptions.find(option => option.id === 'dsh_title_model')
  const otherOptions = configOptions.filter(option => option !== sessionModel && option !== effort && option !== titleModel)
  const changeConfig = (id: string, value: string) => perform('configure', { id, value })
  const dshProvider = displayedAccount?.id?.startsWith('dsh:')
  const changeModel = async (optionId: string, value: string) => {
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
      if (modelSave.current === save) setError(requestError(error).message || t('request.failed'))
      return false
    } finally {
      if (modelSave.current === save) modelSave.current = null
    }
  }
  const configDisabled = !ready || busy || Boolean(pending)
  const sessionConfigLabel = t('composer.sessionConfig')
  const liveConfig = liveSessionConfig(engines, blank ? null : session)
  const selectedConfigId = blank ? configId : session?.configId ?? 'default'
  const configChoices = blank
    ? sessionConfigs.map(choice => ({ ...choice, ...sessionConfigAvailability(choice, draftEngineInfo?.id) }))
    : liveConfig.choices
  const namedConfigDisabled = blank ? Boolean(pending) || busy : configDisabled || !liveConfig.canSwitch
  const showConfigPicker = configChoices.length > 0 || selectedConfigId !== 'default'
  const sessionConfigPicker = showConfigPicker &&
    <select ref={sessionConfigPickerRef} className="dchat-option-trigger" aria-label={sessionConfigLabel} title={sessionConfigLabel}
      style={{ fontSize: 'inherit', maxWidth: 'min(100%, 160px)', minHeight: 28, border: 0, borderRadius: 6 }}
      value={selectedConfigId} disabled={namedConfigDisabled} onChange={event => {
        const next = event.target.value
        if (namedConfigDisabled || next === selectedConfigId) return
        if (next !== 'default' && !configChoices.some(choice => choice.id === next && choice.selectable)) return
        if (blank) {
          setError('')
          selectDraftConfig(target.engine, cwd, next)
        } else void perform('config', { configId: next })
      }}>
      {selectedConfigId !== 'default' && !configChoices.some(choice => choice.id === selectedConfigId) &&
        <option value={selectedConfigId} disabled>{t('composer.sessionConfigUnavailable', { name: selectedConfigId })}</option>}
      <option value="default">{t('composer.sessionConfigDefault')}</option>
      {configChoices.map(({ id, name, unavailable, selectable }) => <option key={id} value={id} disabled={!selectable}>
        {unavailable ? t('composer.sessionConfigUnavailable', { name }) : name}
      </option>)}
    </select>
  const canStartParallel = !blank && capabilities.parallel === true
  const commands = session?.updates?.some(item => item.update?.sessionUpdate === 'available_commands_update')
    ? activity.commands : projectActivity(preparation?.session?.updates ?? []).commands
  const entries = commandEntries(commands).filter(item => item.name.toLowerCase() !== 'btw')
  if (canAskSide) entries.unshift({ id: 'cli:btw', name: 'btw', label: '/btw', description: t('btw.description'), hint: '' })
  const modeOption = otherOptions.find(option => option.category === 'mode')
  const teamCommands = ['teamwork', 'swarm'].map(name => entries.find(command => command.name === name)).filter(item => item !== undefined)
  const addItems = [
    ...(!needsEngine && !readOnly ? [{
      id: 'ui:attachment', name: 'file', title: t('plus.file'), icon: IconPaperclipOutlineRegular,
      onSelect: () => fileInput.current?.click(),
    }] : []),
    ...(canStartParallel ? [{
      id: 'ui:parallel', name: 'parallel', title: t('parallel.title'), icon: IconBranchOutlineRegular,
      onSelect: () => setParallelOpen(true),
    }] : []),
    // The trailing row keeps the native send/stop swap, so a draft typed during a running
    // turn picks its delivery (queue or steer) here instead of on a second trailing button.
    ...(promptBusy && hasDraft && question === undefined ? [{
      id: 'ui:send-queue', name: 'send-queue', title: t('send.queue'), icon: IconSendOutlineRegular,
      onSelect: () => { void send('queue') },
    }] : []),
    ...(promptBusy && canSteerDraft ? [{
      id: 'ui:send-steer', name: 'send-steer', title: t('send.steer'), icon: IconPaperPlaneOutlineRegular,
      onSelect: () => { void send('steer') },
    }] : []),
  ]
  const localizeCommand = (entry: ReturnType<typeof commandEntries>[number]) => {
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
  const chooseNative = (entry: { name: string }, remainingDraft = draft) => {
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
    engines, workspaceSource, sourceCwd: session?.cwd || cwd,
    entries: pickerEntries, addItems, sessionId: id, disabled: readOnly || needsEngine || pending === 'prompt', t })
  const agents = session?.agents ?? noAgents
  const manualSendBlocked = readOnly ? 'session.readOnly'
    : !ready ? (connection === 'disconnected' ? 'disconnected' : 'connecting')
    : busy || pending ? 'manualHandoff.sourceBusy'
    : !id || !currentEngine || !(session?.cwd || cwd) ? 'manualHandoff.sourceUnavailable'
    : !canCreateRequestId() ? 'request.randomUnavailable' : ''
  const openManualHandoff: ComponentProps<typeof ManualHandoffAction>['open'] = request => {
    if (manualSendBlocked) return
    setManualHandoffRequest({
      ...request,
      turnText: request.role === 'assistant' ? turnMessageText(allMessages, request.messageIndex) : undefined,
      requestId: createRequestId(),
    })
  }
  const activeSteerEcho = steerEcho ?? (session?.steering ? { id: session.id, ...session.steering } : null)
  const waitingText = pendingSteerText(activeSteerEcho, session)
  const inputHistory = useMemo(() => sessionInputHistory(allMessages), [allMessages])
  const historyIndexRef = useRef<number | 'bottom' | null>(null)
  useEffect(() => { historyIndexRef.current = null }, [id, target.key])
  const agyPlacement = useMemo(() => placeAgyReviewArtifacts(allMessages, agyArtifacts), [allMessages, agyArtifacts])
  const agyFallbackArtifacts = useMemo(() => {
    const hidden = []
    for (const [messageIndex, items] of agyPlacement.byMessage.entries()) {
      if (messageIndex < range.start) hidden.push(...items)
    }
    return [...hidden, ...agyPlacement.unplaced]
  }, [agyPlacement, range.start])
  const hasElicitations = !readOnly && (session?.elicitations?.length ?? 0) > 0
  const agyPendingArtifacts = useMemo(() => pendingAgyReviewArtifacts(agyArtifacts, {
    busy,
    readOnly,
    hasElicitations,
    dismissed: id ? dismissedReviews[id] : undefined,
  }), [agyArtifacts, busy, readOnly, hasElicitations, id, dismissedReviews])
  const turnItems = useMemo(() => transcriptTurnItems(allMessages, range), [allMessages, range])
  const transcriptTurns = useMemo(() => groupTranscriptTurns(allMessages), [allMessages])
  const visibleTurns = useMemo(() => transcriptVisibleTurns(transcriptTurns, range), [transcriptTurns, range])

  const jumpToTurn = useCallback((item: ReturnType<typeof transcriptTurnItems>[number]) => {
    const messageIndex = item.anchor.kind === 'loaded' ? Number(item.anchor.key) : item.anchor.seq
    setActiveTurn(item.turn)
    jumpToMessage(messageIndex)
  }, [jumpToMessage])

  const lastUserIndex = useMemo(() => allMessages.findLastIndex(row => row.role === 'user'), [allMessages])
  const seenLiveToolsRef = useRef<{ id: typeof id; jobs: Map<string, Tool> } | null>(null)
  const runtimeTools = useMemo(() => {
    const previous = seenLiveToolsRef.current
    const jobs = transcriptJobs(activity.tools, allMessages, previous && previous.id === id ? previous.jobs : undefined)
    return { id, jobs, tools:jobs.size ? [...jobs.values()] : noTools }
  }, [id, allMessages, activity.tools])
  useLayoutEffect(() => { seenLiveToolsRef.current = runtimeTools }, [runtimeTools])
  const stopRef = useRef<(sessionId: string, jobId: string) => Promise<boolean>>(async () => false)
  stopRef.current = async (sessionId, jobId) => {
    if (id !== sessionId || !busy || readOnly || !soleForegroundJob(activity.tools, jobId)) return false
    return perform('cancel')
  }
  const stopCurrentTurn = useCallback((sessionId: string, jobId: string) => stopRef.current(sessionId, jobId), [])

  useEffect(() => {
    if (!blank && id) onAgentSummary({ id, agents, ready, error: connectionError })
  }, [blank, id, agents, ready, connectionError, onAgentSummary])

  useEffect(() => {
    if (!blank && id && onRuntimeSummary) {
      onRuntimeSummary({
        id,
        tools: runtimeTools.tools,
        ready,
        busy,
        pending,
        nativeConflict,
        stop: busy && ready && !stopBlocked ? stopCurrentTurn : null,
      })
    }
  }, [blank, id, runtimeTools, busy, ready, pending, stopBlocked, nativeConflict, stopCurrentTurn, onRuntimeSummary])

  const resolvedActiveTurn = (followingTail ? null : activeTurn) ?? turnItems.at(-1)?.turn ?? null
  const showLiveActivity = hasLiveActivity && (transcriptPolicyState.stepGrouping !== 'collapsed' || transcriptPolicyState.liveProcessDetail)
  const renderMessageArticle = (message: Message, i: number, { suppressActivity, actions, forkIndex, forkDisabledReason }: {
    suppressActivity: boolean; actions?: ReturnType<typeof turnMessageActions>; forkIndex?: number; forkDisabledReason?: string
  }) => {
    if (!session || !id) return null
    const isLastAssistant = message.role === 'assistant' && i === allMessages.length - 1
    const user = message.role === 'user'
    const userText = user ? stripHandoffEnvelope(message.text).userText : ''
    const sendIndex = user ? i : actions?.finalIndex
    const copyText = user ? userText : sendIndex === undefined ? '' : allMessages[sendIndex]?.text ?? ''
    const footer = user ? null : assistantFooter(allMessages[actions?.finalIndex ?? i], transcriptPolicyState.performanceUsage)
    const time = user ? messageTimestamp(message) : footer?.time
    const branch = !user && forkIndex !== undefined
    return <article className="dchat-message" data-role={message.role} data-message-index={i}
      data-actions-reveal={(user ? i === lastUserIndex : !actions || (isLastAssistant && actions.finalIndex === i) ||
        (branch && forkIndex === session.forkTailIndex)) ? 'always' : 'hover'}
      aria-label={message.role === 'user' ? t('you') : engineLabel(engines, session.engine)}>
      {message.role === 'assistant' ? <>
        {!suppressActivity && hasTranscriptActivity(message) && <SavedTranscriptActivity id={id} index={i} message={message}
          busy={busy} openFile={openFile} markdown={reasoningMarkdown}
          expandedTools={activeExpandedTools} toggleExecution={toggleExecution}
          settledReasoningPreview={transcriptPolicyState.settledReasoningPreview} t={t} />}
        <AssistantMessage key={id} message={message} labels={markdownLabels} fileMentions={fileMentions}
          flush={!ready || invalidEvent || hasElicitations || Boolean(session.permissions?.length || session.retry || session.error)}
          streaming={busy && isLastAssistant && !showLiveActivity} />
        {Boolean(agyPlacement.byMessage.get(i)?.length) && (
          <AgyArtifactCards artifacts={agyPlacement.byMessage.get(i)} onOpen={file => openFile(file.path)} t={t} />
        )}
      </> : <MessageBubble>
        <UserMessage text={userText} structuredReply={Boolean(currentCapabilities?.structuredUserReply)} />
        {message.attachments && message.attachments.length > 0 && <Attachments items={message.attachments} t={t}
          open={diffController && (item => diffController.openFile(id, { path: item.name, attachmentId: item.previewId }))} />}
      </MessageBubble>}
      <ManualHandoffMessageMeta marker={message.manualHandoff} entries={session?.manualHandoffs} t={t} />
      {message.dshRoutes && message.dshRoutes.length > 0 && <MessageRouteDetails routes={message.dshRoutes} t={t} />}
      {(user || actions) && <div role="group" aria-label={t('manualHandoff.messageActions')}
        data-copy-empty={!copyText.trim() || undefined}>
        <MessageIconActions text={copyText} time={time} clock={user ? 'start' : 'end'}
          className={user ? 'dchat-message-actions' : `dchat-message-actions ${footerStyles.actions}`}
          t={forkDisabledReason ? (key, args) => t(key === 'message.branchUnavailable' ? forkDisabledReason : key, args) : t}
          onBranch={branch ? () => {
            if (!forkDisabledReason) void perform('fork', { tail: { index: forkIndex, text: allMessages[forkIndex].text } })
          } : undefined}
          branchUnavailable={branch && Boolean(forkDisabledReason)}
          usageAction={footer?.usage ? <TurnUsagePanel usage={footer.usage} t={t} /> : null}
          extraActions={sendIndex !== undefined && <ManualHandoffAction message={allMessages[sendIndex]}
            messageIndex={sendIndex} sourceSessionId={id} blockedReason={manualSendBlocked && t(manualSendBlocked)}
            open={openManualHandoff} t={t} />} />
      </div>}
    </article>
  }

  return <>
    <div className="dchat-transcript-area" hidden={blank}
      data-has-content={!blank && Boolean(allMessages.length || session?.handoffContext || session?.handoffFrom || waitingText || hasLiveActivity || busy || observed) || undefined}>
      {!blank && turnItems.length >= 2 && <TurnNavigator items={turnItems} activeTurn={resolvedActiveTurn}
        busyTurn={null} onNavigate={jumpToTurn} t={t} />}
      <div className="dchat-transcript" data-conversation-scroll="" ref={transcript} tabIndex={0} aria-label={t('transcript')} onScroll={event => {
        const node = event.currentTarget
        scrollTranscript(node)
        if (!scrollRafRef.current) {
          scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = 0
            const elNode = transcript.current
            if (!elNode) return
            if (atTail && isNearTranscriptBottom(elNode) && turnItems.length) {
              const lastTurn = turnItems[turnItems.length - 1].turn
              setActiveTurn(prev => (prev === lastTurn ? prev : lastTurn))
            } else if (turnItems.length >= 2) {
              const threshold = elNode.getBoundingClientRect().top + 140
              let currentTurn = visibleTurns[0]?.turnIndex ?? 0
              for (const { turn, turnIndex } of visibleTurns) {
                const el = elNode.querySelector(`[data-message-index="${turn.start}"]`)
                if (el && el.getBoundingClientRect().top > threshold) break
                currentTurn = turnIndex
              }
              setActiveTurn(currentTurn + (transcriptTurns[0]?.userIndices.length ? 1 : 0))
            }
          })
        }
      }}>
        <MarkdownDelegateProvider openFile={openMarkdownFile} openExternalLink={openMarkdownExternalLink}><div ref={transcriptContent} className="dchat-transcript-content">
          {session?.historyNotice && <p className="dchat-history-notice" role="status">{session.historyNotice}</p>}
          {session?.codexLoginWarning && <p className="dchat-history-notice" role="status">{t('codex.loginWarning')}</p>}
          {!blank && (session?.handoffContext || session?.handoffFrom) && (
            <HandoffHistorySection
              handoffId={session.handoffFrom?.id || session.handoffContext?.id}
              handoffContext={session.handoffContext}
              handoffFrom={session.handoffFrom}
              pendingPrompt={session.pendingHandoff?.prompt}
              pending={Boolean(session.pendingHandoff)}
              onClearPending={session.pendingHandoff ? () => sessionAction(session.id, 'clear-handoff') : undefined}
              targetEngine={session.engine}
              engines={engines}
              openDirect={openDirect}
              openNative={openNative}
              t={t}
            />
          )}
          {range.start > 0 && <button type="button" className="dchat-turn-process" data-transcript-page="earlier"
            onClick={loadEarlier}>{t('transcript.loadEarlier', { count:range.start })}</button>}
          {visibleTurns.map(({ turn, turnIndex }) => {
            const visible = turn.messages.filter(i => inTranscriptRange(i, range))
            if (!visible.length) return null
            const presentation = turnPresentation(turn, turnIndex, transcriptTurns, allMessages, {
              policy: transcriptPolicyState,
              busy: busy || observed?.state === 'ongoing',
              override: turnOverrides.get(turn.key),
            })
            const replies = presentation.filterReplies
              ? turnReplyIndices(turn, allMessages, 'final')
              : null
            const actions = turnMessageActions(turn, allMessages, presentation, range.start, replies)
            const fork = forkTranscriptReply(session, turn, actions, { ready, pending, historical: turnIndex < transcriptTurns.length - 1 })
            const firstAssistant = turn.assistantIndices.find(i => inTranscriptRange(i, range) && (!replies || replies.has(i)))
            const activitySummary = presentation.liveGroup ? turnActivitySummary(turn, allMessages) : null
            const summary = activitySummary?.tools
              ? t('activity.workStepsTools', { count: activitySummary.tools })
              : ''
            const toggle = () => toggleTurn(turn.key, presentation.open)
            return <Fragment key={turn.key}>
              {visible.map(i => {
                const message = allMessages[i]
                if (replies && message.role === 'assistant' && !replies.has(i)) return null
                return <Fragment key={i}>
                  {i === firstAssistant && presentation.turnRow && (
                    <TurnProcessRow open={presentation.open} collapsible={presentation.collapsible}
                      withoutReply={turnWithoutReply(turn, allMessages, turnIndex === transcriptTurns.length - 1 ? session : null)}
                      onToggle={toggle} t={t} />
                  )}
                  {i === firstAssistant && presentation.liveGroup && (
                    <WorkStepsHeader open={presentation.open} summary={summary}
                      onToggle={toggle} t={t} />
                  )}
                  {renderMessageArticle(message, i, {
                    suppressActivity: presentation.hideProcess,
                    actions: i === actions?.rowIndex ? actions : undefined,
                    forkIndex: i === actions?.rowIndex ? fork.index : undefined,
                    forkDisabledReason: i === actions?.rowIndex ? fork.reason : undefined,
                  })}
                </Fragment>
              })}
            </Fragment>
          })}
          {!atTail && <button type="button" className="dchat-turn-process" data-transcript-page="later"
            onClick={loadLater}>{t('transcript.loadLater', { count:allMessages.length - range.end })}</button>}
          {atTail && <>
          {waitingText && <article className="dchat-message" data-role="user" aria-label={t('you')}>
            <MessageBubble><UserMessage text={waitingText} />
            <span className="dchat-status" role="status"><StateDot state="ongoing" />{t('send.awaitingConfirmation')}</span></MessageBubble>
          </article>}
          {showLiveActivity &&
            <TranscriptActivity activity={activity} openFile={openFile} markdown={reasoningMarkdown} streaming={busy}
              expandedTools={activeExpandedTools} toggleExecution={toggleExecution}
              settledReasoningPreview={transcriptPolicyState.settledReasoningPreview} t={t} />}
          {busy && (typeof TextShimmer !== 'undefined' ? <RunningStatus startTime={runStartedAt} paused={false} t={t} />
            : <span className="dchat-status" role="status">{t('chat.deepDiving')}</span>)}
          {observed && <span className="dchat-status" role="status"><StateDot state={observed.state} />{observed.label}</span>}
          {!busy && diffController && agyFallbackArtifacts.length > 0 && (
            <AgyArtifactCards artifacts={agyFallbackArtifacts} onOpen={file => openFile(file.path)} t={t} />
          )}
          {session?.stopReason === 'cancelled' && <span className="dchat-status" role="status">{t('cancelled')}</span>}
          </>}
        </div></MarkdownDelegateProvider>
      </div>
      {!blank && !followingTail && <div className={chatLayout.toBottomSlot}>
        <button type="button" className={chatLayout.toBottom + ' dchat-to-bottom'} aria-label={t('transcript.toBottom')} onClick={returnToBottom}>
          <IconChevronDownOutlineRegular />
        </button>
      </div>}
    </div>
    <div className={[conversationLayout.composerStack, !blank && conversationLayout.composerSeat, blank && inputLayout.hero, 'dchat-input-region'].filter(Boolean).join(' ')}
      data-conversation-region="composer" data-composer-seat={blank ? undefined : ''} data-centered={blank || undefined}>
      {blank && <>
        <div className="dchat-engine-hero">
          <h1 className="dchat-engine-headline">
            <span className="dchat-engine-headline-button">
              <EngineLogo engine={engine} label={engineLabel(engines, engine ?? '')} icon={engines.find(item => item.id === engine)?.meta?.icon} size={38} />
              <span>{engineLabel(engines, engine ?? '')}</span>
            </span>
          </h1>
        </div>
        <div className="dchat-workspace-row">
          {engine && <WorkspacePicker value={cwd} onChange={path => {
            if (groupId && sameCwd(path, cwd)) return
            if (path !== cwd) {
              if (configId !== 'default') selectDraftConfig(engine, path, configId)
              if (!groupId) {
                const nextComposer = navigation.draftFor({ cwd: path }, engine)
                const nextSnap = nextComposer.getSnapshot()
                if (!nextSnap.sending && !nextSnap.text && !nextSnap.attachments.length && (draft || attachments.length)) {
                  if (draft) nextComposer.setText(draft)
                  if (attachments.length) nextComposer.setAttachments(attachments)
                }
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
                try {
                  await switchToNative(cwd)
                }
                catch (reason) { navigation.rememberEngine(engine); setError(requestError(reason).message || t('request.failed')) }
              } else {
                if (configId !== 'default') selectDraftConfig(next, cwd, configId)
                navigation.switchDraftEngine(target, engine, next, cwd)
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
      <div className="dchat-composer-notices">
      {needsEngine && engines.some(item => item.id === target.engine && item.status?.installed === false) && <p role="alert" className="dchat-error">
        {t('engine.cliMissing', { engine: target.engine })}
      </p>}
      {needsEngine && (engineStatus !== 'ready' || !engines.some(item => item.status?.installed !== false)) && <div className="dchat-connection" role="status">
        <span>{t(engineStatus === 'ready' ? 'engine.empty' : engineStatus === 'error' ? 'engine.failed' : 'engine.loading')}</span>
        {engineStatus === 'error' && <Button size="sm" onClick={() => void reloadEngines()}>{t('engine.retry')}</Button>}
      </div>}
      {id && (chatSend?.request || chatSend?.grant) && <div className="dchat-approvals dchat-chat-send-approvals" key={id}>
        {chatSend.grant && <ChatSendGrantNotice key={`grant:${chatSend.grant.id}`} sourceSessionId={id} grant={chatSend.grant}
          engines={engines} ready={ready} t={t} />}
        {chatSend.request && <ChatSendApproval key={`request:${chatSend.request.id}`} sourceSessionId={id} request={chatSend.request}
          engines={engines} ready={ready} t={t} />}
      </div>}
      {!readOnly && (session?.permissions?.length ?? 0) > 0 && <div className="dchat-approvals">
        {(session?.permissions ?? []).map(permission => <PermissionCard key={permissionId(permission)} request={permission} t={t}
          openFile={openFile}
          disabled={responseBlocked} select={option => void respondToTurn('approve', permission, { id: permissionId(permission), option })
            .catch((error: Error) => setError(error.message))} />)}
      </div>}
      {!readOnly && (session?.elicitations?.length ?? 0) > 0 && (session?.elicitations ?? []).map(elicitation => {
        const submitElicitation = (action: 'accept' | 'decline', content?: unknown) => respondToTurn('elicit', elicitation, {
          id: elicitation.id, action, ...(content !== undefined ? { content } : {}),
        })
        const plan = elicitationPlanReview(elicitation)
        if (plan) return <DirectPlanReview key={elicitation.id} source={questionComposer} sessionId={id} requestKey={elicitation.id}
          plan={plan} preview={planPreview} t={t} disabled={responseBlocked}
          openSidebar={diffId && diffCwd ? () => diffController.openPlan(diffId, {
            key: elicitation.id, title: plan.title || t('planReview.title'), markdown: plan.markdown,
          }) : undefined}
          autoOpen={Boolean(canAutoOpenPlan && diffId && diffCwd)}
          submit={(value, feedback) => submitElicitation('accept', planReviewContent(plan, value, feedback))} />
        const renderFallback = () => <div className="dchat-approvals">
          <ElicitationCard request={elicitation} t={t}
            disabled={responseBlocked}
            submit={content => void submitElicitation('accept', content).catch(() => {})}
            decline={() => void submitElicitation('decline').catch(() => {})} />
        </div>
        if (!questionComposer) return <div key={elicitation.id}>{renderFallback()}</div>
        return <NativeQuestion key={elicitation.id} source={questionComposer} sessionId={id} request={elicitation}
          disabled={responseBlocked}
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
      {conflict ? <McpBindingConflict key={JSON.stringify([prepKey, conflict.mcpName, conflict.origin])} conflict={conflict}
        originLabel={engines.find(item => item.id === conflict.origin)?.label ?? (conflict.origin === 'claude' ? 'Claude Code' : 'Antigravity')}
        targetLabel={engineLabel(engines, engine ?? '')} engineSource={engineSource} t={t}
        chooseAnother={() => {
          setMobileOptionsOpen(true)
          requestAnimationFrame(() => sessionConfigPickerRef.current?.focus())
        }} /> : (draftConfigBlocked || error || sendError || (sessionError && !openFailure) || invalidEvent) && <p role="alert" className="dchat-error">
        {draftConfigBlocked ? t('session_config_unsupported') : error || sendError || sessionError || t('stream.invalid')}
      </p>}
      {needsEngine && sessionConfigPicker}
      {(connectionError || openFailure) && <div className="dchat-connection dchat-error" role="alert">
        <span>{connectionError || openFailure}</span>
        <Button size="sm" onClick={() => {
          if (id) setConnectAttempt(value => value + 1)
          else setPrepareAttempt(value => value + 1)
        }}>{t('reconnect')}</Button>
      </div>}
      {readOnly && <p className="dchat-history-notice" role="status">{t(session?.archived ? 'session.archived' : 'session.readOnly')}</p>}
      </div>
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
      {id && !needsEngine && !readOnly && (queue.length > 0 || queueEcho) && <MessageQueue source={queueDock} renderFactorySlot={renderFactorySlot}
        id={id} queue={queue} pending={queueEcho} canSteer={canSteer} enabled={ready && !pending}
        change={async (action, queuedId, text) => {
          const ok = await perform('queue', { action, id: queuedId, text })
          if (!ok) throw new Error('Queue action was not applied')
        }}
        fallback={<QueuedMessages queue={queue} canSteer={canSteer} disabled={!ready || Boolean(pending)}
          activeSteerIds={session?.steering && 'ids' in session.steering ? session.steering.ids : undefined}
          change={(action, queuedId) => perform('queue', { action, id: queuedId })} t={t} />} />}
      <div className={inputLayout.root + ' dchat-input-bar'}>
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
        <div className={inputLayout.scroll + ' dchat-composer-scroll'} ref={blank ? undefined : observeDraftViewport}>
          <div className={inputLayout.grow + ' dchat-composer-input-wrap'}>
            <textarea data-composer-input className={inputLayout.input} ref={input} value={draft} {...commandPicker.inputProps} aria-label={t('message')}
              rows={blank ? 2 : 1} readOnly={pending === 'prompt'} onBlur={event => {
              historyIndexRef.current = null
              commandPicker.inputProps.onBlur()
            }} onPaste={event => {
              if (session?.composerReady && !capabilities.image && !dshProvider) return
              const files = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'))
              stage(files)
            }} onKeyDown={event => {
              if (event.key === '/' && !draft && !session?.composerReady && !readOnly && !configDisabled && !event.nativeEvent.isComposing) {
                void perform('prepare')
              }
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
              stage(Array.from(event.target.files ?? []))
              event.target.value = ''
            }} />
            {commandPicker.plus}
            {(otherOptions.length > 0 || displayedAccount || sessionConfigPicker) && <button type="button" className="dchat-mobile-options"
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
            {sessionConfigPicker}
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
                  if (hasHandoffSource && id) {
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
                    try {
                      await switchToNative(session?.cwd || cwd)
                    } catch (err) {
                      setError(requestError(err).message || t('request.failed'))
                    }
                    return
                  }
                  const nextCwd = session?.cwd || cwd
                  if (blank && configId !== 'default') selectDraftConfig(next, nextCwd, configId)
                  navigation.switchDraftEngine(target, currentEngine, next, nextCwd, blank ? undefined : session?.id)
                }}
                t={t}
              />
            )}
            {model || effort ? <ModelConfigMenu key={id} titleModel={titleModel} engine={currentEngine} dshProvider={dshProvider}
              refreshModels={id && capabilities.refreshModels ? force => sessionAction(id,'refresh-models',{force}) : undefined}
              nativeComposerHooks={nativeComposerHooks} model={model} effort={effort} commands={teamCommands}
              chooseCommand={commandPicker.stageNative} change={changeModel} triggerRef={modelTriggerRef}
              disabled={configDisabled} t={t} /> :
              !readOnly && !connectionError && !draftConfigBlocked && (ready
                ? <Button size="sm" className="dchat-option-trigger" title={t('model.reload')}
                    aria-label={t('model.reload')} disabled={configDisabled}
                    onClick={() => void perform('prepare')}>
                    <IconDataOutlineRegular size={16} /><span>{t(pending === 'prepare' ? 'connecting' : 'model.pending')}</span>
                  </Button>
                : <span className="dchat-status" role="status"><StateDot state="ongoing" />{t('connecting')}</span>)}
            {promptBusy && (!hasDraft || waitingForSteer) ? <button type="button" className={inputLayout.primary + ' dchat-send'}
              title={t('stop.current')} aria-label={t('stop.current')}
              disabled={!ready || stopBlocked} onClick={() => perform('cancel')}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <rect x="3" y="3" width="10" height="10" rx="3" fill="currentColor" />
              </svg>
            </button> : <button type="submit" className={inputLayout.primary + ' dchat-send'} title={sendLabel} aria-label={sendLabel}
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
            </button>}
          </div>
        </div>
        </div>
      </form>
      })()}
      <div className={inputLayout.dock + ' dchat-session-footer'}>
        {!blank && readOnly && sessionConfigPicker}
        {(needsEngine || readOnly) && displayedAccount && <SessionAccount engine={currentEngine} account={displayedAccount}
          disabled={blank ? Boolean(pending) || busy : configDisabled || readOnly}
          change={id => blank ? selectDraftProfile(engine, id) : perform('account', { profileId: id })}
          manage={() => setAccountSettingsOpen(true)} t={t} />}
        <SessionStatus sessionId={id} engine={currentEngine ?? ''} profileId={session?.account?.id} engineCapabilities={currentCapabilities}
          engineReady={session?.engineReady === true}
          messages={session?.messages} model={model?.currentValue}
          modelName={configGroups(model).flatMap(group => group.choices).find(choice => choice.value === model?.currentValue)?.name} effort={effort?.currentValue} agentCount={session?.agents?.length}
          createdAt={session?.createdAt} updatedAt={session?.updatedAt} usage={activity.usage} metrics={session?.metrics} settings={performanceSettings} t={t} />
      </div>
      </div>
    </div>
    {side.dialog}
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
    {manualHandoffRequest && currentEngine && <ManualHandoffModal request={manualHandoffRequest} engines={engines} sourceConflict={nativeConflict}
      sourceEngine={currentEngine} sourceCwd={session?.cwd || cwd} workspaceSource={workspaceSource}
      openDirect={openDirect} openNative={openNative} onSent={() => navigation.refreshHistory?.()}
      close={() => setManualHandoffRequest(null)} t={t} />}
  </>
}
