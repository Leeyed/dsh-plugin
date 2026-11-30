function optionTitle(entry, index, enumNames) {
  if (typeof enumNames?.[index] === 'string' && enumNames[index]) return enumNames[index]
  return String(entry)
}

function extractOptions(schema) {
  if (!schema || typeof schema !== 'object') return []
  const oneOf = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : null
  if (oneOf) {
    return oneOf.flatMap(entry => {
      if (entry && typeof entry === 'object' && 'const' in entry) {
        return [{
          value: String(entry.const),
          label: typeof entry.title === 'string' && entry.title ? entry.title : String(entry.const),
        }]
      }
      if (entry && typeof entry === 'object' && Array.isArray(entry.enum) && entry.enum.length > 0) {
        return [{
          value: String(entry.enum[0]),
          label: typeof entry.title === 'string' && entry.title ? entry.title : String(entry.enum[0]),
        }]
      }
      return []
    })
  }
  if (Array.isArray(schema.enum)) {
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : null
    return schema.enum.map((value, index) => ({
      value: String(value),
      label: optionTitle(value, index, names),
    }))
  }
  return []
}

function cleanOtherPlaceholder(description) {
  if (typeof description !== 'string') return ''
  return description.trim()
}

export function splitRecommendedLabel(label) {
  const text = typeof label === 'string' ? label.trim() : ''
  const prefix = /^\(Recommended\)\s*/i.exec(text)
  if (prefix) return { recommended: true, text: text.slice(prefix[0].length) || text }
  const suffix = /\s*\(Recommended\)$/i.exec(text)
  if (suffix) return { recommended: true, text: text.slice(0, suffix.index) || text }
  return { recommended: false, text }
}

/** Parse ACP elicitation requestedSchema into ordered UI fields, pairing `*_other` write-in inputs with their question. */
export function parseElicitationQuestions(schema) {
  const properties = schema?.properties && typeof schema.properties === 'object' ? schema.properties : {}
  const requiredSet = new Set(Array.isArray(schema?.required) ? schema.required : [])
  const entries = Object.entries(properties)
  const pairedOtherKeys = new Set()
  const questions = []

  for (const [key, prop] of entries) {
    if (pairedOtherKeys.has(key) || !prop || typeof prop !== 'object') continue
    const multiple = prop.type === 'array'
    const options = multiple ? extractOptions(prop.items) : extractOptions(prop)
    const otherKey = `${key}_other`
    const otherProp = options.length > 0 && properties[otherKey]?.type === 'string' ? properties[otherKey] : undefined
    if (otherProp) pairedOtherKeys.add(otherKey)

    const kind = options.length > 0 ? 'choice'
      : prop.type === 'boolean' ? 'boolean'
      : (prop.type === 'number' || prop.type === 'integer') ? 'number'
      : 'text'

    const title = typeof prop.title === 'string' && prop.title.trim() ? prop.title.trim()
      : typeof prop.description === 'string' && prop.description.trim() ? prop.description.trim()
      : key
    const description = typeof prop.description === 'string' && prop.description.trim() && prop.description.trim() !== title
      ? prop.description.trim()
      : ''

    questions.push({
      key,
      kind,
      multiple,
      title,
      description,
      required: requiredSet.has(key),
      options: options.map(opt => {
        const parsed = splitRecommendedLabel(opt.label)
        return { value: opt.value, label: parsed.text, recommended: parsed.recommended }
      }),
      defaultValue: prop.default,
      ...(otherProp ? {
        otherKey,
        otherLabel: typeof otherProp.title === 'string' && otherProp.title.trim() ? otherProp.title.trim() : undefined,
        otherPlaceholder: cleanOtherPlaceholder(otherProp.description),
      } : {}),
    })
  }
  return questions
}

export function initialElicitationValues(questions) {
  const values = {}
  for (const q of questions) {
    if (q.kind === 'choice' && q.multiple) {
      values[q.key] = Array.isArray(q.defaultValue) ? q.defaultValue.map(String) : []
    } else if (q.kind === 'choice') {
      values[q.key] = typeof q.defaultValue === 'string' ? q.defaultValue : ''
    } else if (q.kind === 'boolean') {
      values[q.key] = typeof q.defaultValue === 'boolean' ? q.defaultValue : undefined
    } else if (q.kind === 'number') {
      values[q.key] = typeof q.defaultValue === 'number' && Number.isFinite(q.defaultValue) ? String(q.defaultValue) : ''
    } else {
      values[q.key] = typeof q.defaultValue === 'string' ? q.defaultValue : ''
    }
    if (q.otherKey) values[q.otherKey] = ''
  }
  return values
}

export function updateChoiceValue(question, draft, value) {
  if (question.multiple) {
    const current = Array.isArray(draft[question.key]) ? draft[question.key] : []
    const next = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
    return { ...draft, [question.key]: next }
  }
  const current = draft[question.key] === value ? '' : value
  return {
    ...draft,
    [question.key]: current,
    ...(question.otherKey && current ? { [question.otherKey]: '' } : {}),
  }
}

export function updateOtherText(question, draft, text) {
  if (!question.otherKey) return draft
  return {
    ...draft,
    [question.otherKey]: text,
    ...(!question.multiple && text.trim() ? { [question.key]: '' } : {}),
  }
}

export function hasQuestionAnswer(question, draft) {
  const value = draft[question.key]
  const hasOther = Boolean(question.otherKey && typeof draft[question.otherKey] === 'string' && draft[question.otherKey].trim())
  if (question.kind === 'choice') {
    const hasChoice = question.multiple ? Array.isArray(value) && value.length > 0 : typeof value === 'string' && value.length > 0
    return hasChoice || hasOther
  }
  if (question.kind === 'boolean') return typeof value === 'boolean'
  if (question.kind === 'number') return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))
  return typeof value === 'string' && value.trim() !== ''
}

export function canSubmitElicitation(questions, draft) {
  return questions.every(question => {
    if (question.kind === 'number' && typeof draft[question.key] === 'string' && draft[question.key].trim() !== '') {
      if (!Number.isFinite(Number(draft[question.key]))) return false
    }
    return !question.required || hasQuestionAnswer(question, draft)
  })
}

export function buildElicitationContent(questions, draft) {
  const content = {}
  for (const q of questions) {
    const value = draft[q.key]
    if (q.kind === 'choice' && q.multiple) {
      if (Array.isArray(value) && value.length > 0) content[q.key] = value
    } else if (q.kind === 'choice') {
      if (typeof value === 'string' && value) content[q.key] = value
    } else if (q.kind === 'boolean') {
      if (typeof value === 'boolean') content[q.key] = value
    } else if (q.kind === 'number') {
      if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        content[q.key] = Number(value)
      }
    } else if (typeof value === 'string' && value.trim() !== '') {
      content[q.key] = value.trim()
    }
    if (q.otherKey && typeof draft[q.otherKey] === 'string' && draft[q.otherKey].trim()) {
      content[q.otherKey] = draft[q.otherKey].trim()
    }
  }
  return content
}
