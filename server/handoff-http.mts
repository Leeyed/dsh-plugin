import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import type { CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { SessionEvent, SessionId, SessionSeq, UserMessage } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-title'
import type { RuntimeEngine } from '../registry.mjs'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'
import { buildHandoffPackage, engineDisplayName, formatTranscriptMarkdown, type HandoffSource } from './handoff.mjs'
import { extractDirectMessages, groupIntoTurns, mergeInheritedTurns, type readNativeSessionForHandoff } from './handoff-messages.mjs'
import type { createHandoffStore } from './handoff-store.mjs'
import { cliSummarizer, draftSessionMessage, generateSourceModelSummary } from './handoff-summary.mjs'
import { checkDirectMessage, readMessageSource } from './message-delivery.mjs'
import { draftContext, type DraftMessage } from './message-draft.mjs'
import type { resolveDshMessage } from './dsh-message-source.mjs'
import { isChild } from './session-identity.mjs'
import { collectWorkspaceSnapshot } from './handoff-workspace.mjs'
import { body, json, reject, textField } from './http.mjs'
import type { LiveSession } from './live-session.mjs'
import type { createNativeHandoffBridge } from './native-handoff-bridge.mjs'
import { sessionConfigId } from './session-config.mjs'
import type { AccountLaunch } from './session-profiles.mjs'
import type { SessionMessage, SessionRecord } from './session-storage.mjs'
import type { TranscriptTool } from './transcript-activity.mjs'

type SummaryInput = Parameters<typeof generateSourceModelSummary>[0]
type HandoffStore = Pick<ReturnType<typeof createHandoffStore>, 'getPendingNative' | 'getNativeLink' | 'readDisplayContext' | 'readTranscript' |
  'clearPendingNative' | 'setPendingNative' | 'setNativeLink' | 'writeTranscript' | 'writeContext' | 'withExport'>
type NativeHandoffs = Pick<ReturnType<typeof createNativeHandoffBridge>, 'nativeHandoffSnapshot' | 'attach' | 'stage'>
export type HandoffNativeSourceReader = (sessionId: string, signal: AbortSignal) => ReturnType<typeof readNativeSessionForHandoff>

export type HandoffNativeWorkspace = {
  path: string
  attachSession?(sessionId: SessionId): void | Promise<void>
}
export type HandoffNativeHost = {
  agents?: { create?(input: Pick<CreateAgentOptions, 'sessionId' | 'seed' | 'meta' | 'agentOptions'>): unknown }
  workspaceRegistry?: {
    list?(): readonly HandoffNativeWorkspace[] | undefined
    create?(cwd: string): HandoffNativeWorkspace | undefined | Promise<HandoffNativeWorkspace | undefined>
  }
  agentDefaultModel?: { currentSelection?(): { provider?: string; model?: string } | null | undefined }
}

export type HandoffSessionInput = {
  engine: string; cwd: string; draft: false
  configId?: unknown; profileId?: unknown; dshModel?: unknown
}
export type HandoffFields = Required<Pick<SessionRecord, 'title' | 'handoffFrom' | 'handoffContext' | 'pendingHandoff'>>

export type HandoffHttpDependencies = {
  signal: AbortSignal
  handoffStore: HandoffStore
  nativeHandoffs: NativeHandoffs
  readNativeSource: HandoffNativeSourceReader
  readNativeDraft(id: string, locator: Parameters<typeof resolveDshMessage>[2], role: string, text: string, signal: AbortSignal): ReturnType<typeof resolveDshMessage>
  requireWritable(session: LiveSession): void
  activeSession(session: LiveSession): boolean
  pendingDrafts: Set<string>
  nativeHost(): HandoffNativeHost
  llm(): SummaryInput['llm']
  engines: { has(id: string): boolean; get(id: string): RuntimeEngine | undefined }
  dshGateway: {
    refresh(): Promise<unknown>
    profiles(engine: string): readonly { id: string; provider?: string; defaultModelId?: string }[]
  }
  isDshProfile(engine: string, profileId: string | undefined): boolean
  accountLaunch(record: SessionRecord, engine: RuntimeEngine | undefined): AccountLaunch
  lookup(sessionId: string, refreshBeforePrompt: false): Promise<LiveSession | undefined>
  requirePresent(sessionId: string, record: SessionRecord): void
  displayTitle(record: SessionRecord): string | undefined
  snapshot(session: LiveSession): unknown
  prepareHandoffSession(input: HandoffSessionInput): Promise<(fields: HandoffFields) => LiveSession>
  broadcastGlobalStatus(): void
}

type TranscriptInput = Parameters<typeof extractDirectMessages>[0][number]
type TranscriptToolInput = NonNullable<TranscriptInput['tools']>[number]
type TranscriptStepInput = NonNullable<TranscriptInput['steps']>[number]
type LoadedSource = Pick<SummaryInput, 'turns' | 'dshBinding' | 'cliLaunch' | 'cliModel'> & {
  source: HandoffSource & { cwd: string }
  canSummarize: boolean
}

const asText = (value: unknown) => typeof value === 'string' ? value : undefined
const sourceModel = (record: SessionRecord) => record.options?.find(opt => opt.id === 'model' || opt.category === 'model')?.currentValue
function field(value: unknown, key: string): unknown {
  if (value && typeof value === 'object' && key in value) return Reflect.get(value, key)
}

// History can contain older tool metadata alongside current compact transcript fields.
function handoffTool(tool: TranscriptTool): TranscriptToolInput {
  if (!tool) return {}
  return {
    kind: tool.kind ?? undefined, title: asText(tool.title), status: tool.status ?? undefined, error: tool.error,
    locations: tool.locations?.map(location => ({ path: asText(location?.path) })), diffs: tool.diffs,
    read: tool.read ? { path: asText(field(tool.read, 'path')) } : undefined,
    search: tool.search ? { query: asText(field(tool.search, 'query')) } : undefined,
    execution: tool.execution,
  }
}

function handoffMessage(message: SessionMessage): TranscriptInput {
  return {
    role: message.role, text: message.text, attachments: message.attachments?.slice(), tools: message.tools?.map(handoffTool),
    steps: message.steps?.flatMap<TranscriptStepInput>(step => !step ? [] : step.kind === 'tool'
      ? [{ kind: step.kind, ...(step.tool ? { tool: handoffTool(step.tool) } : {}) }]
      : [{ kind: step.kind, text: asText(field(step, 'text')) }]),
  }
}

function sameSource(a: HandoffSource, b: HandoffSource) {
  return a.engine === b.engine && a.sessionId === b.sessionId &&
    (a.cwd === undefined || b.cwd === undefined || a.cwd === b.cwd)
}

const handoffPath = '/api/direct-chat/handoff/'

export function createHandoffHttp(deps: HandoffHttpDependencies) {
  const { handoffStore, nativeHandoffs } = deps

  function priorTranscript(references: (string | undefined)[], sources: (HandoffSource | undefined)[]) {
    const ids = new Set(references.filter(id => id !== undefined))
    if (ids.size > 1) throw reject(409, 'This session references multiple handoffs. Cannot determine which history to transfer.')
    const [id] = ids
    if (id === undefined) return null
    const transcript = handoffStore.readTranscript(id)
    if (!transcript || sources.some(link => link && !sameSource(link, transcript.source))) {
      throw reject(409, 'The previous handoff is incomplete or unavailable. Start a new handoff from the original session.')
    }
    return transcript
  }

  async function loadSourceForHandoff(sourceEngine: string, sourceSessionId: string, signal: AbortSignal): Promise<LoadedSource> {
    if (sourceEngine === 'native') {
      const nativeSource = await deps.readNativeSource(sourceSessionId, signal)
      const pendingNative = handoffStore.getPendingNative(sourceSessionId)
      const nativeLink = handoffStore.getNativeLink(sourceSessionId)
      // A blank pending target can predate DSH persistence; a committed link cannot stand in for its history.
      if (!nativeSource && nativeLink) throw reject(409, 'DSH session history is unavailable. Reopen the session and retry.')
      const priorContext = priorTranscript(
        [...(nativeSource?.priorHandoffIds ?? []), nativeLink?.id, pendingNative?.id, pendingNative?.source.id],
        [nativeLink ?? undefined, pendingNative?.source],
      )
      if (!nativeSource && !priorContext) throw reject(404, 'Unknown DSH session')
      const turns = mergeInheritedTurns(priorContext?.turns, nativeSource?.turns)
      if (!turns.length) throw reject(400, 'This session has no messages to hand off')
      return {
        source: {
          engine: 'native', sessionId: sourceSessionId,
          title: nativeSource?.title || priorContext?.source.title || 'DSH',
          cwd: nativeSource?.cwd || priorContext?.source.cwd || '',
          modelSpec: nativeSource?.modelSpec,
        },
        turns, canSummarize: typeof deps.llm()?.stream === 'function',
      }
    }
    if (!deps.engines.has(sourceEngine)) throw reject(400, 'Unknown source engine')
    const session = await deps.lookup(sourceSessionId, false)
    if (!session) throw reject(404, 'Unknown session')
    deps.requirePresent(sourceSessionId, session.record)
    if (session.record.engine !== sourceEngine) throw reject(400, 'Source engine does not match session')
    const { handoffFrom, handoffContext } = session.record
    const prior = priorTranscript([handoffFrom?.id, handoffContext?.id], [handoffFrom, handoffContext?.source])
    const currentTurns = groupIntoTurns(extractDirectMessages(session.record.messages.map(handoffMessage)))
    const turns = mergeInheritedTurns(prior?.turns, currentTurns)
    if (!turns.length) throw reject(400, 'This session has no messages to hand off')

    return {turns, ...await directSourceModel(session)}
  }

  async function directSourceModel(session: LiveSession) {
    const sourceEngine = session.record.engine
    const definition = deps.engines.get(sourceEngine)
    const dshProfile = deps.isDshProfile(sourceEngine, session.record.profileId)
    let dshBinding: LoadedSource['dshBinding']
    let cliLaunch: LoadedSource['cliLaunch']
    let cliModel: LoadedSource['cliModel']
    let canSummarizeCli = false
    if (dshProfile) {
      await deps.dshGateway.refresh().catch(() => {})
      const profile = deps.dshGateway.profiles(sourceEngine).find(item => item.id === session.record.profileId)
      const profileId = session.record.profileId
      const provider = profile?.provider || (profileId === undefined ? undefined : decodeURIComponent(profileId.slice(4)))
      dshBinding = { provider, model: session.record.dshModel || profile?.defaultModelId }
    } else if (sessionConfigId(session.record) === 'default' && cliSummarizer(sourceEngine)) {
      try {
        const { env, extraArgs, modelProvider } = deps.accountLaunch(session.record, definition)
        cliLaunch = { env, extraArgs, modelProvider }
        canSummarizeCli = true
      } catch {
        // An unavailable source account does not prevent verbatim handoff.
        cliLaunch = undefined
      }
      cliModel = sourceModel(session.record)
    }
    return {
      source: { engine: sourceEngine, sessionId: session.record.id, title: deps.displayTitle(session.record), cwd: session.record.cwd },
      dshBinding, cliLaunch, cliModel, canSummarize: dshProfile ? typeof deps.llm()?.stream === 'function' : canSummarizeCli,
    }
  }

  function readTarget(data: Record<string, unknown>) {
    const sourceEngine = textField(data.sourceEngine, 'sourceEngine').trim()
    const sourceSessionId = textField(data.sourceSessionId, 'sourceSessionId').trim()
    const targetEngine = textField(data.targetEngine, 'targetEngine').trim()
    if (targetEngine !== 'native' && !deps.engines.has(targetEngine)) throw reject(400, 'Unknown target engine')
    if (sourceEngine === targetEngine) throw reject(400, 'Choose a different target agent')
    return { sourceEngine, sourceSessionId, targetEngine }
  }

  async function withSignal(res: ServerResponse, run: (signal: AbortSignal) => Promise<void>) {
    const closed = new AbortController()
    const onClose = () => closed.abort()
    res.once('close', onClose)
    try { await run(AbortSignal.any([deps.signal, closed.signal])) }
    finally { res.off('close', onClose) }
  }

  async function draft(req: IncomingMessage, res: ServerResponse) {
    const data = await body(req)
    const {source, role, text} = readMessageSource(data)
    const {instructions} = data
    if (data.scope !== undefined || typeof instructions !== 'string' || instructions.length > 2000) throw reject(400, 'Invalid drafting request')
    const key = `${source.kind}:${source.id}`
    if (deps.pendingDrafts.has(key) || deps.pendingDrafts.size >= 3) throw reject(409, 'Message drafting is already in progress')
    const unavailable = () => reject(409, 'Drafting is unavailable for the current source model or configuration')
    deps.pendingDrafts.add(key)
    try {
      await withSignal(res, async signal => {
        const generate = async (model: Parameters<typeof draftSessionMessage>[0], context: DraftMessage[], check: () => void) => {
          check()
          const result = await draftSessionMessage({...model, llm:deps.llm(), signal}, instructions, context).catch(() => {
            signal.throwIfAborted()
            throw reject(502, 'The source model could not prepare the message')
          })
          check()
          if (!res.destroyed) json(res,200,{text:result})
        }
        if (source.kind === 'native') {
          const native = await deps.readNativeDraft(source.id,source.locator,role,text,signal)
          if (!native.draft || !deps.llm()?.stream) throw unavailable()
          return generate({source:{engine:'native',sessionId:source.id,modelSpec:native.draft.modelSpec}}, native.draft.context, native.check)
        }
        const session = await deps.lookup(source.id,false)
        if (!session || isChild(session.record) || !deps.engines.has(session.record.engine)) throw unavailable()
        const {record} = session
        const {profileId, configId, dshModel, modelProvider} = record
        const selectedModel = sourceModel(record)
        const check = () => {
          deps.requireWritable(session)
          if (session.record !== record || profileId !== record.profileId || configId !== record.configId ||
              modelProvider !== record.modelProvider || dshModel !== record.dshModel || selectedModel !== sourceModel(record)) throw unavailable()
          checkDirectMessage(record,source,role,text,deps.activeSession(session))
        }
        check()
        const model = await directSourceModel(session)
        if (!model.canSummarize || (model.dshBinding && (!model.dshBinding.provider || !model.dshBinding.model))) throw unavailable()
        return generate(model, draftContext(source.index,i=>record.messages[i]), check)
      })
    } finally { deps.pendingDrafts.delete(key) }
  }

  async function preview(req: IncomingMessage, res: ServerResponse) {
    const { sourceEngine, sourceSessionId, targetEngine } = readTarget(await body(req))
    return withSignal(res, async signal => {
      const loaded = await loadSourceForHandoff(sourceEngine, sourceSessionId, signal)
      const workspace = await collectWorkspaceSnapshot(loaded.source.cwd, signal)
      const pkg = buildHandoffPackage({ source: loaded.source, turns: loaded.turns, workspace })
      if (!res.destroyed) {
        json(res, 200, { source: loaded.source, targetEngine, workspace, mode: pkg.mode, stats: pkg.stats,
          previewPrompt: pkg.prompt, canSummarize: loaded.canSummarize })
      }
    })
  }

  async function create(req: IncomingMessage, res: ServerResponse) {
    const data = await body(req)
    const { sourceEngine, sourceSessionId, targetEngine } = readTarget(data)
    const summarize = data.summarize === true
    const targetNativeSessionId = asText(data.targetNativeSessionId)?.trim() || undefined
    return withSignal(res, async signal => {
      const loaded = await loadSourceForHandoff(sourceEngine, sourceSessionId, signal)
      if (summarize && !loaded.canSummarize) throw reject(409, 'Summary is unavailable with the current source configuration')
      const workspace = await collectWorkspaceSnapshot(loaded.source.cwd, signal)
      let summary = '', summaryModel = ''
      if (summarize) {
        const result = await generateSourceModelSummary({
          source: loaded.source, turns: loaded.turns, workspace, targetEngine, llm: deps.llm(),
          dshBinding: loaded.dshBinding, cliLaunch: loaded.cliLaunch, cliModel: loaded.cliModel, signal,
        })
        summary = result.summary
        summaryModel = result.model
      }

      const cwd = loaded.source.cwd && existsSync(loaded.source.cwd) ? loaded.source.cwd : homedir()
      const createTarget = targetEngine === 'native' ? undefined : await deps.prepareHandoffSession({
        engine: targetEngine, cwd, configId: data.configId, profileId: data.profileId, dshModel: data.dshModel, draft: false,
      })
      signal.throwIfAborted()
      return handoffStore.withExport(publish)

      async function publish(handoffId: string, retain: () => void) {
        const transcriptMd = formatTranscriptMarkdown({ source: loaded.source, turns: loaded.turns, workspace })
        const transcriptPath = handoffStore.writeTranscript(handoffId, transcriptMd)
        const pkg = buildHandoffPackage({ source: loaded.source, turns: loaded.turns, workspace, summary, summaryEngine: loaded.source.engine, transcriptPath })
        const now = Date.now()
        const handoffFrom = {
          id: handoffId, engine: loaded.source.engine, sessionId: loaded.source.sessionId, title: loaded.source.title, cwd: loaded.source.cwd,
          mode: pkg.mode, summaryUsed: pkg.stats.summaryUsed, ...(summaryModel ? { summaryModel } : {}), createdAt: now,
        }
        const displayContext = handoffStore.writeContext({
          id: handoffId, source: loaded.source, targetEngine, turns: loaded.turns, workspace, summary, summaryModel,
          mode: pkg.mode, stats: pkg.stats, prompt: pkg.prompt, createdAt: now,
        })
        const pendingPayload = { id: handoffId, prompt: pkg.prompt, mode: pkg.mode, stats: pkg.stats, source: handoffFrom, createdAt: now }

        if (!createTarget) {
          const { agents, workspaceRegistry, agentDefaultModel } = deps.nativeHost()
          const details = { handoffId, targetEngine, cwd: loaded.source.cwd, source: handoffFrom, stats: pkg.stats }
          if (!targetNativeSessionId && typeof agents?.create === 'function' && workspaceRegistry) {
            const targetCwd = realpathSync(cwd)
            // Brand only locally generated IDs and the contiguous positions of this seed.
            const nativeSessionId = `session-${randomUUID()}` as SessionId
            const sessionSeq = (value: 0 | 1 | 2 | 3) => value as SessionSeq
            const summaryLabel = `Handoff from ${engineDisplayName(handoffFrom.engine)}${handoffFrom.title ? `: ${handoffFrom.title}` : ''}`.slice(0, 120)
            const handoffMessage = Object.freeze<UserMessage>({
              id: String(randomUUID()) as MessageId, role: 'user', content: [{ type: 'text', text: pkg.prompt }],
              source: { kind: 'direct-chat:handoff', form: 'notice', summary: summaryLabel, handoffId,
                sourceEngine: handoffFrom.engine, sourceSessionId: handoffFrom.sessionId, sourceTitle: handoffFrom.title },
            })
            const seed: SessionEvent[] = [
              { type: 'turn/start', seq: sessionSeq(0), time: now, data: { turn: 1 } },
              { type: 'user/message', seq: sessionSeq(1), time: now, surfaceOp: 'append', data: handoffMessage },
              { type: 'turn/end', seq: sessionSeq(2), time: now, data: { turn: 1, reason: { kind: 'completed' } } },
            ]
            if (handoffFrom.title) seed.push({ type: 'session/title', seq: sessionSeq(3), time: now,
              data: { title: handoffFrom.title.slice(0, 120), messageSeqs: [], source: { kind: 'user' } } })
            let agentOptions: CreateAgentOptions['agentOptions'] = {}
            try {
              const selection = agentDefaultModel?.currentSelection?.()
              if (selection?.provider && selection.model) agentOptions = { provider: selection.provider, model: selection.model }
            } catch {}
            let targetWorkspace = workspaceRegistry.list?.()?.find(ws => normalizeCwdKey(ws.path) === normalizeCwdKey(targetCwd))
            if (!targetWorkspace && typeof workspaceRegistry.create === 'function') targetWorkspace = await workspaceRegistry.create(targetCwd)
            await agents.create({ sessionId: nativeSessionId, seed, meta: { cwd: targetCwd }, agentOptions })
            // The seed now references this export even if workspace attachment fails.
            retain()
            if (targetWorkspace && typeof targetWorkspace.attachSession === 'function') await targetWorkspace.attachSession(nativeSessionId)
            handoffStore.setNativeLink(nativeSessionId, handoffFrom)
            deps.broadcastGlobalStatus()
            if (!res.destroyed) json(res, 201, { ...details, targetSessionId: nativeSessionId, seeded: true, cwd: targetCwd })
            return
          }

          if (targetNativeSessionId) {
            const pending = handoffStore.setPendingNative(targetNativeSessionId, pendingPayload)
            retain()
            deps.broadcastGlobalStatus()
            if (!res.destroyed) json(res, 201, { ...details, targetSessionId: targetNativeSessionId, pending })
          } else {
            nativeHandoffs.stage(pendingPayload, now)
            retain()
            if (!res.destroyed) json(res, 201, details)
          }
          return
        }

        const created = createTarget({ title: loaded.source.title || targetEngine, handoffFrom, handoffContext: displayContext, pendingHandoff: pendingPayload })
        retain()
        deps.broadcastGlobalStatus()
        if (!res.destroyed) json(res, 201, { handoffId, targetEngine, session: deps.snapshot(created), stats: pkg.stats })
      }
    })
  }

  async function attach(req: IncomingMessage, res: ServerResponse) {
    const data = await body(req)
    const handoffId = textField(data.handoffId, 'handoffId').trim()
    const targetSessionId = textField(data.targetSessionId, 'targetSessionId').trim()
    json(res, 200, { pending: nativeHandoffs.attach(handoffId, targetSessionId) })
  }

  async function clear(req: IncomingMessage, res: ServerResponse) {
    const data = await body(req)
    const sessionId = textField(data.sessionId, 'sessionId').trim()
    const cleared = handoffStore.clearPendingNative(sessionId)
    if (cleared) deps.broadcastGlobalStatus()
    json(res, 200, { cleared })
  }

  async function context(res: ServerResponse, path: string) {
    const handoffId = decodeURIComponent(path.slice((handoffPath + 'context/').length))
    if (!handoffId || handoffId.includes('/')) throw reject(400, 'Invalid handoff ID')
    const saved = handoffStore.readDisplayContext(handoffId)
    if (!saved) throw reject(404, 'Handoff context not found')
    json(res, 200, saved)
  }

  async function nativeSnapshot(res: ServerResponse) {
    json(res, 200, nativeHandoffs.nativeHandoffSnapshot())
  }

  return function handleHandoffHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> | undefined {
    const path = url.pathname
    if (req.method === 'GET') {
      if (path === handoffPath + 'native') return nativeSnapshot(res)
      if (path.startsWith(handoffPath + 'context/')) return context(res, path)
    }
    if (req.method === 'POST') {
      if (path === handoffPath + 'message/draft') return draft(req, res)
      if (path === handoffPath + 'native/attach') return attach(req, res)
      if (path === handoffPath + 'native/clear') return clear(req, res)
      if (path === handoffPath + 'preview') return preview(req, res)
      if (path === handoffPath + 'create') return create(req, res)
    }
  }
}
