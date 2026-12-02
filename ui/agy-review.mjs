export function isAgyPlanArtifact(artifact) {
  return artifact?.artifactType === 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN' || artifact?.name === 'implementation_plan.md'
}

export function artifactDisplay(artifact, t) {
  const isPlan = isAgyPlanArtifact(artifact)
  const title = artifact?.title || (isPlan ? t('agy.planTitle') : artifact?.name || t('agy.reviewDocument'))
  const subtitle = isPlan
    ? `${t('agy.planDocument')} · ${artifact.name}`
    : `${t('agy.reviewDocument')} · ${artifact.name}`
  const summary = typeof artifact?.summary === 'string' ? artifact.summary.trim() : ''
  return { isPlan, title, subtitle, summary }
}

function messageMentionsArtifact(message, artifact) {
  if (!message || message.role !== 'assistant') return false
  const needles = [artifact.path, artifact.name].filter(Boolean)
  if (typeof message.text === 'string' && needles.some(needle => message.text.includes(needle))) {
    return true
  }
  const matchLocations = locations => Array.isArray(locations) && locations.some(loc => {
    const raw = loc?.path ?? loc?.uri
    return typeof raw === 'string' && needles.some(needle => raw === needle || raw.endsWith('/' + artifact.name) || raw.includes(needle))
  })
  if (Array.isArray(message.tools) && message.tools.some(tool => matchLocations(tool?.locations))) {
    return true
  }
  if (Array.isArray(message.steps) && message.steps.some(step => step?.kind === 'tool' && matchLocations(step.tool?.locations))) {
    return true
  }
  return false
}

export function placeAgyReviewArtifacts(messages, artifacts) {
  const byMessage = new Map()
  const unplaced = []
  if (!Array.isArray(artifacts) || !artifacts.length) return { byMessage, unplaced }
  const rows = Array.isArray(messages) ? messages : []
  let lastAssistant = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]?.role === 'assistant') {
      lastAssistant = i
      break
    }
  }
  for (const artifact of artifacts) {
    let targetIndex = -1
    for (let i = rows.length - 1; i >= 0; i--) {
      if (messageMentionsArtifact(rows[i], artifact)) {
        targetIndex = i
        break
      }
    }
    if (targetIndex < 0) targetIndex = lastAssistant
    if (targetIndex < 0) {
      unplaced.push(artifact)
      continue
    }
    const list = byMessage.get(targetIndex)
    if (list) list.push(artifact)
    else byMessage.set(targetIndex, [artifact])
  }
  return { byMessage, unplaced }
}

export function pendingAgyReviewArtifacts(artifacts, { busy = false, readOnly = false, hasElicitations = false, dismissed = null } = {}) {
  if (busy || readOnly || hasElicitations || !Array.isArray(artifacts) || !artifacts.length) return []
  return artifacts.filter(item => item?.pending === true && dismissed?.[item.path] !== item.updatedAt)
}

export function formatAgyReviewQuote(artifact, selectedText) {
  const trimmed = typeof selectedText === 'string' ? selectedText.trim() : ''
  if (!trimmed) return ''
  const lines = trimmed.split(/\r?\n/).map(line => `> ${line}`)
  const header = artifact?.name ? `> [${artifact.name}]\n` : ''
  return `${header}${lines.join('\n')}\n\n`
}

export function buildAgyProceedText(artifact, t) {
  return t('agy.reviewProceedPrompt', { name: artifact?.name || 'implementation_plan.md' })
}

export function buildAgyFeedbackText(artifact, feedback, t) {
  const trimmed = typeof feedback === 'string' ? feedback.trim() : ''
  if (!trimmed) return ''
  return t('agy.reviewFeedbackPrompt', { name: artifact?.name || 'implementation_plan.md', feedback: trimmed })
}
