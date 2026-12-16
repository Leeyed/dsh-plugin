import { existsSync } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { agyDataDirectory as dataDirectory, agyIdeDataDirectory } from '../server/agy-session-history.mjs'
import { messageClock, nativeUuid, openNativeDatabase } from '../server/native-history.mjs'
import { metricCount, recentTranscript, recentTranscriptLines, summedUsage, totalInput, turnMetrics } from '../server/persisted-metrics.mjs'
import { agyCommandExecution, agyToolActivity, agyTranscriptCommandResult } from '../server/agy-tool-activity.mjs'
import { completeExecution } from '../server/command-execution.mjs'
import { agyAnnotations } from './agy-archive.mjs'
import { combinedTurnUsage, turnUsage } from './turn-usage.mjs'

type Row = Record<string, unknown>
type PlannerRequest = Row & { step_index: number }
type HistoryLocation = { file?: string; remoteId: string }

// Older indexes can omit columns entirely; present SQLite columns can be NULL.
type SummaryRow = {
  conversation_id?: string | null
  parent_conversation_id?: string | null
  title?: string | null
  agent_name?: string | null
  created_at?: number | string | null
  last_modified_time?: number | string | null
  workspace_uris?: string | Uint8Array | null
  nesting_depth?: number | null
  step_count?: number | null
  status?: string | null
  killed?: number | null
  not_fully_idle?: number | null
}
type FtsChunk = Partial<Record<`${'user' | 'agent'}_${'body' | 'step_byte_offsets'}`, string | Uint8Array | null>>

type TranscriptTool = ReturnType<typeof agyToolActivity> & {
  toolCallId: unknown
  title: unknown
  status: 'completed' | 'failed' | 'in_progress'
  execution?: ReturnType<typeof completeExecution>
}
type TranscriptStep = { kind: 'thought'; text: string } | { kind: 'tool'; tool: TranscriptTool }
type TranscriptMessage = {
  role: 'user' | 'assistant'
  text: string
  timestamp?: number
  phase?: 'commentary'
  thought?: string
  tools?: TranscriptTool[]
  steps?: TranscriptStep[]
  turnUsage?: ReturnType<typeof combinedTurnUsage>
}

const usageFields = {
  inputTokens: (usage: Row) => totalInput(usage.input_tokens, usage.cache_read_tokens, usage.cache_write_tokens ?? 0),
  outputTokens: 'output_tokens', reasoningTokens: 'thinking_output_tokens',
  cacheReadTokens: 'cache_read_tokens', cacheWriteTokens: 'cache_write_tokens',
}

function workspace(row: SummaryRow) {
  try {
    const uris: unknown = JSON.parse(row.workspace_uris as string)
    if (!Array.isArray(uris) || typeof uris[0] !== 'string') return
    return {cwd:fileURLToPath(uris[0]), ...(uris.length > 1 ? {workspaceDiscovery:false as const} : {})}
  } catch { return undefined }
}

function status(row: SummaryRow) {
  const nativeStatus = row.status as string
  if (row.killed) return 'cancelled'
  if (row.not_fully_idle || /RUNNING|BUSY/.test(nativeStatus)) return 'running'
  if (/FAIL|ERROR/.test(nativeStatus)) return 'failed'
  if (/CANCEL|STOP/.test(nativeStatus)) return 'cancelled'
  if (nativeStatus === 'CASCADE_RUN_STATUS_IDLE') return 'idle'
}

function isNativeId(value: SQLOutputValue | undefined): value is string {
  return nativeUuid.test(value as string)
}

// A cascade writes a planner step before each tool batch, so a transcript that ends on a
// tool result is still working until it goes quiet for longer than this window.
const CHILD_ACTIVE_WINDOW_MS = 5 * 60_000

function ageMs(step: Row) {
  const createdAt = typeof step?.created_at === 'string' ? Date.parse(step.created_at) : NaN
  return Number.isFinite(createdAt) ? Date.now() - createdAt : Infinity
}

async function childActivity({ file, remoteId, status }: HistoryLocation & { status?: string }) {
  if (status && status !== 'idle' && status !== 'running') return { status }
  if (!file || !nativeUuid.test(remoteId)) return { status: status === 'running' ? status : undefined }
  const logs = join(dirname(file), 'brain', remoteId, '.system_generated', 'logs')
  let rows = await recentTranscript(join(logs, 'transcript.jsonl')).catch(() => [])
  if (!rows.length) rows = await recentTranscript(join(logs, 'transcript_full.jsonl')).catch(() => [])
  const observed = transcriptStatus(rows)
  const current = status === 'running' ? status : observed
  // A resumed worker can be much younger than its conversation. Use only a
  // current request visible in the bounded transcript tail.
  const startedAt = observed === 'running' ? messageClock(rows.findLast(row => row.type === 'USER_INPUT')?.created_at).timestamp : undefined
  return { status: current, startedAt }
}

