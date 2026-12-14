import { clipText, compactWhitespace, stripHandoffEnvelope, type Action, type ModelSpec, type Turn } from './handoff.mjs'

type Message = {role: 'user' | 'assistant'; text: string; actions: Action[]; attachments: string[]}
type MessageTurn = {user: Message | null; assistant: Message | null}
type Location = {path?: string}
type DirectTool = {
  kind?: string; title?: string; status?: string; error?: unknown
  locations?: Location[]; diffs?: Location[]; read?: Location; search?: {query?: string}
  execution?: {command?: string; exitCode?: number | null}
}
type DirectMessage = {
  role: string; text?: string; attachments?: {name?: string; type?: string}[]
  tools?: DirectTool[]; steps?: {kind: string; tool?: DirectTool; text?: string}[]
}
type Block = {type: string; text?: string; name?: string; path?: string; id?: string; arguments?: unknown}
type Content = string | (Block | string)[]
type ToolCall = {name?: string; arguments?: unknown; callId?: string}
type NativeEvent = {
  type: string
  data?: ModelSpec & ToolCall & {
    title?: string; header?: {config?: ModelSpec}; source?: {kind?: string; handoffId?: string}
    content?: Content; message?: ToolCall & {content?: Content; isError?: boolean}; error?: unknown
  }
}
type Header = {cwd?: string; title?: string; createdAt?: number; updatedAt?: number}
type LiveHeader = Header & {header?: Header}
export function nativeSessionHeader(session?: LiveHeader) {
  return session?.header ?? session
}
type Events = Iterable<NativeEvent>
type Observation = {header?: Header; events?: Events; [Symbol.dispose]?(): void}
type Services = {
  sessionQuery?: {observeSession(id: string, options: {signal?: AbortSignal; projectionMode: 'none'}): Promise<Observation | null>}
  sessions?: {get(id: string): LiveHeader & {snapshotEvents?(seq: number): Events; events?: Events} | undefined}
}
type Context = Services & {get?<K extends keyof Services>(key: K): Services[K]}

const MAX_ACTION_DETAIL_CHARS = 180

