import type { approvalPrompt, elicitationPrompt, NativePromptId } from './cli-prompts.mjs'
import { codexMcpElicitationRequest, codexUserInputRequest, codexUserInputResponse } from './elicitation.mjs'

type Params = Record<string, unknown> & { availableDecisions?: readonly unknown[] | string | null }
type Frame = { id: NativePromptId; method: string; params?: Params }
type Items = ReadonlyMap<unknown, unknown>
type Item = { command?: unknown; changes?: readonly { path: unknown }[] | null }
type Turn = { id?: string; cancelled?: boolean; finished?: boolean; items?: Items }
type Options = {
  send(frame: Record<string, unknown>): void
  getTurn(): Turn | undefined
  getThreadId(): string | undefined
  ownsSubagent(id: unknown): Promise<boolean>
  getSubagentItems(id: unknown): Items | undefined
  approvals: Pick<ReturnType<typeof approvalPrompt>, 'ask'>
  elicitations: Pick<ReturnType<typeof elicitationPrompt>, 'ask'>
}

export function codexControlRequests({ send, getTurn, getThreadId, ownsSubagent, getSubagentItems, approvals, elicitations }: Options) {
  return async function onRequest({ id, method, params = {} }: Frame, turn?: Turn): Promise<void> {
    const respond = (result: Record<string, unknown>) => send({ id, result })
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      const allowed = params.availableDecisions ?? ['accept', 'decline', 'cancel']
      const reject = allowed.includes('decline') ? 'decline' : 'cancel'
      if (!turn?.id || turn.cancelled || turn.finished || !allowed.includes('accept')) {
        respond({ decision: reject })
        return
      }
      const isRoot = params.threadId === getThreadId()
      const valid = isRoot ? params.turnId === turn.id : await ownsSubagent(params.threadId)
      const item = (isRoot ? turn.items : getSubagentItems(params.threadId))?.get(params.itemId) as Item | undefined
      const command = params.command ?? item?.command
      const paths = item?.changes?.map(change => change.path)
      const title = command ?? (paths?.length
        ? `Apply file changes to ${paths.join(', ')}`
        : params.grantRoot ? `Apply file changes under ${params.grantRoot}` : 'Apply file changes')
      const rawInput = {
        command, paths, cwd: params.cwd, reason: params.reason, grantRoot: params.grantRoot,
        network: params.networkApprovalContext, permissions: params.additionalPermissions,
      }
      if (!valid || getTurn() !== turn || turn.cancelled || turn.finished || !(command || paths?.length || params.grantRoot)) {
        respond({ decision: reject })
        return
      }
      approvals.ask(id, { title, rawInput }, accepted => respond({ decision: accepted ? 'accept' : reject }))
    } else if (method === 'item/permissions/requestApproval') {
      respond({ permissions: {}, scope: 'turn' })
    } else if (method === 'item/tool/requestUserInput') {
      const valid = Boolean(turn && !turn.cancelled && !turn.finished && getTurn() === turn &&
        params.threadId === getThreadId() && params.turnId === turn.id && Array.isArray(params.questions) && params.questions.length)
      if (!valid) {
        respond({ answers: {} })
        return
      }
      elicitations.ask(id, codexUserInputRequest(params), response => respond(codexUserInputResponse(params, response)))
    } else if (method === 'mcpServer/elicitation/request') {
      const valid = Boolean(turn && !turn.cancelled && !turn.finished && getTurn() === turn &&
        params.threadId === getThreadId() && (!params.turnId || params.turnId === turn.id))
      if (!valid) {
        respond({ action: 'decline', content: null, _meta: null })
        return
      }
      elicitations.ask(id, codexMcpElicitationRequest(params), response => respond({
        action: response?.action ?? 'decline',
        content: response?.action === 'accept' ? (response.content ?? {}) : null,
        _meta: null,
      }))
    } else {
      send({ id, error: { code: -32601, message: 'Unsupported app-server request' } })
    }
  }
}