function transcriptStatus(rows: Row[]) {
  const last = rows.at(-1)
  if ((last?.type === 'GENERIC' || last?.type === 'USER_INPUT') && ageMs(last) < CHILD_ACTIVE_WINDOW_MS) return 'running'
  // A parent invoke_subagent result only confirms creation. A background tool can also outlive the worker.
  const step = rows.findLast(row => row.type === 'USER_INPUT' ||
    (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL') ||
    (row.type === 'ERROR_MESSAGE' && row.source === 'SYSTEM'))
  if (step?.type === 'ERROR_MESSAGE' && step.status === 'DONE') return 'failed'
  if (step?.type !== 'PLANNER_RESPONSE') return
  if (step.status === 'GENERATING' || step.status === 'RUNNING') return 'running'
  if (step.status === 'ERROR') return 'failed'
  if (step.status === 'CANCELED') return 'cancelled'
  const hasNoTools = step.tool_calls == null || (Array.isArray(step.tool_calls) && step.tool_calls.length === 0)
  if (step.status === 'DONE' && hasNoTools && typeof step.content === 'string' && step.content.trim()) return 'completed'
}

export function hasAgyConversationData(directory: string, remoteId: string) {
  return existsSync(join(directory, 'conversations', remoteId + '.db')) ||
    existsSync(join(directory, 'brain', remoteId, '.system_generated', 'logs', 'transcript.jsonl'))
}

function listDirectory(directory: string, requested?: string) {
  const file = join(directory, 'conversation_summaries.db')
  const db = openNativeDatabase(file)
  if (!db) return []
  try {
    const columns = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(column => column.name))
    const fields = [
      'conversation_id', 'title', 'agent_name', 'created_at', 'last_modified_time', 'workspace_uris',
      'parent_conversation_id', 'nesting_depth', 'step_count', 'status', 'killed', 'not_fully_idle',
    ].filter(field => columns.has(field))
    if (!fields.length) return []
    const summaries: SummaryRow[] = db.prepare('SELECT ' + fields.join(', ') + ' FROM conversation_summaries').all()
    const byId = new Map(summaries.map(row => [row.conversation_id, row]))
    const parents = new Map<SQLOutputValue | undefined, Set<string>>()
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='conversation_parents'").get()) {
      const links = requested ? db.prepare('SELECT conversation_id, parent_id FROM conversation_parents WHERE conversation_id = ?').all(requested)
        : db.prepare('SELECT conversation_id, parent_id FROM conversation_parents').all()
      for (const row of links) {
        if (!isNativeId(row.parent_id)) continue
        let ids = parents.get(row.conversation_id)
        if (!ids) parents.set(row.conversation_id, ids = new Set())
        ids.add(row.parent_id)
      }
    }
    const selected = requested ? summaries.filter(row => row.conversation_id === requested) : summaries
    return selected.flatMap(row => {
      const remoteId = row.conversation_id
      const nativeParents = [...(parents.get(remoteId) ?? [])]
      const linked = nativeParents.length === 1 ? nativeParents[0]
        : nativeParents.find(parentId => (byId.get(parentId)?.nesting_depth ?? NaN) === (row.nesting_depth as number) - 1)
      const nativeParent = isNativeId(row.parent_conversation_id) ? row.parent_conversation_id : linked
      if (!isNativeId(remoteId) || ((row.step_count as number) <= 0 && !nativeParent)) return []
      const { archived, title } = agyAnnotations(directory, remoteId)
      const parent = nativeParent && byId.get(nativeParent)
      return [{
        remoteId, nativeParent, ...(workspace(row) ?? (parent && workspace(parent))),
        title: title || row.title || row.agent_name, createdAt: row.created_at, updatedAt: row.last_modified_time,
        status: status(row), archived, file,
      }]
    })
  } finally { db.close() }
}

