import { CANCELLED, type CliTurn } from './cli-turn-session.mjs'
import type { ClaudeStreamTurn } from './claude-stream.mjs'
import { redactClaudeError } from './claude-retry.mjs'

type Result = { stop_reason?: unknown; subtype?: unknown; is_error?: unknown; errors?: unknown; result?: unknown }
type Turn = Pick<CliTurn, 'result' | 'cancelled'> & Pick<ClaudeStreamTurn, 'hasText' | 'claudeError'>

export function settleClaudeResult(message: Result, turn: Turn, publishFinalText: (text: unknown) => void) {
  if (turn.cancelled) return turn.result.resolve(CANCELLED)
  if (message.stop_reason === 'max_tokens' || message.stop_reason === 'refusal') return turn.result.resolve({ stopReason: message.stop_reason })
  if (message.subtype === 'error_max_turns') return turn.result.resolve({ stopReason: 'max_turn_requests' })
  if (message.is_error || message.subtype !== 'success') {
    const errors: unknown[] = Array.isArray(message.errors) ? message.errors : []
    const details = [turn.claudeError, ...errors, message.result].filter((v): v is string => typeof v === 'string' && !!v.trim())
    const reason = redactClaudeError([...new Set(details.map(v => redactClaudeError(v.trim())))].join(' · '))
    return turn.result.reject(new Error(reason || 'Claude Code turn failed'))
  }
  if (!turn.hasText) publishFinalText(message.result)
  turn.result.resolve({ stopReason: 'end_turn' })
}
