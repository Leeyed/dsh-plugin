/**
 * Adapters normalizing Codex and Claude interactive question / elicitation
 * requests into the shared JSON-Schema elicitation shape consumed by the UI.
 */

import type { ElicitationResponse } from './cli-prompts.mjs'

type Row = Record<string, unknown>
type Input = Row | null | undefined
type Response = ElicitationResponse | null | undefined
type Choice = { const: string; title: string; description?: string; preview?: string }
type Property = { type: 'string' | 'array'; title: string; header?: string; format?: string; oneOf?: Choice[]; items?: { type: 'string'; anyOf: Choice[] } }

function row(value: unknown): Input {
  return value && typeof value === 'object' ? value as Row : undefined
}

function rows(value: unknown): Input[] {
  return Array.isArray(value) ? value.map(row) : []
}

function codexQuestionKey(q: Input, index: number) {
  return typeof q?.id === 'string' && q.id ? q.id : `q${index + 1}`
}

function firstLineMessage(items: Input[], key: 'question' | 'header') {
  for (const item of items) {
    const value = item?.[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function normalizedTextList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter(v => typeof v === 'string').map(v => v.trim()).filter(Boolean)
  }
  return typeof value === 'string' && value.trim() ? [value.trim()] : []
}

type QuestionRules = {
  idFor(q: Input, index: number): string
  multiFor(q: Input): boolean
  otherFor(q: Input, choices: Choice[]): boolean
}

function buildQuestionProperties(items: Input[], { idFor, multiFor, otherFor }: QuestionRules) {
  const properties: Record<string, Property> = {}
  const required: string[] = []
  for (const [index, q] of items.entries()) {
    const key = idFor(q, index)
    if (!key) continue
    const title = String(q?.question || q?.header || key)
    const header = typeof q?.header === 'string' && q.header.trim() ? q.header.trim() : undefined
    const options = rows(q?.options).filter((opt): opt is Row & { label: string } => typeof opt?.label === 'string' && !!opt.label)
    const choices = options.map(opt => ({
      const: opt.label,
      title: opt.label,
      ...(typeof opt.description === 'string' && opt.description.trim() ? { description: opt.description.trim() } : {}),
      ...(typeof opt.preview === 'string' && opt.preview ? { preview: opt.preview } : {}),
    }))
    const secret = q?.isSecret ? { format: 'password' } : {}
    if (choices.length && multiFor(q)) {
      properties[key] = {
        type: 'array',
        ...secret,
        title,
        ...(header ? { header } : {}),
        items: { type: 'string', anyOf: choices },
      }
    } else if (choices.length) {
      properties[key] = {
        type: 'string',
        ...secret,
        title,
        ...(header ? { header } : {}),
        oneOf: choices,
      }
    } else {
      properties[key] = {
        type: 'string',
        title,
        ...(header ? { header } : {}),
        ...secret,
      }
    }
    if (otherFor(q, choices)) {
      properties[`${key}_other`] = { type: 'string', title: 'Other', ...secret }
    }
    required.push(key)
  }
  return { properties, required }
}

/** Build a form elicitation request from Codex `item/tool/requestUserInput` params. */
export function codexUserInputRequest(params: Input) {
  const questions = rows(params?.questions)
  const { properties, required } = buildQuestionProperties(questions, {
    idFor: codexQuestionKey,
    multiFor: () => false,
    otherFor: (q, choices) => Boolean(q?.isOther && choices.length),
  })
  return {
    mode: 'form',
    message: firstLineMessage(questions, 'question') || firstLineMessage(questions, 'header'),
    requestedSchema: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
    },
  }
}

