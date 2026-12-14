import { readFileSync, realpathSync } from 'node:fs'
import { createRequire, findPackageJSON } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { nativeDshEndpoint } from './dsh-native-endpoint.mjs'
import { hostService, nativeEnvValue, type EnvironmentServices, type HostContext } from './dsh-native-host.mjs'
import { nativeDshProtocols as protocols } from './dsh-native-protocols.mjs'
import type { NativeRoute } from './dsh-native-route-types.mjs'

type ConfigField<T> = T | { get(): T }
type HeaderInit = ConstructorParameters<typeof Headers>[0]
type EffortMap = Record<string, string | null>
type PiModelConfig = { id: string; compat?: unknown; reasoningEfforts?: EffortMap | false | null }
type PiProfile = {
  api?: string
  baseURL?: unknown
  apiKeyEnv?: unknown
  transport?: string
  compat?: unknown
  headers?: HeaderInit
  modelOverrides?: Record<string, unknown>
  models?: readonly PiModelConfig[]
  reasoning?: string
  thinkingBudgets?: Record<string, number>
}
type AdapterConfig = {
  providers?: ConfigField<Record<string, PiProfile | null | undefined> | null>
  baseURL?: ConfigField<string | null>
  apiKeyEnv?: ConfigField<string | null>
  reasoningEffort?: ConfigField<string | null>
  thinking?: ConfigField<string | null>
}
type AdapterEntry = {
  options: { id: string; name: string }
  parent?: { tree?: { ctx?: { baseUrl?: string | URL } } }
  fiber?: { effectiveConfig?: AdapterConfig; config?: AdapterConfig }
  disabled?: boolean
}
type DirectoryProvider = { provider: string; settingsNs: string; settingsPath?: readonly string[]; error?: unknown; declared?: boolean }
type CatalogRow = { provider: string; models: readonly { id: string }[] }

type PackageManifest = { exports?: Record<string, string | { import?: unknown; default?: unknown } | null> }
type EntryService = { entries?(): Iterable<AdapterEntry> }
export type CatalogServices = EnvironmentServices & {
  llm: {
    listConfigurableProviders?(): readonly DirectoryProvider[]
    listProviders?(): readonly { id: string }[]
  }
  loader: EntryService
  configEditor: EntryService
  pluginPackages: { packageOf(name: string, from: string | URL): { manifestPath?: string; manifest?: PackageManifest } | undefined }
}
type CatalogContext = HostContext<CatalogServices>

type BuiltinPiModel = { api?: string; baseUrl?: unknown; headers?: unknown; thinkingLevelMap?: EffortMap }
type PiCatalog = {
  providers: Map<string, { baseUrl?: unknown; apiKey?: unknown }>
  getBuiltinModels(provider: string): unknown
}

const officialBaseURL = 'https://api.deepseek.com/anthropic'
const officialResponsesModels = new Set(['deepseek-flash','deepseek-v4-pro'])
const vertexProtocol = 'google-vertex'
const nativeProtocols = new Set<string>(Object.values(protocols))
const piKeyProtocols = new Set([...nativeProtocols,'openai-completions',vertexProtocol])
const piWrappedProviders = new Set(['cloudflare-ai-gateway'])
const piMultiProtocolGateways = new Set(['opencode','opencode-go'])
const adapterKinds = new Map<string, NativeRoute['kind']>([
  ['@deepseek-ai/dsh-llm-deepseek-api-key','official'],
  ['@deepseek-ai/dsh-llm-deepseek-account','account'],
  ['@deepseek-ai/dsh-llm-pi-ai','pi'],
])
const authHeaders = ['authorization','proxy-authorization','x-api-key','x-goog-api-key','x-dsh-auth-token']
const transportHeaders = ['connection','content-length','content-encoding','expect','host','keep-alive','te','trailer','transfer-encoding','upgrade']
const loadModule = createRequire(import.meta.url)

function hasConfigGetter<T>(value: ConfigField<T>): value is { get(): T } {
  return typeof (value as { get?: unknown } | null | undefined)?.get==='function'
}

function configValue<T>(value: ConfigField<T>): T {
  return hasConfigGetter(value) ? value.get() : value
}

function credentialRef(value: unknown) {
  return typeof value==='string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value) ? value : undefined
}

