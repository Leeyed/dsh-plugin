import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentPropsWithoutRef } from 'react'
import { Button, Modal, SegmentedControl, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { accountChoiceLabel, draftSessionConfig, type CatalogEngine } from './engine-catalog.mts'
import { listSessions } from './chat-api.mts'
import { ManualTargetPicker, type ManualWorkspaceSource } from './ManualTargetPicker.tsx'
import {
  ManualHandoffActionButton, ManualHandoffSourceBadge, type ManualHandoffSource, type ManualHandoffTranslate,
} from './ManualHandoffMessageControls.tsx'
import type { NativeMessageHandoffRequest } from './native-message-handoff.ts'
import {
  loadManualHandoffOptions, manualHandoffOptionsRequest, manualHandoffOverrides, manualHandoffPayload,
  manualHandoffSourceForMessage, manualHandoffTargets, manualMessageText,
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
type OptionLoad = { key: string } & (
  | { loading: true; controls?: never; error?: never }
  | { loading?: never; controls: Controls; error?: never }
  | { loading?: never; controls?: never; error: string }
)
type Selection = NonNullable<Parameters<typeof manualHandoffOverrides>[1]>
const modes = ['existing', 'new'] as const

function requestError(error: unknown, t: ManualHandoffTranslate) {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message
    ? error.message : t('request.failed')
}

function LabeledSelect({label,children,...props}: ComponentPropsWithoutRef<'select'> & { label: string }) {
  const id=useId()
  return <label><span id={id}>{label}</span><select aria-labelledby={id} {...props}>{children}</select></label>
}

function NativeOptionSelect({ label, option, value, onChange, t }: {
  label: string; option: OptionControl; value: string; onChange: (value: string) => void; t: ManualHandoffTranslate
}) {
  const { groups, currentValue } = option
  const current = groups.flatMap(group => group.choices).find(choice => choice.value === currentValue)?.name || currentValue
  const choiceRow = (choice: OptionControl['groups'][number]['choices'][number]) =>
    <option key={choice.value} value={choice.value}>{choice.name}</option>
  return <LabeledSelect label={label} value={value} onChange={e => onChange(e.target.value)}>
    <option value="" title={currentValue == null ? undefined : String(currentValue)}>{current ? t('manualHandoff.nativeDefaultValue', { value: String(current) })
      : t('manualHandoff.nativeDefault')}</option>
    {groups.map((group, index) => group.name
      ? <optgroup key={index} label={group.name}>{group.choices.map(choiceRow)}</optgroup>
      : group.choices.map(choiceRow))}
  </LabeledSelect>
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

export function ManualHandoffModal({ request, engines, sourceEngine, sourceCwd, workspaceSource, openDirect, openNative, onSent, close, sourceConflict, t }: ModalProps) {
  const [rows, setRows] = useState<Awaited<ReturnType<typeof listSessions>> | null>(null)
  const [loadError, setLoadError] = useState('')
  const [selectedTargetId, setSelectedTargetId] = useState('')
  const [mode, setMode] = useState<typeof modes[number]>('existing')
  const [includeTurn, setIncludeTurn] = useState(false)
  const turnText = !request.nativeMessage && request.turnText !== request.text ? request.turnText : undefined
  const hasTurnChoice = Boolean(turnText)
  const sendText = turnText && includeTurn ? turnText : request.text
  const sourceKey = request.nativeMessage ? `native:${request.sourceSessionId}` : request.sourceSessionId
  const [newCwd, setNewCwd] = useState(sourceCwd)
  const [engineId, setEngineId] = useState(sourceEngine)
  const [profileId, setProfileId] = useState('')
  const [configId, setConfigId] = useState('default')
  const [optionLoad, setOptionLoad] = useState<OptionLoad | null>(null)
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
    const controller = new AbortController()
    setLoadError('')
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

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const targets = useMemo(
    () => manualHandoffTargets(rows, sourceKey),
    [sourceKey, rows],
  )
  const targetEngines = useMemo(() => [...engines, { id: 'native', label: t('engine.native') }], [engines, t])
  const available = engines.filter(item => item.id !== 'native' && item.status?.installed !== false)
  const engine = available.find(item => item.id === engineId) ?? available[0]
  const profiles = engine?.profiles?.filter(item => !item.disabled) ?? []
  const profile = profiles.find(item => item.id === (profileId || engine?.defaultProfileId || 'default')) ?? profiles[0]
  const config = draftSessionConfig(engine, profile?.id, configId)
  const paths = [...new Set([sourceCwd, ...workspaces.map(w => w.path), ...(rows ?? []).map(row => row.cwd)].filter(Boolean))]
  const newTarget = engine && newCwd && !config.blocked && (profile || !engine.profiles)
    ? { engine: engine.id, cwd: newCwd, newSession: { ...(profile && {profileId:profile.id}), configId } } : undefined
  const optionPayload = mode === 'new' && newTarget && manualHandoffOptionsRequest(request.requestId, newTarget)
  const optionKey = optionPayload ? JSON.stringify(optionPayload) : null
  const currentLoad = optionLoad?.key === optionKey ? optionLoad : null
  const snapshot = currentLoad?.controls ? currentLoad : null
  const overrides = manualHandoffOverrides(snapshot, selection)
  const optionsStale = overrides === undefined
  const loadingOptions = currentLoad?.loading === true
  const target = mode === 'new'
    ? newTarget && !optionsStale && !loadingOptions
      ? { ...newTarget, newSession: { ...newTarget.newSession, ...overrides } } : undefined
    : targets.find(row => row.id === selectedTargetId)

  useLayoutEffect(() => {
    setOptionLoad(null)
    return () => {
      optionRequest.current?.abort()
      optionRequest.current = null
    }
  }, [optionKey])

  const loadOptions = async () => {
    if (!optionPayload || optionKey === null || optionRequest.current || running.current) return
    const controller = new AbortController()
    optionRequest.current = controller
    setSubmitError('')
    setOptionLoad({ key: optionKey, loading: true })
    try {
      const controls = await loadManualHandoffOptions(optionPayload, controller.signal)
      if (!controller.signal.aborted) setOptionLoad({ key: optionKey, controls })
    } catch (error) {
      if (!controller.signal.aborted) setOptionLoad({ key: optionKey, error: requestError(error, t) })
    } finally {
      if (optionRequest.current === controller) optionRequest.current = null
    }
  }

  const selectOption = (field: OptionField, value: string) => {
    const next = { ...(optionsStale ? null : selection), snapshot, [field]: value }
    setSelection(next.model || next.permission ? next : null)
    setSubmitError('')
  }

  const submit = async () => {
    if (running.current || optionRequest.current || !target || result) return
    running.current = true
    setBusy(true)
    setSubmitError('')
    try {
      const response = await sendManualHandoff(manualHandoffPayload({
        sourceSessionId: request.sourceSessionId,
        messageIndex: request.messageIndex,
        nativeMessage: request.nativeMessage,
        role: request.role,
        text: sendText,
        scope: hasTurnChoice && includeTurn ? 'turnText' : undefined,
        target,
        requestId: request.requestId,
      }))
      if (!mounted.current) return
      setResult(response)
      onSent?.(response)
    } catch (error) {
      if (mounted.current) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
        if (code === 'handoff_options_changed') setOptionLoad(null)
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
    if (running.current) return
    close()
  }
  const destination = result && typeof result === 'object' ? result : null
  const sessionId = destination && 'sessionId' in destination && typeof destination.sessionId === 'string'
    ? destination.sessionId : undefined
  const openTarget = destination && 'engine' in destination && destination.engine === 'native' ? openNative : openDirect
  return <Modal open title={t('manualHandoff.title')} description={t('manualHandoff.description')}
    closeLabel={t('close')} className="dchat-manual-modal" onClose={handleClose}
    footer={result ? <>
      <Button variant="outline" onClick={handleClose}>{t('close')}</Button>
      {openTarget && sessionId !== undefined && <Button variant="primary" onClick={() => { close(); openTarget(sessionId) }}>
        {t('manualHandoff.openTarget')}
      </Button>}
    </> : <>
      <Button variant="outline" disabled={busy} onClick={handleClose}>{t('cancel')}</Button>
      <Button variant="primary" disabled={busy || !target}
        onClick={() => void submit()}>
        {t(busy ? 'manualHandoff.sending' : submitError ? 'manualHandoff.retry' : 'manualHandoff.confirm')}
      </Button>
    </>}>
    <div className="dchat-manual-body" aria-busy={busy}>
      <section className="dchat-manual-preview" aria-labelledby={previewId}>
        <div className="dchat-manual-section-title" id={previewId}>
          {t('manualHandoff.preview')} · {t(request.role === 'user' ? 'you' : 'manualHandoff.assistant')}
        </div>
        {sourceConflict && <p className="dchat-manual-source-note">{t('manualHandoff.sourceConflict')}</p>}
        {hasTurnChoice && <LabeledSelect label={t('manualHandoff.textScope')} value={includeTurn ? 'turn' : 'final'} disabled={busy || Boolean(result)}
          onChange={e => { setIncludeTurn(e.target.value==='turn'); setSubmitError('') }}>
          <option value="final">{t('manualHandoff.finalOnly')}</option>
          <option value="turn">{t('manualHandoff.turnText')}</option>
        </LabeledSelect>}
        <pre>{sendText}</pre>
      </section>

      {result ? <div className="dchat-manual-success" role="status">
        {t('manualHandoff.sentSuccess')}
      </div> : <>
        <SegmentedControl id={modeId} label={t('manualHandoff.targetLabel')} value={mode} disabled={busy}
          options={modes.map(value => ({value, label:t('manualHandoff.' + value)}))}
          onChange={value => { if (!running.current) { setMode(value); setSubmitError('') } }} />
        <div role="tabpanel" id={`${modeId}-${mode}-panel`} aria-labelledby={`${modeId}-${mode}`}>
        {mode === 'new' ? <fieldset className="dchat-manual-new" disabled={busy} aria-label={t('manualHandoff.new')}>
          <LabeledSelect label={t('mention.root')} value={newCwd} title={newCwd} onChange={e => { setNewCwd(e.target.value); setSubmitError('') }}>
            {paths.map(path => <option key={path} value={path}>
              {workspaces.find(w => w.path === path)?.title || path.split(/[/\\]/).filter(Boolean).at(-1) || path} · {path}
            </option>)}
          </LabeledSelect>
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
          <span className="dchat-manual-path">{newCwd}</span>
          <div className="dchat-manual-options">
            {!snapshot && <Button size="sm" variant="outline" disabled={!optionPayload || loadingOptions}
              onClick={() => void loadOptions()}>
              {t(loadingOptions ? 'manualHandoff.optionsLoading' : currentLoad?.error
                ? 'manualHandoff.optionsRetry' : 'manualHandoff.options')}
            </Button>}
            {currentLoad?.error && <p className="dchat-handoff-error" role="alert">{currentLoad.error}</p>}
            {snapshot && (Object.keys(snapshot.controls).length > 0
              ? <div className="dchat-manual-options-fields">
                {Object.entries(snapshot.controls).map(([field, option]) => (field === 'model' || field === 'permission') && <NativeOptionSelect key={field}
                  label={t(field === 'model' ? 'model' : 'manualHandoff.permission')}
                  option={option} value={optionsStale ? '' : selection?.[field] ?? ''}
                  onChange={value => selectOption(field, value)} t={t} />)}
              </div>
              : <div role="status">{t('manualHandoff.optionsEmpty')}</div>)}
            {optionsStale && <>
              {!submitError && <p className="dchat-handoff-error" role="alert">{t('manualHandoff.optionsStale')}</p>}
              <Button size="sm" variant="outline" onClick={() => { setSelection(null); setSubmitError('') }}>
                {t('manualHandoff.useNativeDefaults')}
              </Button>
            </>}
          </div>
        </fieldset> : <>
        {rows === null && <div className="dchat-handoff-loading" role="status">
          <StateDot state="ongoing" />
          <span>{t('manualHandoff.loading')}</span>
        </div>}
        {loadError && <p className="dchat-handoff-error" role="alert">{loadError}</p>}
        {rows !== null && !loadError && <ManualTargetPicker targets={targets} workspaceSource={workspaceSource} sourceCwd={sourceCwd}
          selectedId={selectedTargetId} select={id => {
            setSelectedTargetId(id)
            setSubmitError('')
          }} disabled={busy} engines={targetEngines} t={t} />}</>}
        </div>
        {submitError && <p className="dchat-handoff-error" role="alert">{submitError}</p>}
      </>}
    </div>
  </Modal>
}
