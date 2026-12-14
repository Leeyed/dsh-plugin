type SoundPermission = { id: string; options?: readonly unknown[] }
type ApprovalInteraction = { key: string; kind: 'approval'; sessionId: string; answerable: true }
type PublishApproval = (interaction: ApprovalInteraction, answer: () => Promise<void>) => () => void
type ApprovalTask = { id: string; state: string; permissions?: readonly (SoundPermission | null | undefined)[] }

type SoundTask = { id: string; state: string; updatedAt?: number } & (
  | { kind: 'direct'; permissions: readonly SoundPermission[]; elicitations: readonly unknown[] }
  | { kind: 'native' }
)
type Completion = { id: string; at: number; seq: number }
type Fallback = 'attention' | 'done' | null

export type AttentionSoundDetail = {
  source: 'direct-chat'
  sessionId: string
  kind: 'approval' | 'complete'
  requestId: string | number | undefined
  signal: AbortSignal
}

// Publish actionable direct-chat permissions into DSH's native uiSession pendingInteraction
// channel so skin/sound plugins (including unpatched EVA) observe approvals natively.
export function createNativeApprovalBridge(publish: PublishApproval) {
  const active = new Map<string, () => void>()
  return {
    sync(items?: readonly ApprovalTask[] | null) {
      const live = new Set<string>()
      for (const item of items ?? []) {
        if (item.state !== 'attention' || !Array.isArray(item.permissions)) continue
        const permissions: NonNullable<ApprovalTask['permissions']> = item.permissions
        for (const permission of permissions) {
          if (!permission?.id || !permission.options?.length) continue
          const key = `direct-chat:approval:${item.id}:${permission.id}`
          live.add(key)
          if (active.has(key)) continue
          const remove = publish({
            key,
            kind: 'approval',
            sessionId: `direct-chat:${item.id}:${permission.id}`,
            answerable: true,
          }, async () => {})
          active.set(key, remove)
        }
      }
      for (const [key, remove] of active) {
        if (live.has(key)) continue
        active.delete(key)
        try { remove() } catch {}
      }
    },
    dispose() {
      for (const remove of active.values()) {
        try { remove() } catch {}
      }
      active.clear()
    },
  }
}

// A sound provider claims a notification synchronously with preventDefault().
// The signal expires when the request resolves or the producing session changes state.
export function createAttentionSounds(
  events: Pick<EventTarget, 'dispatchEvent'>,
  { nativeApprovalClaimed }: { nativeApprovalClaimed?: () => boolean } = {},
) {
  const pending = new Map<string, AbortController>()
  const activeCompletes = new Map<string, string>()
  let previous = new Map<string, string>()
  let lastCompletedSeq = 0
  return (tasks: readonly SoundTask[], { completed }: { completed?: Completion | null } = {}): Fallback => {
    const current = new Map<string, string>()
    const live = new Set<string>()
    let fallback: Fallback = null
    const notify = (id: string, kind: AttentionSoundDetail['kind'], requestId: AttentionSoundDetail['requestId']) => {
      const key = JSON.stringify([id, kind, requestId])
      live.add(key)
      if (pending.has(key)) return
      const controller = new AbortController()
      pending.set(key, controller)
      if (kind === 'complete') activeCompletes.set(id, key)
      if (kind === 'approval' && nativeApprovalClaimed?.()) return
      const detail: AttentionSoundDetail = { source: 'direct-chat', sessionId: id, kind, requestId, signal: controller.signal }
      if (events.dispatchEvent(new CustomEvent('direct-chat:attention-sound', { detail, cancelable: true }))) {
        if (kind === 'approval') fallback = 'attention'
        else fallback ??= 'done'
      }
    }
    for (const item of tasks) {
      if (item.kind !== 'direct') continue
      const last = previous.get(item.id)
      current.set(item.id, item.state)
      if (item.state === 'attention') {
        for (const permission of item.permissions) {
          if (permission.options?.length) notify(item.id, 'approval', permission.id)
        }
        if (item.elicitations.length && !item.permissions.length && last !== 'attention') fallback = 'attention'
      }
      if (item.state === 'done') {
        if (last === 'running' || last === 'attention') notify(item.id, 'complete', item.updatedAt)
        else if (last === 'done') live.add(JSON.stringify([item.id, 'complete', item.updatedAt]))
      }
    }
    if (completed?.id && completed.seq > lastCompletedSeq) {
      lastCompletedSeq = completed.seq
      const state = current.get(completed.id)
      if (state !== 'running' && state !== 'attention') notify(completed.id, 'complete', completed.at)
    }
    for (const [id, key] of activeCompletes) {
      const state = current.get(id)
      if (state === 'running' || state === 'attention') activeCompletes.delete(id)
      else live.add(key)
    }
    for (const [key, controller] of pending) {
      if (live.has(key)) continue
      controller.abort()
      pending.delete(key)
    }
    previous = current
    return fallback
  }
}
