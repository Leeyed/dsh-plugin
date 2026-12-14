import { nativeDshEndpoint } from './dsh-native-endpoint.mjs'
import { nativeDshProtocols, protocolWire } from './dsh-native-protocols.mjs'
import type { ExplicitEndpoint, NativeProtocol as Protocol, NativeRoute } from './dsh-native-route-types.mjs'

type ConfigurableRoute = Pick<NativeRoute, 'kind' | 'baseURL' | 'modelRoutes' | 'explicitRoutes'>

function sameOriginModels(modelRoutes: NonNullable<ConfigurableRoute['modelRoutes']>, models: Set<string> | undefined, origin: string) {
  const selected = new Set<string>()
  for (const [id,route] of modelRoutes) {
    if ((!models || models.has(id)) && route.baseURL && URL.parse(route.baseURL)?.origin===origin) selected.add(id)
  }
  return selected
}

function isEntry(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function resolveEndpoint(entry: Record<string, unknown>, route: ConfigurableRoute, protocol: Protocol): ExplicitEndpoint | undefined {
  const baseURL = nativeDshEndpoint(entry.baseURL)
  if (!baseURL) return

  // A second host may use this credential only with an explicit HTTPS origin binding.
  const destination = new URL(baseURL)
  let origin = destination.origin
  if (entry.credentialOrigin !== undefined) {
    const source = nativeDshEndpoint(entry.credentialOrigin)
    if (!source || destination.protocol !== 'https:') return
    const sourceURL = new URL(source)
    if (source !== sourceURL.origin || sourceURL.protocol !== 'https:') return
    origin = source
  }

  let models: Set<string> | undefined
  if (entry.models !== undefined) {
    if (!Array.isArray(entry.models) || !entry.models.every((id: unknown): id is string => typeof id === 'string' && !!id.trim())) return
    models = new Set(entry.models)
  }
  if (route.modelRoutes) {
    models = sameOriginModels(route.modelRoutes, models, origin)
    if (models.size === 0) return
  } else if (!route.baseURL || URL.parse(route.baseURL)?.origin !== origin) return

  const { authStyle } = entry
  if (authStyle !== undefined && authStyle !== 'bearer' && authStyle !== 'x-api-key') return
  return { protocol, baseURL, models, ...(authStyle ? { authStyle } : {}) }
}

export function applyExplicitDshRoutes<T extends ReadonlyMap<string, ConfigurableRoute>>(routes: T, config: unknown): T {
  if (!Array.isArray(config)) return routes
  for (const entry of config) {
    if (!isEntry(entry) || typeof entry.provider !== 'string' || typeof entry.protocol !== 'string') continue
    const route = routes.get(entry.provider)
    const target = protocolWire(entry.protocol)
    if (route?.kind !== 'pi' || !target) continue

    const endpoint = resolveEndpoint(entry, route, nativeDshProtocols[target])
    if (!endpoint) continue
    route.explicitRoutes ??= new Map()
    const entries = route.explicitRoutes.get(target)
    if (entries) entries.push(endpoint)
    else route.explicitRoutes.set(target, [endpoint])
  }
  return routes
}
