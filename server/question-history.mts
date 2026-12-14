import type { TranscriptStep } from './transcript-activity.mjs'

type Question = Extract<TranscriptStep, { kind: 'question' }>['question']
type Fields = Record<string, unknown>

function fields(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function restricted(schema: Fields) {
  return schema.writeOnly === true || schema.isSecret === true || schema.secret === true ||
    (schema.format !== undefined && (typeof schema.format !== 'string' || !['date', 'date-time', 'email', 'uri'].includes(schema.format))) ||
    ['$ref', 'allOf', 'not', 'if', 'then', 'else'].some(key => Object.hasOwn(schema, key))
}

function displayText(schema: Fields) {
  return Object.fromEntries(['title', 'header', 'description'].flatMap(key =>
    typeof schema[key] === 'string' ? [[key, schema[key]]] : []))
}

// Keep the display vocabulary, not arbitrary schemas, defaults or secret choices.
function choices(schema: Fields) {
  const entries = schema.oneOf ?? schema.anyOf ?? (Array.isArray(schema.enum) ? schema.enum.map(value => ({const:value})) : undefined)
  if (entries === undefined) return []
  if (!Array.isArray(entries)) return
  const result = []
  for (const entry of entries) {
    if (!fields(entry) || restricted(entry) || !['string','boolean','number'].includes(typeof entry.const)) return
    result.push({ const:entry.const, ...displayText(entry), ...(typeof entry.preview === 'string' ? {preview:entry.preview} : {}) })
  }
  return result
}

function historyField(prop: Fields) {
  const { type } = prop
  if (restricted(prop) || typeof type !== 'string' || !['string','number','integer','boolean','array'].includes(type)) return
  const values = type === 'array' ? prop.items : prop
  if (!fields(values) || restricted(values) || (type === 'array' && values.type !== undefined && values.type !== 'string')) return
  const options = choices(values)
  if (!options || (type === 'array' && !options.length)) return
  return { type, ...displayText(prop), ...(type === 'array' ? { items:{ type:'string', anyOf:options } }
    : options.length ? { oneOf:options } : {}) }
}

function validValue(field: NonNullable<ReturnType<typeof historyField>>, value: unknown) {
  if ('items' in field && field.items) {
    const allowed = new Set(field.items.anyOf.map(item => String(item.const)))
    return Array.isArray(value) && value.every(item => typeof item === 'string' && allowed.has(item))
  }
  if ('oneOf' in field && field.oneOf) return typeof value === 'string' && field.oneOf.some(item => String(item.const) === value)
  if (field.type === 'integer') return Number.isInteger(value)
  return typeof value === field.type
}

// Apply the same projection before publication and when loading old/imported rows.
export function historyQuestion(question: Question): Question {
  const { id, status, message, mode, kind, planText, requestedSchema:schema, answer } = question
  const result: Question = { id, status, ...(message && {message}), ...(mode && {mode}),
    ...(kind && {kind}), ...(planText && {planText}) }
  if ((mode && mode !== 'form') || !fields(schema) || restricted(schema) || !fields(schema.properties) ||
      schema.anyOf !== undefined || schema.oneOf !== undefined) return result
  const props = schema.properties
  const properties: [string, Fields][] = [], answers: [string, unknown][] = []
  for (const [key, prop] of Object.entries(props)) {
    if (!fields(prop)) continue
    const owner = key.endsWith('_other') ? props[key.slice(0, -6)] : undefined
    const field = fields(owner) && !historyField(owner) ? undefined : historyField(prop)
    if (!field) {
      properties.push([key, {type:'string',format:'password',...(typeof prop.title === 'string' && {title:prop.title})}])
      continue
    }
    properties.push([key, field])
    if (fields(answer) && Object.hasOwn(answer,key) && validValue(field,answer[key])) answers.push([key,answer[key]])
  }
  result.requestedSchema = { type:'object', properties:Object.fromEntries(properties) }
  if (answers.length) result.answer = Object.fromEntries(answers)
  return result
}