function list({ home = homedir(), directory, remoteId }: { home?: string; directory?: string; remoteId?: string }) {
  if (directory) return listDirectory(directory, remoteId)
  const directories = [...new Set([dataDirectory(home), agyIdeDataDirectory(home)])]
  const byId = new Map<string, ReturnType<typeof listDirectory>[number]>()
  for (const dir of directories) {
    for (const entry of listDirectory(dir, remoteId)) {
      const prev = byId.get(entry.remoteId)
      if (!prev) {
        byId.set(entry.remoteId, entry)
        continue
      }
      const prevHasData = hasAgyConversationData(dirname(prev.file), prev.remoteId)
      const nextHasData = hasAgyConversationData(dirname(entry.file), entry.remoteId)
      if ((!prevHasData && nextHasData) || (prevHasData === nextHasData && (entry.updatedAt ?? 0) > (prev.updatedAt ?? 0))) {
        byId.set(entry.remoteId, entry)
      }
    }
  }
  return [...byId.values()]
}

function unwrapAgyUserText(text: unknown) {
  if (typeof text !== 'string') return ''
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text)
  if (match) return match[1].trim()
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim()
}

function markIntermediateCommentary(rows: TranscriptMessage[]): TranscriptMessage[] {
  return rows.map((msg, i) => {
    if (msg.role === 'assistant' && rows[i + 1]?.role === 'assistant') {
      return { ...msg, phase: 'commentary' }
    }
    return msg
  })
}

// Blank lines are harmless, but a damaged record breaks the planner sequence.
function transcriptStep(line: string) {
  let row: unknown
  try { row = JSON.parse(line) } catch { return undefined }
  return row && typeof row === 'object' && !Array.isArray(row) ? row as Row : null
}

const changedLog = Symbol('changed log')

