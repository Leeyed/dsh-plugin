import { suffixWindow, textPrefix, textSuffix } from './preview-text.mjs'

const executionText = {
  command: [8 * 1024, 'commandTruncated'],
  input: [8 * 1024, 'inputTruncated'],
  output: [16 * 1024, 'outputTruncated'],
  stdout: [16 * 1024, 'outputTruncated'],
  stderr: [16 * 1024, 'outputTruncated'],
} as const
const outputFields = ['output', 'stdout', 'stderr'] as const
type TextField = keyof typeof executionText
type OutputField = typeof outputFields[number]
type TruncationFlag = typeof executionText[TextField][1]
type Execution = Partial<Record<TextField | `${OutputField}Tail`, string>> &
  Partial<Record<TruncationFlag, boolean>> & { exitCode?: number; background?: boolean }

function isOutputField(field: TextField): field is OutputField {
  return outputFields.some(output => output === field)
}

export function commandExecution(details: unknown): Execution | undefined {
  if (!details || typeof details !== 'object') return undefined
  const fields = details as Partial<Record<keyof Execution, unknown>>
  const snapshot: Execution = {}
  if (fields.background === true) snapshot.background = true
  for (const field of Object.keys(executionText) as TextField[]) {
    const [limit, flag] = executionText[field]
    const value = fields[field]
    if (typeof value === 'string') {
      const tailField = isOutputField(field) ? `${field}Tail` as const : undefined
      const tail = tailField === undefined ? undefined : fields[tailField]
      const split = tailField !== undefined && (typeof tail === 'string' || value.length > limit)
      snapshot[field] = textPrefix(value, split ? limit / 2 : limit)
      if (split) snapshot[tailField] = textSuffix(typeof tail === 'string' ? tail : value, limit / 2)
      if (split || value.length > limit) snapshot[flag] = true
    }
    if (fields[flag] === true) snapshot[flag] = true
  }
  const exitCode = fields.exitCode
  if (typeof exitCode === 'number' && Number.isSafeInteger(exitCode)) snapshot.exitCode = exitCode
  return Object.keys(snapshot).length ? snapshot : undefined
}

export function appendExecutionText(previous: Execution | undefined, field: TextField, chunk: unknown): Execution | undefined {
  if (typeof chunk !== 'string' || !chunk) return previous
  const [limit, flag] = executionText[field]
  const text = previous?.[field] ?? ''
  const available = limit - text.length
  const tailField = `${field}Tail` as const
  const preview: Partial<Record<`${TextField}Tail`, string>> | undefined = previous
  const previousTail = preview?.[tailField]
  if (isOutputField(field) && (previousTail !== undefined || chunk.length > available)) {
    const half = limit / 2
    const head = previousTail !== undefined ? text
      : textPrefix(text + chunk.slice(0, Math.max(0, half - text.length + 1)), half)
    const before = previousTail ?? text
    // A short delta plus the previous window is already bounded. Avoid
    // copying the whole rolling tail through a Buffer on every small delta.
    const tail = chunk.length >= half ? textSuffix(chunk, half)
      : suffixWindow(suffixWindow(before, half) + chunk, half)
    if (head === text && tail === previousTail) return previous
    return { ...previous, [field]: head, [tailField]: tail, [flag]: true }
  }
  if (available <= 1 && previous?.[flag]) return previous
  const next: Execution = { ...previous, [field]: text + textPrefix(chunk, available) }
  if (chunk.length > available) next[flag] = true
  return next
}

// A result with separate streams supersedes the live combined preview.
export function completeExecution(previous: Execution | undefined, result: Execution | undefined): Execution | undefined {
  if (!result) return previous
  const next = { ...previous, ...result }
  if (result.stdout !== undefined || result.stderr !== undefined) {
    delete next.output
    delete next.outputTail
  }
  if (result.output !== undefined) {
    for (const field of ['stdout', 'stderr'] as const) {
      delete next[field]
      delete next[`${field}Tail`]
    }
  }
  if (outputFields.some(field => result[field] !== undefined)) {
    for (const field of outputFields) {
      if (result[field] !== undefined && result[`${field}Tail`] === undefined) delete next[`${field}Tail`]
    }
    if (!result.outputTruncated && !outputFields.some(field => next[`${field}Tail`] !== undefined)) delete next.outputTruncated
  }
  return next
}
