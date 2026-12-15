import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef } from 'react'
import { Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, Menu, Modal, SegmentedControl, StateDot, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import { accountChoiceLabel, draftSessionConfig, engineLabel, type CatalogEngine } from './engine-catalog.mts'
import { EngineLogo } from './EngineHero.tsx'
import { listSessions } from './chat-api.mts'
import { ManualTargetPicker, type ManualWorkspaceSource } from './ManualTargetPicker.tsx'
import {
  ManualHandoffActionButton, ManualHandoffSourceBadge, type ManualHandoffSource, type ManualHandoffTranslate,
} from './ManualHandoffMessageControls.tsx'
import type { NativeMessageHandoffRequest } from './native-message-handoff.ts'
import {
  draftManualMessage, loadManualHandoffOptions, manualHandoffOptionsRequest, manualHandoffOverrides, manualHandoffPayload,
  manualHandoffSourceForMessage, manualHandoffTargets, manualMessageIssue, manualMessageText,
  retainManualTargetId, sendManualHandoff,
} from './manual-handoff.mts'

type DirectSource = { sourceSessionId: string; messageIndex: number; role: 'user' | 'assistant'; text: string }
type HandoffRequest =
  | (DirectSource & { requestId: string; turnText?: string; nativeMessage?: never })
  | (NativeMessageHandoffRequest & { messageIndex?: never; turnText?: never })
type ModalProps = {
  request: HandoffRequest
  engines: readonly CatalogEngine[]
  sourceEngine: string
  sourceCwd: string
  workspaceSource: ManualWorkspaceSource
  openDirect: (id: string) => void
  openNative?: (id: string) => void
  onSent?: (response: unknown) => void
  close: () => void
  sourceConflict?: boolean
  t: ManualHandoffTranslate
}
type Controls = Awaited<ReturnType<typeof loadManualHandoffOptions>>
type OptionField = keyof Controls
type OptionControl = NonNullable<Controls[OptionField]>
type OptionSnapshot = { controls: Controls }
type OptionLoad = { key: string; error?: string }
type Selection = NonNullable<Parameters<typeof manualHandoffOverrides>[1]>
const modes = ['existing', 'new'] as const

function useCompactModal() {
  const [compact, setCompact] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 739px)').matches
      : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(max-width: 739px)')
    const sync = () => setCompact(media.matches)
    sync()
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])
  return compact
}

function requestError(error: unknown, t: ManualHandoffTranslate) {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message
    ? error.message : t('request.failed')
}

function LabeledSelect({ label, className, children, ...props }: ComponentPropsWithoutRef<'select'> & { label: string }) {
  const id = useId()
  return <label className={className ? `dchat-manual-field ${className}` : 'dchat-manual-field'}>
    <span className="dchat-manual-field-label" id={id}>{label}</span>
    <span className="dchat-select-wrap">
      <select aria-labelledby={id} {...props}>{children}</select>
      <IconChevronDownOutlineRegular size={12} className="dchat-select-chevron" aria-hidden="true" />
    </span>
  </label>
}

