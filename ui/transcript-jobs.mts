import { isBackgroundTool } from '../shared/background-tool.mjs'
import type { Message, Tool } from './session-events.mts'

const pending = (tool: Tool) => tool.status === 'pending' || tool.status === 'in_progress'
const runningCommand = (tool: Tool) => pending(tool) && (tool.kind === 'execute' || Boolean(tool.execution))

// The existing cancel endpoint stops a turn, not an arbitrary task.
export function soleForegroundJob(live: readonly Tool[], id: string) {
  const active = live.filter(pending)
  return active.length === 1 && active[0].toolCallId === id && runningCommand(active[0]) && !isBackgroundTool(active[0])
}

export function transcriptJobs(live: readonly Tool[], messages: readonly Message[], previous?: ReadonlyMap<string, Tool>) {
  const jobs = new Map<string, Tool>()
  for (const tool of live) {
    const key = tool.toolCallId ?? `live-${jobs.size}`
    if (runningCommand(tool) || isBackgroundTool(tool) || previous?.has(key)) {
      jobs.set(key, tool)
    }
  }
  for (const message of messages) {
    if (!message.tools) continue
    for (const tool of message.tools) {
      const key = tool?.toolCallId
      if (!key || jobs.has(key)) continue
      const observed = previous?.get(key)
      if (!observed && !runningCommand(tool) && !isBackgroundTool(tool)) continue
      // A folded row only supplies status; keep the output already shown in the jobs panel.
      jobs.set(key, observed && message.activityRef && !tool.execution ? { ...observed, ...tool } : tool)
    }
  }
  return jobs
}
