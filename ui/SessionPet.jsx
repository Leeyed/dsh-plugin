import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Checkbox, FishLogo, IconChevronDownOutlineRegular, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular, Modal, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  buildElicitationContent, elicitationQuestions, engineLabel,
  resolvePreviewChoice, schemaContentToNativeQuestionAnswer, sessionAction,
} from './chat-state.mjs'
import { createNativeFailures, petMood, petTerminalKey } from './pet-failures.mjs'
import { createAttentionSounds } from './attention-sounds.mjs'
import { buildPetTaskEntries } from './pet-task-entries.mjs'
import { EngineLogo } from './EngineHero.jsx'

const PET_POS_KEY = 'dsh-direct-chat.pet-pos'
const PET_SOUND_KEY = 'dsh-direct-chat.pet-sound'
const PET_SIZE_KEY = 'dsh-direct-chat.pet-size'
const PET_SIZES = ['sm', 'md', 'lg']
const emptyNative = { byId: {}, ids: [] }
const emptyNativeStore = { getSnapshot: () => emptyNative, subscribe: () => () => {} }
const emptyFailures = createNativeFailures()
const emptyNativeStatus = new Map()
const useEmptyNativeSessions = () => emptyNative
const useEmptyNativeStatus = () => emptyNativeStatus
const useEmptyWorkspaces = () => undefined
const useEmptyPanelInfo = () => undefined
const mobileViewport = '(max-width: 767px)'

let audioCtx = null
let lastChimeAt = 0
let hydratedTasks = false
const prevTaskStates = new Map()
const seenTerminalKeys = new Set()
const petAlertListeners = new Set()
let petAlertSnapshot = { soundEnabled: readSoundEnabled(), petSize: readPetSize(), seenRevision: 0 }

function readSoundEnabled() {
  try { return localStorage.getItem(PET_SOUND_KEY) === 'true' } catch { return false }
}

function readPetSize() {
  try {
    const raw = localStorage.getItem(PET_SIZE_KEY)
    return PET_SIZES.includes(raw) ? raw : 'sm'
  } catch { return 'sm' }
}

function emitPetAlert() {
  petAlertSnapshot = { ...petAlertSnapshot, seenRevision: petAlertSnapshot.seenRevision + 1 }
  for (const listener of petAlertListeners) listener()
}

function getAudioContext() {
  if (typeof window === 'undefined') return null
  const Ctor = window.AudioContext || window.webkitAudioContext
  if (!Ctor) return null
  if (!audioCtx) {
    try { audioCtx = new Ctor() } catch { return null }
  }
  return audioCtx
}

function scheduleTone(ctx, freq, startOffset, duration, type = 'sine', peak = 0.08) {
  const start = ctx.currentTime + startOffset
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = type
  osc.frequency.setValueAtTime(freq, start)
  gain.gain.setValueAtTime(0.0001, start)
  gain.gain.exponentialRampToValueAtTime(peak, start + 0.015)
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration)
  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(start)
  osc.stop(start + duration + 0.02)
}

function playAlertSound(kind, { force = false } = {}) {
  if (!force) {
    const now = Date.now()
    if (now - lastChimeAt < 400) return
    lastChimeAt = now
  }
  const ctx = getAudioContext()
  if (!ctx) return
  const trigger = () => {
    if (ctx.state !== 'running') return
    if (kind === 'attention') {
      scheduleTone(ctx, 698.46, 0, 0.11, 'triangle', 0.075)
      scheduleTone(ctx, 880, 0.13, 0.14, 'triangle', 0.075)
    } else {
      scheduleTone(ctx, 1046.5, 0, 0.1, 'sine', 0.075)
      scheduleTone(ctx, 1318.51, 0.09, 0.16, 'sine', 0.075)
    }
  }
  if (ctx.state === 'suspended') {
    void ctx.resume().then(trigger).catch(() => {})
  } else {
    trigger()
  }
}

let nativeApprovalBridgeCheck = () => false
const isNativeApprovalClaimed = () => nativeApprovalBridgeCheck()
  && typeof document !== 'undefined' && document.documentElement.hasAttribute('data-eva-magi')
const directAttentionSounds = createAttentionSounds(window, { nativeApprovalClaimed: isNativeApprovalClaimed })

