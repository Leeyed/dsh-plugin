import { randomUUID } from 'node:crypto'
import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { historyFile, requireNoHistoryWriter } from '../server/history-write.mjs'

type TextRange = [start: number, end: number]
type AnnotationFields = {
  archived: boolean
  flag?: TextRange
  stamp?: TextRange
  title?: string
  titleRange?: TextRange
}
type AnnotationChange = [range: TextRange | undefined, name: string, value: string]
type AnnotationSignal = Pick<AbortSignal, 'throwIfAborted'>

const protobufToken = /#[^\r\n]*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[A-Za-z_]\w*|\d+|[^\s]/g
const closingToken = new Map([['{', '}'], ['<', '>'], ['[', ']']])
const boolValue = new Map([['true', true], ['True', true], ['t', true], ['1', true],
  ['false', false], ['False', false], ['f', false], ['0', false]])

function annotationFields(text: string): AnnotationFields {
  // Go prototext can serialize every field on one line. Ignore quoted contents,
  // comments and nested fields before locating the two top-level annotations.
  const tokens = [...text.matchAll(protobufToken)].filter(([token]) => !token.startsWith('#'))
  const nesting: string[] = []
  let archived = false
  let flag: TextRange | undefined, stamp: TextRange | undefined, stampStart: number | undefined
  let title: string | undefined, titleRange: TextRange | undefined
  for (const [i, token] of tokens.entries()) {
    const [value] = token
    if (!nesting.length) {
      const next = tokens[i + 1]
      const fieldValue = next?.[0] === ':' ? tokens[i + 2] : next
      if (value === 'archived' && next?.[0] === ':') {
        const parsed = fieldValue && boolValue.get(fieldValue[0])
        if (flag || parsed === undefined) throw new Error('Invalid AGY archive annotation')
        archived = parsed
        flag = [fieldValue.index, fieldValue.index + fieldValue[0].length]
      } else if (value === 'archival_status_timestamp' && next && (next[0] === ':' || closingToken.has(next[0]))) {
        if (stamp || !fieldValue || !['{', '<'].includes(fieldValue[0])) throw new Error('Invalid AGY archival timestamp')
        stampStart = fieldValue.index
      } else if (value === 'title' && next?.[0] === ':') {
        if (titleRange || !fieldValue || !/^["']/.test(fieldValue[0])) throw new Error('Invalid AGY title annotation')
        let end = i + 2
        while (/^["']/.test(tokens[end + 1]?.[0] ?? '')) end++
        titleRange = [fieldValue.index, tokens[end].index + tokens[end][0].length]
        // Go normally emits JSON-compatible strings here. Preserve other valid
        // prototext spellings even when the SQLite title is the safer display value.
        try { title = tokens.slice(i + 2, end + 1).map(token => JSON.parse(token[0])).join('') } catch {}
      }
    }
    const closer = closingToken.get(value)
    if (closer !== undefined) nesting.push(closer)
    else if (['}', '>', ']'].includes(value)) {
      if (nesting.pop() !== value) throw new Error('Invalid AGY annotations')
      if (!nesting.length && stampStart !== undefined) {
        stamp = [stampStart, token.index + 1]
        stampStart = undefined
      }
    } else if (value === '"' || value === "'") throw new Error('Invalid AGY annotation string')
  }
  if (nesting.length || stampStart !== undefined) throw new Error('Invalid AGY annotations')
  return { archived, flag, stamp, title, titleRange }
}

function annotationPath(directory: string, remoteId: string) {
  return join(directory, 'annotations', remoteId + '.pbtxt')
}

export function agyAnnotations(directory: string, remoteId: string): Partial<AnnotationFields> {
  try { return annotationFields(readFileSync(annotationPath(directory, remoteId), 'utf8')) }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { archived: false } : {} }
}

function updateAnnotations(
  directory: string, remoteId: string, operation: 'archiving' | 'renaming', signal: AnnotationSignal | undefined,
  update: (fields: AnnotationFields) => AnnotationChange[] | undefined,
) {
  signal?.throwIfAborted()
  const file = annotationPath(directory, remoteId)
  const original = historyFile(file, 'AGY annotations', operation)
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(original.bytes)
  const fields = annotationFields(text)
  const changes = update(fields)
  if (!changes?.length) return
  if (original.before) requireNoHistoryWriter(file)

  const replacements: [start: number, end: number, value: string][] = []
  const additions: string[] = []
  for (const [range, name, value] of changes) {
    if (range) replacements.push([...range, value])
    else additions.push(`${name}:${value}`)
  }
  let next = text
  for (const [start, end, value] of replacements.sort((a, b) => b[0] - a[0])) {
    next = next.slice(0, start) + value + next.slice(end)
  }
  if (additions.length) {
    if (next && !next.endsWith('\n')) next += '\n'
    next += additions.join('\n') + '\n'
  }

  const folder = dirname(file)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const temporary = join(folder, '.' + randomUUID() + '.tmp')
  writeFileSync(temporary, next, { flag: 'wx', mode: 0o600 })
  try {
    if (original.before) chmodSync(temporary, Number(original.before.mode & 0o777n))
    signal?.throwIfAborted()
    original.replace(() => linkSync(temporary, file))
  } finally {
    rmSync(temporary, { force: true })
  }
}

export function writeAgyArchive(directory: string, remoteId: string, archived: boolean, signal?: AnnotationSignal) {
  updateAnnotations(directory, remoteId, 'archiving', signal, fields => {
    if (fields.archived === archived) return
    const now = Date.now()
    const stamp = `{seconds:${Math.floor(now / 1000)} nanos:${(now % 1000) * 1_000_000}}`
    return [[fields.flag, 'archived', String(archived)], [fields.stamp, 'archival_status_timestamp', stamp]]
  })
}

export function writeAgyTitle(directory: string, remoteId: string, title: string, signal?: AnnotationSignal) {
  updateAnnotations(directory, remoteId, 'renaming', signal, fields => {
    if (fields.title !== title) return [[fields.titleRange, 'title', JSON.stringify(title)]]
  })
}