async function transcriptFileMessages(logFile: string) {
  const handle = await open(logFile, 'r').catch(() => undefined)
  if (!handle) return null
  try {
    const before = await handle.stat({ bigint:true })
    if (!before.isFile() || !before.size) return null
    // Stop at the original EOF even if the CLI keeps appending steps.
    const lines = handle.readLines({ end:Number(before.size) - 1, highWaterMark:128 * 1024, autoClose:false })
    const rows: TranscriptMessage[] = []
    let pendingThought = ''
    let pendingTools: TranscriptTool[] = []
    let pendingSteps: TranscriptStep[] = []
    let nextToolId = 0
    let toolBatch: { stepIndex: unknown; tools: TranscriptTool[]; results: Row[] } | undefined
    const usageTracker = agyUsageTracker()
    const flushToolResults = () => {
      const batch = toolBatch
      toolBatch = undefined
      if (!batch || batch.tools.length !== batch.results.length ||
          batch.results.some((step, index) => step.step_index !== (batch.stepIndex as number) + index + 1)) return
      for (const [index, tool] of batch.tools.entries()) {
        if (tool.kind !== 'execute') continue
        const result = batch.results[index]
        const execution = agyTranscriptCommandResult(result.content)
        if (execution) tool.execution = completeExecution(tool.execution, execution)
        if (result.status === 'ERROR' || execution?.exitCode) tool.status = 'failed'
        else if (result.status === 'RUNNING') tool.status = 'in_progress'
      }
    }
    const flushTo = (target?: TranscriptMessage) => {
      if (!pendingThought && !pendingTools.length && !pendingSteps.length) return
      if (!target) {
        target = { role: 'assistant', text: '' }
        rows.push(target)
      }
      if (pendingThought) {
        target.thought = target.thought ? `${target.thought}\n\n${pendingThought}` : pendingThought
        pendingThought = ''
      }
      if (pendingTools.length) {
        target.tools = [...(target.tools || []), ...pendingTools]
        pendingTools = []
      }
      if (pendingSteps.length) {
        target.steps = [...(target.steps || []), ...pendingSteps]
        pendingSteps = []
      }
    }
    for await (const line of lines) {
      if (!line.trim()) continue
      const step = transcriptStep(line)
      const requests = usageTracker.add(step)
      if (step === undefined) continue
      if (step?.type === 'GENERIC' && step.source === 'MODEL' && toolBatch) {
        if (toolBatch.results.length <= toolBatch.tools.length) toolBatch.results.push(step)
        continue
      }
      flushToolResults()
      if (step?.type === 'USER_INPUT') {
        flushTo()
        const text = unwrapAgyUserText(step.content)
        if (text) rows.push({ role: 'user', text, ...messageClock(step.created_at) })
        else usageTracker.reset()
      } else if (step?.type === 'PLANNER_RESPONSE') {
        const thinking = typeof step.thinking === 'string' ? step.thinking.trim() : ''
        if (thinking) {
          pendingThought = pendingThought ? `${pendingThought}\n\n${thinking}` : thinking
          const lastStep = pendingSteps.at(-1)
          if (lastStep?.kind === 'thought') lastStep.text = `${lastStep.text}\n\n${thinking}`
          else pendingSteps.push({ kind: 'thought', text: thinking })
        }
        const text = typeof step.content === 'string' ? step.content.trim() : ''
        if (text) {
          const assistant: TranscriptMessage = { role: 'assistant', text, ...messageClock(step.created_at) }
          const usage = requests && combinedTurnUsage(requests.map(request => turnUsage({
            inputTokens: usageFields.inputTokens(request), outputTokens: request.output_tokens,
            cacheReadTokens: request.cache_read_tokens, cacheWriteTokens: request.cache_write_tokens,
            reasoningTokens: request.thinking_output_tokens,
          }, true)))
          if (usage) assistant.turnUsage = usage
          flushTo(assistant)
          rows.push(assistant)
        }
        if (Array.isArray(step.tool_calls) && step.tool_calls.length) {
          toolBatch = { stepIndex: step.step_index, tools: [], results: [] }
          for (const tc of step.tool_calls as (Row | null)[]) {
            const rawArgs = tc?.args
            const args = (typeof rawArgs === 'string' ? (() => { try { return JSON.parse(rawArgs) as unknown } catch { return { input: rawArgs } } })() : (rawArgs ?? {})) as Row
            const name = tc?.name as string
            const title = args?.toolSummary || name || 'Tool'
            const execution = agyCommandExecution(name, args)
            const tool: TranscriptTool = {
              toolCallId: tc?.id || `tool-${nextToolId++}`,
              title,
              status: 'completed',
              ...agyToolActivity(name, args),
              ...(execution ? { execution } : {}),
            }
            toolBatch.tools.push(tool)
            pendingTools.push(tool)
            pendingSteps.push({ kind: 'tool', tool })
          }
        }
      }
    }
    flushToolResults()
    flushTo()
    const after = await stat(logFile, { bigint:true }).catch(() => undefined)
    if (!after || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return changedLog
    return rows.length ? markIntermediateCommentary(rows) : null
  } catch {
    return null
  } finally { await handle.close() }
}

async function messages(entry: HistoryLocation) {
  return (await continuation(entry)).rows
}

async function continuation({ file, remoteId }: HistoryLocation) {
  if (file) {
    const logs = join(dirname(file), 'brain', remoteId, '.system_generated', 'logs')
    for (const name of ['transcript_full.jsonl','transcript.jsonl']) {
      const log = join(logs,name)
      const first = await transcriptFileMessages(log)
      const result = first === changedLog ? await transcriptFileMessages(log) : first
      // An unstable full log is not evidence that the shorter fallback is authoritative.
      if (result === changedLog || (first === changedLog && !result)) return { rows: [], start: 0 }
      if (result) return { rows: result, start: 0, fileBacked: name === 'transcript_full.jsonl' }
    }
  }
  return { rows: ftsMessages(file, remoteId), start: 0 }
}

function ftsMessages(file: string | undefined, remoteId: string) {
  const db = file ? openNativeDatabase(file) : undefined
  if (!db) return []
  try {
    const chunks: FtsChunk[] = db.prepare(`
      SELECT user_step_byte_offsets, agent_step_byte_offsets, user_body, agent_body
      FROM conversations_fts WHERE conversation_id = ? ORDER BY CAST(chunk_index AS INTEGER)
    `).all(remoteId)
    const all = chunks.flatMap(chunk => {
      const steps: { step: number; role: TranscriptMessage['role']; text: string }[] = []
      for (const [role, prefix] of [['user', 'user'], ['assistant', 'agent']] as const) {
        const text = Buffer.from(chunk[`${prefix}_body`] || '')
        const offsets = JSON.parse(Buffer.from(chunk[`${prefix}_step_byte_offsets`] || '[]').toString() || '[]') as [number, number][]
        if (!offsets.length && text.length) {
          const part = (role === 'user' ? unwrapAgyUserText(text.toString()) : text.toString()).trim()
          if (part) steps.push({ step: role === 'user' ? 0 : 1, role, text: part })
          continue
        }
        for (const [i, [step, start]] of offsets.entries()) {
          const raw = text.subarray(start, offsets[i + 1]?.[1] ?? text.length).toString()
          const part = (role === 'user' ? unwrapAgyUserText(raw) : raw).trim()
          if (part) steps.push({ step, role, text: part })
        }
      }
      steps.sort((a, b) => a.step - b.step)
      return steps.map(({ role, text }) => ({ role, text }))
    })
    return markIntermediateCommentary(all)
  } finally { db.close() }
}

function packedVarint(bytes: Uint8Array, offset: number): [number, number] {
  let number = 0
  for (let shift = 0; offset < bytes.length && shift < 70; shift += 7) {
    const byte = bytes[offset++]
    number += (byte & 127) * 2 ** shift
    if (byte < 128) return [number, offset]
  }
  throw new Error('Invalid AGY protobuf varint')
}

function protoFields(bytes: unknown, field: number) {
  if (!(bytes instanceof Uint8Array)) return []
  const values: (number | Uint8Array)[] = []
  let offset = 0
  while (offset < bytes.length) {
    const [tag, dataOffset] = packedVarint(bytes, offset)
    offset = dataOffset
    let value: number | Uint8Array | undefined
    switch (tag % 8) {
      case 0: [value, offset] = packedVarint(bytes, offset); break
      case 1: offset += 8; break
      case 2: {
        const [length, start] = packedVarint(bytes, offset)
        offset = start + length
        if (Math.floor(tag / 8) === field && offset <= bytes.length) value = bytes.subarray(start, offset)
        break
      }
      case 5:
        if (Math.floor(tag / 8) === field && offset + 4 <= bytes.length) {
          value = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getFloat32(0, true)
        }
        offset += 4
        break
      default: throw new Error('Invalid AGY protobuf wire type')
    }
    if (offset > bytes.length || tag < 8) throw new Error('Invalid AGY protobuf field')
    if (value !== undefined && Math.floor(tag / 8) === field) values.push(value)
  }
  return values
}

const protoField = (bytes: unknown, field: number) => protoFields(bytes, field).at(-1)

function includesStep(value: number | Uint8Array, index: number) {
  if (!(value instanceof Uint8Array)) return value === index
  let offset = 0
  while (offset < value.length) {
    const [step, next] = packedVarint(value, offset)
    if (step === index) return true
    offset = next
  }
  return false
}

function contextMetadata(db: DatabaseSync, step?: number) {
  // CortexStepGeneratorMetadata.step_indices locates the model request for this planner step.
  // ContextWindowMetadata stores the native pre-request context estimate.
  const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 64').iterate()
  for (const { data } of rows) {
    if (step !== undefined && !protoFields(data, 2).some(indices => includesStep(indices, step))) continue
    const metadata = protoField(data, 1)
    const context = protoField(protoField(metadata, 9), 10)
    if (context instanceof Uint8Array) return { context, model: protoField(metadata, 19) }
    if (step !== undefined) return
  }
}

function contextMetrics(db: DatabaseSync, step: number) {
  const context = contextMetadata(db, step)?.context
  const contextUsed = protoField(context, 1)
  const contextSize = protoField(context, 4)
  return {
    ...(metricCount(contextUsed) ? { contextUsed, contextEstimated: true } : {}),
    ...(metricCount(contextSize) && contextSize > 0 ? { contextSize } : {}),
  }
}

export function sessionContext({ file, remoteId, home = homedir() }: HistoryLocation & { home?: string }) {
  let db
  try {
    if (!nativeUuid.test(remoteId)) return
    const directory = file ? dirname(file) : dataDirectory(home)
    db = openNativeDatabase(join(directory, 'conversations', remoteId + '.db'))
    if (!db) return
    const reading = contextMetadata(db)
    if (!reading) return
    const { context, model } = reading
    const used = protoField(context, 1)
    const size = protoField(context, 4)
    const categories = protoFields(protoField(context, 3), 1).flatMap(group => {
      const label = protoField(group, 1)
      const tokens = Math.round(protoField(group, 4) as number)
      if (!(label instanceof Uint8Array) || !metricCount(tokens)) return []
      const name = Buffer.from(label).toString('utf8').trim()
      return name ? [{ name, tokens }] : []
    })
    return { source: 'native' as const, categories,
      ...(model instanceof Uint8Array ? { model: Buffer.from(model).toString('utf8') } : {}),
      ...(metricCount(used) ? { used, estimated: true } : {}), ...(metricCount(size) && size > 0 ? { size } : {}) }
  } catch { return undefined } finally { db?.close() }
}

function storedRequestUsage(db: DatabaseSync, requests: PlannerRequest[]) {
  const find = db.prepare('SELECT metadata FROM steps WHERE idx = ?')
  return requests.map(request => {
    // CortexStepMetadata.model_usage is a ModelUsageStats protobuf.
    const usage = protoField(find.get(request.step_index)?.metadata, 9)
    if (!(usage instanceof Uint8Array) || (protoField(usage, 2) ?? 0) !== request.input_tokens ||
        (protoField(usage, 3) ?? 0) !== request.output_tokens || (protoField(usage, 5) ?? 0) !== request.cache_read_tokens) return request
    const thought = protoField(usage, 9)
    const response = protoField(usage, 10)
    const reasoning = thought === undefined && response === request.output_tokens ? 0 : thought
    return { ...request, cache_write_tokens: protoField(usage, 4) ?? 0,
      thinking_output_tokens: metricCount(reasoning) && reasoning <= (request.output_tokens as number) ? reasoning : undefined }
  })
}

function persistedTurnMetrics(file: string, remoteId: string, requests: PlannerRequest[]) {
  let counts = summedUsage(requests, usageFields)
  let context
  let db
  try {
    db = openNativeDatabase(join(dirname(file), 'conversations', remoteId + '.db'))
    if (db) {
      try { counts = summedUsage(storedRequestUsage(db, requests), usageFields) } catch {}
      try { context = contextMetrics(db, requests.at(-1)!.step_index) } catch {}
    }
  } catch {} finally { db?.close() }
  return turnMetrics({ ...counts, ...context })
}

function agyUsageTracker() {
  let turn: { next: number; requests: PlannerRequest[] } | undefined
  const add = (row: Row | null | undefined) => {
    if (!row) { turn = undefined; return }
    if (row.type === 'USER_INPUT') {
      turn = row.status === 'DONE' && row.source === 'USER_EXPLICIT' && metricCount(row.step_index)
        ? { next: row.step_index + 1, requests: [] } : undefined
    } else if (turn && row.step_index !== turn.next++) {
      turn = undefined
    } else if (turn && row.type === 'PLANNER_RESPONSE') {
      if (row.status !== 'DONE' || row.source !== 'MODEL') {
        turn = undefined
        return
      }
      // The sequence check above ensures this request has a numeric step index.
      const { step_index, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, thinking_output_tokens } = row
      turn.requests.push({ step_index:step_index as number, input_tokens, output_tokens, cache_read_tokens,
        cache_write_tokens, thinking_output_tokens })
      const hasNoTools = row.tool_calls == null || (Array.isArray(row.tool_calls) && row.tool_calls.length === 0)
      if (hasNoTools && typeof row.content === 'string' && row.content.trim()) {
        // The planner's created_at precedes generation. The log has no turn finish time.
        const { requests } = turn
        turn = undefined
        return requests
      }
    }
  }
  return { add, reset: () => { turn = undefined } }
}

async function metrics({ file, remoteId }: HistoryLocation) {
  if (!file || !nativeUuid.test(remoteId)) return
  const transcript = join(dirname(file), 'brain', remoteId, '.system_generated', 'logs', 'transcript.jsonl')
  const tracker = agyUsageTracker()
  let latest
  for (const line of await recentTranscriptLines(transcript)) {
    if (line.trim()) latest = tracker.add(transcriptStep(line)) ?? latest
  }
  if (latest) return persistedTurnMetrics(file, remoteId, latest)
}

export function conversationDirectory(remoteId: string, home = homedir()) {
  if (typeof remoteId !== 'string' || !nativeUuid.test(remoteId)) throw new Error('A native AGY session ID is required')
  const directories = [...new Set([dataDirectory(home), agyIdeDataDirectory(home)])]
  let foundIndex = false
  let fallback
  for (const directory of directories) {
    const db = openNativeDatabase(join(directory, 'conversation_summaries.db'))
    if (!db) continue
    foundIndex = true
    try {
      if (db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ?').get(remoteId)) {
        if (hasAgyConversationData(directory, remoteId)) return directory
        fallback ??= directory
      }
    } finally { db.close() }
  }
  if (fallback) return fallback
  if (!foundIndex) throw Object.assign(new Error('AGY conversation index was not found'), { status: 409 })
  throw Object.assign(new Error('AGY conversation was not found'), { status: 404 })
}

export const history = { list, messages, metrics, context: sessionContext, childActivity, continuation }
