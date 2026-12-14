import { nativeDshEndpoint } from './dsh-native-endpoint.mjs'
import { nativeDshProtocols as protocols } from './dsh-native-protocols.mjs'
import type { NativeEngine, NativeRoute, ResolvedNativeRoute } from './dsh-native-route-types.mjs'

type Routes = ReadonlyMap<string, NativeRoute>
export const senseNovaOrigin = 'https://token.sensenova.cn'
export const vertexProtocol = 'google-vertex'
const senseNovaResponses = new Set(['sensenova-6.8-flash-lite', 'deepseek-flash', 'kimi-k3'])
const senseNovaMessages = new Set([...senseNovaResponses, 'sensenova-6.8-flash', 'glm-5.3'])
const isSenseNova = (route?: ResolvedNativeRoute) => route?.kind === 'pi' && [senseNovaOrigin, senseNovaOrigin + '/v1'].includes(route.baseURL)

function knownEngine(engine: string): engine is NativeEngine { return Object.hasOwn(protocols, engine) }
function resolved(route?: NativeRoute): route is ResolvedNativeRoute { return typeof route?.baseURL === 'string' && !!route.baseURL }
function allowedModelRoute(route: NativeRoute, model: string) {
  const selected = route.modelRoutes ? route.modelRoutes.get(model) : route
  if (resolved(selected) && !selected.overrides?.has(model) && (!selected.models || selected.models.has(model))) return selected
}

export function vertexModelId(model: string) {
  const id = model.replace(/^(?:publishers\/google\/models\/|google\/)/u, '')
  if (/^gemini-[a-z0-9]+(?:[.-][a-z0-9]+)*$/u.test(id) && !/[.-](?:embedding|live|tts|native-audio)(?:[.-]|$)/u.test(id)) return id
}

export function nativeDshRoute(routes: Routes, engine: string, provider: string, model: string): ResolvedNativeRoute | undefined {
  const route = routes.get(provider)
  if (!route || !knownEngine(engine)) return
  const source = allowedModelRoute(route, model)
  if (!source) return
  const vertex = source.protocol === vertexProtocol
  const explicit = route.explicitRoutes?.get(engine)?.findLast(candidate => !candidate.models || candidate.models.has(model))
  if (explicit) return { ...source, baseURL: explicit.baseURL, protocol: explicit.protocol,
    ...(explicit.authStyle ? { authStyle: explicit.authStyle } : {}), ...(vertex ? { requiresVertexApiKey: true } : {}) }
  if (isSenseNova(source) && (engine === 'claude' || engine === 'codex')) {
    if (!(engine === 'claude' ? senseNovaMessages : senseNovaResponses).has(model)) return
    return { ...source, protocol: protocols[engine], baseURL: engine === 'claude' ? senseNovaOrigin : senseNovaOrigin + '/v1' }
  }
  if (vertex) return engine === 'agy' && vertexModelId(model) ? { ...source, requiresVertexApiKey: true } : undefined
  const gateway = { ...(route.sessionHeader ? { sessionHeader: route.sessionHeader } : {}),
    ...(route.fallbackOnForbidden ? { fallbackOnForbidden: true, lazyFallback: true } : {}) }
  const protocol = protocols[engine]
  if (source.protocol === protocol) return Object.keys(gateway).length ? { ...source, ...gateway } : source
  const baseURL = route.protocolEndpoints?.get(protocol)
  if (baseURL) return { ...source, baseURL, protocol, lazyFallback: true, ...gateway }
}

export function nativeDshDirectOverride(routes: Routes, engine: string, provider: string, model: string, override?: string) {
  const route = routes.get(provider)
  if (!route || !knownEngine(engine)) return
  const source = allowedModelRoute(route, model)
  if (!source) return
  const baseURL = override ? nativeDshEndpoint(override) : source.baseURL
  if (!baseURL) return
  if (override) {
    const origin = URL.parse(source.baseURL)
    const destination = new URL(baseURL)
    if (!origin || origin.protocol !== destination.protocol || origin.origin !== destination.origin) return
  }
  return { ...source, baseURL, protocol: protocols[engine], lazyFallback: true,
    ...(source.protocol === vertexProtocol ? { requiresVertexApiKey: true } : {}) }
}

export function nativeDshProbeRoute(routes: Routes, engine: string, provider: string, model: string) {
  const route = routes.get(provider)
  if (!route || (engine !== 'claude' && engine !== 'codex')) return
  const source = allowedModelRoute(route, model)
  if (isSenseNova(source) && (senseNovaMessages.has(model) || model.startsWith('sensenova-u'))) return
  if ((source?.kind === 'pi' && source.protocol !== vertexProtocol) || (source?.kind === 'account' && engine === 'codex')) return source
}

export function discoveredDshRoute(route: ResolvedNativeRoute, engine: string, value: string, authFingerprint: string) {
  const baseURL = nativeDshEndpoint(value)
  if (knownEngine(engine) && baseURL && new URL(baseURL).origin === new URL(route.baseURL).origin) {
    return { ...route, baseURL, protocol: protocols[engine], authFingerprint }
  }
}
