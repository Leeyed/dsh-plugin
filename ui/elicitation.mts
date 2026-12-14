type Choice = { value: string; label: string; description?: string; preview?: string }
export type Question = {
  key: string; kind: 'multi' | 'single' | 'boolean' | 'number' | 'text'
  title: string; description: string; header?: string; choices: Choice[]
  required: boolean; integer: boolean; secret?: boolean; defaultValue?: unknown
  otherKey?: string; otherTitle?: string; otherDescription?: string
}
type NativeQuestion = {
  id?: string; question?: string; header?: string; detail?: string; multiSelect?: boolean
  options?: readonly { label: string; description?: string }[]; intent?: { kind: string }
}
type NativeQuestions = readonly (NativeQuestion | null | undefined)[] | undefined
type Answer = { id: string; selected?: readonly string[]; custom?: string }
type FormContent = Record<string, string | string[] | boolean | number>

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function secretField(prop: unknown) {
  return isRecord(prop) && (prop.format === 'password' || prop.writeOnly === true || prop.isSecret === true || prop.secret === true)
}

function schemaChoices(schema: unknown): Choice[] {
  if (!isRecord(schema)) return []
  const list: unknown[] = Array.isArray(schema.oneOf) ? schema.oneOf
    : Array.isArray(schema?.anyOf) ? schema.anyOf
    : Array.isArray(schema?.enum) ? schema.enum.map((value: unknown) => ({ const: value, title: String(value) }))
    : []
  return list
    .filter(isRecord)
    .filter(item => Object.hasOwn(item, 'const') && item.const !== undefined)
    .map(item => ({
      value: String(item.const),
      label: String(item.title ?? item.const),
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      ...(typeof item.preview === 'string' && item.preview ? { preview: item.preview } : {}),
    }))
}

export function elicitationQuestions(requestedSchema: unknown): Question[] {
  if (!isRecord(requestedSchema) || !isRecord(requestedSchema.properties)) return []
  const properties = requestedSchema.properties
  const required = new Set<unknown>(Array.isArray(requestedSchema.required) ? requestedSchema.required : [])
  const fields: Question[] = []
  for (const [key, prop] of Object.entries(properties)) {
    if (!isRecord(prop)) continue
    const otherKey = `${key}_other`
    const other = Object.hasOwn(properties, otherKey) ? properties[otherKey] : undefined
    const otherProp = isRecord(other) && other.type === 'string' && !schemaChoices(other).length ? other : null
    const itemChoices = prop.type === 'array' ? schemaChoices(prop.items) : []
    const singleChoices = prop.type !== 'array' ? schemaChoices(prop) : []
    const kind = prop.type === 'array' && itemChoices.length ? 'multi'
      : singleChoices.length ? 'single'
      : prop.type === 'boolean' ? 'boolean'
      : prop.type === 'number' || prop.type === 'integer' ? 'number'
      : 'text'
    const choices = kind === 'multi' ? itemChoices : singleChoices
    const title = String(prop.title || prop.description || key)
    const description = prop.title && prop.description && prop.description !== prop.title ? String(prop.description) : ''
    const header = typeof prop.header === 'string' && prop.header ? prop.header : ''
    fields.push({
      key,
      ...(header ? { header } : {}),
      ...(otherProp ? {
        otherKey,
        otherTitle: String(otherProp.title || ''),
        otherDescription: String(otherProp.description || ''),
      } : {}),
      kind,
      title,
      description,
      required: required.has(key),
      choices,
      integer: prop.type === 'integer',
      ...(secretField(prop) || secretField(otherProp) || secretField(prop.items) ? { secret: true } : {}),
      ...(Object.hasOwn(prop, 'default') ? { defaultValue: prop.default } : {}),
    })
  }
  // Schema property order does not determine whether a companion is its own question.
  const paired = new Set(fields.map(field => field.otherKey))
  return fields.filter(field => !paired.has(field.key))
}