function NativeOptionMenu({ label, option, value, open, disabled, loading, failed, toggle, close, retry, onChange, t }: {
  label: string; option: OptionControl | undefined; value: string; open: boolean; disabled: boolean
  loading: boolean; failed: boolean; toggle: () => void; close: () => void; retry: () => void
  onChange: (value: string) => void; t: ManualHandoffTranslate
}) {
  const id = useId()
  const groups = option?.groups ?? []
  const choices = groups.flatMap(group => group.choices)
  const current = choices.find(choice => choice.value === option?.currentValue)?.name || option?.currentValue
  const defaultLabel = current ? t('manualHandoff.nativeDefaultValue', { value: String(current) }) : t('manualHandoff.nativeDefault')
  const display = choices.find(choice => choice.value === value)?.name ?? defaultLabel
  const items: MenuEntry[] = loading ? [{ type: 'label', id: 'loading', text: t('manualHandoff.optionsLoading') }]
    : failed ? [{ id: 'retry', label: t('manualHandoff.optionsRetry') }]
    : [{ id: 'default', label: defaultLabel }, ...groups.flatMap<MenuEntry>(({ name, choices }, index) => [
      ...(name ? [{ type: 'label', id: `group:${index}`, text: name } as const] : []),
      ...choices.map(choice => ({ id: `choice:${choice.value}`, label: choice.name })),
    ])]
  return <div className="dchat-manual-options-field">
    <span id={id}>{label}</span>
    <Menu open={open} portal dense autoFocus minWidthFromAnchor
      items={items} selectedId={value ? `choice:${value}` : 'default'} onClose={close}
      onSelect={id => {
        if (id === 'retry') retry()
        else { close(); onChange(id === 'default' ? '' : id.slice('choice:'.length)) }
      }}
      anchor={<button type="button" className="dchat-manual-options-trigger" aria-labelledby={id} title={display}
        aria-haspopup="menu" aria-expanded={open} aria-busy={loading || undefined} disabled={disabled} onClick={toggle}>
        <span>{display}</span><IconChevronDownOutlineRegular size={12} />
      </button>} />
  </div>
}

export function ManualHandoffAction({
  message,
  messageIndex,
  sourceSessionId,
  blockedReason,
  open,
  t,
}: {
  message: { role: string; text?: string } | undefined
  messageIndex: number
  sourceSessionId: string
  blockedReason?: string
  open: (source: DirectSource) => void
  t: ManualHandoffTranslate
}) {
  const role = message?.role
  if (role !== 'user' && role !== 'assistant') return null
  const text = manualMessageText({ role, text: message?.text })
  if (!text) return null
  return <ManualHandoffActionButton label={t('manualHandoff.action')} blockedReason={blockedReason}
    onClick={() => open({ sourceSessionId, messageIndex, role, text })} />
}

export function ManualHandoffMessageMeta({ marker, entries, t }: {
  marker?: unknown
  entries?: Parameters<typeof manualHandoffSourceForMessage<ManualHandoffSource>>[1]
  t: ManualHandoffTranslate
}) {
  return <ManualHandoffSourceBadge source={manualHandoffSourceForMessage(marker, entries)} t={t} />
}

function useTargetDirectory(sourceKey: string, engines: ModalProps['engines'], t: ManualHandoffTranslate) {
  const [rows, setRows] = useState<Awaited<ReturnType<typeof listSessions>> | null>(null)
  const [loadError, setLoadError] = useState('')
  const [selectedTargetId, setSelectedTargetId] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    setLoadError('')
    setRows(null)
    listSessions(controller.signal, sourceKey).then(list => {
      if (controller.signal.aborted) return
      setRows(list)
      setSelectedTargetId(current => retainManualTargetId(list, sourceKey, current))
    }, (error: unknown) => {
      if (!controller.signal.aborted) {
        setRows([])
        setLoadError(requestError(error, t))
      }
    })
    return () => controller.abort()
  }, [sourceKey, t])
  const targets = useMemo(() => manualHandoffTargets(rows, sourceKey), [sourceKey, rows])
  const targetEngines = useMemo(() => [...engines, { id: 'native', label: t('engine.native') }], [engines, t])
  const status = rows === null ? <div className="dchat-handoff-loading" role="status">
    <StateDot state="ongoing" /><span>{t('manualHandoff.loading')}</span>
  </div> : loadError ? <p className="dchat-handoff-error" role="alert">{loadError}</p> : null
  return { rows, status, targets, targetEngines, selectedTargetId, setSelectedTargetId }
}

