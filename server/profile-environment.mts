const variableName = /^[A-Z_][A-Z0-9_]*$/i

// Only an explicit empty assignment removes a saved variable. An omitted
// variable (including a masked secret) must survive unrelated edits.
export function profileEnvironment(input: unknown, previous?: Readonly<Record<string, string>>) {
  const values = new Map(Object.entries(previous ?? {}))
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [key, value] of Object.entries(input)) {
      if (!variableName.test(key) || typeof value !== 'string') continue
      if (value === '') values.delete(key)
      else if (value.trim()) values.set(key, value.trim())
    }
  }
  return values.size ? Object.fromEntries(values) : undefined
}
