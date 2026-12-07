import { nativeDshEndpoint } from './dsh-native-route.mjs'

const engines = new Map([
  ['anthropic-messages','claude'],
  ['openai-responses','codex'],
  ['google-generative-ai','agy'],
])

function sameOriginModels(modelRoutes, models, origin) {
  const selected = new Set()
  for (const [id,route] of modelRoutes) {
    if ((!models || models.has(id)) && URL.parse(route.baseURL)?.origin===origin) selected.add(id)
  }
  return selected
}

export function applyExplicitDshRoutes(routes, config) {
  if (!Array.isArray(config)) return routes
  for (const entry of config) {
    const route = routes.get(entry?.provider)
    const engine = engines.get(entry?.protocol)
    if (route?.kind!=='pi' || !engine) continue

    const baseURL = nativeDshEndpoint(entry.baseURL)
    if (!baseURL) continue
    // A second host may share this account only when its operator binds this exact
    // destination to the credential's source origin in the plugin configuration.
    const destination = new URL(baseURL)
    let origin = destination.origin
    if (entry.credentialOrigin !== undefined) {
      const source = nativeDshEndpoint(entry.credentialOrigin)
      if (!source || source !== new URL(source).origin ||
          new URL(source).protocol !== 'https:' || destination.protocol !== 'https:') continue
      origin = source
    }
    if (entry.models!==undefined && (!Array.isArray(entry.models) || entry.models.some(model=>typeof model!=='string' || !model.trim()))) continue
    let models = entry.models===undefined ? undefined : new Set(entry.models)
    if (route.modelRoutes) {
      models = sameOriginModels(route.modelRoutes,models,origin)
      if (models.size===0) continue
    } else if (URL.parse(route.baseURL)?.origin!==origin) continue

    if (entry.authStyle !== undefined && !['bearer', 'x-api-key'].includes(entry.authStyle)) continue
    route.explicitRoutes ??= new Map()
    if (!route.explicitRoutes.has(engine)) route.explicitRoutes.set(engine,[])
    route.explicitRoutes.get(engine).push({protocol:entry.protocol,baseURL,models,...(entry.authStyle ? {authStyle:entry.authStyle} : {})})
  }
  return routes
}
