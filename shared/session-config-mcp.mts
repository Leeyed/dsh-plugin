// Only engines with a native definition reader and a scoped launch path participate.
export const mcpEngines = ['claude', 'agy'] as const
export type McpEngine = typeof mcpEngines[number]

export function isMcpEngine(value: unknown): value is McpEngine {
  return mcpEngines.some(engine => engine === value)
}

export function mcpName(name: unknown): name is string {
  return typeof name === 'string' && name.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(name)
}
