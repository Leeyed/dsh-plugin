import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, FishLogo, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular, Modal, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { buildElicitationContent, elicitationQuestions, engineLabel, sessionAction } from './chat-state.mjs'
import { EngineLogo } from './EngineHero.jsx'

const PET_POS_KEY = 'dsh-direct-chat.pet-pos'
const PET_SOUND_KEY = 'dsh-direct-chat.pet-sound'
const PET_SIZE_KEY = 'dsh-direct-chat.pet-size'
const PET_SIZES = ['sm', 'md', 'lg']
const emptyNative = { byId: {}, ids: [] }
const emptyNativeStore = { getSnapshot: () => emptyNative, subscribe: () => () => {} }
const emptyNativeStatus = new Map()
const useEmptyNativeStatus = () => emptyNativeStatus
const useEmptyWorkspaces = () => undefined
const mobileViewport = '(max-width: 767px)'

let audioCtx = null
let lastChimeAt = 0
let hydratedTasks = false
const prevTaskStates = new Map()
const seenDoneKeys = new Set()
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
  markDoneSeen: tasks => {
    let changed = false
    for (const item of tasks) {
      if (item.state === 'done' && !seenDoneKeys.has(item.key)) {
        seenDoneKeys.add(item.key)
        changed = true
      }
    }
    if (changed) emitPetAlert()
  },
  syncTasks: tasks => {
    const currentStates = new Map()
    for (const item of tasks) currentStates.set(item.key, item.state)
    let pruned = false
    for (const key of seenDoneKeys) {
      if (currentStates.get(key) !== 'done') {
        seenDoneKeys.delete(key)
        pruned = true
      }
    }
    if (!hydratedTasks) {
      for (const [k, v] of currentStates) prevTaskStates.set(k, v)
      hydratedTasks = true
      if (pruned) emitPetAlert()
      return
    }
    let alertKind = null
    for (const item of tasks) {
      const prev = prevTaskStates.get(item.key)
      if (item.state === 'attention' && prev !== 'attention') {
        alertKind = 'attention'
        break
      }
      if (item.state === 'done' && prev === 'running') {
        alertKind = 'done'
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
  const cycling = mood === 'running'
  return <svg className="dchat-pet-svg" width="32" height="32" viewBox="0 0 40 40"
    fill="none" stroke="#293746" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {cycling && <>
      {[9, 31].map(x => <g key={x} transform={`translate(${x} 31)`}>
        <circle r="6" fill="#d6f5e8" strokeWidth="2.6" />
        <path className="dchat-pet-wheel" d="M0-4V0l3.5 2M0 0l-3.5 2" stroke="#599887" strokeWidth="1.4" />
      </g>)}
      <path d="M9 31l7-10 5 10H9m12 0 6-12 4 12m-7-12h4" stroke="#197969" strokeWidth="2.8" />
    </>}
    <g transform={cycling ? 'translate(4 -2) scale(.87)' : 'translate(0 2)'}>
      <path fill="#fff5dc" d="M3 19q4 2 8 0 4-3 4-9 0-7 6-7 6 0 7 6l-5 6q1 12-8 14Q5 31 3 19Z" />
      <path fill="#ffb14c" d="m23 10 14 1q-4 9-11 8-4-1-5-6Z" />
      <path d="m24 11 11 1" stroke="#975829" strokeWidth="1.2" />
      {mood === 'idle' ? <path d="M18 9q2 2 4 0" /> : <circle cx="21" cy="8.5" r="1.45" fill="#293746" stroke="none" />}
      <path d={cycling ? 'M9 20q5 8 15 1' : 'M7 22q5 6 11 0'} stroke="#9a8073" />
    </g>
    {cycling && <path className="dchat-pet-leg" d="m15 22 6 2-2 4" stroke="#b36530" strokeWidth="2.6" />}
    {mood === 'idle' && <g className="dchat-pet-cup">
      <path d="M32 26h2q5 0 2 5l-4 1" fill="#ffe0a2" />
      <path d="M21 25h12v6q0 5-6 5t-6-5Z" fill="#ef885d" />
      <path className="dchat-pet-steam" d="M27 22q-2-2 0-4" stroke="#a96c50" />
    </g>}
    {mood === 'attention' && <g className="dchat-pet-flag">
      <path d="m22 36 1-14" strokeWidth="2.5" />
      <path d="m23 22 13-2-3 6 3 3-13 2Z" fill="#ff9d62" />
    </g>}
    {mood === 'done' && <g className="dchat-pet-check">
      <circle cx="29" cy="29" r="8" fill="#70d7a2" />
      <path d="m25 29 3 3 5-6" strokeWidth="2.6" />
    </g>}
  </svg>
}

function PetElicitationCard({ elicit, submitting, failed, onAnswer, onDecline, onOpen, t }) {
  const questions = useMemo(() => elicitationQuestions(elicit.requestedSchema), [elicit.requestedSchema])
  const [index, setIndex] = useState(0)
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
  const toggleSingle = (key, value) => setValues(prev => ({ ...prev, [key]: prev[key] === value ? '' : value }))
  const toggleMulti = (key, value) => setValues(prev => {
    const current = Array.isArray(prev[key]) ? prev[key] : []
    const next = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
    return { ...prev, [key]: next }
  })
  const hasPreviews = Boolean(q?.choices?.some(choice => choice.preview))
  const oneClickSingle = questions.length === 1 && q?.kind === 'single' && q.choices.length > 0 && !q.otherKey && !hasPreviews
  const hasNext = safeIndex < questions.length - 1
  const count = questions.length || elicit.questionCount || 0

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
      {q.kind === 'single' && q.choices.length > 0 && <div className="dchat-pet-elicit-choices" role="radiogroup" aria-label={q.title}>
        {q.choices.map(choice => {
          const selected = values[q.key] === choice.value
          return <button key={choice.value} type="button" role="radio" aria-checked={selected}
            className="dchat-pet-elicit-choice" data-selected={selected || undefined}
            title={choice.description || undefined} disabled={submitting}
            onClick={() => {
              if (oneClickSingle) onAnswer({ [q.key]: choice.value })
              else toggleSingle(q.key, choice.value)
            }}>
            <span className="dchat-pet-elicit-choice-label">{choice.label}</span>
            {choice.description && <span className="dchat-pet-elicit-choice-desc">{choice.description}</span>}
          </button>
        })}
      </div>}
      {q.kind === 'multi' && q.choices.length > 0 && <div className="dchat-pet-elicit-choices" role="group" aria-label={q.title}>
        {q.choices.map(choice => {
          const selected = Array.isArray(values[q.key]) && values[q.key].includes(choice.value)
          return <button key={choice.value} type="button" aria-pressed={selected}
            className="dchat-pet-elicit-choice" data-selected={selected || undefined}
            title={choice.description || undefined} disabled={submitting}
            onClick={() => toggleMulti(q.key, choice.value)}>
            <span className="dchat-pet-elicit-choice-label">{choice.label}</span>
            {choice.description && <span className="dchat-pet-elicit-choice-desc">{choice.description}</span>}
          </button>
        })}
      </div>}
      {hasPreviews && <div className="dchat-pet-elicit-previews">
        {q.choices.filter(choice => choice.preview).map(choice => <div key={choice.value} className="dchat-pet-elicit-preview-item">
          <div className="dchat-pet-elicit-desc">{choice.label}</div>
          <pre className="dchat-pet-approval-detail">{choice.preview}</pre>
        </div>)}
      </div>}
      {q.kind === 'boolean' && <label className="dchat-pet-elicit-check">
        <input type="checkbox" checked={Boolean(values[q.key])} disabled={submitting}
          onChange={event => setField(q.key, event.target.checked)} />
        <span>{q.title}</span>
      </label>}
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
    </> : <>
      <div className="dchat-pet-approval-title">{elicit.message || t('question.title')}</div>
      {urlTarget && <div className="dchat-pet-elicit-desc">
        <a href={urlTarget} target="_blank" rel="noreferrer">{urlTarget}</a>
      </div>}
      {count > 0 && <div className="dchat-pet-approval-detail">{t('pet.questionPrompt', { count })}</div>}
    </>}
    {failed && <div role="alert">{t('request.failed')}</div>}
    <div className="dchat-pet-approval-actions">
      <Button size="sm" variant="outline" disabled={submitting} onClick={onOpen}>{t('pet.questionGo')}</Button>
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
  variant = 'floating', statusStore, nativeSessions = emptyNativeStore,
  useSessionStatus = useEmptyNativeStatus, useWorkspaces = useEmptyWorkspaces,
  engineSource, navigation, panelInfo, panelId, openDirect, openNative, t,
}) {
  const directSnap = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot)
  const nativeSnap = useSyncExternalStore(nativeSessions.subscribe, nativeSessions.getSnapshot)
  const nativeStatus = useSessionStatus(snapshot => snapshot)
  const archivedNativeIds = useWorkspaces(snapshot => snapshot?.archivedSessionIds)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const navSnap = useSyncExternalStore(navigation?.subscribe ?? noopSubscribe, navigation?.getSnapshot ?? noopSnapshot)
  const layoutSnap = useSyncExternalStore(panelInfo?.subscribe ?? noopSubscribe, panelInfo?.getSnapshot ?? noopSnapshot)
  const { soundEnabled, petSize, seenRevision } = useSyncExternalStore(petAlertStore.subscribe, petAlertStore.getSnapshot)
  const [open, setOpen] = useState(false)
  const [approvingKey, setApprovingKey] = useState(null)
  const [failedApprovalKey, setFailedApprovalKey] = useState(null)
  const [dismissedBubbleKeys, setDismissedBubbleKeys] = useState(() => new Set())
  const [pos, setPos] = useState(() => readSavedPos())
  const dragRef = useRef(null)
  const rootRef = useRef(null)
  const panelRef = useRef(null)
  const closeRef = useRef(null)
  const isHeader = variant === 'header'
  const closePanel = () => setOpen(false)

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
        updatedAt: item.updatedAt || 0,
        permissions: Array.isArray(item.permissions) ? item.permissions : [],
        elicitations: Array.isArray(item.elicitations) ? item.elicitations : [],
      })
    }
    const nativeById = nativeSnap?.byId ?? {}
    const archivedNative = new Set(archivedNativeIds)
    for (const row of Object.values(nativeById)) {
      if (!row || row.archived || row.blank || archivedNative.has(row.id)) continue
      const status = nativeStatus?.get(row.id)
      const state = (status?.pendingInteraction ?? row.pendingInteraction) ? 'attention'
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
      })
    }
    const rank = { attention: 0, running: 1, done: 2 }
    return items.sort((a, b) => (rank[a.state] - rank[b.state]) || (b.updatedAt - a.updatedAt))
  }, [directSnap.list, nativeSnap, nativeStatus, archivedNativeIds, engines])

  const counts = useMemo(() => {
    let running = 0
    let attention = 0
    let done = 0
    let unseenDone = 0
    for (const item of tasks) {
      if (item.state === 'running') running++
      else if (item.state === 'attention') attention++
      else if (item.state === 'done') {
        done++
        if (!seenDoneKeys.has(item.key)) unseenDone++
      }
    }
    return { running, attention, done, unseenDone }
  }, [tasks, seenRevision])

  useEffect(() => {
    petAlertStore.syncTasks(tasks)
  }, [tasks])

  useEffect(() => {
    if (open) petAlertStore.markDoneSeen(tasks)
  }, [open, tasks])

  const mood = counts.attention > 0 ? 'attention'
    : counts.running > 0 ? 'running'
    : counts.done > 0 ? 'done'
    : 'idle'

  const badgeMood = counts.attention > 0 ? 'attention' : counts.unseenDone > 0 ? 'done' : null
  const badgeCount = counts.attention > 0 ? counts.attention : counts.unseenDone
  const activeDirectId = !panelId || layoutSnap?.activePanelId === panelId ? navSnap?.id : null

  const pendingApprovals = useMemo(() => {
    if (isHeader) return []
    const list = []
    for (const item of tasks) {
      if (item.kind !== 'direct' || item.state !== 'attention') continue
      if (activeDirectId && item.id === activeDirectId) continue
      for (const perm of item.permissions) {
        const key = `${item.id}:${perm.id}`
        if (!dismissedBubbleKeys.has(key)) list.push({ kind: 'permission', item, perm, key })
      }
      for (const elicit of item.elicitations) {
        const key = `${item.id}:elicit:${elicit.id}`
        if (!dismissedBubbleKeys.has(key)) list.push({ kind: 'elicitation', item, elicit, key })
      }
    }
    return list
  }, [isHeader, tasks, activeDirectId, dismissedBubbleKeys])

  const activeBubble = !isHeader && !open ? pendingApprovals[0] ?? null : null
  const extraApprovalCount = Math.max(0, pendingApprovals.length - 1)
  const openBelow = pos ? pos.y < 280 : true
  const alignLeft = pos ? pos.x < 220 : false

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

  const style = variant === 'floating' && pos ? { left: `${pos.x}px`, top: `${pos.y}px`, right: 'auto', bottom: 'auto' } : undefined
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
  const approve = (sessionId, permissionId, optionId) =>
    runAction(`${sessionId}:${permissionId}`, () => sessionAction(sessionId, 'approve', { id: permissionId, option: optionId }))
  const answerElicitation = (sessionId, elicitId, action, content) =>
    runAction(`${sessionId}:elicit:${elicitId}`, () =>
      sessionAction(sessionId, 'elicit', { id: elicitId, action, ...(content !== undefined ? { content } : {}) }))
  const hasDirectCompletion = tasks.some(item => item.kind === 'direct' && item.state === 'done')
  const hasNativeCompletion = tasks.some(item => item.kind === 'native' && item.state === 'done')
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
      {tasks.map(item => <li key={item.key}>
        <button type="button" className="dchat-pet-item" data-live-state={item.state} onClick={() => {
          if (item.kind === 'direct') {
            openDirect(item.id)
            if (item.state === 'done') void statusStore.ack(item.id)
          } else {
            openNative?.(item.id)
          }
          closePanel()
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
                state={item.state === 'running' ? 'ongoing' : item.state === 'attention' ? 'warning' : 'done'} />
              {t(item.kind === 'native' && item.state === 'attention' ? 'pet.nativeAttention' : `sidebar.status.${item.state}`)}
            </span>
            <IconChevronRightOutlineRegular className="dchat-pet-item-chevron" size={16} aria-hidden="true" />
          </>}
        </button>
        {item.kind === 'direct' && item.state === 'attention' && (item.permissions.length > 0 || item.elicitations.length > 0) && (
          <div className="dchat-pet-approval" onClick={event => event.stopPropagation()}>
            {item.permissions.map(perm => {
              const key = `${item.id}:${perm.id}`
              return <div key={perm.id} className="dchat-pet-approval-card">
                <div className="dchat-pet-approval-title">{perm.title || t('permission.tool')}</div>
                {perm.detail && <div className="dchat-pet-approval-detail" title={String(perm.detail)}>{String(perm.detail)}</div>}
                {failedApprovalKey === key && <div role="alert">{t('pet.approvalFailed')}</div>}
                <div className="dchat-pet-approval-actions">
                  {perm.options.map(option => <Button key={option.optionId} size="sm"
                    variant={option.kind?.startsWith('allow') ? 'primary' : 'outline'}
                    disabled={Boolean(approvingKey)}
                    onClick={() => approve(item.id, perm.id, option.optionId)}>{option.name}</Button>)}
                </div>
              </div>
            })}
            {item.elicitations.map(elicit => {
              const key = `${item.id}:elicit:${elicit.id}`
              return <PetElicitationCard key={elicit.id} elicit={elicit}
                submitting={Boolean(approvingKey)} failed={failedApprovalKey === key}
                onAnswer={content => answerElicitation(item.id, elicit.id, 'accept', content)}
                onDecline={() => answerElicitation(item.id, elicit.id, 'decline')}
                onOpen={() => { openDirect(item.id); closePanel() }}
                t={t} />
            })}
          </div>
        )}
      </li>)}
    </ul>}
  </>

  return <div ref={rootRef} className={isHeader ? 'dchat-pet-header-slot' : 'dchat-pet-root'}
    data-mood={mood} data-size={!isHeader ? petSize : undefined} style={style}>
    {isHeader ? <Modal open={open} onClose={closePanel} title={t('pet.title')} headless backdropBlur={false}
      className="dchat-pet-panel-fullscreen">{panel}</Modal> : open ? (
      <div ref={panelRef} className="dchat-pet-panel" data-below={openBelow || undefined}
        data-align-left={alignLeft || undefined} role="dialog" aria-label={t('pet.title')}>{panel}</div>
    ) : activeBubble && (
      <div className="dchat-pet-bubble" data-below={openBelow || undefined}
        data-align-left={alignLeft || undefined} role="region" aria-label={t('pet.title')}>
        <div className="dchat-pet-bubble-head">
          <button type="button" className="dchat-pet-bubble-task" onClick={() => openDirect(activeBubble.item.id)}>
            <EngineLogo engine={activeBubble.item.engine} label={activeBubble.item.source} size={14} />
            <span>{activeBubble.item.title}</span>
          </button>
          {extraApprovalCount > 0 && <button type="button" className="dchat-pet-bubble-more" onClick={() => setOpen(true)}>
            {t('pet.moreApprovals', { count: extraApprovalCount })}
          </button>}
          <button type="button" className="dchat-pet-bubble-close" aria-label={t('pet.dismissBubble')} title={t('pet.dismissBubble')}
            onClick={() => setDismissedBubbleKeys(prev => {
              const next = new Set(prev)
              next.add(activeBubble.key)
              return next
            })}>
            <IconCloseOutlineRegular size={14} />
          </button>
        </div>
        {activeBubble.kind === 'elicitation' ? (
          <PetElicitationCard key={activeBubble.key} elicit={activeBubble.elicit}
            submitting={Boolean(approvingKey)} failed={failedApprovalKey === activeBubble.key}
            onAnswer={content => answerElicitation(activeBubble.item.id, activeBubble.elicit.id, 'accept', content)}
            onDecline={() => answerElicitation(activeBubble.item.id, activeBubble.elicit.id, 'decline')}
            onOpen={() => openDirect(activeBubble.item.id)}
            t={t} />
        ) : (
          <div className="dchat-pet-approval-card">
            <div className="dchat-pet-approval-title">{activeBubble.perm.title || t('permission.tool')}</div>
            {activeBubble.perm.detail && <div className="dchat-pet-approval-detail" title={String(activeBubble.perm.detail)}>
              {String(activeBubble.perm.detail)}
            </div>}
            {failedApprovalKey === activeBubble.key && <div role="alert">{t('pet.approvalFailed')}</div>}
            <div className="dchat-pet-approval-actions">
              {activeBubble.perm.options.map(option => <Button key={option.optionId} size="sm"
                variant={option.kind?.startsWith('allow') ? 'primary' : 'outline'}
                disabled={Boolean(approvingKey)}
                onClick={() => approve(activeBubble.item.id, activeBubble.perm.id, option.optionId)}>{option.name}</Button>)}
            </div>
          </div>
        )}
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
