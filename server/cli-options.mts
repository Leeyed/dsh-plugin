export const MODELS = 'model'
export const EFFORT = 'reasoning_effort'
export const MODE = 'mode'
export const cliDefaultMode = { value: 'cli-default', name: 'CLI default', description: 'Use the agent’s configured permissions.' }

export function select<T extends { value: string }, V extends string | undefined>(id: string, name: string, category: string, currentValue: V, options: readonly T[]) {
  return { id, name, category, type: 'select' as const, currentValue, options }
}

export function effortChoice(value: string, description?: string) {
  return { value, name: value[0].toUpperCase() + value.slice(1), description }
}
