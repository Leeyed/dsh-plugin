import { readMetadata } from './dsh-metadata-read.mjs'
import { discoveredDshRoute } from './dsh-native-selection.mjs'
import type { NativeEngine, ResolvedNativeRoute } from './dsh-native-route-types.mjs'
import type { DshClient } from './dsh-native-protocols.mjs'
import { discoverDshEndpoint } from './dsh-protocol-discovery.mjs'
import { clearProbeRecords, createRouteProbeCache, maxCachedRoutes, probeTtlMs, type ProbeResult } from './dsh-route-probe-cache.mjs'
import { createRouteProbeQueue } from './dsh-route-probe-queue.mjs'

type Route = ResolvedNativeRoute
export type ProbeSelection = { id?: string; source?: undefined; route?: Route } | { id: string; source: Route; route?: Route }
type Auth = { headers: Headers; authFingerprint: string } | undefined
type Ports = {
  select(client: DshClient, provider: string, model: string): ProbeSelection
  authorize(source: Route, engine: NativeEngine): Promise<Auth>
  changed(engine: string, provider: string): void
}

export const probeScope = (engine: string, provider: string) => JSON.stringify([engine, provider]) + ':'

export function createDshRouteProbes({select, authorize, changed}: Ports) {
  const cache = createRouteProbeCache()
  const queue = createRouteProbeQueue<Route>()
  const authorizations = new Map<string, Promise<Auth>>()
  const warmAttempts = new Map<string, number>()
  const warming = new Map<string, Promise<unknown>>()
  const generations = new Map<string, AbortController>()

  function record(id: string, client: DshClient, provider: string, result?: ProbeResult) {
    if (cache.write(id, result)) changed(client.id, provider)
  }

  function authorization(id: string, source: Route, engine: NativeEngine, generation: AbortController) {
    const active = authorizations.get(id)
    if (active) return active
    const pending = readMetadata(() => authorize(source, engine), generation.signal).catch(() => undefined)
    authorizations.set(id, pending)
    void pending.then(() => { if (authorizations.get(id) === pending) authorizations.delete(id) })
    return pending
  }

  async function ensure(client: DshClient, provider: string, model: string, signal?: AbortSignal) {
    const {source, id, route} = select(client, provider, model)
    if (!source) return route
    const engine = client.wire
    const previous = cache.raw(id)
    const key = probeScope(client.id, provider)
    const generation = generations.get(key) ?? new AbortController()
    generations.set(key, generation)
    const scope = signal ? AbortSignal.any([generation.signal, signal]) : generation.signal
    try {
      return await readMetadata(async deadline => {
        const auth = await authorization(id, source, engine, generation)
        deadline.throwIfAborted()
        const current = select(client, provider, model)
        if (current.id !== id) return current.source ? undefined : current.route
        const cached = cache.fresh(id)
        if (cached && cached.authFingerprint === auth?.authFingerprint) {
          return cached.baseURL && auth ? discoveredDshRoute(source,engine,cached.baseURL,auth.authFingerprint) : undefined
        }
        if (!auth) {
          queue.cancel(id)
          record(id,client,provider,{expiresAt:Date.now()+probeTtlMs})
          return
        }
        const checked = cache.raw(id)
        const { authFingerprint } = auth
        if (checked && checked.authFingerprint !== authFingerprint) record(id,client,provider)
        return queue.run(id,authFingerprint,deadline,async probeSignal => {
          let found: Route | undefined
          try {
            const value = await discoverDshEndpoint({engine,baseURL:source.baseURL,model,headers:auth.headers,
              requireCount:source.kind==='account',allowOpenApi:false,signal:probeSignal})
            if (value) found = discoveredDshRoute(source,engine,value,authFingerprint)
          } catch { /* An unavailable discovery endpoint leaves conversion available. */ }
          if (probeSignal.aborted || select(client,provider,model).id !== id) return
          cache.recordOriginProbe(key,source,model,!!found)
          record(id,client,provider,{baseURL:found?.baseURL,authFingerprint,expiresAt:Date.now()+probeTtlMs})
          return found
        })
      },scope)
    } catch {
      if (!scope.aborted && previous?.baseURL && cache.raw(id) === previous) {
        record(id,client,provider,{expiresAt:Date.now()+probeTtlMs})
      }
    }
  }

  function warm(client: DshClient, provider: string, model: string, signal?: AbortSignal) {
    const {source,id} = select(client,provider,model)
    if (signal?.aborted || !source || warming.size >= 2 || warming.has(id) || cache.fresh(id)) return
    const now = Date.now()
    if ((warmAttempts.get(id) ?? 0) > now) return
    warmAttempts.delete(id)
    warmAttempts.set(id,now+probeTtlMs)
    if (warmAttempts.size > maxCachedRoutes) {
      const oldest = warmAttempts.keys().next()
      if (!oldest.done) warmAttempts.delete(oldest.value)
    }
    const task = ensure(client,provider,model,signal)
    warming.set(id,task)
    void task.finally(() => { if (warming.get(id) === task) warming.delete(id) })
  }

  function forget(client: DshClient, provider: string, model: string, route: Route) {
    const {id} = select(client,provider,model)
    if (!id) return
    const checked = cache.raw(id)
    if (checked?.baseURL === route.baseURL && checked.authFingerprint === route.authFingerprint) record(id,client,provider)
  }

  function clear(key?: string) {
    const previous = key === undefined ? [...generations.values()] : [generations.get(key)]
    clearProbeRecords(generations, key)
    cache.clear(key)
    clearProbeRecords(authorizations, key)
    clearProbeRecords(warmAttempts, key)
    clearProbeRecords(warming, key)
    // Each queued probe cancels when its last waiter leaves. Keep other sources running.
    for (const generation of previous) generation?.abort()
    if (key === undefined) queue.clear()
  }
  return { ensure, warm, forget, clear, checked:cache.fresh, circuitOpen:cache.isOriginCircuitOpen,
    reject(id: string, client: DshClient, provider: string) { record(id,client,provider,{expiresAt:Date.now()+probeTtlMs}) } }
}
