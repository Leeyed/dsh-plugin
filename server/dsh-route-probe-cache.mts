import type { ResolvedNativeRoute } from './dsh-native-route-types.mjs'

export const probeTtlMs = 30 * 60 * 1000
export const maxCachedRoutes = 256
const originMissThreshold = 2

export type ProbeResult = { baseURL?: string; authFingerprint?: string; expiresAt: number }
type ProbeSource = Pick<ResolvedNativeRoute, 'protocol' | 'baseURL' | 'ref'>
type OriginMiss = { models: Set<string>; expiresAt: number }

function originProbeKey(scope: string, source: ProbeSource) {
  return scope + JSON.stringify([source.protocol, source.baseURL, source.ref])
}

export function clearProbeRecords(records: Map<string, unknown> | Set<string>, scope?: string) {
  if (scope === undefined) return records.clear()
  for (const id of records.keys()) if (id.startsWith(scope)) records.delete(id)
}

function trimOldest<T>(records: Map<string, T>) {
  if (records.size <= maxCachedRoutes) return
  const oldest = records.keys().next()
  if (!oldest.done) records.delete(oldest.value)
}

export function createRouteProbeCache() {
  const checkedRoutes = new Map<string, ProbeResult>()
  const originMisses = new Map<string, OriginMiss>()
  // Unlike misses, hits have no TTL or size cap within a configuration cycle.
  const originHits = new Set<string>()

  function raw(id: string) { return checkedRoutes.get(id) }

  function fresh(id: string) {
    const record = raw(id)
    return record && record.expiresAt > Date.now() ? record : undefined
  }

  function write(id: string, result?: ProbeResult): boolean {
    const previous = raw(id)
    checkedRoutes.delete(id)
    if (!result) return previous !== undefined
    checkedRoutes.set(id, result)
    trimOldest(checkedRoutes)
    return !(previous && previous.expiresAt > Date.now() && previous.baseURL === result.baseURL)
  }

  function isOriginCircuitOpen(scope: string, source: ProbeSource) {
    const key = originProbeKey(scope, source)
    if (originHits.has(key)) return false
    const record = originMisses.get(key)
    if (!record) return false
    if (record.expiresAt <= Date.now()) {
      originMisses.delete(key)
      return false
    }
    return record.models.size >= originMissThreshold
  }

  function recordOriginProbe(scope: string, source: ProbeSource, model: string, succeeded: boolean) {
    const key = originProbeKey(scope, source)
    if (succeeded) {
      originHits.add(key)
      originMisses.delete(key)
      return
    }
    if (originHits.has(key)) return
    const now = Date.now()
    const previous = originMisses.get(key)
    const models = previous && previous.expiresAt > now ? previous.models : new Set<string>()
    models.add(model)
    originMisses.set(key, { models, expiresAt: now + probeTtlMs })
    trimOldest(originMisses)
  }

  function clear(scope?: string) {
    clearProbeRecords(checkedRoutes, scope)
    clearProbeRecords(originMisses, scope)
    clearProbeRecords(originHits, scope)
  }

  return { raw, fresh, write, isOriginCircuitOpen, recordOriginProbe, clear }
}