function summarizeDirectTool(tool: DirectTool): Action | null {
  if (!tool || typeof tool !== 'object') return null
  const kind = typeof tool.kind === 'string' ? tool.kind : ''
  const title = typeof tool.title === 'string' ? tool.title.trim() : ''
  const status = typeof tool.status === 'string' ? tool.status : ''
  const failed = status === 'failed' || status === 'error' || Boolean(tool.error)
  const paths: string[] = []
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

function summarizeNativeToolCall(name: string, argsText: unknown, result: {isError?: boolean; error?: unknown}): Action {
  let args: unknown = argsText
  if (typeof argsText === 'string' && argsText.trim()) {
    try { args = JSON.parse(argsText) } catch {}
  }
  const parsed = args && typeof args === 'object' ? args as Record<string, unknown> : undefined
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

function dedupeActions(actions: readonly Action[]) {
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

function minimizeAction(action: Action): Action {
  const kind = ['command', 'edit', 'read', 'search'].includes(action.kind) ? action.kind : 'tool'
  const paths = (kind === 'edit' || kind === 'read') ? action.paths?.filter(path => typeof path === 'string' && path) : undefined
  const target = paths?.length ? paths.join(', ') : kind === 'edit' ? 'files' : 'file'
  const exit = kind === 'command' ? /(?:^ran command|`) \(exit (-?\d{1,10})\)(?: \(failed\))?$/.exec(action.label)?.[1] : undefined
  const label = kind === 'command' ? `ran command${exit === undefined ? '' : ` (exit ${exit})`}`
    : kind === 'edit' ? `edited ${target}`
    : kind === 'read' ? `read ${target}`
    : kind === 'search' ? 'searched workspace' : 'used tool'
  return {
    kind, label: `${label}${action.failed ? ' (failed)' : ''}`,
    ...(paths?.length ? { paths } : {}),
    ...(action.failed ? { failed: true } : {}),
  }
}

/**
 * Extract normalized messages from DirectChat `record.messages`.
 * Returns array of `{ role: 'user'|'assistant', text, actions, attachments }`.
 */
export function extractDirectMessages(messages: DirectMessage[]): Message[] {
  if (!Array.isArray(messages)) return []
  const normalized: Message[] = []
  for (const msg of messages) {
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) continue
    let text = typeof msg.text === 'string' ? msg.text : ''
    if (msg.role === 'user') {
      text = stripHandoffEnvelope(text).userText
    }
    text = compactWhitespace(text)

    const attachments = Array.isArray(msg.attachments)
      ? msg.attachments.map(att => att?.name || att?.type).filter((name): name is string => !!name)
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
  return normalized.map(msg => ({ ...msg, actions: msg.actions.map(minimizeAction) }))
}

function extractTextFromDshContent(content?: Content) {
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

function extractAttachmentsFromDshContent(content?: Content) {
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
export function extractNativeEvents(events: Events) {
  const normalized: Message[] = []
  const toolCalls = new Map<string, ToolCall>()
  const pendingTools: Action[] = []
  let title = ''
  let modelSpec: ModelSpec | null = null
  const priorHandoffIds = new Set<string>()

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
        priorHandoffIds.add(data.source.handoffId)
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
          if (typeof block !== 'string' && block?.type === 'tool-call' && block.id && !toolCalls.has(block.id)) {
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
  return { messages: normalized.map(msg => ({ ...msg, actions: msg.actions.map(minimizeAction) })), title, modelSpec, priorHandoffIds }
}

export function mergeInheritedTurns(inherited: readonly Turn[] = [], current: readonly Turn[] = []) {
  // The saved export is verified before this point; do not change it or reinterpret its text.
  const minimized = inherited.map(turn => !turn.assistant?.actions?.length ? turn : {
    ...turn, assistant: { ...turn.assistant, actions: turn.assistant.actions.map(minimizeAction) },
  })
  return [...minimized, ...current.filter(({ user, assistant }) =>
    user?.text || user?.attachments?.length || assistant?.text || assistant?.actions?.length)]
}

/**
 * Group normalized messages into user/assistant turns.
 */
export function groupIntoTurns(messages: readonly Message[]) {
  const turns: MessageTurn[] = []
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

export async function readNativeSessionForHandoff(ctx: Context, sessionId: string, signal?: AbortSignal) {
  const service = <K extends keyof Services>(key: K) => {
    try { return ctx.get?.(key) ?? ctx[key] } catch { return ctx[key] }
  }
  const read = (header: Header, events: Events) => {
    const extracted = extractNativeEvents(events)
    return {
      engine: 'native', sessionId, cwd: header.cwd || '',
      title: extracted.title || header.title || firstUserSnippet(extracted.messages) || 'DSH',
      messages: extracted.messages, turns: groupIntoTurns(extracted.messages),
      modelSpec: extracted.modelSpec, priorHandoffIds: extracted.priorHandoffIds,
      createdAt: header.createdAt, updatedAt: header.updatedAt,
    }
  }
  signal?.throwIfAborted()
  const sessionQuery = service('sessionQuery')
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
        signal?.throwIfAborted()
        if (observation.events) return read(observation.header ?? {}, observation.events)
      } finally {
        observation?.[Symbol.dispose]?.()
      }
    }
  }

  const sessionsSvc = service('sessions')
  const live = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
  if (live) {
    const events = live.snapshotEvents?.(0) ?? live.events
    if (events) return read(nativeSessionHeader(live) ?? {}, events)
  }
  return null
}

function firstUserSnippet(messages: readonly Message[]) {
  const first = (messages || []).find(m => m.role === 'user' && m.text)
  return first ? first.text.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
}
