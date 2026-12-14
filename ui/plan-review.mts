const approveValues = new Set(['approve', 'implement'])
const reviseValues = new Set(['revise', 'stay'])

type Option = {const:string;title?:string;description?:string}
type Request = { id?: string; kind?: unknown; message?: unknown; planText?: unknown; requestedSchema?: unknown }
type Plan = NonNullable<ReturnType<typeof elicitationPlanReview>>

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isOption(value: unknown): value is Option {
  return record(value) && typeof value.const === 'string' &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.description === undefined || typeof value.description === 'string')
}

function schemaOption(option:Option) {
  return { value: option.const, label: option.title || option.const, description: option.description }
}

export function elicitationPlanReview(request:Request) {
  if (request.kind !== 'plan-review') return null
  if (!record(request.requestedSchema)) return null
  const properties = request.requestedSchema.properties
  if (!record(properties) || !record(properties.decision)) return null
  const decision = properties.decision
  if (!Array.isArray(decision.oneOf) || decision.oneOf.length !== 2 || !decision.oneOf.every(isOption)) return null
  const approve = decision.oneOf.find(option => approveValues.has(option?.const))
  const revise = decision.oneOf.find(option => reviseValues.has(option?.const))
  if (!approve || !revise) return null

  const legacyClaude = approve.const === 'approve' && revise.const === 'revise'
  const planText = typeof request.planText === 'string' ? request.planText.trim() : ''
  const description = typeof decision.description === 'string' ? decision.description : ''
  const markdown = planText || (legacyClaude ? description.trim() : '')
  return {
    title: typeof decision.title === 'string' && decision.title ? decision.title : typeof request.message === 'string' ? request.message : '',
    description: legacyClaude || description === markdown ? '' : description,
    markdown,
    approve: schemaOption(approve),
    revise: schemaOption(revise),
    supportsFeedback: record(properties.decision_other) && properties.decision_other.type === 'string',
  }
}

export function planReviewQuestion(plan:Plan, title:string) {
  return {
    id: 'decision',
    question: title,
    detail: plan.markdown,
    options: [plan.approve, plan.revise].map(option => ({
      label: option.value,
      ...(option.description ? { description: option.description } : {}),
    })),
    intent: { kind: 'plan-review', approve: plan.approve.value },
  }
}

export function planReviewContent(plan:Plan, value:string, feedback?:string) {
  const note = plan.supportsFeedback && value === plan.revise.value ? feedback?.trim() : ''
  return { decision: value, ...(note ? { decision_other: note } : {}) }
}
