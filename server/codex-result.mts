import type { elicitationPrompt } from './cli-prompts.mjs'
import { CANCELLED, type CliTurn } from './cli-turn-session.mjs'
import type { codexLiveUsage } from './codex-live-usage.mjs'
import type { codexStream } from './codex-stream.mjs'
import { codexPlanConfirmationRequest } from './elicitation.mjs'

type Usage = Pick<ReturnType<typeof codexLiveUsage>, 'flush' | 'finishSegment' | 'publishFooter'>
type StreamTurn = Parameters<ReturnType<typeof codexStream>['content']>[2]
type Turn = Pick<CliTurn, 'result' | 'finished' | 'cancelled'> & Parameters<Usage['flush']>[0] &
  Pick<StreamTurn, 'command' | 'compactionItem' | 'reviewText' | 'reviewOutput' | 'planText' | 'items' | 'streamed'> & {
    starting?: { id?: string }
    commandError?: unknown
  }
type NativeTurn = { status?: unknown; error?: unknown }
type ErrorFields = { codexErrorInfo?: unknown; message?: unknown; additionalDetails?: unknown }
type TextItem = { type: 'text'; text: string; text_elements: [] }

type Dependencies<T extends Turn> = Parameters<typeof codexStream>[0] & {
  usage: Usage
  elicitations: Pick<ReturnType<typeof elicitationPrompt>, 'ask'>
  isPlanMode: () => boolean
  switchToDefault: () => Promise<void>
  startTurn: (turn: T, input: TextItem[]) => Promise<void>
  interrupt: (turn: T) => Promise<void>
}

export function codexResult<T extends Turn>({
  usage, publish, update, elicitations, isPlanMode, switchToDefault, startTurn, interrupt,
}: Dependencies<T>): (nativeTurn: NativeTurn, turn: T) => void {
  return (nativeTurn, turn) => {
    const { status } = nativeTurn
    const error = (nativeTurn.error ?? turn.commandError) as ErrorFields | null | undefined
    if (turn.compactionItem) {
      publish({ sessionUpdate: 'tool_call_update', toolCallId: turn.compactionItem,
        title: 'Compact context',
        status: status === 'completed' && !error && !turn.cancelled ? 'completed' : 'failed' })
    }
    usage.flush(turn)
    if (turn.cancelled || status === 'interrupted') {
      turn.finished = true
      turn.result.resolve(CANCELLED)
    } else if (status === 'completed' && (!turn.command || !error)) {
      usage.finishSegment(turn, Boolean(error))
      if (turn.command === 'review' && !turn.reviewText) update('agent_message_chunk', turn.reviewOutput)
      if (!(isPlanMode() && typeof turn.planText === 'string' && turn.planText.trim().length > 0)) {
        usage.publishFooter(turn)
        turn.finished = true
        turn.result.resolve({ stopReason: 'end_turn' })
        return
      }
      turn.awaitingPlanDecision = true
      elicitations.ask(`plan-${turn.id}`, codexPlanConfirmationRequest(turn.planText), async response => {
        turn.awaitingPlanDecision = false
        if (turn.cancelled) {
          turn.finished = true
          turn.result.resolve(CANCELLED)
          return
        }
        const content = response?.content && typeof response.content === 'object'
          ? response.content as Record<string, unknown> : {}
        const feedback = response?.action === 'accept' && typeof content.decision_other === 'string' ? content.decision_other.trim() : ''
        const implement = response?.action === 'accept' && content.decision === 'implement' && !feedback
        if (!implement && !feedback) {
          usage.publishFooter(turn)
          turn.finished = true
          turn.result.resolve({ stopReason: 'end_turn' })
          return
        }
        turn.id = undefined
        turn.starting = undefined
        turn.planText = undefined
        turn.items.clear()
        turn.streamed.clear()
        turn.reviewText = false
        try {
          if (implement) await switchToDefault()
          if (turn.cancelled) {
            turn.finished = true
            turn.result.resolve(CANCELLED)
            return
          }
          const text = implement ? 'Implement the plan.' : feedback
          await startTurn(turn, [{ type: 'text', text, text_elements: [] }])
          if (turn.cancelled) await interrupt(turn)
        } catch (err) {
          turn.finished = true
          turn.result.reject(err)
        }
      })
    } else if (error?.codexErrorInfo === 'contextWindowExceeded') {
      turn.finished = true
      turn.result.resolve({ stopReason: 'max_tokens' })
    } else {
      turn.finished = true
      const detail = typeof error?.message === 'string' && error.message.trim()
        ? error.message.trim()
        : typeof error?.additionalDetails === 'string' && error.additionalDetails.trim()
          ? error.additionalDetails.trim()
          : ''
      const prefix = turn.command === 'compact' ? 'Codex context compaction failed'
        : turn.command === 'review' ? 'Codex review failed' : 'Codex turn failed'
      turn.result.reject(new Error(detail ? `${prefix}: ${detail}` : prefix))
    }
  }
}