export function initialElicitationValues(questions: readonly Question[]): Record<string, unknown> {
  return Object.fromEntries(questions.map(q => [q.key, q.defaultValue]))
}

export function buildElicitationContent(questions: readonly Question[], values: Record<string, unknown> = {}) {
  const content: FormContent = Object.create(null)
  let valid = true
  for (const q of questions) {
    const raw = Object.hasOwn(values, q.key) ? values[q.key] : undefined
    if (q.kind === 'multi') {
      const selected = Array.isArray(raw) ? raw.filter(item => typeof item === 'string' && item.length > 0) : []
      if (selected.length) content[q.key] = selected
    } else if (q.kind === 'single') {
      if (typeof raw === 'string' && raw.length > 0) content[q.key] = raw
    } else if (q.kind === 'boolean') {
      if (typeof raw === 'boolean') content[q.key] = raw
    } else if (q.kind === 'number') {
      if (raw !== '' && raw !== undefined && raw !== null) {
        const num = Number(raw)
        if (Number.isFinite(num) && (!q.integer || Number.isInteger(num))) content[q.key] = num
      }
    } else if (typeof raw === 'string' && raw.trim().length > 0) {
      content[q.key] = raw.trim()
    }
    const otherRaw = q.otherKey ? values[q.otherKey] : undefined
    if (q.otherKey && typeof otherRaw === 'string' && otherRaw.trim().length > 0) {
      content[q.otherKey] = otherRaw.trim()
    }
    if (q.required) {
      const hasPrimary = Object.hasOwn(content, q.key)
      const hasOther = q.otherKey ? Object.hasOwn(content, q.otherKey) : false
      if (!hasPrimary && !hasOther) valid = false
    }
  }
  return { content: { ...content }, valid }
}

export function resolvePreviewChoice(q: Question | null | undefined, selectedValue?: unknown, explicitValue?: unknown) {
  const choices = q?.choices ?? []
  if (explicitValue) {
    const matched = choices.find(choice => choice.value === explicitValue && choice.preview)
    if (matched) return matched
  }
  if (Array.isArray(selectedValue)) {
    for (let i = selectedValue.length - 1; i >= 0; i--) {
      const matched = choices.find(choice => choice.preview && choice.value === selectedValue[i])
      if (matched) return matched
    }
  } else if (typeof selectedValue === 'string' && selectedValue) {
    const matched = choices.find(choice => choice.value === selectedValue && choice.preview)
    if (matched) return matched
  }
  return choices.find(choice => choice.preview) ?? null
}

export function nativeApprovalDetail(pending: { displayReason?: unknown; reason?: unknown } | null | undefined, locale?: string): string {
  const display = pending?.displayReason
  if (isRecord(display)) {
    const lang = (locale || (typeof document !== 'undefined' ? document.documentElement?.lang : '') || 'en').toLowerCase()
    const base = lang.split(/[-_]/)[0]
    if (typeof display[lang] === 'string' && display[lang]) return display[lang]
    if (base && typeof display[base] === 'string' && display[base]) return display[base]
    if (typeof display.en === 'string' && display.en) return display.en
    const first = Object.values(display).find((value): value is string => typeof value === 'string' && value.length > 0)
    if (first) return first
  }
  return typeof pending?.reason === 'string' ? pending.reason : ''
}

export function nativeQuestionsToSchema(questions: NativeQuestions) {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  if (!Array.isArray(questions)) return { type: 'object', properties, required }
  // Index-based fields keep host IDs out of the form and its reserved _other suffix.
  questions.forEach((item: NativeQuestion | null | undefined, index) => {
    if (!item || typeof item !== 'object') return
    const key = `question_${index + 1}`
    const options = Array.isArray(item.options) ? item.options.filter(opt => opt && typeof opt.label === 'string' && opt.label) : []
    const meta = {
      title: String(item.question || item.id || key),
      ...(typeof item.header === 'string' && item.header ? { header: item.header } : {}),
      ...(typeof item.detail === 'string' && item.detail ? { description: item.detail } : {}),
    }
    if (options.length > 0) {
      const oneOf = options.map(opt => ({
        const: opt.label,
        title: opt.label,
        ...(typeof opt.description === 'string' && opt.description ? { description: opt.description } : {}),
      }))
      properties[key] = item.multiSelect
        ? { type: 'array', ...meta, items: { oneOf } }
        : { type: 'string', ...meta, oneOf }
      if (item.intent?.kind !== 'plan-review') {
        properties[`${key}_other`] = { type: 'string', title: 'Other' }
      }
    } else {
      properties[key] = { type: 'string', ...meta }
    }
    required.push(key)
  })
  return { type: 'object', properties, required }
}

