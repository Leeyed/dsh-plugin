import { isDeepStrictEqual } from 'node:util'
import type { SessionHeader } from './session-database.mjs'
import type { SessionMessage } from './session-storage.mjs'

type StoredMessage = SessionMessage & { toolsFromSteps?: number }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function validHeader(data: unknown, id: string): data is SessionHeader {
  return object(data) && data.id === id && typeof data.engine === 'string' && typeof data.cwd === 'string' &&
    typeof data.createdAt === 'number' && typeof data.updatedAt === 'number' && !('messages' in data) &&
    Array.isArray(data.queue) && ['queue', 'nativeAgents', 'manualHandoffs', 'options'].every(key => {
      const items = data[key]
      return items === undefined || (Array.isArray(items) && items.every(object))
    })
}

// The ordered steps are authoritative only when both live views agree exactly.
export function packMessage(message: SessionMessage): StoredMessage {
  // Adapter history may contain extra fields. Only this codec can set the marker.
  if ('toolsFromSteps' in message) {
    const { toolsFromSteps, ...live } = message
    message = live
  }
  if (!message.tools?.length || !message.steps?.length) return message
  let index = 0
  for (const step of message.steps) {
    if (step?.kind !== 'tool') continue
    const tool = message.tools[index++]
    if (!tool || (tool !== step.tool && !isDeepStrictEqual(tool, step.tool))) return message
  }
  if (index !== message.tools.length) return message
  const { tools, ...row } = message
  return { ...row, toolsFromSteps:tools.length }
}

function validMessage(value: unknown): value is StoredMessage {
  return object(value) && (value.role === 'user' || value.role === 'assistant') && typeof value.text === 'string' &&
    [value.tools,value.steps].every(list => list === undefined || (Array.isArray(list) && list.every(object)))
}

export function unpackMessage(message: unknown): SessionMessage {
  if (!validMessage(message)) throw Error('Invalid saved message')
  for (const step of message.steps ?? []) {
    if (step.kind === 'tool' && !object(step.tool)) throw Error('Invalid saved tool')
    if (step.kind === 'question' && !object(step.question)) throw Error('Invalid saved question')
  }
  if (message.toolsFromSteps === undefined) return message
  const { toolsFromSteps, ...row } = message
  const tools = row.steps?.flatMap(step => step?.kind === 'tool' ? [step.tool] : [])
  if (row.tools !== undefined || !tools?.length || tools.length !== toolsFromSteps || tools.some(tool => !tool || typeof tool !== 'object')) {
    throw new Error('Invalid stored tool references')
  }
  // compactMessages builds independent tool objects for the two live views.
  return { ...row, tools }
}