function installedPiCatalog(ctx: CatalogContext, entry: AdapterEntry): PiCatalog | undefined {
  const packages = hostService(ctx,'pluginPackages')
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
    const manifest: PackageManifest | undefined = packages ? dependency?.manifest : JSON.parse(readFileSync(manifestPath,'utf8'))
    const exportMap = manifest?.exports
    const binding = exportMap?.['./providers/all'] ?? exportMap?.['./providers/*']
    const target = typeof binding==='string' ? binding : binding?.import ?? binding?.default
    if (typeof target!=='string' || !target.startsWith('./')) return
    // Resolve against the active adapter's dependency, including profile-linked installs.
    const url = new URL(target.replace('*','all'),pathToFileURL(manifestPath))
    const module: unknown = loadModule(fileURLToPath(url))
    if (!isRecord(module)) return
    const { builtinProviders, getBuiltinModels } = module
    if (typeof builtinProviders!=='function' || typeof getBuiltinModels!=='function') return
    const list: unknown = builtinProviders()
    if (!Array.isArray(list)) return
    const providers: PiCatalog['providers'] = new Map()
    for (const provider of list) {
      if (!isRecord(provider) || typeof provider.id!=='string') continue
      providers.set(provider.id,{baseUrl:provider.baseUrl,apiKey:isRecord(provider.auth) && provider.auth.apiKey})
    }
    return { providers, getBuiltinModels: id => getBuiltinModels(id) }
  } catch { /* The optional installed model catalog is unavailable. */ }
}

function isEffortMap(value: unknown): value is EffortMap {
  return isRecord(value) && Object.values(value).every(effort=>effort===null || typeof effort==='string')
}

function builtinPiModels(catalog: PiCatalog, provider: string) {
  try {
    const list = catalog.getBuiltinModels(provider)
    if (!Array.isArray(list)) return
    const models = new Map<string, BuiltinPiModel>()
    for (const model of list) {
      if (!isRecord(model)) return
      const { id, api, baseUrl, headers, thinkingLevelMap } = model
      if (typeof id!=='string' || (api!==undefined && typeof api!=='string')) return
      if (thinkingLevelMap!=null && !isEffortMap(thinkingLevelMap)) return
      models.set(id,{api,baseUrl,headers,thinkingLevelMap:thinkingLevelMap ?? undefined})
    }
    return models
  } catch { /* A broken model list must not interrupt other providers. */ }
}

function nativePiHeaders(modelHeaders: unknown, profileHeaders: Iterable<[string, string]>) {
  try {
    const headers = new Headers(modelHeaders as HeaderInit)
    for (const [name,value] of profileHeaders) headers.set(name,value)
    if (![...authHeaders,...transportHeaders].some(name=>headers.has(name))) return headers
  } catch { /* Malformed configured headers cannot be forwarded. */ }
}

function hasConfiguredCompat(compat: unknown) {
  // Parsed config materializes absent template dictionaries as empty objects.
  return Object.values(compat ?? {}).some((value: unknown)=>
    !value || typeof value!=='object' || Array.isArray(value) || Object.keys(value).length>0)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value)
}

function hasWireOverride(override: unknown) {
  if (!isRecord(override)) return false
  return Boolean(
    hasConfiguredCompat(override.compat) ||
    override.api!==undefined ||
    override.baseUrl!==undefined ||
    override.baseURL!==undefined ||
    (override.transport && override.transport!=='sse') ||
    (override.headers && typeof override.headers==='object' && Object.keys(override.headers).length>0)
  )
}

