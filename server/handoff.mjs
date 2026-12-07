import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export const HANDOFF_START = '<conversation_handoff>'
export const HANDOFF_END = '</conversation_handoff>'
const DEFAULT_BUDGET_CHARS = 24_000
const SUMMARY_RECENT_TURNS = 3
const MAX_SINGLE_MESSAGE_CHARS = 6_000
const MAX_ACTION_DETAIL_CHARS = 180
const MAX_GIT_STATUS_LINES = 40
const MAX_GIT_DIFF_STAT_LINES = 30
const TRANSCRIPT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

const ENGINE_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity',
  native: 'DSH',
}

export function engineDisplayName(engine) {
  return ENGINE_LABELS[engine] || engine || 'Agent'
}

export function stripHandoffEnvelope(text) {
  if (typeof text !== 'string') return { handoff: null, userText: '' }
  const trimmedStart = text.trimStart()
  if (!trimmedStart.startsWith(HANDOFF_START)) return { handoff: null, userText: text }
  const endIdx = trimmedStart.indexOf(HANDOFF_END)
  if (endIdx < 0) return { handoff: null, userText: text }
  const envelope = trimmedStart.slice(0, endIdx + HANDOFF_END.length)
  const rest = trimmedStart.slice(endIdx + HANDOFF_END.length).replace(/^\s+/, '')
  return { handoff: envelope, userText: rest }
}

export function composeHandoffPrompt(envelope, userPrompt) {
  const cleanEnvelope = typeof envelope === 'string' ? envelope.trim() : ''
  const cleanUser = typeof userPrompt === 'string' ? userPrompt.trim() : ''
  if (!cleanEnvelope) return cleanUser
  if (!cleanUser) return cleanEnvelope
  return `${cleanEnvelope}\n\n${cleanUser}`
}

function compactWhitespace(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim()
}

function clipText(text, maxChars) {
  const value = compactWhitespace(text)
  if (value.length <= maxChars) return value
  const headLen = Math.floor(maxChars * 0.72)
  const tailLen = Math.max(0, maxChars - headLen - 40)
  return `${value.slice(0, headLen).trimEnd()}\n... [truncated ${value.length - headLen - tailLen} chars] ...\n${value.slice(value.length - tailLen).trimStart()}`
}

function summarizeDirectTool(tool) {
  if (!tool || typeof tool !== 'object') return null
  const kind = typeof tool.kind === 'string' ? tool.kind : ''
  const title = typeof tool.title === 'string' ? tool.title.trim() : ''
  const status = typeof tool.status === 'string' ? tool.status : ''
  const failed = status === 'failed' || status === 'error' || Boolean(tool.error)
  const paths = []
  if (Array.isArray(tool.locations)) {
    for (const loc of tool.locations) {
      if (typeof loc?.path === 'string' && loc.path) paths.push(loc.path)
    }
  }
  if (Array.isArray(tool.diffs)) {
    for (const diff of tool.diffs) {
      if (typeof diff?.path === 'string' && diff.path) paths.push(diff.path)
    }
  }
  if (typeof tool.read?.path === 'string' && tool.read.path) paths.push(tool.read.path)
  const uniquePaths = [...new Set(paths)].slice(0, 4)

  if (tool.execution?.command) {
    const cmd = clipText(tool.execution.command, MAX_ACTION_DETAIL_CHARS)
    const exit = tool.execution.exitCode != null ? ` (exit ${tool.execution.exitCode})` : ''
    return {
      kind: 'command',
      label: `ran \`${cmd}\`${exit}${failed && !exit ? ' (failed)' : ''}`,
      paths: uniquePaths,
      failed,
    }
  }
  if (tool.diffs?.length || kind === 'edit' || kind === 'write') {
    const target = uniquePaths.length ? uniquePaths.join(', ') : (title || 'files')
    return {
      kind: 'edit',
      label: `edited ${target}${failed ? ' (failed)' : ''}`,
      paths: uniquePaths,
      failed,
    }
  }
  if (tool.read?.path || kind === 'read') {
    const target = uniquePaths.length ? uniquePaths.join(', ') : (title || 'file')
    return {
      kind: 'read',
      label: `read ${target}`,
      paths: uniquePaths,
      failed,
    }
  }
  if (tool.search?.query || kind === 'search') {
    const q = tool.search?.query || title || 'workspace'
    return {
      kind: 'search',
      label: `searched ${clipText(q, 100)}`,
      paths: uniquePaths,
      failed,
    }
  }
  if (title) {
    return {
      kind: kind || 'tool',
      label: `${clipText(title, 120)}${failed ? ' (failed)' : ''}`,
      paths: uniquePaths,
      failed,
    }
  }
  return null
}

