import type { connect } from './cli-wire.mjs'
import type { CodexCommand } from './codex-commands.mjs'

type Wire = Pick<ReturnType<typeof connect>, 'request'>
type Server = { name?: string; runtimeStatus: string; authStatus: string; tools?: unknown }
export type GoalCommand = Extract<CodexCommand, { name: 'goal' }>

export async function listCodexMcp(wire: Wire, threadId?: string) {
  const rows = []
  const connectionStates = new Set(['notStarted', 'starting', 'connected', 'authenticationRequired', 'failed', 'cancelled', 'disabled'])
  const authStates = new Set(['unsupported', 'notLoggedIn', 'bearerToken', 'oAuth', 'oauth'])
  const seen = new Set()
  let cursor: string | undefined
  do {
    const page = await wire.request('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly', cursor }) as { data?: Server[]; nextCursor?: string }
    if (!Array.isArray(page?.data)) throw new Error('Codex returned invalid MCP status')
    for (const server of page.data) {
      if (typeof server?.name !== 'string' || !server.name.trim()) continue
      const name = server.name.replace(/[^\p{L}\p{N}_.:-]+/gu, ' ').trim().slice(0, 120)
      if (!name) continue
      const values = []
      if (connectionStates.has(server.runtimeStatus)) values.push(server.runtimeStatus)
      if (authStates.has(server.authStatus)) values.push(server.authStatus)
      if (server.tools && typeof server.tools === 'object' && !Array.isArray(server.tools)) values.push(`${Object.keys(server.tools).length} tools`)
      rows.push(`- ${name}${values.length ? ` · ${values.join(' · ')}` : ''}`)
    }
    cursor = page.nextCursor
    if (seen.has(cursor)) throw new Error('Codex repeated an MCP status page')
    seen.add(cursor)
  } while (cursor)
  return rows.length ? `MCP servers\n\n${rows.join('\n')}` : 'No MCP servers configured.'
}

export async function codexGoalStatus(wire: Wire, threadId: string | undefined, goals: boolean, command: GoalCommand) {
  const { action } = command
  const { objective, status } = action === 'set' ? command : { objective: undefined, status: undefined }
  if (!goals) throw new Error('Codex goals are disabled for this conversation')
  const result = await wire.request(`thread/goal/${action}`, { threadId, objective, status }) as {
    cleared?: boolean; goal?: { threadId: string; objective: string; status: string; tokensUsed: number; tokenBudget?: number }
  }
  if (action === 'clear') return result?.cleared === true ? 'Goal cleared.' : 'No goal is set.'
  const goal = result?.goal
  if (!goal && action === 'get') return 'No goal is set.'
  if (!goal || goal.threadId !== threadId || typeof goal.objective !== 'string' ||
      !['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'].includes(goal.status)) {
    throw new Error('Codex returned an invalid goal')
  }
  const tokens = Number.isSafeInteger(goal.tokensUsed) && goal.tokensUsed >= 0
    ? `\n\nTokens used: ${goal.tokensUsed}${Number.isSafeInteger(goal.tokenBudget) ? ` / ${goal.tokenBudget}` : ''}` : ''
  return `Goal (${goal.status})\n\n${goal.objective}${tokens}`
}
