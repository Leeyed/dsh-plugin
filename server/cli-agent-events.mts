import type { EngineEmit, EngineEvents } from '../engines/types.mjs'

type Emit = EngineEmit<'agent'>
type Agent = EngineEvents['agent']

function agentUpdates(emit: Emit, defaultName: string) {
  const agents = new Map<string, Agent>()
  return (id: unknown, status?: string, name?: string, detail?: unknown) => {
    if (typeof id !== 'string' || !id || !status) return
    const previous = agents.get(id)
    const next: Agent = { id, status, name: name || previous?.name || defaultName }
    if (typeof detail === 'string' && detail.trim()) next.detail = detail
    else if (status === previous?.status && previous.detail) next.detail = previous.detail
    if (status === previous?.status && next.name === previous.name && next.detail === previous.detail) return
    agents.set(id, next)
    emit('agent', next)
  }
}

const codexStatuses = new Map(Object.entries({
  pendingInit: 'queued', running: 'running', interrupted: 'interrupted', completed: 'completed',
  errored: 'failed', shutdown: 'interrupted', notFound: 'failed',
}))
const activities = new Map(Object.entries({ started: 'running', completed: 'completed', interrupted: 'interrupted' }))
type CodexItem = {
  type?: string; agentThreadId?: string; kind?: string; agentPath?: string
  agentsStates?: Record<string, { status?: string; message?: unknown } | null>
}

export function codexAgentEvents(emit: Emit, remember: (id: string | undefined) => void) {
  const report = agentUpdates(emit, 'Codex agent')
  const active = new Map<string, string>()
  function onItem(item?: CodexItem) {
    if (item?.type === 'subAgentActivity') {
      remember(item.agentThreadId)
      report(item.agentThreadId, activities.get(item.kind ?? ''), item.agentPath)
      return true
    }
    if (item?.type !== 'collabAgentToolCall') return false
    for (const [id, state] of Object.entries(item.agentsStates ?? {})) {
      remember(id)
      report(id, codexStatuses.get(state?.status ?? ''), undefined, state?.message)
    }
    return true
  }
  // A spawn receipt may be the parent's only update. The child owns its later turn events.
  function onChildTurn(id: string, method: string, turn: {id:string; status?:string}) {
    if (!turn.id) return
    if (method === 'turn/started') {
      active.set(id,turn.id)
      report(id,'running')
    } else if (method === 'turn/completed' && active.get(id) === turn.id) {
      const status = turn.status
      if (status !== 'completed' && status !== 'failed' && status !== 'interrupted') return
      active.delete(id)
      report(id,status)
    }
  }
  return {onItem,onChildTurn}
}

const claudeStatuses = new Map(Object.entries({
  pending: 'queued', running: 'running', paused: 'waiting', completed: 'completed',
  failed: 'failed', killed: 'interrupted', stopped: 'interrupted',
}))
const agentTools = new Set(['Agent', 'Task'])
const settled = new Set(['completed', 'failed', 'interrupted'])
interface Task { id: string; runId?: string; name?: string; status?: string; detail?: string }
type Report = { warning?: string; text?: string }
interface TaskEvent {
  task_id?: string; run_id?: string; tool_use_id?: string; subtype?: string; task_type?: string
  subagent_type?: string; description?: string; status?: string; summary?: string
  patch?: { status?: string; error?: unknown }; handback_report?: Report
}
type Tool = { name?: string; input?: { description?: string; subagent_type?: string } }
type Content = string | { type?: string; text?: string }[]

export function claudeAgentEvents(emit: Emit) {
  const report = agentUpdates(emit, 'Claude agent')
  const tasks = new Map<string, Task>(), byTool = new Map<string | undefined, Task>()

  function reportTask(task: Task, status?: string, detail?: unknown) {
    if (!status || (task.status && settled.has(task.status) && !settled.has(status))) return
    task.status = status
    report(task.id, status, task.name, detail)
  }

  function onTask(message: TaskEvent, tools?: ReadonlyMap<string | undefined, Tool>) {
    const { task_id: id, run_id: runId, tool_use_id: toolId, subtype } = message
    if (!id) return
    let task = tasks.get(id)
    if (subtype === 'task_started') {
      if (runId && task?.runId === runId) return
      const tool = tools?.get(toolId)
      if (!['local_agent', 'remote_agent', 'in_process_teammate'].includes(message.task_type ?? '') &&
          !message.subagent_type && !agentTools.has(tool?.name ?? '')) return
      task = { id, runId, name: message.description || message.subagent_type }
      tasks.set(id, task)
      if (toolId) byTool.set(toolId, task)
      reportTask(task, 'running')
    } else if (task && (!runId || !task.runId || runId === task.runId)) {
      const previous = task.status
      if (subtype === 'task_updated') reportTask(task, claudeStatuses.get(message.patch?.status ?? ''), message.patch?.error)
      else if (subtype === 'task_progress' && task.status === 'running') reportTask(task, 'running', message.summary)
      else if (subtype === 'task_notification') {
        const summary = message.handback_report
        const detail = summary?.text ? [summary.warning, summary.text].filter(Boolean).join('\n') : task.detail || message.summary
        reportTask(task, claudeStatuses.get(message.status ?? ''), detail)
      }
      return !settled.has(previous ?? '') && settled.has(task.status ?? '')
    }
  }

  function onToolResult(block: { tool_use_id?: string; is_error?: boolean; content?: Content },
    output: { agentId?: string; status?: string; handbackReport?: Report; content?: Content } | undefined, tool: Tool) {
    if (!agentTools.has(tool.name ?? '')) return
    let task = byTool.get(block.tool_use_id)
    const status = block.is_error ? 'failed' : output?.status === 'completed' ? 'completed'
      : output?.status === 'async_launched' ? 'running' : undefined
    if (!status) return
    if (!task && typeof output?.agentId === 'string') {
      task = { id: output.agentId, name: tool.input?.description || tool.input?.subagent_type }
      tasks.set(task.id, task)
      byTool.set(block.tool_use_id, task)
    }
    if (!task || tasks.get(task.id) !== task) return
    const summary = output?.handbackReport
    const content = block.is_error ? block.content : output?.content
    const detail = summary?.text ? [summary.warning, summary.text].filter(Boolean).join('\n')
      : typeof content === 'string' ? content
      : Array.isArray(content) ? content.filter(entry => entry.type === 'text').map(entry => entry.text).join('\n') : undefined
    if (detail) task.detail = detail
    if (status !== 'running' || !task.status || task.status === 'running') reportTask(task, status, detail)
  }

  return { onTask, onToolResult }
}
