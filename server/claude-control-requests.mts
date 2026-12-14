import { claudeToolActivity } from './claude-tool-activity.mjs'
import type { approvalPrompt, elicitationPrompt, NativePromptId } from './cli-prompts.mjs'
import { claudeAskUserDecision, claudeAskUserRequest, claudeControlElicitationRequest, claudeExitPlanDecision, claudeExitPlanRequest } from './elicitation.mjs'

type Input = Record<string, unknown>
type Request = Input & { input?: Input | null }
type Frame = { type: string; request_id: NativePromptId; request?: Request | null }
type Turn = { cancelled?: boolean; finished?: boolean; planFile?: string }
type Options = {
  approvals: Pick<ReturnType<typeof approvalPrompt>, 'ask' | 'forget'>
  elicitations: Pick<ReturnType<typeof elicitationPrompt>, 'ask' | 'forget'>
  send(frame: Record<string, unknown>): void
  readPlan(input: Request['input'], fallback?: string): string
}

export function claudeControlRequests({ approvals, elicitations, send, readPlan }: Options) {
  return function handle(message: Frame, turn?: Turn): boolean {
    const { request_id, request } = message
    if (message.type === 'control_cancel_request') {
      approvals.forget(request_id)
      elicitations.forget(request_id)
      return true
    }
    if (message.type !== 'control_request') return false

    const respond = (response: Record<string, unknown>) => send({
      type: 'control_response', response: { subtype: 'success', request_id, response },
    })
    const active = turn && !turn.cancelled && !turn.finished
    if (request?.subtype === 'can_use_tool') {
      const { input, tool_name, tool_use_id: toolUseID } = request
      const deny = () => respond({ behavior: 'deny', message: 'Permission denied', toolUseID })
      if (!active) deny()
      else if (tool_name === 'AskUserQuestion') {
        elicitations.ask(request_id, claudeAskUserRequest(input), resp => respond(claudeAskUserDecision(input, toolUseID, resp)))
      } else if (tool_name === 'ExitPlanMode') {
        elicitations.ask(request_id, claudeExitPlanRequest(readPlan(input, turn.planFile)), resp => respond(claudeExitPlanDecision(input, toolUseID, resp)))
      } else {
        const activity = claudeToolActivity(tool_name, input)
        const rawInput = { tool: tool_name, input, reason: request.decision_reason }
        const title = input?.command ?? input?.file_path ?? input?.notebook_path ?? request.title ?? tool_name
        approvals.ask(request_id, { title, ...activity, rawInput }, allowed => allowed
          ? respond({ behavior: 'allow', updatedInput: input, toolUseID }) : deny())
      }
    } else if (request?.subtype === 'elicitation') {
      if (!active) respond({ action: 'decline' })
      else elicitations.ask(request_id, claudeControlElicitationRequest(request), resp => respond({
        action: resp?.action ?? 'decline', ...(resp?.action === 'accept' ? { content: resp.content ?? {} } : {}),
      }))
    } else {
      send({ type: 'control_response', response: { subtype: 'error', request_id, error: 'Unsupported Claude control request' } })
    }
    return true
  }
}
