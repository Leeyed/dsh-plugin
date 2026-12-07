import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire, findPackageJSON } from 'node:module'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const officialBaseURL = 'https://api.deepseek.com/anthropic'
const officialResponsesModels = new Set(['deepseek-flash','deepseek-v4-pro'])
const protocols = { claude:'anthropic-messages', codex:'openai-responses', agy:'google-generative-ai' }
const senseNovaOrigin = 'https://token.sensenova.cn'
// Published Token Plan protocol matrix: https://platform.sensenova.cn/docs#api-responses
const senseNovaResponses = new Set(['sensenova-6.8-flash-lite','deepseek-flash','kimi-k3'])
const senseNovaMessages = new Set([...senseNovaResponses,'sensenova-6.8-flash','glm-5.3'])
const isSenseNova = route => route?.kind==='pi' && [senseNovaOrigin,senseNovaOrigin+'/v1'].includes(route.baseURL)
const claudeBearerOrigins = new Set([senseNovaOrigin,'https://openrouter.ai','https://ai-gateway.vercel.sh','https://opencode.ai'])
function usesClaudeBearer(route) {
  if (route?.authStyle==='bearer') return true
  if (route?.authStyle==='x-api-key') return false
  try { return route?.kind==='pi' && claudeBearerOrigins.has(new URL(route.baseURL).origin) }
  catch { return false }
}
const vertexProtocol = 'google-vertex'
const piKeyProtocols = new Set([...Object.values(protocols),'openai-completions',vertexProtocol])
const piWrappedProviders = new Set(['cloudflare-ai-gateway'])
const piMultiProtocolGateways = new Set(['opencode','opencode-go'])
const adapterNames = {
  official:'@deepseek-ai/dsh-llm-deepseek-api-key',
  account:'@deepseek-ai/dsh-llm-deepseek-account',
  pi:'@deepseek-ai/dsh-llm-pi-ai',
}
const protocolHeaders = {claude:['anthropic-version','anthropic-beta'],codex:['openai-beta'],agy:[]}
const responseHeaders = ['content-type','cache-control','retry-after','request-id','x-request-id','x-goog-request-id']
const authHeaders = ['authorization','proxy-authorization','x-api-key','x-goog-api-key','x-dsh-auth-token']
const transportHeaders = ['connection','content-length','content-encoding','expect','host','keep-alive','te','trailer','transfer-encoding','upgrade']
const maxBodyBytes = 32 * 1024 * 1024
const loadModule = createRequire(import.meta.url)

const service = (ctx,name) => typeof ctx.get==='function' ? ctx.get(name) : ctx[name]
function envValue(ctx,name) {
  const environment = service(ctx,'launchEnvironment')
  return environment ? environment.get(name)?.value : process.env[name]
}

