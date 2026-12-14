import { randomUUID } from 'node:crypto'
import { isBackgroundTool } from '../shared/background-tool.mjs'
import { reject } from './http.mjs'
import type { SessionMessage, SessionRecord } from './session-storage.mjs'
import { isPendingToolStatus, type TranscriptTool } from './transcript-activity.mjs'

type Activity = Pick<SessionMessage, 'thought' | 'plan' | 'tools' | 'steps'>
type Projection = { ref: string; activity: Activity; tools?: TranscriptTool[]; steps?: SessionMessage['steps'] }

function toolSummary(tool: TranscriptTool) {
  if (!tool || isPendingToolStatus(tool.status) || isBackgroundTool(tool)) return tool
  const { toolCallId, kind, status, locations } = tool
  return { toolCallId, kind, status, locations }
}

// Never persist refs or retain a detached session. History repairs replace the corresponding
// activity arrays; a previous reference must not resolve against a different revision or row.
export function createTranscriptView() {
  const revisions = new WeakMap<SessionMessage, Projection>()
  const suspended = new WeakMap<SessionRecord, Map<number,string>>()
  function current(message: SessionMessage) {
    const entry = revisions.get(message)
    const previous = entry?.activity
    if (previous && previous.steps === message.steps && previous.tools === message.tools &&
        previous.thought === message.thought && previous.plan === message.plan) return entry
  }

  function project(message: SessionMessage, ref?: string) {
    const { thought, plan, tools, steps, ...body } = message
    let entry = current(message)
    if (!entry) {
      // Keep only the cues for artifact placement and distinguishing silent turns from questions or errors.
      const cues: NonNullable<SessionMessage['steps']> = []
      for (const step of steps ?? []) {
        if (step?.kind === 'question' && step.question) {
          const { id, status } = step.question
          cues.push({ kind:'question', question:{ id, status } })
        } else if (step?.kind === 'tool' && step.tool) {
          const { locations, status } = step.tool
          if (locations?.length || (status && status !== 'completed')) {
            cues.push({ kind:'tool', tool:{ ...(locations?.length && { locations }), ...(status && { status }) } })
          }
        }
      }
      entry = { ref:ref ?? randomUUID(), activity:{ thought, plan, tools, steps }, tools:tools?.map(toolSummary),
        steps:cues.length ? cues : undefined }
      revisions.set(message, entry)
    }
    return { ...body, activityRef:entry.ref, plan, tools:entry.tools, steps:entry.steps }
  }

  function messages(rows: SessionMessage[], busy: boolean) {
    const live = busy ? Math.max(0, rows.findLastIndex(row => row.role === 'user')) : rows.length
    return rows.map((row, index) => index < live && row.role === 'assistant' &&
      (row.thought || row.tools?.length || row.steps?.length) ? project(row) : row)
  }

  function detail(rows: SessionMessage[], query: URLSearchParams) {
    const index = query.get('index'), ref = query.get('ref')
    if (!index || !/^(0|[1-9]\d*)$/.test(index) || !Number.isSafeInteger(Number(index)) || !ref) {
      throw reject(400, 'Invalid activity reference')
    }
    const row = rows[Number(index)]
    const entry = row && current(row)
    if (!entry || entry.ref !== ref) throw reject(409, 'Transcript changed. Reopen the session.')
    return entry.activity
  }
  // Retain only valid opaque references, never their payload. Storage verifies
  // the revision and row positions before the same record can be resumed.
  function suspend(record: SessionRecord, rows: SessionMessage[]) {
    const refs = new Map<number,string>()
    rows.forEach((row,index) => {
      const entry = current(row)
      if (entry) refs.set(index,entry.ref)
    })
    if (refs.size) suspended.set(record,refs)
  }
  function resume(record: SessionRecord) {
    const refs = suspended.get(record)
    if (!refs) return
    suspended.delete(record)
    for (const [index,ref] of refs) project(record.messages[index],ref)
  }
  function transfer(from: SessionMessage, to: SessionMessage) {
    const entry = current(from)
    if (entry) project(to,entry.ref)
  }
  return { messages, detail, suspend, resume, transfer }
}