/** Convert an elicitation response back into a Codex `ToolRequestUserInputResponse`. */
export function codexUserInputResponse(params: Input, response: Response) {
  const content = row(response?.content)
  if (response?.action !== 'accept' || !content) {
    return { answers: {} }
  }
  const questions = rows(params?.questions)
  const answers: Record<string, { answers: string[] }> = {}
  for (const [index, q] of questions.entries()) {
    const key = codexQuestionKey(q, index)
    const other = normalizedTextList(content[`${key}_other`])
    const selected = normalizedTextList(content[key])
    const list = [...new Set([...selected, ...other])]
    if (list.length) answers[key] = { answers: list }
  }
  return { answers }
}

/** Normalize Codex `mcpServer/elicitation/request` params into the shared elicitation shape. */
export function codexMcpElicitationRequest(params: Input) {
  const mode = params?.mode === 'url' ? 'url' : 'form'
  return {
    mode,
    message: typeof params?.message === 'string' ? params.message : '',
    ...(typeof params?.serverName === 'string' && params.serverName ? { serverName: params.serverName } : {}),
    ...(mode === 'url'
      ? {
          url: typeof params?.url === 'string' ? params.url : '',
          ...(typeof params?.elicitationId === 'string' && params.elicitationId ? { elicitationId: params.elicitationId } : {}),
        }
      : {
          requestedSchema: params?.requestedSchema && typeof params.requestedSchema === 'object'
            ? params.requestedSchema
            : { type: 'object', properties: {} },
        }),
  }
}

/** Build a form elicitation request from Claude Code `AskUserQuestion` tool input. */
export function claudeAskUserRequest(input: Input) {
  const questions = rows(input?.questions)
  const { properties, required } = buildQuestionProperties(questions, {
    idFor: (_q, index) => `q${index + 1}`,
    multiFor: q => Boolean(q?.multiSelect),
    otherFor: (_q, choices) => choices.length > 0,
  })
  return {
    mode: 'form',
    message: firstLineMessage(questions, 'question') || firstLineMessage(questions, 'header'),
    requestedSchema: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
    },
  }
}

/** Convert an elicitation response into a Claude Code `can_use_tool` control decision. */
export function claudeAskUserDecision(input: Input, toolUseID: unknown, response: Response) {
  if (response?.action !== 'accept') {
    return {
      behavior: 'deny',
      message: response?.action === 'cancel' ? 'Question cancelled' : 'User declined to answer questions',
      ...(toolUseID ? { toolUseID } : {}),
    }
  }
  const questions = rows(input?.questions)
  const content = row(response.content) ?? {}
  const answers: Record<string, string> = {}
  const annotations: Record<string, { preview?: string; notes?: string }> = {}
  for (const [index, q] of questions.entries()) {
    const key = `q${index + 1}`
    const questionKey = typeof q?.question === 'string' ? q.question : ''
    if (!questionKey) continue
    const selected = normalizedTextList(content[key])
    const other = normalizedTextList(content[`${key}_other`])
    const options = rows(q?.options)
    const matchedPreviews = selected
      .map(label => options.find(opt => opt?.label === label)?.preview)
      .filter((preview): preview is string => typeof preview === 'string' && preview.length > 0)
    if (q?.multiSelect) {
      const combined = [...new Set([...selected, ...other])]
      if (combined.length) answers[questionKey] = combined.join(', ')
      if (matchedPreviews.length || (selected.length && other.length)) {
        annotations[questionKey] = {
          ...(matchedPreviews.length ? { preview: matchedPreviews.join('\n\n') } : {}),
          ...(selected.length && other.length ? { notes: other.join(', ') } : {}),
        }
      }
    } else {
      const chosen = selected[0] ?? other[0]
      if (chosen) answers[questionKey] = chosen
      if (matchedPreviews[0] || (selected.length && other.length)) {
        annotations[questionKey] = {
          ...(matchedPreviews[0] ? { preview: matchedPreviews[0] } : {}),
          ...(selected.length && other.length ? { notes: other.join(', ') } : {}),
        }
      }
    }
  }
  return {
    behavior: 'allow',
    updatedInput: {
      ...(input && typeof input === 'object' ? input : {}),
      answers,
      ...(Object.keys(annotations).length ? { annotations } : {}),
    },
    ...(toolUseID ? { toolUseID } : {}),
  }
}

