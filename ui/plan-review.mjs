const approveValues = new Set(['approve', 'implement'])
const reviseValues = new Set(['revise', 'stay'])

function schemaOption(option) {
  return { value: option.const, label: option.title || option.const, description: option.description }
}

export function elicitationPlanReview(request) {
  if (request.kind !== 'plan-review') return null
  const properties = request.requestedSchema?.properties
  const decision = properties?.decision
  if (!Array.isArray(decision?.oneOf) || decision.oneOf.length !== 2) return null
  const approve = decision.oneOf.find(option => approveValues.has(option?.const))
  const revise = decision.oneOf.find(option => reviseValues.has(option?.const))
  if (!approve || !revise) return null

  const legacyClaude = approve.const === 'approve' && revise.const === 'revise'
  const planText = typeof request.planText === 'string' ? request.planText.trim() : ''
  const description = typeof decision.description === 'string' ? decision.description : ''
  const markdown = planText || (legacyClaude ? description.trim() : '')
  return {
    title: decision.title || request.message,
    description: legacyClaude || description === markdown ? '' : description,
    markdown,
    approve: schemaOption(approve),
    revise: schemaOption(revise),
    supportsFeedback: properties.decision_other?.type === 'string',
  }
}

export function planReviewQuestion(plan, title) {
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

export function planReviewContent(plan, value, feedback) {
  const note = plan.supportsFeedback && value === plan.revise.value ? feedback?.trim() : ''
  return { decision: value, ...(note ? { decision_other: note } : {}) }
}