const petAlertStore = {
  subscribe: listener => {
    petAlertListeners.add(listener)
    return () => petAlertListeners.delete(listener)
  },
  getSnapshot: () => petAlertSnapshot,
  toggleSound: () => {
    const next = !petAlertSnapshot.soundEnabled
    petAlertSnapshot = { ...petAlertSnapshot, soundEnabled: next }
    try { localStorage.setItem(PET_SOUND_KEY, String(next)) } catch {}
    for (const listener of petAlertListeners) listener()
    if (next) playAlertSound('done', { force: true })
  },
  setPetSize: size => {
    if (!PET_SIZES.includes(size) || petAlertSnapshot.petSize === size) return
    petAlertSnapshot = { ...petAlertSnapshot, petSize: size }
    try { localStorage.setItem(PET_SIZE_KEY, size) } catch {}
    for (const listener of petAlertListeners) listener()
  },
  markTerminalSeen: tasks => {
    let changed = false
    for (const item of tasks) {
      const key = petTerminalKey(item)
      if (key !== null && !seenTerminalKeys.has(key)) {
        seenTerminalKeys.add(key)
        changed = true
      }
    }
    if (changed) emitPetAlert()
  },
  syncTasks: (tasks, options) => {
    const currentStates = new Map()
    for (const item of tasks) currentStates.set(item.key, item.state)
    const currentTerminalKeys = new Set(tasks.map(petTerminalKey))
    let pruned = false
    for (const key of seenTerminalKeys) {
      if (!currentTerminalKeys.has(key)) {
        seenTerminalKeys.delete(key)
        pruned = true
      }
    }
    const directAlert = directAttentionSounds(tasks, options)
    if (!hydratedTasks) {
      for (const [k, v] of currentStates) prevTaskStates.set(k, v)
      hydratedTasks = true
      if (pruned) emitPetAlert()
      return
    }
    let alertKind = directAlert
    for (const item of tasks) {
      if (item.kind === 'direct') continue
      const prev = prevTaskStates.get(item.key)
      if (item.state === 'attention' && prev !== 'attention') {
        alertKind = 'attention'
        break
      }
      if (item.state === 'done' && prev === 'running') {
        alertKind ??= 'done'
      }
    }
    prevTaskStates.clear()
    for (const [k, v] of currentStates) prevTaskStates.set(k, v)
    if (pruned) emitPetAlert()
    if (alertKind && petAlertSnapshot.soundEnabled) playAlertSound(alertKind)
  },
}

function SoundIcon({ enabled, size = 16 }) {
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
    const parsed = JSON.parse(raw)
    if (Number.isFinite(parsed?.x) && Number.isFinite(parsed?.y)) return clampPos(parsed.x, parsed.y)
  } catch {}
  return null
}

function clampPos(x, y) {
  const maxX = Math.max(16, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 72)
  const maxY = Math.max(16, (typeof window !== 'undefined' ? window.innerHeight : 800) - 72)
  return {
    x: Math.max(12, Math.min(maxX, x)),
    y: Math.max(12, Math.min(maxY, y)),
  }
}