function summarizeNativeToolCall(name, argsText, result) {
  let parsed
  if (typeof argsText === 'string' && argsText.trim()) {
    try { parsed = JSON.parse(argsText) } catch {}
  } else if (argsText && typeof argsText === 'object') {
    parsed = argsText
  }
  const pathVal = parsed?.path || parsed?.file_path || parsed?.filePath || parsed?.target_file || parsed?.Path || ''
  const cmdVal = parsed?.command || parsed?.cmd || parsed?.CommandLine || ''
  const queryVal = parsed?.query || parsed?.pattern || parsed?.Query || ''
  const failed = Boolean(result?.isError || result?.error)
  const paths = typeof pathVal === 'string' && pathVal ? [pathVal] : []
  const lower = String(name || '').toLowerCase()

  if (cmdVal && typeof cmdVal === 'string') {
    return {
      kind: 'command',
      label: `ran \`${clipText(cmdVal, MAX_ACTION_DETAIL_CHARS)}\`${failed ? ' (failed)' : ''}`,
      paths,
      failed,
    }
  }
  if (lower.includes('edit') || lower.includes('write') || lower.includes('patch') || lower.includes('replace')) {
    return {
      kind: 'edit',
      label: `edited ${paths[0] || name}${failed ? ' (failed)' : ''}`,
      paths,
      failed,
    }
  }
  if (lower.includes('read') || lower.includes('view')) {
    return {
      kind: 'read',
      label: `read ${paths[0] || name}`,
      paths,
      failed,
    }
  }
  if (queryVal && typeof queryVal === 'string') {
    return {
      kind: 'search',
      label: `searched ${clipText(queryVal, 100)}`,
      paths,
      failed,
    }
  }
  return {
    kind: 'tool',
    label: `${name || 'tool'}${paths[0] ? ` ${paths[0]}` : ''}${failed ? ' (failed)' : ''}`,
    paths,
    failed,
  }
}

