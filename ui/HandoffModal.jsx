import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  Button, FishLogo, IconBranchOutlineRegular, IconCheckOutlineRegular,
  IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular,
  IconRightUpOutlineRegular, IconSparkleRegular, Menu, Modal, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  attachNativeHandoff, createHandoff, engineLabel, getHandoffContext, previewHandoff,
} from './chat-state.mjs'
import { EngineLogo } from './EngineHero.jsx'

const SUMMARIZE_PREF_KEY = 'dsh-direct-chat.handoff-summarize'
const contextCache = new Map()

const summarizePrefStore = (() => {
  let value = false
  try { value = localStorage.getItem(SUMMARIZE_PREF_KEY) === '1' } catch {}
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      const bool = Boolean(next)
      if (bool === value) return
      value = bool
      try { localStorage.setItem(SUMMARIZE_PREF_KEY, bool ? '1' : '0') } catch {}
      for (const listener of listeners) listener()
    },
  }
})()

export function cacheHandoffContext(handoffId, context) {
  if (handoffId && context) contextCache.set(handoffId, context)
}

export function useCachedHandoffContext(handoffId, initialContext) {
  const cached = initialContext || (handoffId ? contextCache.get(handoffId) : null) || null
  const [context, setContext] = useState(cached)
  const [loading, setLoading] = useState(!cached && Boolean(handoffId))

  useEffect(() => {
    if (initialContext) {
      if (handoffId) contextCache.set(handoffId, initialContext)
      setContext(initialContext)
      setLoading(false)
      return
    }
    if (!handoffId) {
      setContext(null)
      setLoading(false)
      return
    }
    const existing = contextCache.get(handoffId)
    if (existing) {
      setContext(existing)
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setLoading(true)
    getHandoffContext(handoffId, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) {
          contextCache.set(handoffId, data)
          setContext(data)
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [handoffId, initialContext])

  return { context, loading }
}

export function AgentAvatar({ engine, size = 14 }) {
  if (engine === 'native' || engine === null) {
    return <FishLogo size={size} />
  }
  return <EngineLogo engine={engine} size={size} />
}

export function agentDisplayName(engines, engine, t) {
  if (engine === 'native' || engine === null) return t('handoff.nativeAgent')
  return engineLabel(engines || [], engine)
}

function availableTargets(engines, currentEngine, t) {
  const installed = (engines || []).filter(item => item.status?.installed !== false)
  const list = [
    { id: 'native', label: t('handoff.nativeAgent'), icon: <FishLogo size={14} /> },
    ...installed.map(item => ({
      id: item.id,
      label: item.label || item.id,
      icon: <EngineLogo engine={item.id} size={14} />,
    })),
  ]
  return list.map(item => ({ ...item, current: item.id === currentEngine }))
}

/**
 * Shared 1-click handoff controller — executes handoff immediately without a blocking confirmation modal.
 * If summarization fails, surfaces a lightweight recovery dialog with 1-click fallback to direct handoff.
 */
export function createInstantHandoffController({
  navigation,
  history,
  statusStore,
  openDirect,
  openNative,
  openNativeBlank,
}) {
  let state = { busy: false, sourceKey: '', summarizing: false, error: null }
  const listeners = new Set()
  const emit = next => {
    state = next
    for (const listener of listeners) listener()
  }

  const run = async (payload, { forceDirect = false } = {}) => {
    if (state.busy) return false
    const summarize = !forceDirect && Boolean(payload.summarize)
    const sourceKey = `${payload.sourceEngine}:${payload.sourceSessionId}`
    emit({ busy: true, sourceKey, summarizing: summarize, error: null })
    try {
      const result = await createHandoff({
        sourceEngine: payload.sourceEngine,
        sourceSessionId: payload.sourceSessionId,
        targetEngine: payload.targetEngine,
        summarize,
      })
      if (payload.targetEngine === 'native') {
        navigation?.selectNative?.()
        if (result.handoffId) {
          await getHandoffContext(result.handoffId).then(ctx => cacheHandoffContext(result.handoffId, ctx)).catch(() => {})
        }
        if (result.seeded && result.targetSessionId) {
          await statusStore?.refreshNativeHandoffs?.()
          openNative?.(result.targetSessionId)
          emit({ busy: false, sourceKey: '', summarizing: false, error: null })
          return true
        }
        const targetCwd = result.cwd || payload.cwd
        const optimisticPending = {
          id: result.handoffId,
          source: result.source,
          mode: result.source?.mode,
          stats: result.stats,
          createdAt: Date.now(),
        }
        const nativeSessionId = await openNativeBlank?.(undefined, targetCwd, sessionId => {
          statusStore?.setNativePending?.(sessionId, optimisticPending)
        })
        if (!nativeSessionId) {
          throw new Error('Could not bind handoff to the new DSH session')
        }
        await attachNativeHandoff({ handoffId: result.handoffId, targetSessionId: nativeSessionId })
        await statusStore?.refreshNativeHandoffs?.()
        emit({ busy: false, sourceKey: '', summarizing: false, error: null })
        return true
      }
      if (result?.session?.id) {
        if (result.session.handoffContext && result.handoffId) {
          cacheHandoffContext(result.handoffId, result.session.handoffContext)
        }
        await history?.refresh?.().catch(() => {})
        openDirect?.(result.session.id)
        emit({ busy: false, sourceKey: '', summarizing: false, error: null })
        return true
      }
      throw new Error('Request failed')
    } catch (err) {
      emit({
        busy: false,
        sourceKey: '',
        summarizing: false,
        error: {
          message: err?.message || 'Request failed',
          summarizeFailed: summarize,
          payload,
        },
      })
      return false
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    run,
    clearError() {
      if (state.error) emit({ ...state, error: null })
    },
  }
}

/**
 * Compact composer toolbar Agent switcher — rendered right next to Model picker
 * in BOTH DirectChat composer and Native DSH (`conversation.input.right`).
 * Supports 1-click instant switching/handoff + optional in-menu summarize toggle.
 */
export function AgentSwitchControl({
  currentEngine,
  engines,
  hasMessages = false,
  disabled = false,
  switching = false,
  summarizing = false,
  onSelectTarget,
  t,
}) {
  const [open, setOpen] = useState(false)
  const summarize = useSyncExternalStore(summarizePrefStore.subscribe, summarizePrefStore.getSnapshot, summarizePrefStore.getSnapshot)
  const targets = useMemo(() => availableTargets(engines, currentEngine, t), [engines, currentEngine, t])
  const hasOther = targets.some(item => !item.current)
  if (!hasOther) return null

  const label = agentDisplayName(engines, currentEngine, t)
  const items = [
    ...targets.map(item => ({
      id: item.id,
      label: item.label,
      icon: item.icon,
      disabled: item.current,
    })),
    ...(hasMessages ? [
      { type: 'separator', id: '__handoff_sep' },
      {
        id: '__toggle_summarize',
        label: t('handoff.menuSummarize'),
        icon: summarize
          ? <IconCheckOutlineRegular size={14} className="dchat-handoff-check-on" />
          : <IconSparkleRegular size={14} />,
      },
    ] : []),
  ]

  const buttonText = switching
    ? (summarizing ? t('handoff.summarizing', { engine: label }) : t('handoff.switching'))
    : label

  return (
    <Menu
      open={open && !disabled && !switching}
      portal
      side="top"
      align="end"
      onClose={() => setOpen(false)}
      items={items}
      selectedId={currentEngine}
      onSelect={targetId => {
        if (targetId === '__toggle_summarize') {
          summarizePrefStore.set(!summarize)
          return
        }
        setOpen(false)
        if (!targetId || targetId === currentEngine) return
        onSelectTarget?.(targetId, { summarize: hasMessages && summarize })
      }}
      anchor={
        <Button
          size="sm"
          className="dchat-option-trigger dchat-agent-switch"
          title={t('handoff.switchAgent')}
          aria-label={`${t('handoff.switchAgent')}: ${label}`}
          aria-expanded={open}
          disabled={disabled || switching}
          onClick={() => setOpen(value => !value)}
        >
          <span className="dchat-agent-switch-icon" aria-hidden="true">
            {switching ? <StateDot state="ongoing" /> : <AgentAvatar engine={currentEngine} size={14} />}
          </span>
          <span className="dchat-agent-switch-label">{buttonText}</span>
          {!switching && <IconChevronDownOutlineRegular size={12} />}
        </Button>
      }
    />
  )
}

/**
 * Reusable read-only inherited conversation turns + optional summary card.
 */
function HandoffTurnList({ context, engines, defaultRecent = 2, defaultExpanded = false, t }) {
  const [expanded, setExpanded] = useState(defaultExpanded)
  const turns = Array.isArray(context?.turns) ? context.turns : []
  const hiddenCount = !expanded && defaultRecent > 0 && turns.length > defaultRecent
    ? turns.length - defaultRecent
    : 0
  const visibleTurns = hiddenCount > 0 ? turns.slice(turns.length - defaultRecent) : turns
  const sourceName = agentDisplayName(engines, context?.source?.engine, t)

  return (
    <div className="dchat-handoff-turns">
      {context?.summary && (
        <div className="dchat-handoff-summary-card">
          <div className="dchat-handoff-summary-head">
            <IconSparkleRegular size={13} />
            <span>{t('handoff.summaryHeading')}</span>
            {context.summaryModel && <span className="dchat-handoff-chip">{context.summaryModel}</span>}
          </div>
          <div className="dchat-handoff-summary-text">{context.summary}</div>
        </div>
      )}

      {context?.omittedTurns > 0 && (
        <div className="dchat-handoff-omitted">
          {t('handoff.omittedNotice', { count: context.omittedTurns })}
        </div>
      )}

      {turns.length > defaultRecent && defaultRecent > 0 && (
        <button
          type="button"
          className="dchat-handoff-expand-btn"
          onClick={() => setExpanded(value => !value)}
        >
          <IconChevronRightOutlineRegular
            size={12}
            className="dchat-handoff-preview-chevron"
            data-open={expanded || undefined}
          />
          <span>
            {expanded
              ? t('handoff.collapseEarlier')
              : t('handoff.showEarlier', { count: hiddenCount })}
          </span>
        </button>
      )}

      {visibleTurns.map((turn, idx) => (
        <div key={turn.index ?? idx} className="dchat-handoff-turn">
          {turn.user && (
            <div className="dchat-handoff-bubble" data-role="user">
              <div className="dchat-handoff-bubble-role">{t('you')}</div>
              {turn.user.text && <div className="dchat-handoff-bubble-text">{turn.user.text}</div>}
              {turn.user.attachments?.length > 0 && (
                <div className="dchat-handoff-actions-list">
                  {turn.user.attachments.map((name, i) => (
                    <span key={i} className="dchat-handoff-chip">{name}</span>
                  ))}
                </div>
              )}
            </div>
          )}
          {turn.assistant && (
            <div className="dchat-handoff-bubble" data-role="assistant">
              <div className="dchat-handoff-bubble-role">
                <AgentAvatar engine={context?.source?.engine} size={12} />
                <span>{sourceName}</span>
              </div>
              {turn.assistant.actions?.length > 0 && (
                <div className="dchat-handoff-actions-list">
                  {turn.assistant.actions.map((action, i) => (
                    <span key={i} className="dchat-handoff-chip" data-failed={action.failed || undefined}>
                      {action.label}
                    </span>
                  ))}
                </div>
              )}
              {turn.assistant.text && <div className="dchat-handoff-bubble-text">{turn.assistant.text}</div>}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

/**
 * In-page modal showing formatted inherited conversation turns + raw payload toggle + jump to original.
 */
export function HandoffContextModal({
  open,
  handoffId,
  initialContext,
  fallbackPrompt,
  handoffFrom,
  engines,
  openDirect,
  openNative,
  onClose,
  t,
}) {
  const { context, loading } = useCachedHandoffContext(open ? handoffId : null, initialContext)
  const [tab, setTab] = useState('formatted')

  useEffect(() => {
    if (open) setTab('formatted')
  }, [open, handoffId])

  if (!open) return null

  const source = context?.source || handoffFrom
  const sourceName = agentDisplayName(engines, source?.engine, t)
  const rawPrompt = context?.prompt || fallbackPrompt || ''
  const hasFormatted = Boolean(context && ((context.turns?.length ?? 0) > 0 || context.summary))

  const jumpToOriginal = () => {
    if (!source?.sessionId) return
    onClose?.()
    if (source.engine === 'native') openNative?.(source.sessionId)
    else openDirect?.(source.sessionId)
  }

  return (
    <Modal
      open
      title={t('handoff.historyTitle', { engine: sourceName })}
      closeLabel={t('close')}
      className="dchat-handoff-preview-modal"
      onClose={onClose}
      footer={
        <>
          {source?.sessionId && (
            <Button variant="outline" onClick={jumpToOriginal}>
              <span>{t('handoff.openOriginal')}</span>
              <IconRightUpOutlineRegular size={13} />
            </Button>
          )}
          <Button variant="primary" onClick={onClose}>
            {t('close')}
          </Button>
        </>
      }
    >
      <div className="dchat-handoff-context-modal">
        <div className="dchat-handoff-context-bar">
          <div className="dchat-handoff-context-meta">
            <span className="dchat-handoff-endpoint">
              <AgentAvatar engine={source?.engine} size={14} />
              <span>{source?.title || sourceName}</span>
            </span>
            {context?.workspace?.isGit && (
              <span className="dchat-handoff-chip">
                <IconBranchOutlineRegular size={11} />
                {context.workspace.branch || 'HEAD'}
              </span>
            )}
            {context?.totalTurns > 0 && (
              <span className="dchat-handoff-chip">
                {t('handoff.statsTurns', { count: context.totalTurns })}
              </span>
            )}
          </div>
          {hasFormatted && rawPrompt && (
            <div className="dchat-handoff-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'formatted'}
                className="dchat-handoff-tab"
                data-active={tab === 'formatted' || undefined}
                onClick={() => setTab('formatted')}
              >
                {t('handoff.viewFormatted')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'raw'}
                className="dchat-handoff-tab"
                data-active={tab === 'raw' || undefined}
                onClick={() => setTab('raw')}
              >
                {t('handoff.viewRaw')}
              </button>
            </div>
          )}
        </div>

        {loading && (
          <div className="dchat-handoff-loading" role="status">
            <StateDot state="ongoing" />
            <span>{t('handoff.contextLoading')}</span>
          </div>
        )}

        {!loading && tab === 'formatted' && hasFormatted && (
          <div className="dchat-handoff-context-scroll">
            <HandoffTurnList
              context={context}
              engines={engines}
              defaultRecent={0}
              defaultExpanded
              t={t}
            />
          </div>
        )}

        {!loading && (tab === 'raw' || !hasFormatted) && rawPrompt && (
          <pre className="dchat-handoff-preview-code">{rawPrompt}</pre>
        )}
      </div>
    </Modal>
  )
}

/**
 * Unified top-of-transcript inherited history section rendered identically in BOTH:
 * - DirectChat (above `session.messages`)
 * - Native DSH (in `conversation.input.dock` before Turn 1 AND as `conversation.chat.node`
 *   key `'direct-chat-handoff'` at the top of the native chat stream after Turn 1!)
 */
export function HandoffHistorySection({
  handoffId,
  handoffContext,
  handoffFrom,
  pendingPrompt,
  pending = false,
  nativePending = false,
  onClearPending,
  targetEngine,
  engines,
  openDirect,
  openNative,
  compact = false,
  t,
}) {
  const resolvedId = handoffId || handoffContext?.id || handoffFrom?.id
  const { context, loading } = useCachedHandoffContext(resolvedId, handoffContext)
  const [modalOpen, setModalOpen] = useState(false)
  const [clearing, setClearing] = useState(false)

  const source = context?.source || handoffFrom
  if (!source && !context) return null

  const sourceName = agentDisplayName(engines, source?.engine, t)
  const targetName = agentDisplayName(engines, targetEngine, t)
  const modeKey = `handoff.mode.${context?.mode || handoffFrom?.mode || 'full'}`
  const rawPrompt = context?.prompt || pendingPrompt

  const jumpToOriginal = () => {
    if (!source?.sessionId) return
    if (source.engine === 'native') openNative?.(source.sessionId)
    else openDirect?.(source.sessionId)
  }

  const handleClear = async () => {
    if (clearing || !onClearPending) return
    setClearing(true)
    try { await onClearPending() } finally { setClearing(false) }
  }

  return (
    <section
      className="dchat-handoff-history"
      data-compact={compact || undefined}
      data-native-pending={nativePending || undefined}
      aria-label={t('handoff.historyTitle', { engine: sourceName })}
    >
      <div className="dchat-handoff-history-head">
        <div className="dchat-handoff-history-title">
          <AgentAvatar engine={source?.engine} size={14} />
          <span>{t('handoff.historyTitle', { engine: sourceName })}</span>
          {source?.title && <span className="dchat-handoff-history-name">· {source.title}</span>}
          <span className="dchat-handoff-chip">{t(modeKey)}</span>
          {pending && (
            <span className="dchat-handoff-chip" data-pending="true">
              {t('handoff.pendingTag')}
            </span>
          )}
        </div>
        <div className="dchat-handoff-history-actions">
          {(rawPrompt || resolvedId) && (
            <button type="button" className="dchat-handoff-inline-btn" onClick={() => setModalOpen(true)}>
              {t('handoff.viewRaw')}
            </button>
          )}
          {source?.sessionId && (
            <button
              type="button"
              className="dchat-handoff-inline-btn"
              title={t('handoff.originJump', { engine: sourceName, title: source.title || sourceName })}
              onClick={jumpToOriginal}
            >
              <span>{t('handoff.openOriginal')}</span>
              <IconRightUpOutlineRegular size={11} />
            </button>
          )}
          {pending && onClearPending && (
            <button
              type="button"
              className="dchat-handoff-inline-btn"
              data-danger="true"
              disabled={clearing}
              title={t('handoff.remove')}
              onClick={() => void handleClear()}
            >
              <IconCloseOutlineRegular size={12} />
              <span>{t('handoff.cancelPending')}</span>
            </button>
          )}
        </div>
      </div>

      {loading && !context && (
        <div className="dchat-handoff-loading" role="status">
          <StateDot state="ongoing" />
          <span>{t('handoff.contextLoading')}</span>
        </div>
      )}

      {context && (
        <HandoffTurnList
          context={context}
          engines={engines}
          defaultRecent={2}
          defaultExpanded={false}
          t={t}
        />
      )}

      <div className="dchat-handoff-divider" role="separator">
        <span className="dchat-handoff-divider-pill">
          <AgentAvatar engine={targetEngine} size={12} />
          <span>{t('handoff.divider', { engine: targetName })}</span>
        </span>
      </div>

      <HandoffContextModal
        open={modalOpen}
        handoffId={resolvedId}
        initialContext={context}
        fallbackPrompt={rawPrompt}
        handoffFrom={source}
        engines={engines}
        openDirect={openDirect}
        openNative={openNative}
        onClose={() => setModalOpen(false)}
        t={t}
      />
    </section>
  )
}

/**
 * Compact read-only provenance badge for the top header (`交接自 XXX`).
 * Clicking opens the formatted in-page conversation viewer (with a button to jump back to original).
 */
export function HandoffOriginBadge({ handoffFrom, handoffContext, engines, openDirect, openNative, t }) {
  const [open, setOpen] = useState(false)
  if (!handoffFrom?.engine || !handoffFrom?.sessionId) return null
  const name = agentDisplayName(engines, handoffFrom.engine, t)
  return (
    <>
      <button
        type="button"
        className="dchat-handoff-origin"
        title={t('handoff.originView', { engine: name, title: handoffFrom.title || name })}
        onClick={() => setOpen(true)}
      >
        <AgentAvatar engine={handoffFrom.engine} size={12} />
        <span>{t('handoff.originBadge', { engine: name })}</span>
      </button>
      <HandoffContextModal
        open={open}
        handoffId={handoffFrom.id}
        initialContext={handoffContext}
        handoffFrom={handoffFrom}
        engines={engines}
        openDirect={openDirect}
        openNative={openNative}
        onClose={() => setOpen(false)}
        t={t}
      />
    </>
  )
}

/**
 * Overlay host for:
 * 1. Sidebar-triggered HandoffModal (when user hasn't picked a target agent yet)
 * 2. Lightweight error / fallback recovery modal if 1-click instant handoff fails
 */
export function HandoffModalHost({
  handoffRequest,
  instantHandoff,
  engineSource,
  navigation,
  history,
  statusStore,
  openDirect,
  openNative,
  openNativeBlank,
  t,
}) {
  const request = useSyncExternalStore(handoffRequest.subscribe, handoffRequest.getSnapshot, handoffRequest.getSnapshot)
  const instantState = useSyncExternalStore(
    instantHandoff.subscribe, instantHandoff.getSnapshot, instantHandoff.getSnapshot,
  )
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)

  return (
    <>
      {request && (
        <HandoffModalInner
          key={`${request.sourceEngine}:${request.sourceSessionId}:${request.targetEngine || ''}`}
          request={request}
          engines={engines}
          navigation={navigation}
          history={history}
          statusStore={statusStore}
          openDirect={openDirect}
          openNative={openNative}
          openNativeBlank={openNativeBlank}
          close={() => handoffRequest.set(null)}
          t={t}
        />
      )}
      {instantState.error && (
        <Modal
          open
          title={t('handoff.instantFailedTitle')}
          closeLabel={t('close')}
          className="dchat-handoff-modal"
          onClose={() => instantHandoff.clearError()}
          footer={
            <>
              <Button variant="outline" onClick={() => instantHandoff.clearError()}>
                {t('close')}
              </Button>
              {instantState.error.summarizeFailed && (
                <Button
                  variant="primary"
                  disabled={instantState.busy}
                  onClick={() => {
                    const payload = instantState.error.payload
                    instantHandoff.clearError()
                    void instantHandoff.run(payload, { forceDirect: true })
                  }}
                >
                  {t('handoff.fallbackDirect')}
                </Button>
              )}
            </>
          }
        >
          <p className="dchat-handoff-error" role="alert">{instantState.error.message}</p>
        </Modal>
      )}
    </>
  )
}

function HandoffModalInner({
  request,
  engines,
  navigation,
  history,
  statusStore,
  openDirect,
  openNative,
  openNativeBlank,
  close,
  t,
}) {
  const candidates = useMemo(
    () => availableTargets(engines, request.sourceEngine, t).filter(item => !item.current),
    [engines, request.sourceEngine, t],
  )
  const [targetEngine, setTargetEngine] = useState(
    () => (request.targetEngine && candidates.some(c => c.id === request.targetEngine))
      ? request.targetEngine
      : (candidates[0]?.id ?? ''),
  )
  const [preview, setPreview] = useState(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [showPreviewText, setShowPreviewText] = useState(false)
  const [summarize, setSummarize] = useState(() => summarizePrefStore.getSnapshot())
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [summaryFailed, setSummaryFailed] = useState(false)
  const abortRef = useRef(null)

  const initialTargetRef = useRef(targetEngine)
  useEffect(() => {
    const initialTarget = initialTargetRef.current
    if (!initialTarget) return
    const controller = new AbortController()
    setLoadingPreview(true)
    setPreviewError('')
    previewHandoff({
      sourceEngine: request.sourceEngine,
      sourceSessionId: request.sourceSessionId,
      targetEngine: initialTarget,
    }, controller.signal)
      .then(data => {
        if (!controller.signal.aborted) setPreview(data)
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setPreview(null)
          setPreviewError(error?.message || t('request.failed'))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingPreview(false)
      })
    return () => controller.abort()
  }, [request.sourceEngine, request.sourceSessionId])

  useEffect(() => () => { abortRef.current?.abort() }, [])

  const sourceName = agentDisplayName(engines, request.sourceEngine, t)
  const targetName = agentDisplayName(engines, targetEngine, t)
  const canSummarize = preview ? Boolean(preview.canSummarize) : true

  const submit = async (forceDirect = false) => {
    if (!targetEngine || submitting) return
    const useSummary = !forceDirect && summarize && canSummarize
    const controller = new AbortController()
    abortRef.current = controller
    setSubmitting(true)
    setSubmitError('')
    setSummaryFailed(false)
    try {
      const result = await createHandoff({
        sourceEngine: request.sourceEngine,
        sourceSessionId: request.sourceSessionId,
        targetEngine,
        summarize: useSummary,
      }, controller.signal)

      if (targetEngine === 'native') {
        navigation?.selectNative?.()
        if (result.handoffId) {
          await getHandoffContext(result.handoffId).then(ctx => cacheHandoffContext(result.handoffId, ctx)).catch(() => {})
        }
        if (result.seeded && result.targetSessionId) {
          await statusStore?.refreshNativeHandoffs?.()
          openNative?.(result.targetSessionId)
          close()
          return
        }
        const targetCwd = result.cwd || preview?.source?.cwd || request.cwd
        const optimisticPending = {
          id: result.handoffId,
          source: result.source,
          mode: result.source?.mode,
          stats: result.stats,
          createdAt: Date.now(),
        }
        const nativeSessionId = await openNativeBlank?.(undefined, targetCwd, sessionId => {
          statusStore?.setNativePending?.(sessionId, optimisticPending)
        })
        if (!nativeSessionId) {
          throw new Error(t('handoff.attachFailed'))
        }
        await attachNativeHandoff({ handoffId: result.handoffId, targetSessionId: nativeSessionId })
        await statusStore?.refreshNativeHandoffs?.()
        close()
        return
      }

      if (result?.session?.id) {
        if (result.session.handoffContext && result.handoffId) {
          cacheHandoffContext(result.handoffId, result.session.handoffContext)
        }
        await history?.refresh?.().catch(() => {})
        openDirect?.(result.session.id)
        close()
        return
      }
      throw new Error(t('request.failed'))
    } catch (error) {
      if (controller.signal.aborted) return
      setSubmitError(error?.message || t('request.failed'))
      if (useSummary) setSummaryFailed(true)
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      setSubmitting(false)
    }
  }

  const handleClose = () => {
    abortRef.current?.abort()
    close()
  }

  return (
    <Modal
      open
      title={t('handoff.modalTitle')}
      description={t('handoff.modalDescription')}
      closeLabel={t('close')}
      className="dchat-handoff-modal"
      onClose={handleClose}
      footer={
        <>
          <Button variant="outline" onClick={handleClose}>
            {t('cancel')}
          </Button>
          {summaryFailed && (
            <Button
              variant="outline"
              disabled={submitting}
              onClick={() => void submit(true)}
            >
              {t('handoff.fallbackDirect')}
            </Button>
          )}
          <Button
            variant="primary"
            disabled={!targetEngine || submitting || loadingPreview || Boolean(previewError)}
            onClick={() => void submit(false)}
          >
            {submitting
              ? (summarize && canSummarize
                  ? t('handoff.summarizing', { engine: sourceName })
                  : t('handoff.creating'))
              : t('handoff.confirm')}
          </Button>
        </>
      }
    >
      <div className="dchat-handoff-body">
        <div className="dchat-handoff-route">
          <span className="dchat-handoff-endpoint">
            <AgentAvatar engine={request.sourceEngine} size={15} />
            <span>{sourceName}</span>
          </span>
          <IconChevronRightOutlineRegular size={14} className="dchat-handoff-arrow" />
          <span className="dchat-handoff-endpoint" data-target="true">
            {targetEngine && <AgentAvatar engine={targetEngine} size={15} />}
            <span>{targetName}</span>
          </span>
        </div>

        {candidates.length === 0 ? (
          <p className="dchat-handoff-error" role="alert">{t('handoff.noTarget')}</p>
        ) : (
          <div className="dchat-handoff-targets" role="radiogroup" aria-label={t('handoff.targetLabel')}>
            {candidates.map(item => (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={targetEngine === item.id}
                className="dchat-handoff-target-pill"
                data-selected={targetEngine === item.id || undefined}
                disabled={submitting}
                onClick={() => {
                  setTargetEngine(item.id)
                  setSubmitError('')
                  setSummaryFailed(false)
                }}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        )}

        <div className="dchat-handoff-source-meta">
          <div className="dchat-handoff-source-title" title={preview?.source?.title || request.sourceTitle}>
            {preview?.source?.title || request.sourceTitle || sourceName}
          </div>
          {(preview?.source?.cwd || request.cwd) && (
            <div className="dchat-handoff-source-cwd" title={preview?.source?.cwd || request.cwd}>
              {preview?.source?.cwd || request.cwd}
            </div>
          )}
        </div>

        {loadingPreview && !preview && (
          <div className="dchat-handoff-loading" role="status">
            <StateDot state="ongoing" />
            <span>{t('handoff.loading')}</span>
          </div>
        )}

        {previewError && (
          <p className="dchat-handoff-error" role="alert">{previewError}</p>
        )}

        {preview && (
          <>
            <div className="dchat-handoff-stats">
              <span className="dchat-handoff-chip">
                {t(`handoff.mode.${summarize && canSummarize ? 'summary' : preview.mode}`)}
              </span>
              <span className="dchat-handoff-chip">
                {t('handoff.statsTurns', { count: preview.stats.turnCount })}
              </span>
              <span className="dchat-handoff-chip">
                {t('handoff.statsTokens', { tokens: preview.stats.estimatedTokens.toLocaleString() })}
              </span>
              {preview.workspace?.isGit && (
                <span className="dchat-handoff-chip">
                  <IconBranchOutlineRegular size={12} />
                  {preview.workspace.dirtyCount > 0
                    ? t('handoff.statsGitDirty', { branch: preview.workspace.branch || 'HEAD', count: preview.workspace.dirtyCount })
                    : t('handoff.statsGitClean', { branch: preview.workspace.branch || 'HEAD' })}
                </span>
              )}
            </div>

            <label className="dchat-handoff-toggle" data-disabled={!canSummarize || submitting || undefined}>
              <input
                type="checkbox"
                checked={canSummarize && summarize}
                disabled={!canSummarize || submitting}
                onChange={event => {
                  setSummarize(event.target.checked)
                  summarizePrefStore.set(event.target.checked)
                  setSubmitError('')
                  setSummaryFailed(false)
                }}
              />
              <span className="dchat-handoff-toggle-copy">
                <span className="dchat-handoff-toggle-title">
                  <IconSparkleRegular size={13} />
                  {t('handoff.summarizeLabel', { engine: sourceName })}
                </span>
                <span className="dchat-handoff-toggle-hint">
                  {canSummarize ? t('handoff.summarizeHint') : t('handoff.summarizeUnavailable')}
                </span>
              </span>
            </label>

            <div className="dchat-handoff-preview-section">
              <button
                type="button"
                className="dchat-handoff-preview-toggle"
                aria-expanded={showPreviewText}
                onClick={() => setShowPreviewText(v => !v)}
              >
                <IconChevronRightOutlineRegular
                  size={13}
                  className="dchat-handoff-preview-chevron"
                  data-open={showPreviewText || undefined}
                />
                <span>{t('handoff.previewToggle')}</span>
              </button>
              {showPreviewText && (
                <pre className="dchat-handoff-preview-code">{preview.previewPrompt}</pre>
              )}
            </div>
          </>
        )}

        {submitError && (
          <p className="dchat-handoff-error" role="alert">{submitError}</p>
        )}
      </div>
    </Modal>
  )
}
