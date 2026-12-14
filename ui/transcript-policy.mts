import { finalReplyIndex } from '../server/turn-reply.mjs'

// Mirrors DSH's ui-chat transcript presentation policy so Direct Chat follows
// the same General settings (transcriptView, collapseTiming, foldedReplies).

export const TRANSCRIPT_VIEW_MODES = ['compact', 'standard', 'detailed', 'verbose'] as const

type ViewMode = typeof TRANSCRIPT_VIEW_MODES[number]
type Settings = { transcriptView?: string | null; collapseTiming?: string; foldedReplies?: string; performanceUsage?: string }
type ActivityStatus = { kind?: string | null; status?: string | null }
type Message = Parameters<typeof finalReplyIndex>[0][number] & {
  activityRef?: string
  thought?: string; tools?: readonly ActivityStatus[]; plan?: readonly ActivityStatus[]
  steps?: readonly { kind: string; tool?: ActivityStatus }[]
  timestamp?: number; attachments?: readonly unknown[]
}
type Turn = {
  key: number; start: number; end: number; messages: number[]; userIndices: number[]; assistantIndices: number[]
}
type ForkSession = {
  forkTailIndex?: number; archived?: boolean; capabilities?: { readOnly?: boolean }; canFork?: boolean
  forkUnavailableReason?: string; nativeConflict?: boolean; busy?: boolean; error?: string; stopReason?: string
  queue?: readonly unknown[]; permissions?: readonly unknown[]; elicitations?: readonly unknown[]
}
type ForkOptions = { ready: boolean; pending?: string | null; historical?: boolean }
type ForkReason = 'fork_disconnected' | 'fork_archived' | 'fork_read_only' | 'fork_agy_unsupported' | 'fork_unsupported'
  | 'fork_conflict' | 'fork_busy' | 'fork_native_unavailable' | 'fork_old_reply' | 'fork_unsettled'

const LEGACY_MODES: Partial<Record<string, ViewMode>> = { normal: 'standard', expanded: 'verbose' }

const POLICIES = {
  compact: { foldCompletedTurns: true, stepGrouping: 'collapsed', liveProcessDetail: false, settledReasoningPreview: false },
  standard: { foldCompletedTurns: true, stepGrouping: 'collapsed', liveProcessDetail: true, settledReasoningPreview: true },
  detailed: { foldCompletedTurns: true, stepGrouping: 'history', liveProcessDetail: true, settledReasoningPreview: true },
  verbose: { foldCompletedTurns: false, stepGrouping: 'none', liveProcessDetail: false, settledReasoningPreview: true },
} as const

export function transcriptPolicy(value?: Settings | null) {
  const view = value?.transcriptView
  const requested = view == null ? undefined : LEGACY_MODES[view] ?? view
  const mode = TRANSCRIPT_VIEW_MODES.find(mode => mode === requested) ?? 'detailed'
  return {
    mode,
    ...POLICIES[mode],
    collapseTiming: value?.collapseTiming === 'next-input' ? 'next-input' : 'completion',
    foldedReplies: value?.foldedReplies === 'final' ? 'final' : 'all',
    performanceUsage: value?.performanceUsage === 'compact' ? 'compact' : 'detailed',
  } as const
}

// A turn starts at each user message. Leading assistant-only messages form the
// first turn so imported transcripts still fold correctly.
export function groupTranscriptTurns(messages: readonly Message[] = []) {
  const turns: Turn[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message) continue
    let turn = turns.at(-1)
    if (message.role === 'user' || !turn) {
      turn = { key: index, start: index, end: index, messages: [], userIndices: [], assistantIndices: [] }
      turns.push(turn)
    }
    turn.end = index
    turn.messages.push(index)
    if (message.role === 'user') turn.userIndices.push(index)
    else if (message.role === 'assistant') turn.assistantIndices.push(index)
  }
  return turns
}

export function hasTranscriptActivity(message: Message | null | undefined) {
  return Boolean(message && (message.activityRef || message.thought || message.tools?.length || message.plan?.length || message.steps?.length))
}

export function turnHasActivity(turn: Turn, messages: readonly Message[]) {
  return turn.assistantIndices.some(index => hasTranscriptActivity(messages[index]))
}

type CurrentTurn = { busy?: boolean; error?: string; stopReason?: string; permissions?: readonly unknown[]; elicitations?: readonly unknown[] }
export function turnWithoutReply(turn: Turn, messages: readonly Message[], current?: CurrentTurn | null) {
  if (current?.busy || current?.error || current?.stopReason === 'cancelled' || current?.permissions?.length || current?.elicitations?.length) return false
  const unsettled = (item?: ActivityStatus) => Boolean(item?.status && item.status !== 'completed')
  return turn.userIndices.length > 0 && turnHasActivity(turn, messages) && turn.assistantIndices.every(index => {
    const row = messages[index]
    return !row.interrupted && !row.text?.trim() && !row.attachments?.length &&
      !row.tools?.some(unsettled) && !row.plan?.some(unsettled) &&
      !row.steps?.some(step => step?.kind === 'question' || unsettled(step?.tool))
  })
}

