import type { RegisteredEngine } from '../engines/registry-types.mjs'

export function excludesSubscriptionQuota(engine: Pick<RegisteredEngine, 'excludesSubscriptionQuota'>,
  modelProvider?: string, overrides?: NodeJS.ProcessEnv, inherited: NodeJS.ProcessEnv = process.env) {
  const value = (name: string) => overrides && Object.hasOwn(overrides, name) ? overrides[name] : inherited[name]
  return engine.excludesSubscriptionQuota?.({
    modelProvider, has: key => Boolean(value(key)), enabled: key => /^(?:true|1)$/i.test(value(key) ?? ''),
  }) ?? false
}
