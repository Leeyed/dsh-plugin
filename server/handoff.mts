export type ModelSpec = { provider?: string; model?: string }
export type HandoffSource = { engine: string; sessionId: string; cwd?: string; title?: string; modelSpec?: ModelSpec | null }
export type Action = { kind: string; label: string; paths?: readonly string[]; failed?: boolean }
export type Turn = {
  user?: {text?: string; attachments?: readonly string[]} | null
  assistant?: {text?: string; actions?: readonly Action[]; omittedActions?: number} | null
}
export type WorkspaceSnapshot = {
  cwd: string; isGit: boolean; branch?: string; head?: string; dirtyCount?: number
  statusLines?: readonly string[]; statusTruncated?: boolean; diffStat?: string
}
export type Transcript = {source: HandoffSource; turns: readonly Turn[]; workspace?: WorkspaceSnapshot}
type Mode = 'full' | 'summary' | 'windowed'

const HANDOFF_START = '<conversation_handoff>'
const HANDOFF_END = '</conversation_handoff>'
const DEFAULT_BUDGET_CHARS = 24_000
const SUMMARY_RECENT_TURNS = 3
const MAX_SINGLE_MESSAGE_CHARS = 6_000

const ENGINE_LABELS: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  native: 'DSH',
}

export function engineDisplayName(engine: string) {
  return Object.hasOwn(ENGINE_LABELS, engine) ? ENGINE_LABELS[engine] : engine || 'Agent'
}

export function stripHandoffEnvelope(text: unknown) {
  if (typeof text !== 'string') return { handoff: null, userText: '' }
  const trimmedStart = text.trimStart()
  if (!trimmedStart.startsWith(HANDOFF_START)) return { handoff: null, userText: text }
  const endIdx = trimmedStart.indexOf(HANDOFF_END)
  if (endIdx < 0) return { handoff: null, userText: text }
  const envelope = trimmedStart.slice(0, endIdx + HANDOFF_END.length)
  const rest = trimmedStart.slice(endIdx + HANDOFF_END.length).replace(/^\s+/, '')
  return { handoff: envelope, userText: rest }
}

export function cleanHandoffTitle(raw: string): string
export function cleanHandoffTitle(raw: string | null | undefined): string | null | undefined
export function cleanHandoffTitle(raw: string | null | undefined) {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trimStart()
  if (!trimmed.startsWith(HANDOFF_START)) return raw
  const multiline = /(?:^|\n)source_title:[ \t]*([^\n]+)/.exec(trimmed)
  if (multiline?.[1]?.trim()) return multiline[1].trim().slice(0, 256)
  const collapsed = /\bsource_title:\s*(.+?)(?=\s+(?:workspace|total_turns|handoff_mode|source_agent|source_session_id):|\s*<\/metadata>|$)/.exec(trimmed)
  if (collapsed?.[1]?.trim()) return collapsed[1].trim().slice(0, 256)
  const stripped = stripHandoffEnvelope(trimmed)
  if (stripped.handoff && stripped.userText.trim()) return stripped.userText.trim().slice(0, 256)
  return ''
}

export function composeHandoffPrompt(envelope: string | undefined, userPrompt: string) {
  const cleanEnvelope = typeof envelope === 'string' ? envelope.trim() : ''
  const cleanUser = typeof userPrompt === 'string' ? userPrompt.trim() : ''
  if (!cleanEnvelope) return cleanUser
  if (!cleanUser) return cleanEnvelope
  return `${cleanEnvelope}\n\n${cleanUser}`
}

export function compactWhitespace(text: unknown) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim()
}

export function clipText(text: string, maxChars: number) {
  const value = compactWhitespace(text)
  if (value.length <= maxChars) return value
  const headLen = Math.floor(maxChars * 0.72)
  const tailLen = Math.max(0, maxChars - headLen - 40)
  return `${value.slice(0, headLen).trimEnd()}\n... [truncated ${value.length - headLen - tailLen} chars] ...\n${value.slice(value.length - tailLen).trimStart()}`
}

