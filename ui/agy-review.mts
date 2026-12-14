type ArtifactName = { name?: string }
type ArtifactKind = ArtifactName & { artifactType?: string }
type ArtifactDisplay = ArtifactKind & { title?: string; summary?: unknown }
type ArtifactLocation = ArtifactName & { path?: string }
type PendingArtifact = { path: string; updatedAt: number; pending?: boolean }
type Translate = (key: string, params?: Record<string, string>) => string
type Location = { path?: unknown; uri?: unknown } | null | undefined
type Tool = { locations?: readonly Location[] | null } | null | undefined
type Step = { kind: string; tool?: Tool } | null | undefined
type Message = {
  role?: string
  text?: unknown
  tools?: readonly Tool[] | null
  steps?: readonly Step[] | null
}
type PendingOptions = {
  busy?: boolean
  readOnly?: boolean
  hasElicitations?: boolean
  dismissed?: Readonly<Record<string, number | undefined>> | null
}

export function isAgyPlanArtifact(artifact: ArtifactKind | null | undefined) {
  return artifact?.artifactType === 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN' || artifact?.name === 'implementation_plan.md'
}

export function artifactDisplay(artifact: ArtifactDisplay, t: Translate) {
  const isPlan = isAgyPlanArtifact(artifact)
  const title = artifact?.title || (isPlan ? t('agy.planTitle') : artifact?.name || t('agy.reviewDocument'))
  const subtitle = isPlan
    ? `${t('agy.planDocument')} · ${artifact.name}`
    : `${t('agy.reviewDocument')} · ${artifact.name}`
  const summary = typeof artifact?.summary === 'string' ? artifact.summary.trim() : ''
  return { isPlan, title, subtitle, summary }
}

function messageMentionsArtifact(message: Message | null | undefined, artifact: ArtifactLocation) {
  if (!message || message.role !== 'assistant') return false
  const needles = [artifact.path, artifact.name].filter((needle): needle is string => Boolean(needle))
  const { text } = message
  if (typeof text === 'string' && needles.some(needle => text.includes(needle))) {
    return true
  }
  const matchLocations = (locations: readonly Location[] | null | undefined) => {
    if (!Array.isArray(locations)) return false
    const rows: readonly Location[] = locations
    return rows.some(loc => {
      const raw = loc?.path ?? loc?.uri
      return typeof raw === 'string' && needles.some(needle => raw === needle || raw.endsWith('/' + artifact.name) || raw.includes(needle))
    })
  }
  const tools = message.tools
  if (Array.isArray(tools) && tools.some((tool: Tool) => matchLocations(tool?.locations))) {
    return true
  }
  const steps = message.steps
  if (Array.isArray(steps) && steps.some((step: Step) => step?.kind === 'tool' && matchLocations(step.tool?.locations))) {
    return true
  }
  return false
}

export function placeAgyReviewArtifacts<Artifact extends ArtifactLocation>(
  messages: readonly (Message | null | undefined)[] | null | undefined,
  artifacts: readonly Artifact[] | null | undefined,
) {
  const byMessage = new Map<number, Artifact[]>()
  const unplaced: Artifact[] = []
  if (!Array.isArray(artifacts) || !artifacts.length) return { byMessage, unplaced }
  const rows: readonly (Message | null | undefined)[] = Array.isArray(messages) ? messages : []
  let lastAssistant = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]?.role === 'assistant') {
      lastAssistant = i
      break
    }
  }
  const candidates: readonly Artifact[] = artifacts
  for (const artifact of candidates) {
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

export function pendingAgyReviewArtifacts<Artifact extends PendingArtifact>(
  artifacts: readonly (Artifact | null | undefined)[] | null | undefined,
  { busy = false, readOnly = false, hasElicitations = false, dismissed = null }: PendingOptions = {},
) {
  if (busy || readOnly || hasElicitations || !Array.isArray(artifacts) || !artifacts.length) return []
  const candidates: readonly (Artifact | null | undefined)[] = artifacts
  return candidates.filter((item): item is Artifact => item?.pending === true && dismissed?.[item.path] !== item.updatedAt)
}

export function formatAgyReviewQuote(artifact: ArtifactName | null | undefined, selectedText: unknown) {
  const trimmed = typeof selectedText === 'string' ? selectedText.trim() : ''
  if (!trimmed) return ''
  const lines = trimmed.split(/\r?\n/).map(line => `> ${line}`)
  const header = artifact?.name ? `> [${artifact.name}]\n` : ''
  return `${header}${lines.join('\n')}\n\n`
}

export function buildAgyProceedText(artifact: ArtifactName | null | undefined, t: Translate) {
  return t('agy.reviewProceedPrompt', { name: artifact?.name || 'implementation_plan.md' })
}

export function buildAgyFeedbackText(artifact: ArtifactName | null | undefined, feedback: unknown, t: Translate) {
  const trimmed = typeof feedback === 'string' ? feedback.trim() : ''
  if (!trimmed) return ''
  return t('agy.reviewFeedbackPrompt', { name: artifact?.name || 'implementation_plan.md', feedback: trimmed })
}