export function nativeDshEndpoint(value) {
  const url = typeof value==='string' ? URL.parse(value) : undefined
  if (!url || url.username || url.password || /[?#]/u.test(url.href)) return
  if (url.protocol==='https:' || (url.protocol==='http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) {
    return url.href.replace(/\/+$/u,'')
  }
}

const configValue = value => typeof value?.get==='function' ? value.get() : value

function credentialRef(value) {
  return typeof value==='string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : undefined
}

function installedPiCatalog(ctx, entry) {
  const packages = service(ctx,'pluginPackages')
  const baseUrl = entry.parent?.tree?.ctx?.baseUrl
  if (!baseUrl) return
  try {
    const adapter = packages ? packages.packageOf(entry.options.name,baseUrl)?.manifestPath
      : findPackageJSON(entry.options.name,baseUrl)
    if (!adapter) return
    const adapterUrl = pathToFileURL(packages ? adapter : realpathSync(adapter)).href
    const dependency = packages ? packages.packageOf('@earendil-works/pi-ai',adapterUrl) : undefined
    const manifestPath = packages ? dependency?.manifestPath : findPackageJSON('@earendil-works/pi-ai',adapterUrl)
    if (!manifestPath) return
    const manifest = packages ? dependency.manifest : JSON.parse(readFileSync(manifestPath,'utf8'))
    const exportMap = manifest?.exports
    const binding = exportMap?.['./providers/all'] ?? exportMap?.['./providers/*']
    const target = typeof binding==='string' ? binding : binding?.import ?? binding?.default
    if (typeof target!=='string' || !target.startsWith('./')) return
    // Resolve against the active adapter's dependency, including profile-linked installs.
    const url = new URL(target.replace('*','all'),pathToFileURL(manifestPath))
    const { builtinProviders, getBuiltinModels } = loadModule(fileURLToPath(url))
    return { providers:new Map(builtinProviders().map(provider=>[provider.id,provider])),getBuiltinModels }
  } catch { /* The optional installed model catalog is unavailable. */ }
}

function nativePiHeaders(modelHeaders, profileHeaders) {
  try {
    const headers = new Headers(modelHeaders)
    for (const [name,value] of profileHeaders) headers.set(name,value)
    if (![...authHeaders,...transportHeaders].some(name=>headers.has(name))) return headers
  } catch { /* Malformed configured headers cannot be forwarded. */ }
}

function hasConfiguredCompat(compat) {
  // Parsed config materializes absent template dictionaries as empty objects.
  return Object.values(compat ?? {}).some(value=>
    !value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length>0)
}

function hasWireOverride(override) {
  if (!override || typeof override!=='object' || Array.isArray(override)) return false
  return Boolean(
    hasConfiguredCompat(override.compat) ||
    override.api!==undefined ||
    override.baseUrl!==undefined ||
    override.baseURL!==undefined ||
    (override.transport && override.transport!=='sse') ||
    (override.headers && typeof override.headers==='object' && Object.keys(override.headers).length>0)
  )
}

function configuredPiRoute(ctx, entry, item, profile, rows, catalogs) {
  const baseURL = nativeDshEndpoint(profile?.baseURL)
  const ref = credentialRef(profile?.apiKeyEnv)
  if (!ref || (profile.baseURL!==undefined && !baseURL) ||
      (profile.transport && profile.transport!=='sse') || hasConfiguredCompat(profile.compat)) return
  const headers = nativePiHeaders(profile.headers,[])
  if (!headers) return
  const overrides = new Set(Object.entries(profile.modelOverrides ?? {})
    .filter(([, value]) => hasWireOverride(value))
    .map(([id]) => id))
  const efforts = new Map()
  const configuredModels = new Map()
  const advertised = rows && new Set((rows.find(row=>row.provider===item.provider)?.models ?? []).map(model=>model.id))
  for (const model of profile.models ?? []) {
    configuredModels.set(model.id,model)
    if (hasConfiguredCompat(model.compat)) overrides.add(model.id)
    if (model.reasoningEfforts && typeof model.reasoningEfforts==='object') efforts.set(model.id,{...model.reasoningEfforts})
  }
  const base = {kind:'pi',baseURL,ref,protocol:profile.api,headers,overrides,efforts,reasoning:profile.reasoning,
    thinkingBudgets:profile.thinkingBudgets}
  if (item.declared!==false) {
    if (!baseURL || !piKeyProtocols.has(profile.api)) return
    const models = configuredModels.size ? new Set([...configuredModels.keys()].filter(id=>!advertised || advertised.has(id))) : advertised
    return {...base,models}
  }
  if (!catalogs.has(entry)) catalogs.set(entry,installedPiCatalog(ctx,entry))
  const catalog = catalogs.get(entry)
  const provider = catalog?.providers.get(item.provider)
  if (!provider?.auth?.apiKey || item.provider==='github-copilot' ||
      (!profile.api && piWrappedProviders.has(item.provider))) return
  const defaults = new Map(catalog.getBuiltinModels(item.provider).map(model=>[model.id,model]))
  const apis = new Set([...defaults.values()].map(model=>model.api))
  const sharedApi = apis.size===1 ? apis.values().next().value : undefined
  const modelRoutes = new Map()
  for (const id of configuredModels.size ? configuredModels.keys() : defaults.keys()) {
    if (overrides.has(id) || (advertised && !advertised.has(id))) continue
    const model = defaults.get(id)
    const protocol = profile.api ?? model?.api ?? sharedApi
    const effectiveBase = profile.baseURL ?? model?.baseUrl ?? provider.baseUrl
    if (typeof effectiveBase!=='string' || /[{}]/u.test(effectiveBase)) continue
    const baseURL = nativeDshEndpoint(effectiveBase)
    const modelHeaders = nativePiHeaders(model?.headers,headers)
    if (!baseURL || !piKeyProtocols.has(protocol) || !modelHeaders || (protocol===vertexProtocol && !base.baseURL)) continue
    if (configuredModels.get(id)?.reasoningEfforts===undefined && model?.thinkingLevelMap) efforts.set(id,{...model.thinkingLevelMap})
    modelRoutes.set(id,{...base,baseURL,protocol,headers:modelHeaders})
  }
  const isMultiProtocolGateway = !profile.api && !profile.baseURL && piMultiProtocolGateways.has(item.provider)
  const protocolEndpoints = isMultiProtocolGateway ? new Map() : undefined
  if (protocolEndpoints) {
    let openAiCompletionsBase
    for (const model of defaults.values()) {
      const endpoint = typeof model?.baseUrl==='string' && !/[{}]/u.test(model.baseUrl)
        ? nativeDshEndpoint(model.baseUrl) : undefined
      if (!endpoint) continue
      if (Object.values(protocols).includes(model.api) && !protocolEndpoints.has(model.api)) {
        protocolEndpoints.set(model.api, endpoint)
      } else if (model.api==='openai-completions' && !openAiCompletionsBase) {
        openAiCompletionsBase = endpoint
      }
    }
    if (!protocolEndpoints.has(protocols.codex) && openAiCompletionsBase) {
      protocolEndpoints.set(protocols.codex, openAiCompletionsBase)
    }
  }
  const gatewayMeta = piMultiProtocolGateways.has(item.provider)
    ? {sessionHeader:'x-opencode-session',fallbackOnForbidden:true} : undefined
  return {...base,modelRoutes,...(protocolEndpoints?.size ? {protocolEndpoints} : {}),...gatewayMeta}
}

export function configuredDshNativeRoutes(ctx, onlyProvider, rows) {
  const llm = service(ctx,'llm')
  const directory = llm?.listConfigurableProviders?.() ?? []
  const active = new Set(llm?.listProviders?.().map(({id}) => id))
  const entries = new Map()
  const loaded = service(ctx,'loader')?.entries?.() ?? service(ctx,'configEditor')?.entries?.() ?? []
  for (const entry of loaded) {
    const id = entry.options.id
    // The provider directory reports the tree-local settings id.
    entries.set(id,entries.has(id) ? undefined : entry)
  }
  const routes = new Map()
  const catalogs = new Map()
  for (const item of directory) {
    if ((onlyProvider && onlyProvider!==item.provider) || !active.has(item.provider) || item.error) continue
    const entry = entries.get(item.settingsNs)
    const kind = Object.keys(adapterNames).find(kind=>adapterNames[kind]===entry?.options.name)
    const fiber = entry?.fiber
    const section = fiber && ('effectiveConfig' in fiber ? fiber.effectiveConfig : fiber.config)
    if (!section || !kind || entry.disabled) continue
    if (kind==='pi') {
      const profiles = configValue(section.providers)
      if (item.settingsPath?.length!==2 || item.settingsPath[0]!=='providers' || item.settingsPath[1]!==item.provider ||
          !Object.hasOwn(profiles ?? {},item.provider)) continue
      const route = configuredPiRoute(ctx,entry,item,profiles[item.provider],rows,catalogs)
      if (route) routes.set(item.provider,route)
    } else if (item.provider===(kind==='official' ? 'deepseek-official' : 'deepseek-account') && item.settingsPath?.length===0) {
      const baseURL = nativeDshEndpoint(configValue(section.baseURL) ?? envValue(ctx,'DEEPSEEK_BASE_URL') ?? officialBaseURL)
      const ref = kind==='official' ? credentialRef(configValue(section.apiKeyEnv) ?? 'DEEPSEEK_API_KEY') : undefined
      const reasoning = configValue(section.reasoningEffort) ?? (configValue(section.thinking)==='disabled' ? 'off' : 'high')
      if (baseURL && (kind==='account' || ref)) {
        const route = {kind,baseURL,ref,protocol:protocols.claude,reasoning}
        if (kind==='official' && [officialBaseURL,officialBaseURL+'/v1'].includes(baseURL)) {
          route.explicitRoutes = new Map([['codex',[{
            baseURL:new URL(officialBaseURL).origin,protocol:protocols.codex,models:officialResponsesModels,
          }]]])
        }
        routes.set(item.provider,route)
      }
    }
  }
  return routes
}

function allowedModelRoute(route, engine, model) {
  const modelRoute = route?.modelRoutes ? route.modelRoutes.get(model) : route
  if (!protocols[engine] || !modelRoute || modelRoute.overrides?.has(model) ||
      (modelRoute.models && !modelRoute.models.has(model))) return
  return modelRoute
}

function vertexModelId(model) {
  const id = model.replace(/^(?:publishers\/google\/models\/|google\/)/u,'')
  if (/^gemini-[a-z0-9]+(?:[.-][a-z0-9]+)*$/u.test(id) &&
      !/[.-](?:embedding|live|tts|native-audio)(?:[.-]|$)/u.test(id)) return id
}

export function nativeDshRoute(routes, engine, provider, model) {
  const route = routes.get(provider)
  const modelRoute = allowedModelRoute(route,engine,model)
  if (!modelRoute) return
  const requiresVertexApiKey = modelRoute.protocol===vertexProtocol
  const explicit = route.explicitRoutes?.get(engine)?.findLast(candidate=>!candidate.models || candidate.models.has(model))
  if (explicit) return {...modelRoute,baseURL:explicit.baseURL,protocol:explicit.protocol,
    ...(explicit.authStyle ? {authStyle:explicit.authStyle} : {}),
    ...(requiresVertexApiKey ? {requiresVertexApiKey} : {})}
  if (isSenseNova(modelRoute) && (engine==='claude' || engine==='codex')) {
    const supported = engine==='claude' ? senseNovaMessages : senseNovaResponses
    if (!supported.has(model)) return
    return {...modelRoute,protocol:protocols[engine],baseURL:engine==='claude' ? senseNovaOrigin : senseNovaOrigin+'/v1'}
  }
  if (requiresVertexApiKey) return engine==='agy' && vertexModelId(model) ? {...modelRoute,requiresVertexApiKey} : undefined
  const gatewayMeta = {
    ...(route.sessionHeader ? {sessionHeader:route.sessionHeader} : {}),
    ...(route.fallbackOnForbidden ? {fallbackOnForbidden:true,lazyFallback:true} : {}),
  }
  if (modelRoute.protocol===protocols[engine]) return Object.keys(gatewayMeta).length ? {...modelRoute,...gatewayMeta} : modelRoute
  const gatewayBaseURL = route.protocolEndpoints?.get(protocols[engine])
  if (gatewayBaseURL) return {...modelRoute,baseURL:gatewayBaseURL,protocol:protocols[engine],lazyFallback:true,...gatewayMeta}
}

export function nativeDshDirectOverride(routes, engine, provider, model, baseURL) {
  const source = allowedModelRoute(routes.get(provider),engine,model)
  if (!source) return
  const protocol = protocols[engine]
  if (!protocol) return
  if (baseURL) {
    const endpoint = nativeDshEndpoint(baseURL)
    if (!endpoint) return
    return {...source,baseURL:endpoint,protocol,lazyFallback:true}
  }
  return {...source,protocol,lazyFallback:true}
}

export function nativeDshProbeRoute(routes, engine, provider, model) {
  if (engine!=='claude' && engine!=='codex') return
  const source = allowedModelRoute(routes.get(provider),engine,model)
  if (isSenseNova(source) && (senseNovaMessages.has(model) || model.startsWith('sensenova-u'))) return
  if ((source?.kind==='pi' && source.protocol!==vertexProtocol) || (source?.kind==='account' && engine==='codex')) return source
}

async function authorizedKey(ctx, route) {
  const credentials = service(ctx,'credentials')
  const value = route.kind==='account'
    ? await service(ctx,'deepseekAccount')?.resolveToken(route.baseURL)
    : credentials ? (await credentials.resolve(route.ref))?.value : envValue(ctx,route.ref)
  const key = typeof value==='string' ? value.trim() : undefined
  return key && !/[^\x21-\x7e]/.test(key) ? key : undefined
}

function nativeAuthHeaders(headers, route, engine, key) {
  if (engine==='claude' && !headers.has('anthropic-version')) headers.set('anthropic-version','2023-06-01')
  if (route.kind==='account') headers.set('x-dsh-auth-token',key)
  else if (engine==='codex' || (engine==='claude' && usesClaudeBearer(route))) headers.set('authorization',`Bearer ${key}`)
  else if (engine==='agy') headers.set('x-goog-api-key',key)
  else headers.set('x-api-key',key)
  return headers
}

const keyFingerprint = key => createHash('sha256').update(key).digest('hex')
function nativeApiKey(route, engine, key) {
  if (route.requiresVertexApiKey && (key==='gcp-vertex-credentials' || /^<[^>]+>$/u.test(key) || key.startsWith('auth_tokens/'))) return false
  return !(route.kind==='pi' && engine==='claude' && key.includes('sk-ant-oat'))
}

export async function nativeDshProbeAuth(ctx, route, engine) {
  const key = await authorizedKey(ctx,route)
  if (!key || !nativeApiKey(route,engine,key)) return
  const headers = nativeAuthHeaders(new Headers(route.headers),route,engine,key)
  if (!headers.has('content-type')) headers.set('content-type','application/json')
  return {headers,authFingerprint:keyFingerprint(key)}
}

export function discoveredDshRoute(route, engine, value, authFingerprint) {
  const baseURL = nativeDshEndpoint(value)
  if (baseURL && new URL(baseURL).origin===new URL(route.baseURL).origin) {
    return {...route,baseURL,protocol:protocols[engine],authFingerprint}
  }
}

export async function resolveOfficialDeepSeekBalanceKey(ctx, provider) {
  if (provider!=='deepseek-official') return
  try {
    const route = configuredDshNativeRoutes(ctx,provider).get(provider)
    if (route?.kind==='official' && new URL(route.baseURL).origin==='https://api.deepseek.com') {
      return await authorizedKey(ctx,route)
    }
  } catch { /* The official account capability is unavailable. */ }
}

export class NativeDshRequestError extends Error {
  constructor(status,message) {
    super(message)
    this.status = status
  }
}

async function requestBody(req, parsedBody) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new NativeDshRequestError(415,'Expected JSON')
  let body = parsedBody
  if (body===undefined) {
    const chunks = []
    let length = 0
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      length += chunk.length
      if (length>maxBodyBytes) {
        req.resume()
        throw new NativeDshRequestError(413,'Model requests are limited to 32 MiB')
      }
      chunks.push(chunk)
    }
    try { body = JSON.parse(Buffer.concat(chunks, length)) }
    catch { /* Report a generic request error. */ }
  }
  if (body && typeof body==='object' && !Array.isArray(body)) return body
  throw new NativeDshRequestError(400,'Invalid JSON model request')
}

function wireEffort(route, model, effort) {
  if (route.kind!=='pi' || effort===undefined) return effort
  const mapping = route.efforts.get(model)
  if (mapping && Object.hasOwn(mapping,effort)) return mapping[effort]
  return effort
}

export function nativeAgyThinkingConfig(route, model, effort) {
  const selected = effort ?? route.reasoning
  if (selected===undefined) return
  const vertex = route.protocol===vertexProtocol
  const id = vertex ? vertexModelId(model) : model.replace(/^models\//u,'').toLowerCase()
  if (!id) return
  const mapped = wireEffort(route,model,selected)
  if (vertex && mapped===null) return
  const level = typeof mapped==='string' ? mapped.toLowerCase() : undefined
  const includeThoughts = selected!=='off'
  const geminiPro = /^gemini-3(?:\.\d+)?-pro(?:-|$)/u.test(id)
  const geminiFlash = /^gemini-3(?:\.\d+)?-flash(?:-|$)/u.test(id) || ['gemini-flash-latest','gemini-flash-lite-latest'].includes(id)
  if (includeThoughts && !['minimal','low','medium','high'].includes(level)) return
  if (geminiPro || geminiFlash) {
    const thinkingLevel = geminiPro ? includeThoughts && ['medium','high'].includes(level) ? 'HIGH' : 'LOW'
      : includeThoughts ? level.toUpperCase() : 'MINIMAL'
    return {thinkingLevel,includeThoughts}
  }
  const budgets = /^gemini-2\.5-(pro|flash-lite|flash)(?:-|$)/u.exec(id)
  if (budgets && (includeThoughts || budgets[1]!=='pro')) {
    const defaults = {minimal:!vertex && budgets[1]==='flash-lite' ? 512 : 128,low:2048,medium:8192,high:budgets[1]==='pro' ? 32768 : 24576}
    const thinkingBudget = includeThoughts ? route.thinkingBudgets?.[level] ?? defaults[level] : 0
    return {thinkingBudget,includeThoughts}
  }
}

function geminiURL(route, model, method) {
  if (route.protocol!==vertexProtocol) {
    return new URL(`${route.baseURL}/models/${encodeURIComponent(model.replace(/^models\//u,''))}:${method}`)
  }
  const id = vertexModelId(model)
  if (!id) throw new NativeDshRequestError(409,'The selected Vertex Gemini model route is unavailable')
  // Pi supplies v1 to Google GenAI unless the configured base already embeds a version segment.
  const base = new URL(route.baseURL)
  const versioned = base.pathname.split('/').some(segment=>/^v\d+(?:beta\d*)?$/u.test(segment))
  return new URL(`${route.baseURL}${versioned ? '' : '/v1'}/publishers/google/models/${id}:${method}`)
}

function upstreamRequest(body, route, engine, model, effort, off, clientURL, thinkingConfig) {
  if (engine==='agy') {
    const method = clientURL.pathname.endsWith(':streamGenerateContent') ? 'streamGenerateContent' : 'generateContent'
    const url = geminiURL(route,model,method)
    const alt = clientURL.searchParams.get('alt')
    if (alt==='json' || (method==='streamGenerateContent' && alt==='sse')) url.searchParams.set('alt',alt)
    for (const name of ['fields','prettyPrint']) {
      if (clientURL.searchParams.has(name)) url.searchParams.set(name, clientURL.searchParams.get(name))
    }
    if (thinkingConfig) {
      const {thinkingBudget,thinkingLevel,...other} = body.generationConfig?.thinkingConfig ?? {}
      body.generationConfig = {...body.generationConfig,thinkingConfig:{...other,...thinkingConfig}}
    }
    return url
  }
  body.model = model
  if (effort!==undefined && engine==='codex') {
    const reasoning = {...body.reasoning}
    if ((route.kind==='official' || route.kind==='account') && off) reasoning.effort = 'none'
    else if (effort===null || (off && effort==='off')) delete reasoning.effort
    else reasoning.effort = effort
    if (Object.keys(reasoning).length) body.reasoning = reasoning
    else delete body.reasoning
  }
  if (effort!==undefined && engine==='claude') {
    if (route.kind!=='pi') body.thinking = {type:off ? 'disabled' : 'enabled'}
    else if (off) body.thinking = {type:'disabled'}
    const output = {...body.output_config}
    if (effort===null || (off && effort==='off')) delete output.effort
    else output.effort = effort
    if (Object.keys(output).length) body.output_config = output
    else delete body.output_config
  }
  if (engine==='codex') return new URL(`${route.baseURL}/responses`)
  const base = route.baseURL.endsWith('/v1') ? route.baseURL : `${route.baseURL}/v1`
  return new URL(`${base}/messages`)
}

export async function forwardNativeDshRequest(ctx,req,res,{route,engine,model,sessionId,auxiliaryPath,reasoningEffort,defaultEffort,
  signal,parsedBody,dispatch=operation=>operation(),thinkingConfig,fallbackStatuses,onCommit}) {
  const abort = new AbortController()
  const upstreamSignal = signal ? AbortSignal.any([signal,abort.signal]) : abort.signal
  const disconnect = () => abort.abort()
  res.once('close',disconnect)
  try {
    const originalBody = await requestBody(req,parsedBody)
    const body = fallbackStatuses?.size ? structuredClone(originalBody) : originalBody
    const key = await dispatch(() => {
      upstreamSignal.throwIfAborted()
      return authorizedKey(ctx,route)
    })
    if (!key) throw new NativeDshRequestError(502,'The host credential for this DSH provider is unavailable')
    if (route.authFingerprint && route.authFingerprint!==keyFingerprint(key)) {
      throw new NativeDshRequestError(409,'The dsh model route changed during the request')
    }
    if (!nativeApiKey(route,engine,key)) {
      throw new NativeDshRequestError(502, route.requiresVertexApiKey ? 'The native Vertex account requires an API key'
        : 'The native Messages route requires an API key')
    }
    const selectedEffort = reasoningEffort ?? (route.kind==='pi' ? route.reasoning : defaultEffort ?? route.reasoning)
    const effort = wireEffort(route,model,selectedEffort)
    const clientURL = new URL(req.url,'http://127.0.0.1')
    const url = upstreamRequest(body,route,engine,model,auxiliaryPath ? undefined : effort,selectedEffort==='off',clientURL,thinkingConfig)
    if (auxiliaryPath) url.pathname += '/' + auxiliaryPath
    if (engine==='claude' && clientURL.searchParams.get('beta')==='true') url.searchParams.set('beta','true')
    const headers = new Headers(route.headers)
    for (const name of ['accept','content-type',...protocolHeaders[engine]]) {
      if (!headers.has(name) && typeof req.headers[name]==='string') headers.set(name,req.headers[name])
    }
    nativeAuthHeaders(headers,route,engine,key)
    if (route.sessionHeader && !headers.has(route.sessionHeader)) {
      const incoming = typeof req.headers[route.sessionHeader]==='string' ? req.headers[route.sessionHeader].trim() : ''
      const value = incoming || (typeof sessionId==='string' ? sessionId.trim() : '')
      if (value) headers.set(route.sessionHeader,value)
    }
    const response = await dispatch(() => fetch(url,{method:'POST',headers,body:JSON.stringify(body),redirect:'error',signal:upstreamSignal}))
    if (fallbackStatuses?.has(response.status)) {
      void response.body?.cancel().catch(()=>{})
      return {fallbackStatus:response.status,body:originalBody}
    }
    onCommit?.()
    res.writeHead(response.status,Object.fromEntries(responseHeaders.flatMap(name=>{
      const value = response.headers.get(name)
      return value===null ? [] : [[name,value]]
    })))
    if (response.body) await pipeline(Readable.fromWeb(response.body),res)
    else res.end()
  } finally {
    res.off('close',disconnect)
  }
}