function formatTurnBlock(turn: Turn, index: number, maxMessageChars = MAX_SINGLE_MESSAGE_CHARS, actionLimit = 12) {
  const lines = [`### Turn ${index + 1}`]
  if (turn.user) {
    const att = turn.user.attachments?.length ? ` [attachments: ${turn.user.attachments.join(', ')}]` : ''
    lines.push(`**User:**${att}`)
    if (turn.user.text) lines.push(clipText(turn.user.text, maxMessageChars))
  }
  if (turn.assistant) {
    if (turn.assistant.actions?.length) {
      const actionList = turn.assistant.actions.slice(0, actionLimit).map(a => a.label).join('; ')
      const omitted = (turn.assistant.omittedActions ?? 0) + Math.max(0, turn.assistant.actions.length - actionLimit)
      const more = omitted ? ` (+${omitted} more)` : ''
      lines.push(`**Actions:** ${actionList}${more}`)
    }
    if (turn.assistant.text) {
      lines.push('**Assistant:**')
      lines.push(clipText(turn.assistant.text, maxMessageChars))
    }
  }
  return lines.join('\n')
}

function transcriptHeader({ source, turns, workspace }: Transcript, exportedAt: Date) {
  const lines = [
    `# Conversation Transcript Handoff`,
    '',
    `- Source Agent: ${engineDisplayName(source.engine)} (\`${source.engine}\`)`,
    `- Source Session ID: \`${source.sessionId}\``,
    ...(source.title ? [`- Title: ${source.title}`] : []),
    ...(source.cwd ? [`- Workspace: \`${source.cwd}\``] : []),
    `- Exported At: ${exportedAt.toISOString()}`,
    `- Turns: ${turns.length}`,
  ]
  if (workspace?.isGit) {
    lines.push(`- Git: ${workspace.branch || 'HEAD'} @ ${workspace.head || 'unknown'} (${workspace.dirtyCount || 0} changed paths)`)
  }
  lines.push('', '---', '')
  if (turns.length) lines.push('')
  return lines.join('\n')
}

export function formatTranscriptMarkdown(transcript: Transcript) {
  return transcriptHeader(transcript, new Date()) + transcript.turns.map((turn, i) =>
    formatTurnBlock(turn, i, Infinity, Infinity) + '\n').join('\n')
}