function dedupeActions(actions) {
  const seen = new Set()
  const out = []
  for (const action of actions) {
    if (!action?.label) continue
    const key = `${action.kind}:${action.label}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(action)
  }
  return out
}

/**
 * Extract normalized messages from DirectChat `record.messages`.
 * Returns array of `{ role: 'user'|'assistant', text, actions, attachments }`.
 */
export function extractDirectMessages(messages) {
  if (!Array.isArray(messages)) return []
  const normalized = []
  for (const msg of messages) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    let text = typeof msg.text === 'string' ? msg.text : ''
    if (msg.role === 'user') {
      text = stripHandoffEnvelope(text).userText
    }
    text = compactWhitespace(text)

    const attachments = Array.isArray(msg.attachments)
      ? msg.attachments.map(att => att?.name || att?.type).filter(Boolean)
      : []

    const actions = []
    if (Array.isArray(msg.tools)) {
      for (const tool of msg.tools) {
        const summary = summarizeDirectTool(tool)
        if (summary) actions.push(summary)
      }
    }
    if (Array.isArray(msg.steps)) {
      for (const step of msg.steps) {
        if (step?.kind === 'tool' && step.tool) {
          const summary = summarizeDirectTool(step.tool)
          if (summary) actions.push(summary)
        } else if (step?.kind === 'text' && typeof step.text === 'string' && !text) {
          text = compactWhitespace(step.text)
        }
      }
    }
    const deduped = dedupeActions(actions)
    if (!text && !deduped.length && !attachments.length) continue

    // Merge consecutive assistant messages (e.g. tool-only activity message followed by final text)
    const prev = normalized.at(-1)
    if (msg.role === 'assistant' && prev?.role === 'assistant') {
      if (text) prev.text = prev.text ? `${prev.text}\n\n${text}` : text
      if (deduped.length) prev.actions = dedupeActions([...prev.actions, ...deduped])
      continue
    }
    normalized.push({ role: msg.role, text, actions: deduped, attachments })
  }
  return normalized
}

function extractTextFromDshContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block) continue
    if (typeof block === 'string') parts.push(block)
    else if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function extractAttachmentsFromDshContent(content) {
  if (!Array.isArray(content)) return []
  const names = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'image') names.push(block.name || 'image')
    else if (block.type === 'file') names.push(block.name || block.path || 'file')
  }
  return names
}

/**
 * Extract normalized messages & metadata from native DSH session events.
 */
export function extractNativeEvents(events) {
  const normalized = []
  const toolCalls = new Map()
  const pendingTools = []
  let title = ''
  let modelSpec = null
  let priorHandoffId = ''

  const flushToolsToAssistant = () => {
    if (!pendingTools.length) return
    const actions = dedupeActions(pendingTools.splice(0))
    const prev = normalized.at(-1)
    if (prev?.role === 'assistant') {
      prev.actions = dedupeActions([...prev.actions, ...actions])
    } else {
      normalized.push({ role: 'assistant', text: '', actions, attachments: [] })
    }
  }

  for (const event of events ?? []) {
    if (!event || typeof event !== 'object') continue
    const { type, data } = event

    if (type === 'session/title' && typeof data?.title === 'string' && data.title.trim()) {
      title = data.title.trim()
      continue
    }
    if (type === 'request/header' && data?.header?.config) {
      const cfg = data.header.config
      if (cfg.model || cfg.provider) {
        modelSpec = { provider: cfg.provider, model: cfg.model }
      }
      continue
    }
    if (type === 'request/context' && data) {
      if (data.provider || data.model) {
        modelSpec = { provider: data.provider ?? modelSpec?.provider, model: data.model ?? modelSpec?.model }
      }
      continue
    }
    if (type === 'user/message' && data) {
      // Track prior handoff reference for chained handoffs, then skip synthetic non-user context messages
      const sourceKind = data.source?.kind
      if (sourceKind === 'direct-chat:handoff' && typeof data.source?.handoffId === 'string' && data.source.handoffId) {
        priorHandoffId = data.source.handoffId
      }
      if (sourceKind && sourceKind !== 'user') continue
      flushToolsToAssistant()
      const rawText = extractTextFromDshContent(data.content)
      const text = compactWhitespace(stripHandoffEnvelope(rawText).userText)
      const attachments = extractAttachmentsFromDshContent(data.content)
      if (!text && !attachments.length) continue
      normalized.push({ role: 'user', text, actions: [], attachments })
      continue
    }
    if (type === 'tool/call' && data?.callId) {
      toolCalls.set(data.callId, { name: data.name || 'tool', arguments: data.arguments })
      continue
    }
    if (type === 'tool/result' && data?.message) {
      const callId = data.message.callId
      const call = callId ? toolCalls.get(callId) : null
      const summary = summarizeNativeToolCall(
        call?.name || data.message.name || 'tool',
        call?.arguments,
        { isError: data.message.isError, error: data.error },
      )
      if (summary) pendingTools.push(summary)
      continue
    }
    if (type === 'assistant/message' && data?.message) {
      const msg = data.message
      const text = compactWhitespace(extractTextFromDshContent(msg.content))
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === 'tool-call' && block.id && !toolCalls.has(block.id)) {
            toolCalls.set(block.id, { name: block.name || 'tool', arguments: block.arguments })
          }
        }
      }
      const actions = dedupeActions(pendingTools.splice(0))
      if (!text && !actions.length) continue
      const prev = normalized.at(-1)
      if (prev?.role === 'assistant') {
        if (text) prev.text = prev.text ? `${prev.text}\n\n${text}` : text
        if (actions.length) prev.actions = dedupeActions([...prev.actions, ...actions])
      } else {
        normalized.push({ role: 'assistant', text, actions, attachments: [] })
      }
    }
  }
  flushToolsToAssistant()
  return { messages: normalized, title, modelSpec, priorHandoffId }
}

/**
 * Normalize & merge inherited turns (from an earlier handoff) with new turns in the current session,
 * so chained handoffs (A -> B -> C) preserve full continuity without XML nesting or loss.
 */
export function mergeInheritedTurns(inheritedTurns, currentTurns) {
  const normalizeTurn = turn => {
    if (!turn || typeof turn !== 'object') return null
    const user = turn.user ? {
      role: 'user',
      text: compactWhitespace(stripHandoffEnvelope(turn.user.text || '').userText),
      actions: [],
      attachments: Array.isArray(turn.user.attachments) ? turn.user.attachments : [],
    } : null
    const assistant = turn.assistant ? {
      role: 'assistant',
      text: compactWhitespace(turn.assistant.text || ''),
      actions: Array.isArray(turn.assistant.actions) ? turn.assistant.actions : [],
      attachments: [],
    } : null
    if (!user?.text && !user?.attachments?.length && !assistant?.text && !assistant?.actions?.length) return null
    return { user, assistant }
  }
  const prior = (Array.isArray(inheritedTurns) ? inheritedTurns : []).map(normalizeTurn).filter(Boolean)
  const current = (Array.isArray(currentTurns) ? currentTurns : []).map(normalizeTurn).filter(Boolean)
  return [...prior, ...current]
}

/**
 * Group normalized messages into user/assistant turns.
 */
export function groupIntoTurns(messages) {
  const turns = []
  for (const msg of messages ?? []) {
    if (msg.role === 'user') {
      turns.push({ user: msg, assistant: null })
    } else if (msg.role === 'assistant') {
      const last = turns.at(-1)
      if (last && !last.assistant) {
        last.assistant = msg
      } else if (last && last.assistant) {
        if (msg.text) last.assistant.text = last.assistant.text ? `${last.assistant.text}\n\n${msg.text}` : msg.text
        if (msg.actions?.length) last.assistant.actions = dedupeActions([...(last.assistant.actions || []), ...msg.actions])
      } else {
        turns.push({ user: null, assistant: msg })
      }
    }
  }
  return turns
}

export async function readNativeSessionForHandoff(ctx, sessionId, signal) {
  const sessionQuery = (() => { try { return ctx?.get?.('sessionQuery') ?? ctx?.sessionQuery } catch { return undefined } })()
  if (sessionQuery && typeof sessionQuery.observeSession === 'function') {
    let observation
    try {
      observation = await sessionQuery.observeSession(sessionId, { signal, projectionMode: 'none' })
    } catch (error) {
      if (signal?.aborted) throw error
      observation = null
    }
    if (observation) {
      try {
        const header = observation.header || {}
        const extracted = extractNativeEvents(observation.events || [])
        const title = extracted.title || header.title || firstUserSnippet(extracted.messages) || 'DSH'
        return {
          engine: 'native',
          sessionId,
          cwd: header.cwd || '',
          title,
          messages: extracted.messages,
          turns: groupIntoTurns(extracted.messages),
          modelSpec: extracted.modelSpec,
          priorHandoffId: extracted.priorHandoffId || undefined,
          createdAt: header.createdAt,
          updatedAt: header.updatedAt,
        }
      } finally {
        observation?.[Symbol.dispose]?.()
      }
    }
  }

  const sessionsSvc = (() => { try { return ctx?.get?.('sessions') ?? ctx?.sessions } catch { return undefined } })()
  const live = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
  if (live) {
    const events = typeof live.snapshotEvents === 'function' ? live.snapshotEvents(0) : (live.events || [])
    const extracted = extractNativeEvents(events)
    const title = extracted.title || live.title || firstUserSnippet(extracted.messages) || 'DSH'
    return {
      engine: 'native',
      sessionId,
      cwd: live.cwd || '',
      title,
      messages: extracted.messages,
      turns: groupIntoTurns(extracted.messages),
      modelSpec: extracted.modelSpec,
      priorHandoffId: extracted.priorHandoffId || undefined,
      createdAt: live.createdAt,
      updatedAt: live.updatedAt,
    }
  }
  return null
}

function firstUserSnippet(messages) {
  const first = (messages || []).find(m => m.role === 'user' && m.text)
  return first ? first.text.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
}

export async function collectWorkspaceSnapshot(cwd, signal) {
  if (!cwd || typeof cwd !== 'string' || !existsSync(cwd)) {
    return { cwd: cwd || '', isGit: false }
  }
  const git = async args => {
    const { stdout } = await run('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      signal,
      timeout: 3_000,
      maxBuffer: 256 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    })
    return stdout.trim()
  }
  try {
    const [branch, head, statusRaw, diffStatRaw] = await Promise.all([
      git(['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
      git(['rev-parse', '--short', 'HEAD']).catch(() => ''),
      git(['status', '--short']).catch(() => ''),
      git(['diff', '--stat']).catch(() => ''),
    ])
    if (!branch && !head) return { cwd, isGit: false }
    const statusLines = statusRaw ? statusRaw.split('\n').filter(Boolean) : []
    const diffLines = diffStatRaw ? diffStatRaw.split('\n').filter(Boolean) : []
    return {
      cwd,
      isGit: true,
      branch: branch || undefined,
      head: head || undefined,
      dirtyCount: statusLines.length,
      statusLines: statusLines.slice(0, MAX_GIT_STATUS_LINES),
      statusTruncated: statusLines.length > MAX_GIT_STATUS_LINES,
      diffStat: diffLines.slice(0, MAX_GIT_DIFF_STAT_LINES).join('\n'),
    }
  } catch {
    return { cwd, isGit: false }
  }
}

function formatTurnBlock(turn, index, maxMessageChars = MAX_SINGLE_MESSAGE_CHARS) {
  const lines = [`### Turn ${index + 1}`]
  if (turn.user) {
    const att = turn.user.attachments?.length ? ` [attachments: ${turn.user.attachments.join(', ')}]` : ''
    lines.push(`**User:**${att}`)
    if (turn.user.text) lines.push(clipText(turn.user.text, maxMessageChars))
  }
  if (turn.assistant) {
    if (turn.assistant.actions?.length) {
      const actionList = turn.assistant.actions.slice(0, 12).map(a => a.label).join('; ')
      const more = turn.assistant.actions.length > 12 ? ` (+${turn.assistant.actions.length - 12} more)` : ''
      lines.push(`**Actions:** ${actionList}${more}`)
    }
    if (turn.assistant.text) {
      lines.push('**Assistant:**')
      lines.push(clipText(turn.assistant.text, maxMessageChars))
    }
  }
  return lines.join('\n')
}

export function formatTranscriptMarkdown({ source, turns, workspace }) {
  const lines = [
    `# Conversation Transcript Handoff`,
    '',
    `- Source Agent: ${engineDisplayName(source.engine)} (\`${source.engine}\`)`,
    `- Source Session ID: \`${source.sessionId}\``,
    ...(source.title ? [`- Title: ${source.title}`] : []),
    ...(source.cwd ? [`- Workspace: \`${source.cwd}\``] : []),
    `- Exported At: ${new Date().toISOString()}`,
    `- Turns: ${turns.length}`,
  ]
  if (workspace?.isGit) {
    lines.push(`- Git: ${workspace.branch || 'HEAD'} @ ${workspace.head || 'unknown'} (${workspace.dirtyCount || 0} changed paths)`)
  }
  lines.push('', '---', '')
  for (let i = 0; i < turns.length; i++) {
    lines.push(formatTurnBlock(turns[i], i, 24_000), '')
  }
  return lines.join('\n')
}

function summarizeDroppedActions(turns) {
  const edited = new Set()
  const read = new Set()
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

function formatWorkspaceSection(workspace) {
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
}) {
  const safeTurns = Array.isArray(turns) ? turns : []
  const cleanSummary = compactWhitespace(summary)
  const workspaceBlock = formatWorkspaceSection(workspace)

  const headerLines = [
    `source_agent: ${engineDisplayName(source.engine)} (${source.engine})`,
    `source_session_id: ${source.sessionId}`,
    ...(source.title ? [`source_title: ${source.title}`] : []),
    ...(source.cwd ? [`workspace: ${source.cwd}`] : []),
    `total_turns: ${safeTurns.length}`,
  ]

  let mode = 'full'
  let bodySections = []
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
}) {
  const MAX_UI_TURNS = 60
  const MAX_UI_TEXT = 4_000
  const all = Array.isArray(turns) ? turns : []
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
    totalTurns: all.length,
    omittedTurns,
    turns: compactTurns,
    prompt,
    createdAt,
  }
}