function PetSprite({ mood }) {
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

function PetElicitationCard({ elicit, submitting, failed, onAnswer, onDecline, onOpen, showOpen = true, t }) {
  const questions = useMemo(() => elicitationQuestions(elicit.requestedSchema), [elicit.requestedSchema])
  const [index, setIndex] = useState(0)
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
  const safeIndex = Math.min(index, Math.max(0, questions.length - 1))
  const q = questions[safeIndex] ?? null
  const urlTarget = useMemo(() => {
    if (elicit.mode !== 'url' || typeof elicit.url !== 'string' || !elicit.url) return null
    try {
      const parsed = new URL(elicit.url)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
    } catch { return null }
  }, [elicit.mode, elicit.url])

  const setField = (key, value) => setValues(prev => ({ ...prev, [key]: value }))
  const setHoverPreview = (key, value) => setHoveredByKey(prev => (prev[key] === value ? prev : { ...prev, [key]: value }))
  const setFocusPreview = (key, value) => setFocusedByKey(prev => (prev[key] === value ? prev : { ...prev, [key]: value }))
  const toggleSingle = (key, value) => setValues(prev => ({ ...prev, [key]: prev[key] === value ? '' : value }))
  const toggleMulti = (key, value) => setValues(prev => {
    const current = Array.isArray(prev[key]) ? prev[key] : []
    const next = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
    return { ...prev, [key]: next }
  })
  const previewChoice = resolvePreviewChoice(
    q,
    q ? values[q.key] : undefined,
    q ? (hoveredByKey[q.key] ?? focusedByKey[q.key]) : undefined,
  )
  const hasPreviews = Boolean(previewChoice)
  const oneClickSingle = questions.length === 1 && q?.kind === 'single' && q.choices.length > 0 && !q.otherKey && !hasPreviews
  const hasNext = safeIndex < questions.length - 1
  const count = questions.length || elicit.questionCount || 0

  const choiceControls = q ? <>
    {q.kind === 'single' && q.choices.length > 0 && <div className="dchat-pet-elicit-choices" role="radiogroup" aria-label={q.title}
      onMouseLeave={hasPreviews ? () => setHoverPreview(q.key, undefined) : undefined}
      onBlur={hasPreviews ? event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusPreview(q.key, undefined)
      } : undefined}>
      {q.choices.map(choice => {
        const selected = values[q.key] === choice.value
        const previewing = Boolean(previewChoice && previewChoice.value === choice.value)
        return <button key={choice.value} type="button" role="radio" aria-checked={selected}
          className="dchat-pet-elicit-choice"
          data-selected={selected || undefined}
          data-previewing={previewing || undefined}
          title={choice.description || undefined} disabled={submitting}
          onMouseEnter={hasPreviews ? () => setHoverPreview(q.key, choice.preview ? choice.value : undefined) : undefined}
          onFocus={choice.preview ? event => {
            if (event.currentTarget.matches?.(':focus-visible')) setFocusPreview(q.key, choice.value)
          } : undefined}
          onClick={() => {
            setFocusPreview(q.key, undefined)
            if (oneClickSingle) onAnswer({ [q.key]: choice.value })
            else toggleSingle(q.key, choice.value)
          }}>
          <span className="dchat-pet-elicit-choice-label">{choice.label}</span>
          {choice.description && <span className="dchat-pet-elicit-choice-desc">{choice.description}</span>}
        </button>
      })}
    </div>}
    {q.kind === 'multi' && q.choices.length > 0 && <div className="dchat-pet-elicit-choices" role="group" aria-label={q.title}
      onMouseLeave={hasPreviews ? () => setHoverPreview(q.key, undefined) : undefined}
      onBlur={hasPreviews ? event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusPreview(q.key, undefined)
      } : undefined}>
      {q.choices.map(choice => {
        const selected = Array.isArray(values[q.key]) && values[q.key].includes(choice.value)
        const previewing = Boolean(previewChoice && previewChoice.value === choice.value)
        return <button key={choice.value} type="button" aria-pressed={selected}
          className="dchat-pet-elicit-choice"
          data-selected={selected || undefined}
          data-previewing={previewing || undefined}
          title={choice.description || undefined} disabled={submitting}
          onMouseEnter={hasPreviews ? () => setHoverPreview(q.key, choice.preview ? choice.value : undefined) : undefined}
          onFocus={choice.preview ? event => {
            if (event.currentTarget.matches?.(':focus-visible')) setFocusPreview(q.key, choice.value)
          } : undefined}
          onClick={() => {
            setFocusPreview(q.key, undefined)
            toggleMulti(q.key, choice.value)
          }}>
          <span className="dchat-pet-elicit-choice-label">{choice.label}</span>
          {choice.description && <span className="dchat-pet-elicit-choice-desc">{choice.description}</span>}
        </button>
      })}
    </div>}
    {q.kind === 'boolean' && <Checkbox label={q.title} checked={Boolean(values[q.key])} disabled={submitting}
      onChange={checked => setField(q.key, checked)} />}
    {(q.kind === 'text' || q.kind === 'number') && <input
      type={q.secret ? 'password' : q.kind === 'number' ? 'number' : 'text'}
      step={q.integer ? '1' : 'any'}
      className="dchat-pet-elicit-input"
      value={values[q.key] ?? ''} disabled={submitting}
      placeholder={t('question.textPlaceholder')}
      aria-label={q.title}
      onChange={event => setField(q.key, event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || submitting) return
        event.preventDefault()
        if (hasNext) setIndex(i => i + 1)
        else if (valid) onAnswer(content)
      }} />}
    {q.otherKey && <input type="text" className="dchat-pet-elicit-input"
      value={values[q.otherKey] ?? ''} disabled={submitting}
      placeholder={t('question.otherPlaceholder')}
      aria-label={`${q.title} - ${q.otherTitle || t('question.other')}`}
      onChange={event => setField(q.otherKey, event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || submitting) return
        event.preventDefault()
        if (hasNext) setIndex(i => i + 1)
        else if (valid) onAnswer(content)
      }} />}
  </> : null

  return <div className="dchat-pet-approval-card">
    {questions.length > 1 && <div className="dchat-pet-elicit-pager">
      <button type="button" className="dchat-pet-elicit-nav" aria-label={t('pet.questionPrev')}
        disabled={submitting || safeIndex === 0} onClick={() => setIndex(i => Math.max(0, i - 1))}>
        <IconChevronLeftOutlineRegular size={14} />
      </button>
      <span>{safeIndex + 1} / {questions.length}</span>
      <button type="button" className="dchat-pet-elicit-nav" aria-label={t('pet.questionNext')}
        disabled={submitting || !hasNext} onClick={() => setIndex(i => Math.min(questions.length - 1, i + 1))}>
        <IconChevronRightOutlineRegular size={14} />
      </button>
    </div>}
    {q ? <>
      {q.header && <div className="dchat-pet-elicit-eyebrow">{q.header}</div>}
      <div className="dchat-pet-approval-title">
        {q.title}
        {q.kind === 'multi' && <span className="dchat-pet-elicit-hint"> · {t('question.multiHint')}</span>}
      </div>
      {q.description && <div className="dchat-pet-elicit-desc">{q.description}</div>}
      {previewChoice ? <div className="dchat-pet-elicit-split">
        <div className="dchat-pet-elicit-controls">{choiceControls}</div>
        <div className="dchat-pet-elicit-preview-box" aria-live="polite">
          <div className="dchat-pet-elicit-preview-head">
            <span className="dchat-pet-elicit-preview-tag">{t('question.preview')}</span>
            <strong className="dchat-pet-elicit-preview-title">{previewChoice.label}</strong>
          </div>
          <pre className="dchat-pet-elicit-preview-body">{previewChoice.preview}</pre>
        </div>
      </div> : choiceControls}
    </> : <>
      <div className="dchat-pet-approval-title">{elicit.message || t('question.title')}</div>
      {urlTarget && <div className="dchat-pet-elicit-desc">
        <a href={urlTarget} target="_blank" rel="noreferrer">{urlTarget}</a>
      </div>}
      {count > 0 && <div className="dchat-pet-approval-detail">{t('pet.questionPrompt', { count })}</div>}
    </>}
    {failed && <div role="alert">{t('request.failed')}</div>}
    <div className="dchat-pet-approval-actions">
      {showOpen && <Button size="sm" variant="outline" disabled={submitting} onClick={onOpen}>{t('pet.questionGo')}</Button>}
      <Button size="sm" variant="outline" disabled={submitting} onClick={onDecline}>{t('question.cancel')}</Button>
      {hasNext && <Button size="sm" variant={valid ? 'outline' : 'primary'} disabled={submitting}
        onClick={() => setIndex(i => Math.min(questions.length - 1, i + 1))}>{t('pet.questionNext')}</Button>}
      {!oneClickSingle && (!hasNext || valid) && <Button size="sm" variant="primary"
        disabled={submitting || !valid} onClick={() => onAnswer(content)}>{t('question.submit')}</Button>}
    </div>
  </div>
}