// Legacy exports kept only the count after action 12. Match known blocks at fixed
// offsets: user text and tool labels may themselves contain Markdown boundaries.
export function verifyLegacyTranscript(preview: Transcript, markdown: string): Transcript | null {
  const timestamp = /^- Exported At: (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/m.exec(markdown)?.[1]
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return null
  const header = transcriptHeader(preview, new Date(timestamp))
  if (!markdown.startsWith(header)) return null
  let offset = header.length
  const turns: Turn[] = []
  const suffix = / \(\+([1-9]\d{0,9}) more\)\n/y
  for (const [index, turn] of preview.turns.entries()) {
    const { user, assistant } = turn
    let restored = turn
    if (assistant?.actions?.length === 12) {
      const prefix = formatTurnBlock({ user, assistant: { actions: assistant.actions } }, index, Infinity)
      suffix.lastIndex = offset + prefix.length
      const match = suffix.exec(markdown)
      if (match) restored = { user, assistant: { ...assistant, omittedActions: Number(match[1]) } }
    }
    const block = formatTurnBlock(restored, index, Infinity, Infinity) + (index + 1 < preview.turns.length ? '\n\n' : '\n')
    if (!markdown.startsWith(block, offset)) return null
    turns.push(restored)
    offset += block.length
  }
  return offset === markdown.length ? { source: preview.source, turns } : null
}

function summarizeDroppedActions(turns: readonly Turn[]) {
  const edited = new Set<string>()
  const read = new Set<string>()
  const commands = []
  for (const turn of turns) {
    for (const action of turn.assistant?.actions || []) {
      if (action.kind === 'edit') {
        for (const p of action.paths || []) edited.add(p)
      } else if (action.kind === 'read') {
        for (const p of action.paths || []) read.add(p)
      } else if (action.kind === 'command') {
        commands.push(action.label)
      }
    }
  }
  const lines = []
  if (edited.size) lines.push(`- Files modified earlier: ${[...edited].slice(0, 20).join(', ')}`)
  if (read.size) lines.push(`- Files inspected earlier: ${[...read].slice(0, 15).join(', ')}`)
  if (commands.length) lines.push(`- Key commands run earlier: ${commands.slice(-8).join('; ')}`)
  return lines.join('\n')
}

function formatWorkspaceSection(workspace?: WorkspaceSnapshot) {
  if (!workspace?.cwd) return ''
  const lines = [`cwd: ${workspace.cwd}`]
  if (workspace.isGit) {
    lines.push(`git_branch: ${workspace.branch || 'unknown'}`)
    if (workspace.head) lines.push(`git_head: ${workspace.head}`)
    if (workspace.statusLines?.length) {
      lines.push('git_status:')
      for (const line of workspace.statusLines) lines.push(`  ${line}`)
      if (workspace.statusTruncated) lines.push('  ... (more changes truncated)')
    } else {
      lines.push('git_status: clean')
    }
    if (workspace.diffStat) {
      lines.push('git_diff_stat:')
      for (const line of workspace.diffStat.split('\n')) lines.push(`  ${line}`)
    }
  }
  return `<workspace_snapshot>\n${lines.join('\n')}\n</workspace_snapshot>`
}

/**
 * Build the structured `<conversation_handoff>` envelope & stats.
 */
export function buildHandoffPackage({
  source,
  turns,
  workspace,
  summary = '',
  summaryEngine = '',
  transcriptPath = '',
  budgetChars = DEFAULT_BUDGET_CHARS,
}: Transcript & {summary?: string; summaryEngine?: string; transcriptPath?: string; budgetChars?: number}) {
  const safeTurns: readonly Turn[] = Array.isArray(turns) ? turns : []
  const cleanSummary = compactWhitespace(summary)
  const workspaceBlock = formatWorkspaceSection(workspace)

  const headerLines = [
    `source_agent: ${engineDisplayName(source.engine)} (${source.engine})`,
    `source_session_id: ${source.sessionId}`,
    ...(source.title ? [`source_title: ${source.title}`] : []),
    ...(source.cwd ? [`workspace: ${source.cwd}`] : []),
    `total_turns: ${safeTurns.length}`,
  ]

  let mode: Mode = 'full'
  const bodySections: string[] = []
  let includedTurns = safeTurns.length

  if (cleanSummary) {
    mode = 'summary'
    headerLines.push(`handoff_mode: summary_plus_recent (summarized by ${engineDisplayName(summaryEngine || source.engine)})`)
    if (transcriptPath) headerLines.push(`full_transcript_file: ${transcriptPath}`)
    bodySections.push(`<handoff_summary>\n${cleanSummary}\n</handoff_summary>`)
    const recentStart = Math.max(0, safeTurns.length - SUMMARY_RECENT_TURNS)
    const recentTurns = safeTurns.slice(recentStart)
    includedTurns = recentTurns.length
    if (recentTurns.length) {
      const blocks = recentTurns.map((turn, idx) => formatTurnBlock(turn, recentStart + idx))
      bodySections.push(`<recent_verbatim_turns count="${recentTurns.length}" of="${safeTurns.length}">\n${blocks.join('\n\n')}\n</recent_verbatim_turns>`)
    }
  } else {
    const renderedAll = safeTurns.map((turn, idx) => formatTurnBlock(turn, idx))
    const fullText = renderedAll.join('\n\n')
    if (fullText.length <= budgetChars) {
      mode = 'full'
      headerLines.push('handoff_mode: full_transcript')
      if (transcriptPath) headerLines.push(`full_transcript_file: ${transcriptPath}`)
      if (fullText) bodySections.push(`<conversation_transcript>\n${fullText}\n</conversation_transcript>`)
    } else {
      mode = 'windowed'
      headerLines.push('handoff_mode: windowed_transcript')
      if (transcriptPath) headerLines.push(`full_transcript_file: ${transcriptPath}`)

      // Always keep Turn 1 (initial goal) if there are multiple turns, plus as many latest turns as fit.
      const firstBlock = safeTurns.length > 1 ? formatTurnBlock(safeTurns[0], 0, 2_500) : ''
      const reserved = firstBlock.length + 1_500
      const tailBudget = Math.max(4_000, budgetChars - reserved)
      const tailBlocks = []
      let used = 0
      let tailStart = safeTurns.length
      for (let i = safeTurns.length - 1; i >= (safeTurns.length > 1 ? 1 : 0); i--) {
        const block = renderedAll[i]
        if (tailBlocks.length > 0 && used + block.length > tailBudget) break
        tailBlocks.unshift(block)
        used += block.length
        tailStart = i
      }
      const droppedTurns = safeTurns.length > 1 ? safeTurns.slice(1, tailStart) : []
      includedTurns = (firstBlock ? 1 : 0) + tailBlocks.length

      if (firstBlock) {
        bodySections.push(`<initial_turn>\n${firstBlock}\n</initial_turn>`)
      }
      if (droppedTurns.length) {
        const actionsNote = summarizeDroppedActions(droppedTurns)
        const noteLines = [
          `Omitted ${droppedTurns.length} intermediate turn(s) (Turn 2 to Turn ${tailStart}) to stay concise.`,
          ...(actionsNote ? [actionsNote] : []),
          ...(transcriptPath ? [`Read the complete unmodified transcript on disk if you need earlier details: ${transcriptPath}`] : []),
        ]
        bodySections.push(`<omitted_history_summary>\n${noteLines.join('\n')}\n</omitted_history_summary>`)
      }
      if (tailBlocks.length) {
        bodySections.push(`<recent_verbatim_turns count="${tailBlocks.length}" of="${safeTurns.length}">\n${tailBlocks.join('\n\n')}\n</recent_verbatim_turns>`)
      }
    }
  }

  const instructions = [
    '<handoff_instructions>',
    'This conversation is being continued seamlessly from another coding agent in the same workspace.',
    'Treat the context above as prior established work and decisions. Do not repeat completed steps or re-ask already answered questions.',
    ...(transcriptPath ? [
      `A complete, read-only Markdown transcript of the prior conversation is saved at: ${transcriptPath}. Consult it only if you need earlier verbatim details beyond what is included above.`,
    ] : []),
    'Check the live files if anything might have changed, and directly fulfill the user request that follows.',
    '</handoff_instructions>',
  ].join('\n')

  const parts = [
    HANDOFF_START,
    `<metadata>\n${headerLines.join('\n')}\n</metadata>`,
    ...(workspaceBlock ? [workspaceBlock] : []),
    ...bodySections,
    instructions,
    HANDOFF_END,
  ]
  const prompt = parts.join('\n\n')

  return {
    prompt,
    mode,
    stats: {
      turnCount: safeTurns.length,
      includedTurns,
      promptChars: prompt.length,
      estimatedTokens: Math.ceil(prompt.length / 4),
      summaryUsed: Boolean(cleanSummary),
      transcriptPath: transcriptPath || undefined,
      isGit: Boolean(workspace?.isGit),
      dirtyCount: workspace?.dirtyCount ?? 0,
    },
  }
}

export type HandoffStats = ReturnType<typeof buildHandoffPackage>['stats']

export function handoffDisplayTurns(all: readonly Turn[]) {
  const MAX_UI_TURNS = 60
  const MAX_UI_TEXT = 4_000
  const omittedTurns = Math.max(0, all.length - MAX_UI_TURNS)
  const slice = omittedTurns > 0 ? all.slice(omittedTurns) : all
  const compactTurns = slice.map((turn, idx) => ({
    index: omittedTurns + idx + 1,
    ...(turn.user ? {
      user: {
        text: clipText(turn.user.text || '', MAX_UI_TEXT),
        ...(turn.user.attachments?.length ? { attachments: turn.user.attachments.slice(0, 8) } : {}),
      },
    } : {}),
    ...(turn.assistant ? {
      assistant: {
        text: clipText(turn.assistant.text || '', MAX_UI_TEXT),
        ...(turn.assistant.actions?.length
          ? { actions: turn.assistant.actions.slice(0, 12).map(a => ({ kind: a.kind, label: a.label, ...(a.failed ? { failed: true } : {}) })) }
          : {}),
      },
    } : {}),
  }))
  return { totalTurns: all.length, omittedTurns, turns: compactTurns }
}

export function buildHandoffDisplayContext({
  id,
  source,
  targetEngine,
  turns,
  workspace,
  summary = '',
  summaryModel = '',
  mode = 'full',
  stats = {},
  prompt = '',
  createdAt = Date.now(),
}: Transcript & {
  id: string; targetEngine: string; summary?: string; summaryModel?: string; mode?: Mode
  stats?: Partial<HandoffStats>; prompt?: string; createdAt?: number
}) {
  return {
    id,
    source: {
      engine: source?.engine,
      sessionId: source?.sessionId,
      title: source?.title,
      cwd: source?.cwd,
    },
    targetEngine,
    mode,
    stats,
    ...(compactWhitespace(summary) ? { summary: compactWhitespace(summary) } : {}),
    ...(summaryModel ? { summaryModel } : {}),
    workspace: workspace ? {
      cwd: workspace.cwd,
      isGit: Boolean(workspace.isGit),
      ...(workspace.branch ? { branch: workspace.branch } : {}),
      ...(workspace.head ? { head: workspace.head } : {}),
      dirtyCount: workspace.dirtyCount ?? 0,
    } : undefined,
    ...handoffDisplayTurns(turns),
    prompt,
    createdAt,
  }
}