/**
 * Persistence store for handoff transcripts, pending native DSH handoffs, and native handoff links.
 */
export function createHandoffStore(storeDir) {
  const root = join(storeDir, 'handoffs')
  const pendingFile = join(root, 'pending-native.json')
  const linksFile = join(root, 'native-links.json')

  const ensureDir = () => {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }

  const readMap = file => {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
    } catch {}
    return {}
  }

  const writeMap = (file, obj) => {
    ensureDir()
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
  }

  let pendingCache = readMap(pendingFile)
  let linksCache = readMap(linksFile)

  return {
    root,
    writeTranscript(handoffId, markdown) {
      ensureDir()
      const safeId = String(handoffId).replace(/[^a-zA-Z0-9_-]/g, '')
      const filePath = join(root, `${safeId}.md`)
      try { rmSync(filePath, { force: true }) } catch {}
      writeFileSync(filePath, markdown, { mode: 0o444 })
      try { chmodSync(filePath, 0o444) } catch {}
      return filePath
    },
    writeContext(handoffId, context) {
      ensureDir()
      const safeId = String(handoffId).replace(/[^a-zA-Z0-9_-]/g, '')
      if (!safeId) return ''
      const filePath = join(root, `${safeId}.context.json`)
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`
      writeFileSync(tmp, JSON.stringify(context), { mode: 0o600 })
      renameSync(tmp, filePath)
      return filePath
    },
    readContext(handoffId) {
      const safeId = String(handoffId || '').replace(/[^a-zA-Z0-9_-]/g, '')
      if (!safeId) return null
      try {
        const raw = JSON.parse(readFileSync(join(root, `${safeId}.context.json`), 'utf8'))
        return raw && typeof raw === 'object' ? raw : null
      } catch {
        return null
      }
    },
    getPendingNative(sessionId) {
      return sessionId ? pendingCache[sessionId] ?? null : null
    },
    listPendingNative() {
      return Object.values(pendingCache)
    },
    setPendingNative(sessionId, entry) {
      if (!sessionId) return null
      pendingCache = { ...pendingCache, [sessionId]: { ...entry, targetSessionId: sessionId } }
      writeMap(pendingFile, pendingCache)
      return pendingCache[sessionId]
    },
    clearPendingNative(sessionId) {
      if (!sessionId || !(sessionId in pendingCache)) return false
      const next = { ...pendingCache }
      delete next[sessionId]
      pendingCache = next
      writeMap(pendingFile, pendingCache)
      return true
    },
    getNativeLink(sessionId) {
      return sessionId ? linksCache[sessionId] ?? null : null
    },
    setNativeLink(sessionId, link) {
      if (!sessionId || !link) return
      linksCache = { ...linksCache, [sessionId]: link }
      writeMap(linksFile, linksCache)
    },
    listNativeLinks() {
      return { ...linksCache }
    },
    removeTranscript(filePath) {
      if (typeof filePath === 'string' && filePath.startsWith(root)) {
        try { rmSync(filePath, { force: true }) } catch {}
      }
    },
    cleanupOldEntries(now = Date.now()) {
      let changed = false
      const nextPending = { ...pendingCache }
      for (const [id, entry] of Object.entries(nextPending)) {
        if (entry?.createdAt && now - entry.createdAt > TRANSCRIPT_MAX_AGE_MS) {
          delete nextPending[id]
          changed = true
        }
      }
      if (changed) {
        pendingCache = nextPending
        writeMap(pendingFile, pendingCache)
      }
    },
  }
}