export function ManualHandoffModal({ request, engines, sourceEngine, sourceCwd, workspaceSource, openDirect, openNative, onSent, close, sourceConflict, t }: ModalProps) {
  const compact = useCompactModal()
  const [mobileStep, setMobileStep] = useState<'target' | 'content'>('target')
  const [mode, setMode] = useState<typeof modes[number]>('existing')
  const [scope, setScope] = useState('final')
  const [custom, setCustom] = useState(request.text)
  const [instructions, setInstructions] = useState('')
  const [generated, setGenerated] = useState<{instructions:string; text:string} | null>(null)
  const [drafting, setDrafting] = useState(false)
  const [draftError, setDraftError] = useState('')
  const draftRequest = useRef<AbortController | null>(null)
  const turnText = !request.nativeMessage && request.turnText !== request.text ? request.turnText : undefined
  const preview = generated?.instructions === instructions ? generated.text : undefined
  const needsDraft = scope === 'agent' && preview === undefined
  const composedText = scope === 'custom' ? custom : scope === 'agent' ? preview : undefined
  const sourceText = turnText && scope === 'turn' ? turnText : request.text
  const sendText = composedText ?? sourceText
  const issue = manualMessageIssue({role:request.role, text:sendText})
  const sourceKey = request.nativeMessage ? `native:${request.sourceSessionId}` : request.sourceSessionId
  const {rows, status, targets, targetEngines, selectedTargetId, setSelectedTargetId} = useTargetDirectory(sourceKey, engines, t)
  const [newCwd, setNewCwd] = useState(sourceCwd)
  const [engineId, setEngineId] = useState(sourceEngine)
  const [profileId, setProfileId] = useState('')
  const [configId, setConfigId] = useState('default')
  const [optionLoad, setOptionLoad] = useState<OptionLoad | null>(null)
  const [optionCache, setOptionCache] = useState<ReadonlyMap<string, OptionSnapshot>>(() => new Map())
  const [optionField, setOptionField] = useState<OptionField | null>(null)
  const [selection, setSelection] = useState<Selection | null>(null)
  const optionRequest = useRef<AbortController | null>(null)
  const { items: workspaces } = useSyncExternalStore(workspaceSource.subscribe, workspaceSource.getSnapshot)
  const [busy, setBusy] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [result, setResult] = useState<unknown>(null)
  const running = useRef(false)
  const mounted = useRef(true)
  const modeId = useId()
  const previewId = useId()

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; draftRequest.current?.abort() }
  }, [])

  const generate = async () => {
    if (draftRequest.current || result) return
    const controller = new AbortController()
    draftRequest.current = controller
    setDrafting(true)
    setDraftError('')
    setSubmitError('')
    try {
      const text = await draftManualMessage(request, instructions, controller.signal)
      if (controller.signal.aborted || !mounted.current) return
      setGenerated({instructions, text})
      return text
    } catch (error) {
      if (!controller.signal.aborted) setDraftError(error && typeof error === 'object' && 'status' in error && error.status === 409
        ? t('manualHandoff.draftUnavailable') : t('manualHandoff.draftFailed'))
    } finally {
      if (mounted.current && draftRequest.current === controller) {
        draftRequest.current = null
        setDrafting(false)
      }
    }
  }

  const available = engines.filter(item => item.id !== 'native' && item.status?.installed !== false)
  const engine = available.find(item => item.id === engineId) ?? available[0]
  const profiles = engine?.profiles?.filter(item => !item.disabled) ?? []
  const profile = profiles.find(item => item.id === (profileId || engine?.defaultProfileId || 'default')) ?? profiles[0]
  const config = draftSessionConfig(engine, profile?.id, configId)
  const paths = [...new Set([sourceCwd, ...workspaces.map(w => w.path), ...(rows ?? []).map(row => row.cwd)].filter(Boolean))]
  const newTarget = engine && newCwd && !config.blocked && (profile || !engine.profiles)
    ? { engine: engine.id, cwd: newCwd, newSession: { ...(profile && {profileId:profile.id}), configId } } : undefined
  const optionPayload = newTarget && manualHandoffOptionsRequest(request.requestId, newTarget)
  const optionKey = optionPayload ? JSON.stringify(optionPayload) : null
  const currentLoad = optionLoad?.key === optionKey ? optionLoad : null
  const snapshot = (optionKey === null ? undefined : optionCache.get(optionKey)) ?? null
  const overrides = manualHandoffOverrides(snapshot, selection)
  const optionsStale = overrides === undefined
  const loadingOptions = currentLoad !== null && currentLoad.error === undefined
  const target = mode === 'new'
    ? newTarget && !optionsStale && !loadingOptions
      ? { ...newTarget, newSession: { ...newTarget.newSession, ...overrides } } : undefined
    : targets.find(row => row.id === selectedTargetId)

  useLayoutEffect(() => {
    setOptionLoad(null)
    setOptionField(null)
    return () => {
      optionRequest.current?.abort()
      optionRequest.current = null
    }
  }, [mode, optionKey])

  useLayoutEffect(() => {
    // Cached choices can be reused, but an explicit override needs reconfirming after a target change.
    setSelection(current => current?.snapshot ? { ...current, snapshot: null } : current)
  }, [optionKey])

  const loadOptions = async () => {
    if (!optionPayload || optionKey === null || snapshot || optionRequest.current || running.current) return
    const controller = new AbortController()
    optionRequest.current = controller
    setSubmitError('')
    setOptionLoad({ key: optionKey })
    try {
      const controls = await loadManualHandoffOptions(optionPayload, controller.signal)
      if (!controller.signal.aborted) {
        setOptionCache(current => new Map(current).set(optionKey, { controls }))
        setOptionLoad(null)
      }
    } catch (error) {
      if (!controller.signal.aborted) setOptionLoad({ key: optionKey, error: requestError(error, t) })
    } finally {
      if (optionRequest.current === controller) optionRequest.current = null
    }
  }

  const invalidateOptions = () => {
    if (optionKey === null) return
    setOptionCache(current => {
      if (!current.has(optionKey)) return current
      const next = new Map(current)
      next.delete(optionKey)
      return next
    })
  }

  const selectOption = (field: OptionField, value: string) => {
    const next = { ...(optionsStale ? null : selection), snapshot, [field]: value }
    setSelection(next.model || next.permission ? next : null)
    setSubmitError('')
  }

  const submit = async () => {
    if (running.current || draftRequest.current || issue || optionRequest.current || !target || result) return
    running.current = true
    setBusy(true)
    setSubmitError('')
    try {
      let outgoing = composedText
      if (needsDraft) {
        outgoing = await generate()
        if (!mounted.current || outgoing === undefined || manualMessageIssue({role:request.role, text:outgoing})) return
      }
      const response = await sendManualHandoff(manualHandoffPayload({
        sourceSessionId: request.sourceSessionId,
        messageIndex: request.messageIndex,
        nativeMessage: request.nativeMessage,
        role: request.role,
        text: sourceText, composedText:outgoing,
        scope: turnText && scope === 'turn' ? 'turnText' : undefined,
        target,
        requestId: request.requestId,
      }))
      if (!mounted.current) return
      setResult(response)
      onSent?.(response)
    } catch (error) {
      if (mounted.current) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        if (code === 'handoff_options_changed') invalidateOptions()
        const key = code === 'handoff_target_busy' ? 'manualHandoff.targetBusy'
          : code === 'handoff_target_conflict' ? 'manualHandoff.targetConflict'
            : code === 'handoff_options_changed' ? 'manualHandoff.optionsChanged' : undefined
        setSubmitError(key ? t(key) : requestError(error, t))
      }
    } finally {
      running.current = false
      if (mounted.current) setBusy(false)
    }
  }

  const handleClose = () => {
    if (running.current && !draftRequest.current) return
    draftRequest.current?.abort()
    close()
  }
  const sendLabel = busy ? (drafting ? 'manualHandoff.generating' : 'manualHandoff.sending')
    : needsDraft ? 'manualHandoff.draftAndSend' : submitError ? 'manualHandoff.retry' : 'manualHandoff.confirm'
  const destination = result && typeof result === 'object' ? result : null
  const sessionId = destination && 'sessionId' in destination && typeof destination.sessionId === 'string'
    ? destination.sessionId : undefined
  const destEngine = destination && 'engine' in destination && typeof destination.engine === 'string'
    ? destination.engine : undefined
  const openTarget = destEngine === 'native' ? openNative : openDirect
  const selectedRow = mode === 'existing' ? targets.find(row => row.id === selectedTargetId) : undefined
  const workspaceTitle = workspaces.find(w => w.path === newCwd)?.title || newCwd.split(/[/\\]/).filter(Boolean).at(-1) || newCwd
  const destTitle = mode === 'existing' ? (selectedRow?.title || selectedTargetId) : workspaceTitle
  const destEngineName = destEngine ? engineLabel(targetEngines, destEngine) : ''
  const selectedEngineId = mode === 'existing'
    ? (selectedRow?.native ? null : selectedRow?.engine ?? null)
    : (engine?.id ?? null)
  const selectedEngineName = mode === 'existing'
    ? (selectedRow ? engineLabel(targetEngines, selectedRow.engine) : '')
    : (engine?.label || engine?.id || '')
  const stepSummary = mode === 'existing'
    ? [selectedEngineName, destTitle].filter(Boolean).join(' · ')
    : [t('manualHandoff.new'), selectedEngineName, workspaceTitle].filter(Boolean).join(' · ')
  const twoStep = compact && !result
  const hidePreview = twoStep && mobileStep === 'target'
  const hideDestination = twoStep && mobileStep === 'content'

  useEffect(() => {
    if (!target && mobileStep === 'content' && !result) setMobileStep('target')
  }, [target, mobileStep, result])

  const goStep = (next: 'target' | 'content') => {
    if (running.current && !draftRequest.current) return
    if (next === 'content' && !target) return
    if (next === 'target') draftRequest.current?.abort()
    setMobileStep(next)
  }

  return <Modal open title={t('manualHandoff.title')} description={t('manualHandoff.description')}
    closeLabel={t('close')} className="dchat-manual-modal" contentClassName="dchat-manual-modal-content" onClose={handleClose}
    footer={result ? <>
      <Button variant="outline" onClick={handleClose}>{t('close')}</Button>
      {openTarget && sessionId !== undefined && <Button variant="primary" onClick={() => { close(); openTarget(sessionId) }}>
        {t('manualHandoff.openTarget')}
      </Button>}
    </> : twoStep && mobileStep === 'target' ? <>
      <Button variant="outline" disabled={busy && !drafting} onClick={handleClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={busy || !target} onClick={() => goStep('content')}>
        {t('manualHandoff.next')}
      </Button>
    </> : <>
      <Button variant="outline" disabled={twoStep ? (busy || drafting) : (busy && !drafting)} onClick={twoStep ? () => goStep('target') : handleClose}>
        {t(twoStep ? 'manualHandoff.back' : 'cancel')}
      </Button>
      <Button variant="primary" disabled={busy || drafting || Boolean(issue) || !target}
        onClick={() => void submit()}>
        {t(sendLabel)}
      </Button>
    </>}>
    {twoStep && <nav className="dchat-manual-steps" aria-label={t('manualHandoff.steps')}>
      <button type="button" className="dchat-manual-step" data-active={mobileStep === 'target' || undefined}
        data-done={mobileStep === 'content' || undefined} aria-current={mobileStep === 'target' ? 'step' : undefined}
        disabled={busy || drafting} onClick={() => goStep('target')}>
        <span className="dchat-manual-step-num" aria-hidden="true">
          {mobileStep === 'content' ? <IconCheckOutlineRegular size={11} /> : '1'}
        </span>
        <span>{t('manualHandoff.stepTarget')}</span>
      </button>
      <span className="dchat-manual-step-line" aria-hidden="true" data-done={mobileStep === 'content' || undefined} />
      <button type="button" className="dchat-manual-step" data-active={mobileStep === 'content' || undefined}
        aria-current={mobileStep === 'content' ? 'step' : undefined}
        disabled={busy || drafting || !target} onClick={() => goStep('content')}>
        <span className="dchat-manual-step-num" aria-hidden="true">2</span>
        <span>{t('manualHandoff.stepContent')}</span>
      </button>
    </nav>}
    <div className="dchat-manual-body" data-sent={Boolean(result) || undefined} data-step={twoStep ? mobileStep : undefined} aria-busy={busy}>
      <section className="dchat-manual-preview" aria-labelledby={previewId} hidden={hidePreview}>
        {twoStep && mobileStep === 'content' && stepSummary && <button type="button" className="dchat-manual-target-chip"
          disabled={busy || drafting} onClick={() => goStep('target')}>
          <EngineLogo engine={selectedEngineId} label={selectedEngineName} size={14} />
          <span className="dchat-manual-target-chip-text" title={stepSummary}>{stepSummary}</span>
        </button>}
        <div className="dchat-manual-preview-head">
          <div className="dchat-manual-section-title" id={previewId}>
            {composedText === undefined ? `${t('manualHandoff.preview')} · ${t(request.role === 'user' ? 'you' : 'manualHandoff.assistant')}` : t('manualHandoff.outgoing')}
          </div>
          {!result && <LabeledSelect className="dchat-manual-scope-select" label={t('manualHandoff.textScope')} value={scope} disabled={busy}
            onChange={e => { draftRequest.current?.abort(); setScope(e.target.value); setDraftError(''); setSubmitError('') }}>
            <option value="final">{t(request.role === 'user' ? 'manualHandoff.original' : 'manualHandoff.finalOnly')}</option>
            {turnText && <option value="turn">{t('manualHandoff.turnText')}</option>}
            <option value="custom">{t('manualHandoff.custom')}</option>
            <option value="agent">{t('manualHandoff.agent')}</option>
          </LabeledSelect>}
        </div>
        {sourceConflict && <p className="dchat-manual-source-note">{t('manualHandoff.sourceConflict')}</p>}
        {!result && scope === 'agent' && <div className="dchat-manual-agent-box">
          <div className="dchat-manual-draft">
            <input aria-label={t('manualHandoff.goal')} placeholder={t('manualHandoff.goal')} maxLength={2000} value={instructions}
              disabled={busy || drafting} onChange={e=>{ setInstructions(e.target.value); setDraftError(''); setSubmitError('') }} />
            <Button size="sm" variant="outline" disabled={busy && !drafting} onClick={()=>{
              if (drafting) draftRequest.current?.abort()
              else if (!running.current) void generate()
            }}>
              {t(drafting ? 'manualHandoff.stopDraft' : needsDraft ? 'manualHandoff.generate' : 'manualHandoff.regenerate')}
            </Button>
          </div>
          <small>{t('manualHandoff.draftNotice')}</small>
          {draftError && <p className="dchat-handoff-error" role="alert">{draftError}</p>}
        </div>}
        {result || composedText === undefined ? <pre>{sendText}</pre> : <>
          <textarea aria-label={t('manualHandoff.outgoing')} rows={5} value={composedText} disabled={busy || drafting}
            placeholder={drafting ? t('manualHandoff.generating') : t('manualHandoff.outgoing')}
            onChange={e => {
              if (scope === 'custom') setCustom(e.target.value)
              else setGenerated({instructions, text:e.target.value})
              setSubmitError('')
            }} />
          {issue && issue !== 'empty' && <p className="dchat-handoff-error" role="alert">{t('manualHandoff.ordinaryText')}</p>}
        </>}
        {twoStep && mobileStep === 'content' && submitError && <p className="dchat-handoff-error" role="alert">{submitError}</p>}
      </section>

      <div className="dchat-manual-destination" hidden={hideDestination}>
      {result ? <div className="dchat-manual-success" role="status">
        <span className="dchat-manual-success-icon" aria-hidden="true"><IconCheckOutlineRegular size={16} /></span>
        <div className="dchat-manual-success-body">
          <strong>{t('manualHandoff.sentSuccess')}</strong>
          {(destTitle || destEngineName) && <span className="dchat-manual-success-meta">
            {[destEngineName, destTitle].filter(Boolean).join(' · ')}
          </span>}
        </div>
      </div> : <>
        <SegmentedControl id={modeId} label={t('manualHandoff.targetLabel')} value={mode} disabled={busy}
          className="dchat-manual-mode-control"
          options={modes.map(value => ({value, label:t('manualHandoff.' + value)}))}
          onChange={value => { if (!running.current) { setMode(value); setSubmitError('') } }} />
        <div className="dchat-manual-tabpanel" role="tabpanel" id={`${modeId}-${mode}-panel`} aria-labelledby={`${modeId}-${mode}`}>
        {mode === 'new' ? <fieldset className="dchat-manual-new" disabled={busy} aria-label={t('manualHandoff.new')}>
          <div className="dchat-manual-new-workspace">
            <LabeledSelect label={t('mention.root')} value={newCwd} onChange={e => { setNewCwd(e.target.value); setSubmitError('') }}>
              {paths.map(path => <option key={path} value={path} title={path}>
                {workspaces.find(w => w.path === path)?.title || path.split(/[/\\]/).filter(Boolean).at(-1) || path}
              </option>)}
            </LabeledSelect>
            <div className="dchat-manual-path" title={newCwd}>{newCwd}</div>
          </div>
          <LabeledSelect label={t('engine.choose')} value={engine?.id ?? ''} onChange={e => {
            setEngineId(e.target.value); setProfileId(''); setSubmitError('')
          }}>{available.map(item => <option key={item.id} value={item.id}>{item.label || item.id}</option>)}</LabeledSelect>
          <LabeledSelect label={t('engine.profileLabel')} value={profile?.id ?? ''} onChange={e => {
            setProfileId(e.target.value); setSubmitError('')
          }}>{profiles.map(p => <option key={p.id} value={p.id}>{accountChoiceLabel(p, t('engine.defaultAccount'))}</option>)}</LabeledSelect>
          <LabeledSelect label={t('composer.sessionConfig')} value={configId} onChange={e => { setConfigId(e.target.value); setSubmitError('') }}>
            <option value="default">{t('composer.sessionConfigDefault')}</option>
            {config.blocked && !config.choices.some(c => c.id === configId) && <option value={configId} disabled>
              {t('composer.sessionConfigUnavailable', {name:configId})}</option>}
            {config.choices.filter(c => c.id !== 'default').map(c => <option key={c.id} value={c.id}
              disabled={c.unavailable || c.available === false}>{c.unavailable || c.available === false
                ? t('composer.sessionConfigUnavailable', {name:c.name || c.id}) : c.name || c.id}</option>)}
          </LabeledSelect>
          <div className="dchat-manual-options">
            <div className="dchat-manual-options-fields">
              {(['model', 'permission'] as const).map(field => <NativeOptionMenu key={field}
                label={t(field === 'model' ? 'model' : 'manualHandoff.permission')} option={snapshot?.controls[field]}
                value={optionsStale ? '' : selection?.[field] ?? ''} open={optionField === field}
                disabled={!optionPayload || busy} loading={loadingOptions} failed={Boolean(currentLoad?.error)}
                toggle={() => {
                  setOptionField(optionField === field ? null : field)
                  if (optionField !== field && !currentLoad?.error) void loadOptions()
                }} close={() => setOptionField(current => current === field ? null : current)}
                retry={() => void loadOptions()} onChange={value => selectOption(field, value)} t={t} />)}
            </div>
            {currentLoad?.error && <p className="dchat-handoff-error" role="alert">{currentLoad.error}</p>}
            {snapshot && !Object.values(snapshot.controls).some(option => option.groups.length > 0) &&
              <div role="status" className="dchat-manual-options-note">{t('manualHandoff.optionsEmpty')}</div>}
            {optionsStale && <>
              {!submitError && <p className="dchat-handoff-error" role="alert">{t('manualHandoff.optionsStale')}</p>}
              <Button size="sm" variant="outline" onClick={() => { setSelection(null); setSubmitError('') }}>
                {t('manualHandoff.useNativeDefaults')}
              </Button>
            </>}
          </div>
        </fieldset> : <>
        {status ?? <ManualTargetPicker targets={targets} workspaceSource={workspaceSource} sourceCwd={sourceCwd}
          selectedId={selectedTargetId} select={id => {
            setSelectedTargetId(id)
            setSubmitError('')
          }} disabled={busy} engines={targetEngines} t={t} />}</>}
        </div>
        {!twoStep && submitError && <p className="dchat-handoff-error" role="alert">{submitError}</p>}
      </>}
      </div>
    </div>
  </Modal>
}