function configuredPiRoute(ctx: CatalogContext, entry: AdapterEntry, item: DirectoryProvider,
  profile: PiProfile | null | undefined, rows: readonly CatalogRow[] | undefined,
  catalogs: Map<AdapterEntry, PiCatalog | undefined>): NativeRoute | undefined {
  if (!profile) return
  const baseURL = nativeDshEndpoint(profile.baseURL)
  const ref = credentialRef(profile.apiKeyEnv)
  if (!ref || (profile.baseURL!==undefined && !baseURL) ||
      (profile.transport && profile.transport!=='sse') || hasConfiguredCompat(profile.compat)) return
  const headers = nativePiHeaders(profile.headers,[])
  if (!headers) return
  const overrides = new Set(Object.entries(profile.modelOverrides ?? {})
    .filter(([, value]) => hasWireOverride(value))
    .map(([id]) => id))
  const efforts = new Map<string, EffortMap>()
  const configuredModels = new Map<string, PiModelConfig>()
  const advertised = rows && new Set((rows.find(row=>row.provider===item.provider)?.models ?? []).map(model=>model.id))
  for (const model of profile.models ?? []) {
    configuredModels.set(model.id,model)
    if (hasConfiguredCompat(model.compat)) overrides.add(model.id)
    if (model.reasoningEfforts && typeof model.reasoningEfforts==='object') efforts.set(model.id,{...model.reasoningEfforts})
  }
  const base: NativeRoute = {kind:'pi',baseURL,ref,protocol:profile.api,headers,overrides,efforts,reasoning:profile.reasoning,
    thinkingBudgets:profile.thinkingBudgets}
  if (item.declared!==false) {
    if (!baseURL || profile.api===undefined || !piKeyProtocols.has(profile.api)) return
    const models = configuredModels.size ? new Set([...configuredModels.keys()].filter(id=>!advertised || advertised.has(id))) : advertised
    return {...base,models}
  }
  if (!catalogs.has(entry)) catalogs.set(entry,installedPiCatalog(ctx,entry))
  const catalog = catalogs.get(entry)
  const provider = catalog?.providers.get(item.provider)
  if (!catalog || !provider?.apiKey || item.provider==='github-copilot' ||
      (!profile.api && piWrappedProviders.has(item.provider))) return
  const defaults = builtinPiModels(catalog,item.provider)
  if (!defaults) return
  const apis = new Set([...defaults.values()].map(model=>model.api))
  const sharedApi = apis.size===1 ? apis.values().next().value : undefined
  const modelRoutes = new Map<string, NativeRoute>()
  for (const id of configuredModels.size ? configuredModels.keys() : defaults.keys()) {
    if (overrides.has(id) || (advertised && !advertised.has(id))) continue
    const model = defaults.get(id)
    const protocol = profile.api ?? model?.api ?? sharedApi
    const effectiveBase = profile.baseURL ?? model?.baseUrl ?? provider.baseUrl
    if (typeof effectiveBase!=='string' || /[{}]/u.test(effectiveBase)) continue
    const baseURL = nativeDshEndpoint(effectiveBase)
    const modelHeaders = nativePiHeaders(model?.headers,headers)
    if (!baseURL || protocol===undefined || !piKeyProtocols.has(protocol) || !modelHeaders || (protocol===vertexProtocol && !base.baseURL)) continue
    if (configuredModels.get(id)?.reasoningEfforts===undefined && model?.thinkingLevelMap) efforts.set(id,{...model.thinkingLevelMap})
    modelRoutes.set(id,{...base,baseURL,protocol,headers:modelHeaders})
  }
  const isMultiProtocolGateway = !profile.api && !profile.baseURL && piMultiProtocolGateways.has(item.provider)
  const protocolEndpoints = isMultiProtocolGateway ? new Map<string, string>() : undefined
  if (protocolEndpoints) {
    let openAiCompletionsBase: string | undefined
    for (const model of defaults.values()) {
      const endpoint = typeof model?.baseUrl==='string' && !/[{}]/u.test(model.baseUrl)
        ? nativeDshEndpoint(model.baseUrl) : undefined
      if (!endpoint) continue
      if (model.api!==undefined && nativeProtocols.has(model.api) && !protocolEndpoints.has(model.api)) {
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

export function configuredDshNativeRoutes(ctx: CatalogContext, onlyProvider?: string, rows?: readonly CatalogRow[]): Map<string, NativeRoute> {
  const llm = hostService(ctx,'llm')
  const directory = llm?.listConfigurableProviders?.() ?? []
  const active = new Set(llm?.listProviders?.().map(({id}) => id))
  const entries = new Map<string, AdapterEntry | undefined>()
  const loaded = hostService(ctx,'loader')?.entries?.() ?? hostService(ctx,'configEditor')?.entries?.() ?? []
  for (const entry of loaded) {
    const id = entry.options.id
    // The provider directory reports the tree-local settings id.
    entries.set(id,entries.has(id) ? undefined : entry)
  }
  const routes = new Map<string, NativeRoute>()
  const catalogs = new Map<AdapterEntry, PiCatalog | undefined>()
  for (const item of directory) {
    if ((onlyProvider && onlyProvider!==item.provider) || !active.has(item.provider) || item.error) continue
    const entry = entries.get(item.settingsNs)
    if (!entry) continue
    const kind = adapterKinds.get(entry.options.name)
    const fiber = entry.fiber
    const section = fiber && ('effectiveConfig' in fiber ? fiber.effectiveConfig : fiber.config)
    if (!section || !kind || entry.disabled) continue
    if (kind==='pi') {
      const profiles = configValue(section.providers)
      if (item.settingsPath?.length!==2 || item.settingsPath[0]!=='providers' || item.settingsPath[1]!==item.provider ||
          !Object.hasOwn(profiles ?? {},item.provider)) continue
      const route = configuredPiRoute(ctx,entry,item,profiles?.[item.provider],rows,catalogs)
      if (route) routes.set(item.provider,route)
    } else if (item.provider===(kind==='official' ? 'deepseek-official' : 'deepseek-account') && item.settingsPath?.length===0) {
      const baseURL = nativeDshEndpoint(configValue(section.baseURL) ?? nativeEnvValue(ctx,'DEEPSEEK_BASE_URL') ?? officialBaseURL)
      const ref = kind==='official' ? credentialRef(configValue(section.apiKeyEnv) ?? 'DEEPSEEK_API_KEY') : undefined
      const reasoning = configValue(section.reasoningEffort) ?? (configValue(section.thinking)==='disabled' ? 'off' : 'high')
      if (baseURL && (kind==='account' || ref)) {
        const route: NativeRoute = {kind,baseURL,ref,protocol:protocols.claude,reasoning}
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
