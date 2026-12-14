import { createAttentionSounds } from './attention-sounds.mts'
import { petTerminalKey } from './pet-failures.mts'
import type { PetTask } from './session-pet-tasks.mts'

const PET_SOUND_KEY = 'dsh-direct-chat.pet-sound'
const PET_SIZE_KEY = 'dsh-direct-chat.pet-size'
export const PET_SIZES = ['sm', 'md', 'lg'] as const
type PetSize = typeof PET_SIZES[number]

let audioCtx: AudioContext | null = null
let lastChimeAt = 0
let hydratedTasks = false
const prevTaskStates = new Map<string, PetTask['state']>()
const seenTerminalKeys = new Set<string>()
const petAlertListeners = new Set<() => void>()
let petAlertSnapshot = { soundEnabled: readSoundEnabled(), petSize: readPetSize(), seenRevision: 0 }

function readSoundEnabled() {
  try { return localStorage.getItem(PET_SOUND_KEY) === 'true' } catch { return false }
}

function readPetSize(): PetSize {
  try {
    const raw = localStorage.getItem(PET_SIZE_KEY)
    return PET_SIZES.find(size => size === raw) ?? 'sm'
  } catch { return 'sm' }
}

function emitPetAlert() {
  petAlertSnapshot = { ...petAlertSnapshot, seenRevision: petAlertSnapshot.seenRevision + 1 }
  for (const listener of petAlertListeners) listener()
}

function getAudioContext() {
  if (typeof window === 'undefined') return null
  const browser: { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext } = window
  const Ctor = browser.AudioContext || browser.webkitAudioContext
  if (!Ctor) return null
  if (!audioCtx) {
    try { audioCtx = new Ctor() } catch { return null }
  }
  return audioCtx
}

function scheduleTone(ctx: AudioContext, freq: number, startOffset: number, duration: number, type: OscillatorType = 'sine', peak = 0.08) {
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

function playAlertSound(kind: 'attention' | 'done', { force = false } = {}) {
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

export const petAlertStore = {
  get seen(): ReadonlySet<string> { return seenTerminalKeys },
  setApprovalBridge(check: () => boolean) {
    nativeApprovalBridgeCheck = check
  },
  subscribe: (listener: () => void) => {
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
  setPetSize: (size: PetSize) => {
    if (!PET_SIZES.includes(size) || petAlertSnapshot.petSize === size) return
    petAlertSnapshot = { ...petAlertSnapshot, petSize: size }
    try { localStorage.setItem(PET_SIZE_KEY, size) } catch {}
    for (const listener of petAlertListeners) listener()
  },
  markTerminalSeen: (tasks: readonly PetTask[]) => {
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
  syncTasks: (tasks: readonly PetTask[], options: Parameters<typeof directAttentionSounds>[1]) => {
    const currentStates = new Map<string, PetTask['state']>()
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
