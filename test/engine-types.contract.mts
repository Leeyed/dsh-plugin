import type { EngineDefinition, EngineEmit, EngineSession, PermissionEngineDefinition } from 'dsh-direct-chat/engine-types'
import type { engine as claude } from '../engines/claude.mjs'
import type { engine as codex } from '../engines/codex.mjs'

declare const claudeAdapter: typeof claude
claudeAdapter.start satisfies PermissionEngineDefinition['start']
claudeAdapter.fork satisfies NonNullable<PermissionEngineDefinition['fork']>
claudeAdapter.terminalResumeArgs satisfies NonNullable<EngineDefinition['terminalResumeArgs']>
declare const codexAdapter: typeof codex
codexAdapter.start satisfies PermissionEngineDefinition['start']
codexAdapter.fork satisfies NonNullable<PermissionEngineDefinition['fork']>

// Type-only regression probes; this file is checked with noEmit, never executed.
declare const emit: EngineEmit
declare const session: EngineSession
emit('update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } })
// @ts-expect-error: a text chunk requires actual text
emit('update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text' } } })
// @ts-expect-error: events cannot borrow another event's payload
emit('permission', { messages: [] })
// @ts-expect-error: steering is optional; a caller must check before invoking it
session.steer('next', [], () => {})
// @ts-expect-error: a start result must implement the full base lifecycle
const incomplete: EngineDefinition = { id: 'invalid', label: 'Invalid', start: () => ({ id: 'id' }) }

const cannotAsk: EngineDefinition['start'] = ({ emit }) => {
  // @ts-expect-error: ordinary engines cannot emit an unanswerable permission prompt
  emit('permission', { toolCall: { toolCallId: 'tool' }, options: [] })
  return session
}
// @ts-expect-error: a permission-capable engine must return a defined approval handler
const missingApproval: PermissionEngineDefinition['start'] = () => session
const canAsk: PermissionEngineDefinition['start'] = ({ emit }) => ({
  ...session,
  async prompt() { emit('permission', { toolCall: { toolCallId: 'tool' }, options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }] }) },
  async approve(_toolCallId, _optionId) {},
})