/** Normalize Claude Code `control_request` (`subtype: 'elicitation'`) into the shared shape. */
export function claudeControlElicitationRequest(request: Input) {
  const mode = request?.mode === 'url' ? 'url' : 'form'
  return {
    mode,
    message: typeof request?.message === 'string' ? request.message : '',
    ...(typeof request?.mcp_server_name === 'string' && request.mcp_server_name ? { serverName: request.mcp_server_name } : {}),
    ...(typeof request?.title === 'string' && request.title ? { title: request.title } : {}),
    ...(typeof request?.description === 'string' && request.description ? { description: request.description } : {}),
    ...(mode === 'url'
      ? {
          url: typeof request?.url === 'string' ? request.url : '',
          ...(typeof request?.elicitation_id === 'string' && request.elicitation_id ? { elicitationId: request.elicitation_id } : {}),
        }
      : {
          requestedSchema: request?.requested_schema && typeof request.requested_schema === 'object'
            ? request.requested_schema
            : { type: 'object', properties: {} },
        }),
  }
}

/** Build an interactive plan-review elicitation for Claude Code `ExitPlanMode`. */
export function claudeExitPlanRequest(planText: unknown) {
  const detail = typeof planText === 'string' ? planText.trim() : ''
  return {
    kind: 'plan-review',
    mode: 'form',
    message: 'Review plan before implementation',
    requestedSchema: {
      type: 'object',
      properties: {
        decision: {
          type: 'string',
          title: 'Approve this plan and start implementing?',
          ...(detail ? { description: detail } : {}),
          oneOf: [
            { const: 'approve', title: 'Approve & implement', description: 'Exit plan mode and start implementing.' },
            { const: 'revise', title: 'Keep planning', description: 'Stay in plan mode and revise the plan.' },
          ],
        },
        decision_other: {
          type: 'string',
          title: 'Feedback',
          description: 'Optional requested changes',
        },
      },
      required: ['decision'],
    },
  }
}

/** Convert an interactive plan-review response into a Claude Code `ExitPlanMode` decision. */
export function claudeExitPlanDecision(input: Input, toolUseID: unknown, response: Response) {
  const content = row(response?.content) ?? {}
  const feedback = typeof content.decision_other === 'string' ? content.decision_other.trim() : ''
  if (response?.action === 'accept' && content.decision === 'approve' && !feedback) {
    return {
      behavior: 'allow',
      updatedInput: input && typeof input === 'object' ? input : {},
      ...(toolUseID ? { toolUseID } : {}),
    }
  }
  const message = feedback
    ? `User requested changes to the plan: ${feedback}`
    : response?.action === 'cancel'
      ? 'Plan review cancelled; stay in plan mode.'
      : 'User rejected the plan; stay in plan mode and revise it.'
  return {
    behavior: 'deny',
    message,
    ...(toolUseID ? { toolUseID } : {}),
  }
}

/** Build a post-plan implementation confirmation prompt for Codex Plan mode. */
export function codexPlanConfirmationRequest(planText: string) {
  return {
    kind: 'plan-review',
    planText,
    mode: 'form',
    message: 'Implement the plan?',
    requestedSchema: {
      type: 'object',
      properties: {
        decision: {
          type: 'string',
          title: 'Implement this plan?',
          description: 'Switch back to Default mode and start coding, or stay in Plan mode.',
          oneOf: [
            { const: 'implement', title: 'Yes, implement this plan', description: 'Switch to Default mode and start implementing.' },
            { const: 'stay', title: 'No, stay in Plan mode', description: 'Keep planning without making edits.' },
          ],
        },
        decision_other: {
          type: 'string',
          title: 'Feedback',
          description: 'Optional instructions or revisions',
        },
      },
      required: ['decision'],
    },
  }
}
