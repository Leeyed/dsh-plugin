import type { EngineUpdate } from '../engines/types.mjs'
import { appendExecutionText, completeExecution } from './command-execution.mjs'
import { codexCommandActivity, codexExecution, codexFileActivity, codexWebSearchLabel, codexWebSearchTitle } from './codex-tool-activity.mjs'

type Phase = 'commentary' | 'final_answer'
interface Item extends Record<string, unknown> {
  type: string; id: string; phase?: Phase; text?: string; summary?: string[]; review?: string
  status?: string; tool?: string; path?: string; changes?: unknown; commandActions?: unknown; cwd?: string
}
type Params = {
  item?: Item; itemId?: string; delta?: string; stdin?: string
  plan?: { step: string; status: 'inProgress' | 'in_progress' | 'pending' | 'completed' }[]
}
interface Turn {
  id?: string; finished?: boolean; cancelled?: boolean; items: Map<string, Item>; streamed: Set<string | number | undefined>
  command?: string; reviewText?: boolean; reviewOutput?: string; planText?: string; compactionItem?: string
}
type Execution = ReturnType<typeof codexExecution>
type Publish = (event: EngineUpdate & { execution?: Execution }) => void
type Update = (type: 'agent_message_chunk' | 'agent_thought_chunk', text?: string, fields?: { messageId?: string; phase?: Phase }) => void

function toolStatus(started: boolean, status?: string) {
  return started ? 'in_progress' : ['failed', 'declined', 'interrupted'].includes(status ?? '') ? 'failed' : 'completed'
}

export function codexStream({ publish, update }: { publish: Publish; update: Update }) {
  // Preview eviction must not discard ownership of a still-running process.
  const owners = new Map<string, string>()
  const running = new Map<string, { item: Item; execution: Execution }>()
  function finishTurn(turnId: string, completed: boolean) {
    for (const [toolCallId, owner] of owners) {
      if (owner !== turnId) continue
      if (!completed) {
        owners.delete(toolCallId)
        running.delete(toolCallId)
        publish({sessionUpdate:'tool_call_update',toolCallId,status:'failed'})
        continue
      }
      const preview = running.get(toolCallId)
      const execution = { ...preview?.execution, background:true }
      if (preview) preview.execution = execution
      publish({ sessionUpdate:'tool_call_update', toolCallId, status:'in_progress', execution })
    }
  }
  function close() {
    for (const toolCallId of owners.keys()) publish({ sessionUpdate:'tool_call_update', toolCallId, status:'failed' })
    owners.clear()
    running.clear()
  }

  // Shell commands can outlive a turn. Match their output to the recorded owner before applying normal turn gating.
  function command(method: string, params: Params, id: string | undefined, turn?: Turn): boolean {
    const active = turn && !turn.finished && !turn.cancelled && id && id === turn.id
    const input = method === 'item/commandExecution/terminalInteraction'
    if (input || method === 'item/commandExecution/outputDelta') {
      if (params.itemId === undefined) return true
      const original = running.get(params.itemId)
      if (original && (owners.get(params.itemId) === id || (input && active))) {
        const execution = appendExecutionText(original.execution, input ? 'input' : 'output', input ? params.stdin : params.delta)
        if (execution !== original.execution) {
          original.execution = execution
          publish({ sessionUpdate: 'tool_call_update', toolCallId: params.itemId, execution })
        }
      }
      return true
    }
    const { item } = params
    const started = method === 'item/started'
    if (item?.type !== 'commandExecution' || typeof item.id !== 'string' || (!started && method !== 'item/completed')) return false
    const original = running.get(item.id)
    const owner = owners.get(item.id)
    if (owner !== undefined ? owner !== id : !active) return true
    if (started && !active) return true
    const execution = completeExecution(original?.execution, codexExecution(item))
    if (started && turn && id) {
      turn.items.set(item.id, item)
      owners.set(item.id, id)
      running.set(item.id, { item, execution })
      if (running.size > 128) running.delete(running.keys().next().value!)
    } else {
      owners.delete(item.id)
      running.delete(item.id)
    }
    publish({
      sessionUpdate: started ? 'tool_call' : 'tool_call_update', toolCallId: item.id,
      title: execution?.command ?? 'Shell', status: toolStatus(started, item.status),
      ...codexCommandActivity(item.commandActions ?? original?.item.commandActions, item.cwd ?? original?.item.cwd),
      ...(execution && { execution }),
    })
    return true
  }

  function content(method: string, params: Params, turn: Turn) {
    if (method === 'item/agentMessage/delta' || method === 'item/plan/delta' || method === 'item/reasoning/summaryTextDelta') {
      turn.streamed.add(params.itemId)
      if (method === 'item/reasoning/summaryTextDelta') update('agent_thought_chunk', params.delta)
      else {
        if (params.delta) turn.reviewText = true
        if (method === 'item/plan/delta' && typeof params.delta === 'string') turn.planText = (turn.planText ?? '') + params.delta
        update('agent_message_chunk', params.delta, { messageId: params.itemId, phase: params.itemId === undefined ? undefined : turn.items.get(params.itemId)?.phase })
      }
      return
    }
    if (method === 'turn/plan/updated' && Array.isArray(params.plan)) {
      publish({ sessionUpdate: 'plan', entries: params.plan.map(step => ({
        content: step.step, status: step.status === 'inProgress' ? 'in_progress' : step.status, priority: 'medium',
      })) })
      return
    }
    const { item } = params
    const started = method === 'item/started'
    if (!item || (!started && method !== 'item/completed')) return
    if (started && item.type === 'agentMessage') turn.items.set(item.id, item)
    if (turn.command === 'compact' && item.type === 'contextCompaction') {
      turn.compactionItem = item.id
      if (started) publish({ sessionUpdate: 'tool_call', toolCallId: item.id, title: 'Compact context', kind: 'other', status: 'in_progress' })
    }
    if (!started && turn.command === 'review' && item.type === 'exitedReviewMode') turn.reviewOutput = item.review
    if (!started && item.type === 'plan' && typeof item.text === 'string' && item.text) {
      turn.planText = item.text
      if (!turn.streamed.has(item.id)) update('agent_message_chunk', item.text, { messageId: item.id })
    }
    if (!started && !turn.streamed.has(item.id)) {
      if (item.type === 'agentMessage') {
        if (item.text) turn.reviewText = true
        update('agent_message_chunk', item.text, { messageId: item.id, phase: item.phase })
      }
      if (item.type === 'reasoning') update('agent_thought_chunk', item.summary?.join('\n'))
    }
    if (!['fileChange', 'mcpToolCall', 'imageView', 'webSearch'].includes(item.type)) return
    if (started) turn.items.set(item.id, item)
    const original = turn.items.get(item.id)
    let metadata: { kind: string; locations?: { path?: string }[] } = { kind: 'other' }
    let title = item.tool ?? original?.tool ?? 'MCP tool'
    if (item.type === 'fileChange') {
      metadata = codexFileActivity(item.changes ?? original?.changes)
      title = 'File changes'
    } else if (item.type === 'imageView') {
      metadata = { kind: 'read', locations: [{ path: item.path ?? original?.path }] }
      title = 'View image'
    } else if (item.type === 'webSearch') {
      metadata = { kind: 'search' }
      title = codexWebSearchTitle(item, original) ?? codexWebSearchLabel
    }
    publish({ sessionUpdate: started ? 'tool_call' : 'tool_call_update', toolCallId: item.id, title,
      status: toolStatus(started, item.status), ...metadata })
  }
  return { command, content, finishTurn, close }
}
