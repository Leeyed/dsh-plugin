import type { SessionPendingInteractionBase, SessionStatus } from '@deepseek-ai/dsh-client-ui-session/client'
import type { DirectStatus } from './direct-status-store.mts'
import { engineLabel } from './engine-catalog.mts'
import { petTerminalKey, type createNativeFailures } from './pet-failures.mts'
import type { buildPetTaskEntries } from './pet-task-entries.mts'
import type { HostRow } from './sidebar-history.mts'

type TaskItem = NonNullable<Parameters<typeof buildPetTaskEntries>[0]>
type NativeItem = Extract<TaskItem, { kind: 'native' }>
type NativePending = NonNullable<NativeItem['nativePending']>
type Interaction = Pick<SessionPendingInteractionBase, 'key' | 'kind'>
type NativeRow = Pick<HostRow, 'id' | 'title' | 'archived' | 'blank' | 'pendingInteraction' | 'running' | 'completed'> & {
  displayTitle?: string; updatedAt?: number; retainedBy?: { mainView?: number } | null
}
export type NativeSessions = { byId: Readonly<Record<string, NativeRow | null | undefined>> }
export type NativeStatus = Partial<Pick<SessionStatus, 'running' | 'completionUnread'>> & { pendingInteraction?: Interaction }
type TaskData = {
  direct: readonly DirectStatus[]
  native: NativeSessions
  live: NativeSessions
  status: Pick<ReadonlyMap<string, NativeStatus>, 'get'>
  archived?: readonly string[]
  engines: Parameters<typeof engineLabel>[0]
  failures: ReturnType<ReturnType<typeof createNativeFailures>['getSnapshot']>
}
export type PetTask = {
  key: string; title: string; source: string; state: DirectStatus['state']; updatedAt: number; error?: string; revision?: number
} & (NativeItem | (Extract<TaskItem, { kind: 'direct' }> & { engine: string }))

// The host exposes a base interaction. Unknown kinds still count as attention,
// but only these shapes have actions understood by buildPetTaskEntries.
function petInteraction(value: Interaction | null): NativePending | null {
  if (!value) return null
  if (value.kind === 'plan-review') return { kind: value.kind, key: value.key }
  return isAnswerable(value) ? value : null
}

function isAnswerable(value: Interaction): value is Exclude<NativePending, { kind: 'plan-review' }> {
  if (!('answer' in value) || typeof value.answer !== 'function') return false
  if (value.kind === 'approval') {
    return (!('callId' in value) || value.callId == null || typeof value.callId === 'string') &&
      (!('toolName' in value) || value.toolName === undefined || typeof value.toolName === 'string')
  }
  if (value.kind !== 'question' || !('questions' in value)) return false
  if ('cancel' in value && value.cancel !== undefined && typeof value.cancel !== 'function') return false
  return Array.isArray(value.questions) && value.questions.every((q: unknown) => (
    q == null || (typeof q === 'object' &&
      (!('id' in q) || q.id === undefined || typeof q.id === 'string') &&
      (!('question' in q) || q.question === undefined || typeof q.question === 'string') &&
      (!('detail' in q) || q.detail === undefined || typeof q.detail === 'string'))
  ))
}

const rank = { attention: 0, error: 1, running: 2, done: 3 }

export function sessionPetTasks({ direct, native, live, status, archived, engines, failures }: TaskData) {
  const items: PetTask[] = []
  for (const item of direct) {
    const source = engineLabel(engines, item.engine)
    items.push({
      key: `direct:${item.id}`, id: item.id, kind: 'direct', engine: item.engine,
      title: item.title || source, source, state: item.state, error: item.error, updatedAt: item.updatedAt || 0,
      permissions: Array.isArray(item.permissions) ? item.permissions : [],
      elicitations: Array.isArray(item.elicitations) ? item.elicitations : [],
    })
  }
  const byId = live?.byId && Object.keys(live.byId).length > 0 ? live.byId : (native?.byId ?? {})
  const archivedIds = new Set(archived)
  for (const row of Object.values(byId)) {
    if (!row || row.archived || (row.blank && !failures.has(row.id)) || archivedIds.has(row.id)) continue
    const current = status?.get(row.id)
    const pending = current?.pendingInteraction ?? null
    const failure = failures.get(row.id)
    const state = (pending ?? row.pendingInteraction) ? 'attention'
      : failure ? 'error'
      : (current?.running ?? row.running) ? 'running'
      : (current?.completionUnread ?? row.completed) ? 'done' : null
    if (!state) continue
    items.push({
      key: `native:${row.id}`, id: row.id, kind: 'native', title: row.displayTitle || row.title || 'DSH',
      source: 'DSH', state, updatedAt: row.updatedAt || 0, nativePending: petInteraction(pending),
      error: failure?.message, revision: failure?.revision,
    })
  }
  return items.sort((a, b) => (rank[a.state] - rank[b.state]) || (b.updatedAt - a.updatedAt))
}

export function sessionPetCounts(tasks: readonly PetTask[], seen: ReadonlySet<string>) {
  const counts = { running: 0, attention: 0, error: 0, unseenError: 0, done: 0, unseenDone: 0 }
  for (const item of tasks) {
    if (item.state === 'running') counts.running++
    else if (item.state === 'attention') counts.attention++
    else if (item.state === 'error') {
      counts.error++
      const key = petTerminalKey(item)
      if (key !== null && !seen.has(key)) counts.unseenError++
    } else if (item.state === 'done') {
      counts.done++
      if (!seen.has(item.key)) counts.unseenDone++
    }
  }
  return counts
}