export function schemaContentToNativeQuestionAnswer(questions: NativeQuestions, content: Record<string, unknown>) {
  const answers: (Answer & { selected: string[] })[] = []
  if (!Array.isArray(questions)) return { answers }
  questions.forEach((item: NativeQuestion | null | undefined, index) => {
    if (!item || typeof item !== 'object') return
    const key = `question_${index + 1}`
    const id = item.id ?? key
    const options = Array.isArray(item.options) ? item.options : []
    const raw = content?.[key]
    const other = content?.[`${key}_other`]
    const custom = typeof other === 'string' ? other.trim() : ''
    if (options.length > 0) {
      const selected = item.multiSelect
        ? (Array.isArray(raw) ? raw.map(String) : [])
        : (typeof raw === 'string' && raw ? [raw] : [])
      answers.push({
        id,
        selected: !custom || item.multiSelect ? selected : [],
        ...(custom ? { custom } : {}),
      })
    } else {
      const text = typeof raw === 'string' ? raw.trim() : ''
      answers.push({
        id,
        selected: [],
        ...(text ? { custom: text } : {}),
      })
    }
  })
  return { answers }
}

export function canUseNativeQuestionComposer(questions: readonly Question[]) {
  return Array.isArray(questions) && questions.length > 0 &&
    questions.every((q: Question) => !q.secret && !q.choices.some(choice => choice.preview) &&
      // The native composer returns labels, so duplicate labels cannot round-trip.
      new Set(q.choices.map(choice => choice.label)).size === q.choices.length &&
      (q.kind === 'single' || q.kind === 'multi' || q.kind === 'text'))
}

export function toNativeQuestionItems(questions: readonly Question[]) {
  return questions.map(q => ({
    id: q.key,
    question: q.title,
    ...(q.header ? { header: q.header } : {}),
    ...(q.description ? { detail: q.description } : {}),
    ...(q.kind === 'multi' ? { multiSelect: true } : {}),
    ...(q.choices.length ? {
      options: q.choices.map(choice => ({
        label: choice.label,
        ...(choice.description ? { description: choice.description } : {}),
      })),
    } : {}),
  }))
}

export function fromNativeQuestionAnswer(questions: readonly Question[], answer?: { answers?: readonly Answer[] }) {
  const content: Record<string, string | string[]> = Object.create(null)
  const entries: readonly Answer[] = Array.isArray(answer?.answers) ? answer.answers : []
  for (const entry of entries) {
    const q = questions.find(item => item.key === entry?.id)
    if (!q) continue
    const selectedLabels: readonly string[] = Array.isArray(entry.selected) ? entry.selected : []
    const mapped = selectedLabels
      .map(label => q.choices.find(choice => choice.label === label)?.value ?? label)
      .filter(value => typeof value === 'string' && value.length > 0)
    if (q.kind === 'multi') {
      if (mapped.length) content[q.key] = mapped
    } else if (q.kind === 'single') {
      if (mapped.length) content[q.key] = mapped[0]
    }
    const custom = typeof entry.custom === 'string' ? entry.custom.trim() : ''
    if (custom) {
      if (q.otherKey) content[q.otherKey] = custom
      else if (q.kind === 'text') content[q.key] = custom
      else if (q.kind === 'multi') content[q.key] = [...(content[q.key] ?? []), custom]
      else content[q.key] = custom
    }
  }
  return { ...content }
}