const noopSubscribe = () => () => {}
const noopSnapshot = () => undefined

export function SessionPet({
  variant = 'floating', statusStore, nativeApprovalBridge, nativeFailures = emptyFailures, nativeSessions = emptyNativeStore,
  useSessions = useEmptyNativeSessions, useSessionStatus = useEmptyNativeStatus,
  useWorkspaces = useEmptyWorkspaces, usePanelInfo = useEmptyPanelInfo,
  engineSource, navigation, panelInfo, panelId, openDirect, openNative, t,
}) {
  if (typeof nativeApprovalBridge === 'function') nativeApprovalBridgeCheck = nativeApprovalBridge
  const directSnap = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot)
  const failures = useSyncExternalStore(nativeFailures.subscribe, nativeFailures.getSnapshot)
  const nativeSnap = useSyncExternalStore(nativeSessions.subscribe, nativeSessions.getSnapshot)
  const nativeLiveSessions = useSessions(snapshot => snapshot)
  const nativeStatus = useSessionStatus(snapshot => snapshot)
  const archivedNativeIds = useWorkspaces(snapshot => snapshot?.archivedSessionIds)
  const slotPanelSnap = usePanelInfo(snapshot => snapshot)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const navSnap = useSyncExternalStore(navigation?.subscribe ?? noopSubscribe, navigation?.getSnapshot ?? noopSnapshot)
  const layoutSnap = useSyncExternalStore(panelInfo?.subscribe ?? noopSubscribe, panelInfo?.getSnapshot ?? noopSnapshot)
  const { soundEnabled, petSize, seenRevision } = useSyncExternalStore(petAlertStore.subscribe, petAlertStore.getSnapshot)
  const [open, setOpen] = useState(false)
  const [approvingKey, setApprovingKey] = useState(null)
  const [failedApprovalKey, setFailedApprovalKey] = useState(null)
  const [dismissedBubbleKeys, setDismissedBubbleKeys] = useState(() => new Set())
  const [expandedBubbleKey, setExpandedBubbleKey] = useState(undefined)
  const [pos, setPos] = useState(() => readSavedPos())
  const dragRef = useRef(null)
  const rootRef = useRef(null)
  const panelRef = useRef(null)
  const closeRef = useRef(null)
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
    const onPointerDown = event => {
      const inRoot = rootRef.current && rootRef.current.contains(event.target)
      const inPanel = panelRef.current && panelRef.current.contains(event.target)
      if (!inRoot && !inPanel) setOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    return () => window.removeEventListener('pointerdown', onPointerDown)
  }, [open, isHeader])

  useEffect(() => {
    if (!open || !isHeader) return
    const viewport = window.matchMedia(mobileViewport)
    const onChange = event => { if (!event.matches) setOpen(false) }
    viewport.addEventListener('change', onChange)
    return () => viewport.removeEventListener('change', onChange)
  }, [open, isHeader])

  const tasks = useMemo(() => {
    const items = []
    for (const item of directSnap.list ?? []) {
      items.push({
        key: `direct:${item.id}`,
        id: item.id,
        kind: 'direct',
        engine: item.engine,
        title: item.title || engineLabel(engines, item.engine),
        source: engineLabel(engines, item.engine),
        state: item.state,
        error: item.error,
        updatedAt: item.updatedAt || 0,
        permissions: Array.isArray(item.permissions) ? item.permissions : [],
        elicitations: Array.isArray(item.elicitations) ? item.elicitations : [],
      })
    }
    const nativeById = nativeLiveSessions?.byId && Object.keys(nativeLiveSessions.byId).length > 0
      ? nativeLiveSessions.byId
      : (nativeSnap?.byId ?? {})
    const archivedNative = new Set(archivedNativeIds)
    for (const row of Object.values(nativeById)) {
      if (!row || row.archived || (row.blank && !failures.has(row.id)) || archivedNative.has(row.id)) continue
      const status = nativeStatus?.get(row.id)
      const rawPending = status?.pendingInteraction ?? null
      const state = (rawPending ?? row.pendingInteraction) ? 'attention'
        : failures.has(row.id) ? 'error'
        : (status?.running ?? row.running) ? 'running'
        : (status?.completionUnread ?? row.completed) ? 'done' : null
      if (!state) continue
      items.push({
        key: `native:${row.id}`,
        id: row.id,
        kind: 'native',
        title: row.displayTitle || row.title || 'DSH',
        source: 'DSH',
        state,
        updatedAt: row.updatedAt || 0,
        nativePending: rawPending,
        error: failures.get(row.id)?.message,
        revision: failures.get(row.id)?.revision,
      })
    }
    const rank = { attention: 0, error: 1, running: 2, done: 3 }
    return items.sort((a, b) => (rank[a.state] - rank[b.state]) || (b.updatedAt - a.updatedAt))
  }, [directSnap.list, nativeSnap, nativeLiveSessions, nativeStatus, archivedNativeIds, engines, failures])

  const counts = useMemo(() => {
    let running = 0
    let attention = 0
    let error = 0
    let unseenError = 0
    let done = 0
    let unseenDone = 0
    for (const item of tasks) {
      if (item.state === 'running') running++
      else if (item.state === 'attention') attention++
      else if (item.state === 'error') {
        error++
        if (!seenTerminalKeys.has(petTerminalKey(item))) unseenError++
      } else if (item.state === 'done') {
        done++
        if (!seenTerminalKeys.has(item.key)) unseenDone++
      }
    }
    return { running, attention, error, unseenError, done, unseenDone }
  }, [tasks, seenRevision])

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
    const list = []
    for (const item of tasks) {
      if (item.kind === 'direct' && activeDirectId && item.id === activeDirectId) continue
      if (item.kind === 'native' && activeNativeId && item.id === activeNativeId) continue
      if (item.state === 'error') {
        const key = petTerminalKey(item)
        if (!dismissedBubbleKeys.has(key) && !seenTerminalKeys.has(key)) {
          list.push({ key, item, kind: 'error', kindLabel: t('sidebar.status.error') })
        }
        continue
      }
      if (item.state !== 'attention') continue
      for (const entry of buildPetTaskEntries(item, t)) {
        if (!dismissedBubbleKeys.has(entry.key)) list.push(entry)
      }
    }
    return list
  }, [isHeader, tasks, activeDirectId, activeNativeId, dismissedBubbleKeys, seenRevision, t])

  useEffect(() => {
    if (bubbleEntries.length === 0) setExpandedBubbleKey(undefined)
  }, [bubbleEntries.length])

  const activeBubbleKey = expandedBubbleKey === null
    ? null
    : (bubbleEntries.some(entry => entry.key === expandedBubbleKey)
      ? expandedBubbleKey
      : (bubbleEntries.find(entry => entry.kind !== 'plan-review')?.key ?? null))
  const openBelow = !pos || pos.y < (typeof window !== 'undefined' ? window.innerHeight / 2 : 400)
  const alignLeft = pos ? pos.x < (typeof window !== 'undefined' ? window.innerWidth / 2 : 360) : false

  const onPointerDown = event => {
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

  const onPointerMove = event => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) < 5) return
    drag.moved = true
    setPos(clampPos(drag.originX + dx, drag.originY + dy))
  }

  const onPointerUp = event => {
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
  const runAction = async (key, run) => {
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
  const approveEntry = (entry, optionId) => runAction(entry.key, () => (
    entry.ownerKind === 'native'
      ? entry.nativePending.answer(optionId)
      : sessionAction(entry.item.id, 'approve', { id: entry.perm.id, option: optionId })
  ))
  const answerElicitationEntry = (entry, action, content) => runAction(entry.key, () => {
    if (entry.ownerKind === 'native') {
      if (action === 'accept') {
        return entry.nativePending.answer(schemaContentToNativeQuestionAnswer(entry.nativePending.questions, content))
      }
      return typeof entry.nativePending.cancel === 'function'
        ? entry.nativePending.cancel()
        : entry.nativePending.answer({ answers: [] })
    }
    return sessionAction(entry.item.id, 'elicit', { id: entry.elicit.id, action, ...(content !== undefined ? { content } : {}) })
  })
  const openEntrySession = (item, closeAfter = false) => {
    if (item.kind === 'direct') openDirect(item.id)
    else {
      openNative?.(item.id)
      if (item.state === 'error') nativeFailures.clear(item.id)
    }
    if (closeAfter) closePanel()
  }
  const renderEntryCard = (entry, { showOpen = true, closeAfterOpen = false } = {}) => {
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
      {entry.perm.detail && <div className="dchat-pet-approval-detail" title={String(entry.perm.detail)}>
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
        {bubbleEntries.map(entry => {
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
                {entry.item.kind === 'direct'
                  ? <EngineLogo engine={entry.item.engine} label={entry.item.source} size={14} />
                  : <FishLogo size={14} />}
                <span className="dchat-pet-bubble-task-title">{entry.item.title}</span>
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
      aria-expanded={open} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}>
      <PetSprite mood={mood} />
      {badgeCount > 0 && <span className="dchat-pet-badge" data-mood={badgeMood}>{badgeCount > 99 ? '99+' : badgeCount}</span>}
    </button>}
  </div>
}