export function turnActivitySummary(turn: Turn, messages: readonly Message[]) {
  let tools = 0
  let steps = 0
  for (const index of turn.assistantIndices) {
    const message = messages[index]
    if (Array.isArray(message?.steps) && message.steps.length) {
      steps += message.steps.length
      tools += message.steps.filter((step: { kind: string }) => step?.kind === 'tool').length
    } else {
      tools += message?.tools?.length ?? 0
    }
  }
  return { tools, steps }
}

/**
 * Decide how one turn renders.
 * - override: the user's manual disclosure state for this turn ('open' | 'closed').
 * - open: the effective turn-process disclosure state. `next-input` opens the
 *   newest completed turn by default in history mode.
 * - hideProcess: work-step rows sit behind the turn control.
 * - filterReplies: only the final answer stays visible while the process is hidden.
 */
export function turnPresentation(turn: Turn, index: number, turns: readonly Turn[], messages: readonly Message[],
  { policy, busy, override }: { policy: ReturnType<typeof transcriptPolicy>; busy?: boolean; override?: 'open' | 'closed' }) {
  const hasActivity = turnHasActivity(turn, messages)
  const live = index === turns.length - 1 && Boolean(busy)
  const completed = !live
  const deferCollapse = completed && policy.collapseTiming === 'next-input' && index === turns.length - 1
  const defaultOpen = deferCollapse && policy.stepGrouping === 'history'
  const open = override === 'open' || (override !== 'closed' && defaultOpen)
  const hideProcess = hasActivity && !open && (
    policy.stepGrouping === 'collapsed' || (completed && policy.foldCompletedTurns)
  )
  const filterReplies = hideProcess && completed && policy.foldedReplies === 'final'
  const turnRow = completed && hasActivity
  const liveGroup = live && hasActivity && policy.stepGrouping === 'collapsed'
  const collapsible = turnRow ? policy.foldCompletedTurns : liveGroup
  return { hasActivity, live, completed, deferCollapse, open, hideProcess, filterReplies, turnRow, liveGroup, collapsible }
}

export function turnReplyIndices(turn: Turn, messages: readonly Message[], foldedReplies: 'all' | 'final') {
  const assistants = turn.assistantIndices
  if (foldedReplies !== 'final') return new Set(assistants)
  const finals = assistants.filter(index => messages[index]?.phase === 'final_answer' && messages[index].text?.trim())
  if (finals.length) return new Set(finals)
  const withText = assistants.filter(index => {
    const text = messages[index]?.text
    return typeof text === 'string' && text.trim()
  })
  if (withText.length) return new Set(withText.slice(-1))
  return new Set(assistants.slice(-1))
}

export function turnMessageActions(turn: Turn, messages: readonly Message[], presentation: ReturnType<typeof turnPresentation>,
  firstVisible: number, replies?: ReadonlySet<number> | null) {
  const tail = turn.assistantIndices.at(-1)
  if (!presentation.completed || tail === undefined || messages[tail]?.interrupted) return
  const visible = (index: number) => index >= firstVisible && (!replies || replies.has(index))
  const rowIndex = turn.assistantIndices.findLast(visible)
  if (rowIndex === undefined) return

  return { rowIndex, finalIndex:finalReplyIndex(messages,turn.assistantIndices) }
}

export function messageTimestamp(message?: { timestamp?: unknown; createdAt?: number; updatedAt?: number } | null) {
  const time = message?.timestamp
  return typeof time === 'number' && Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? time : undefined
}

export function forkTranscriptReply(session: ForkSession | null | undefined, turn: Pick<Turn, 'start' | 'end'>,
  actions: ReturnType<typeof turnMessageActions>, { ready, pending, historical }: ForkOptions) {
  if (!actions) return {}
  const tail = session?.forkTailIndex
  // Copy and handoff keep their own reply selection. For a settled legacy reply
  // followed by activity, only the server can confirm the branch point.
  const index = actions.finalIndex ?? (tail !== undefined && tail >= turn.start && tail <= turn.end ? tail : undefined)
  if (index === undefined) return {}
  let reason: ForkReason | undefined
  if (!ready) reason = 'fork_disconnected'
  else if (session?.archived) reason = 'fork_archived'
  else if (session?.capabilities?.readOnly) reason = 'fork_read_only'
  else if (session?.canFork !== true) reason = session?.forkUnavailableReason === 'agy-acp' ? 'fork_agy_unsupported' : 'fork_unsupported'
  else if (session.nativeConflict) reason = 'fork_conflict'
  else if (pending || session.busy || session.queue?.length || session.permissions?.length || session.elicitations?.length) reason = 'fork_busy'
  else if (session.forkUnavailableReason === 'native-history') reason = 'fork_native_unavailable'
  else if (historical || (tail !== undefined && index !== tail)) reason = 'fork_old_reply'
  else if (index !== tail || session.error || session.stopReason === 'cancelled') reason = 'fork_unsettled'
  return { index, reason }
}
