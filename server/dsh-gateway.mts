import { applyExplicitDshRoutes } from './dsh-explicit-routes.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { FileBlock, GenerateOptions, ImageBlock, StreamChunk, TextBlock } from '@deepseek-ai/dsh-llm/types'
import type { ImageAdmission } from './dsh-image-admission.mjs'
import { claudeExternalAuthEnvKeys } from '../engines/claude-cli-admin.mjs'
import { agyTitleModel } from './agy-title-route.mjs'
import { bridgeEndpoint } from './dsh-bridge-protocol.mjs'
import { builtInDshClient, nativeDshProtocols, type DshClient } from './dsh-native-protocols.mjs'
import { readBody } from './dsh-json-http.mjs'
import { BridgeError } from './dsh-bridge-error.mjs'
import { configuredDshNativeRoutes, type CatalogServices } from './dsh-native-catalog.mjs'
import type { HostContext } from './dsh-native-host.mjs'
import type { AuthStyle, NativeEngine, NativeRoute, ResolvedNativeRoute } from './dsh-native-route-types.mjs'
import { discoveredDshRoute, nativeDshDirectOverride, nativeDshProbeRoute, nativeDshRoute } from './dsh-native-selection.mjs'
import { nativeDshProbeAuth, type CredentialServices } from './dsh-native-auth.mjs'
import { forwardNativeDshRequest, nativeAgyThinkingConfig, NativeDshRequestError } from './dsh-native-forward.mjs'
import { createDshRouteProbes, probeScope, type ProbeSelection } from './dsh-route-probes.mjs'
import { readMetadata } from './dsh-metadata-read.mjs'
import { loadModelProfiles, providerModelDetails, selectedEffort, type ModelDirectory, type ModelProfile, type ProviderDetails } from './dsh-model-metadata.mjs'
import { reconcileEffort, refreshModelBindings, type ModelBinding } from './dsh-model-binding.mjs'

const lazyFallbackStatuses = new Set([404, 405, 501])
const lazyFallbackWithForbiddenStatuses = new Set([403, 404, 405, 501])
const bridgeImageMimeTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

type RouteMode = 'auto' | 'converted' | 'direct'
type RoutePolicy = { mode?: RouteMode; baseUrl?: string; authStyle?: AuthStyle }
type Selection = ProbeSelection & { mode: RouteMode; forcedDirect?: boolean; blocked?: true }
export const directOriginError = 'Direct URL must match the provider origin. Configure cross-origin access in nativeEndpoints.'
type Attachments = { imageLimits?: { mediaTypes?: readonly string[] } } & Partial<ImageAdmission<TextBlock | ImageBlock | FileBlock>>
type Services = CatalogServices & CredentialServices & {
  attachments: Attachments
  llm: ModelDirectory & { stream?(options: GenerateOptions): AsyncIterable<StreamChunk> }
}
type GatewayContext = HostContext<Services> & {
  on?(event: string, listener: (value?: unknown) => void): void | (() => void)
  logger?: { error(error: unknown): void }
}
type Dispatch = { provider: string; model: string; routeMode: 'converted' | 'direct' }
type LaunchEnv = (url: string, key: string, model: string, mode: RouteMode) => NodeJS.ProcessEnv

const launchEnv = {
  claude: (url, key, model, mode) => ({
    ...Object.fromEntries(claudeExternalAuthEnvKeys.map(name => [name, undefined])),
    // Keep Claude's user/project provider settings from replacing this session's bridge.
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: key,
    ...(mode==='direct' ? {} : { ENABLE_TOOL_SEARCH: 'false' }), ANTHROPIC_MODEL: model,
  }),
  codex: (url, key) => ({OPENAI_BASE_URL:url + '/v1',DSH_CODEX_API_KEY:key}),
  agy: (url, key) => ({GEMINI_API_KEY:key,GOOGLE_GEMINI_BASE_URL:url}),
} satisfies Record<NativeEngine, LaunchEnv>

function fail(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'error', error: {
    type: status === 401 ? 'authentication_error' : status === 404 ? 'not_found_error' : 'api_error', message,
  } }))
}

export function legacyClaudeDshBinding(profileId: string) {
  const separator = profileId.indexOf(':', 'dsh:'.length)
  if (separator === -1 || separator === 'dsh:'.length || separator === profileId.length - 1) return
  try {
    return { profileId: profileId.slice(0, separator), dshModel: decodeURIComponent(profileId.slice(separator + 1)) }
  } catch { /* Ignore malformed legacy bindings. */ }
}

function unavailableModel() {
  return Object.assign(new Error('The selected dsh model is unavailable'), { status: 409 })
}

export function createDshGateway(ctx: GatewayContext, onChange?: (sessionId: string, catalogChanged: boolean) => void,
  onDispatch?: (sessionId: string, route: Dispatch) => void | ((status: number) => void), nativeEndpoints?: unknown,
  getRoutePolicy?: (engine: string, provider: string) => RoutePolicy | undefined,
  resolveClient: (engine: string) => DshClient | undefined = builtInDshClient) {
  const sessions = new Map<string, string>()
  const tokens = new Map<string, ModelBinding>()
  const pendingLaunches = new Map<string, symbol>()
  const providers = new Map<string, ProviderDetails>()
  const probes = createDshRouteProbes({ select:routeSelection, authorize:(source,engine)=>nativeDshProbeAuth(ctx,source,engine),
    changed(engine, provider) {
      for (const binding of tokens.values()) if (binding.client.id===engine && binding.provider===provider) notify(binding)
    },
  })
  const credentialRevisions = new Map<string | symbol, symbol>()
  const accountGrant = Symbol('deepseek-account')
  let nativeRoutes = new Map<string, NativeRoute>()
  let catalog: ModelProfile[] = []
  let catalogAt = 0
  let pendingCatalog: Promise<ModelProfile[]> | undefined
  let metadata = new AbortController()
  let refreshTimer: NodeJS.Immediate | undefined
  let server: Server | undefined
  let listening: Promise<string> | undefined
  let disposed = false
  const attachmentStore = () => ctx.get?.('attachments') ?? ctx.attachments

  function supportsDeepSeekReplay(provider: string) {
    const route = nativeRoutes.get(provider)
    if (route) return route.kind === 'official' || route.kind === 'account'
    const directory = ctx.llm?.listConfigurableProviders?.() ?? []
    const item = directory.find(entry => entry.provider === provider)
    const loader = typeof ctx.get === 'function' ? ctx.get('loader') : ctx.loader
    const configEditor = typeof ctx.get === 'function' ? ctx.get('configEditor') : ctx.configEditor
    const loaded = loader?.entries?.() ?? configEditor?.entries?.() ?? []
    const adapterName = item ? Array.from(loaded).find(entry => entry.options?.id === item.settingsNs)?.options?.name : undefined
    if (adapterName) {
      return adapterName === '@deepseek-ai/dsh-llm-deepseek-api-key' || adapterName === '@deepseek-ai/dsh-llm-deepseek-account'
    }
    return provider === 'deepseek-account' || provider === 'deepseek-official'
  }

  function allowsDirectBaseUrl(id: string, provider: string, baseUrl: string) {
    const client = resolveClient(id)
    const models = catalog.find(row => row.provider === provider)?.models
    return !!client && !!models?.length && models.every(model =>
      !!nativeDshDirectOverride(nativeRoutes, client.wire, provider, model.id, baseUrl))
  }

  function routeSelection(client: DshClient, provider: string, model: string): Selection {
    const engine = client.wire
    const policy = getRoutePolicy?.(client.id, provider)
    if (policy?.mode === 'converted') return {mode:'converted'}
    const scope = probeScope(client.id, provider)
    const forcedDirect = policy?.mode === 'direct'
    const directOverride = (baseUrl?: string): Selection | undefined => {
      const override = nativeDshDirectOverride(nativeRoutes,engine,provider,model,baseUrl)
      if (!override) return
      const id = scope + createHash('sha256').update(JSON.stringify([
        'direct-override',model,override.baseURL,override.ref,[...override.headers ?? []],policy?.authStyle ?? '',
      ])).digest('hex')
      const checked = probes.checked(id)
      if (checked && !checked.baseURL) return {mode:'converted'}
      return {id,route:policy?.authStyle ? {...override,authStyle:policy.authStyle} : override,mode:'direct',forcedDirect:true}
    }
    if (forcedDirect && policy.baseUrl) {
      // Never reinterpret an unauthorized saved URL as an automatic or converted route.
      return directOverride(policy.baseUrl) ?? {mode:'converted',blocked:true}
    }
    const declared = nativeDshRoute(nativeRoutes,engine,provider,model)
    if (declared) {
      return {route:policy?.authStyle ? {...declared,authStyle:policy.authStyle} : declared,mode:'direct',
        ...(forcedDirect ? {forcedDirect:true} : {})}
    }
    if (forcedDirect) {
      const overridden = directOverride(policy.baseUrl)
      if (overridden) return overridden
    }
    const rawSource = nativeDshProbeRoute(nativeRoutes,engine,provider,model)
    if (!rawSource) return {mode:'converted'}
    const source = policy?.authStyle ? {...rawSource,authStyle:policy.authStyle} : rawSource
    const id = scope + createHash('sha256').update(JSON.stringify([
      model,source.protocol,source.baseURL,source.ref,[...source.headers ?? []],source.authStyle ?? '',
    ])).digest('hex')
    const checked = probes.checked(id)
    const route = checked?.baseURL && checked.authFingerprint ? discoveredDshRoute(source,engine,checked.baseURL,checked.authFingerprint) : undefined
    if (!route && !checked && probes.circuitOpen(scope, source)) return {mode:'converted'}
    return {source,id,route,mode:route ? 'direct' : checked ? 'converted' : 'auto'}
  }

  function routeIdentity({id,route}: Selection, model: string) {
    return id ?? (route && JSON.stringify([route.kind,route.protocol,route.baseURL,route.ref,[...route.headers ?? []],
      route.authStyle,route.lazyFallback,route.reasoning,route.efforts?.get(model),route.thinkingBudgets,route.requiresVertexApiKey]))
  }

  function warmRoute(client: DshClient, profile: ModelProfile, model: string, signal?: AbortSignal) {
    if (!disposed) probes.warm(client,profile.provider,model,signal)
  }

  function warm(engine: string, profileId: string, modelId?: string) {
    const client = resolveClient(engine)
    if (!client) return
    const profile = catalog.find(row=>row.id===profileId)
    const model = modelId===undefined ? profile?.models[0] : profile?.models.find(row=>row.id===modelId)
    if (profile && model) warmRoute(client,profile,model.id)
  }

  function compatibleRoute(engine: NativeEngine, model: string, route?: ResolvedNativeRoute, effort?: string, forcedDirect?: boolean) {
    if (engine==='agy' && route && !forcedDirect && (effort ?? route.reasoning)!==undefined && !nativeAgyThinkingConfig(route,model,effort)) return
    return route
  }

  function imageMimeTypes(binding: ModelBinding, attachments?: Attachments, native?: boolean) {
    const entry = binding.details?.entries.get(binding.model)
    if (!entry?.image) return []
    if (native===undefined) {
      const {client,provider,model,reasoningEffort} = binding
      const selected = routeSelection(client,provider,model)
      native = Boolean(compatibleRoute(client.wire,model,selected.route,reasoningEffort,selected.forcedDirect))
    }
    if (native) return bridgeImageMimeTypes
    return bridgeImageMimeTypes.filter(type => attachments?.imageLimits?.mediaTypes?.includes(type))
  }

  function modelRoute(client: DshClient, provider: string, modelId: string, effort?: string) {
    const {route,mode,forcedDirect,blocked} = routeSelection(client,provider,modelId)
    const routeMode: RouteMode = route && !compatibleRoute(client.wire,modelId,route,effort,forcedDirect) ? 'converted' : mode
    return {routeMode,...(blocked ? {routeBlocked:true} : {})}
  }

  function profileModels(profile: ModelProfile, client: DshClient, binding?: ModelBinding) {
    return profile.models.map(model=>{
      const effort = model.id===binding?.model ? binding.reasoningEffort : undefined
      return {...model,...modelRoute(client,profile.provider,model.id,effort)}
    })
  }

  async function refresh(): Promise<ModelProfile[]> {
    if (disposed || Date.now() - catalogAt < 15000) return catalog
    if (!pendingCatalog) {
      const epoch = metadata
      const pending = loadModelProfiles(ctx.llm, catalog, epoch.signal).then(rows => {
        if (epoch !== metadata) return refresh()
        if (!disposed) {
          const routes = configuredDshNativeRoutes(ctx, undefined, rows)
          applyExplicitDshRoutes(routes, nativeEndpoints)
          if (epoch !== metadata) return refresh()
          nativeRoutes = routes
          catalog = rows
          catalogAt = Date.now()
        }
        return catalog
      }).finally(() => { if (pendingCatalog === pending) pendingCatalog = undefined })
      pendingCatalog = pending
    }
    return pendingCatalog
  }

  function prefetch(profile: ModelProfile, priority: ReadonlySet<string>, retryModel?: string) {
    let details = providers.get(profile.provider)
    if (!details) {
      const epoch = metadata
      details = providerModelDetails(ctx.llm, profile.provider, epoch.signal, model => {
        if (disposed || epoch !== metadata) return
        for (const binding of tokens.values()) {
          if (binding.details === details && binding.model === model) {
            if (binding.pendingEffort !== undefined) reconcileEffort(binding)
            notify(binding)
          }
        }
      })
      providers.set(profile.provider, details)
    }
    details.prefetch(profile.models, priority, retryModel)
    return details
  }

  function notify(binding: ModelBinding, catalogChanged = false) {
    try { onChange?.(binding.sessionId, catalogChanged) }
    catch (error) { ctx.logger?.error(error) }
  }

  async function updateBindings(epoch: AbortController) {
    const profiles = await refresh()
    if (epoch.signal.aborted) return
    await refreshModelBindings(epoch, profiles, tokens.values(), {
      prefetch, warm: warmRoute, current: binding => activeBinding(binding.sessionId) === binding,
      changed: binding => notify(binding, true),
    })
  }

  function activeBinding(sessionId: string) {
    const token = sessions.get(sessionId)
    return token === undefined ? undefined : tokens.get(token)
  }

  function invalidate() {
    if (disposed) return
    metadata.abort()
    probes.clear()
    metadata = new AbortController()
    providers.clear()
    nativeRoutes = new Map()
    pendingCatalog = undefined
    catalogAt = 0
    refreshTimer ??= setImmediate(() => {
      refreshTimer = undefined
      if (catalog.length || tokens.size) void updateBindings(metadata).catch(() => {})
    })
  }

  function accountSignedOut() {
    credentialRevisions.set(accountGrant,Symbol())
    invalidate()
  }

  const unsubscribe = [
    ctx.on?.('deepseek-account/signed-out', accountSignedOut),
    ctx.on?.('deepseek-account/session-expired', accountSignedOut),
    ctx.on?.('llm/adapters-updated', invalidate),
    ctx.on?.('loader/volatile-update', invalidate),
    ctx.on?.('credentials/reference-updated', ref => {
      if (typeof ref !== 'string') return
      if (credentialRevisions.has(ref)) credentialRevisions.set(ref,Symbol())
      if ([...nativeRoutes.values()].some(route=>route.ref===ref)) invalidate()
    }),
    ctx.on?.('settings/document-updated', ns => {
      const directory = ctx.llm?.listConfigurableProviders?.()
      if (!directory?.length || directory.some(entry => entry.settingsNs === ns)) invalidate()
    }),
  ]

  async function serve(req: IncomingMessage, res: ServerResponse) {
    // CLI traffic is server-to-server. Reject browser-originated calls.
    const token = req.headers['x-goog-api-key'] ?? req.headers['x-api-key'] ?? req.headers.authorization?.replace(/^Bearer /i, '')
    if (typeof token !== 'string') return fail(res, 401, 'Invalid session credential')
    const binding = tokens.get(token)
    if (!binding || req.headers.origin) return fail(res, 401, 'Invalid session credential')
    const path = req.url?.split('?')[0] ?? ''
    const endpoint = bridgeEndpoint(nativeDshProtocols[binding.client.wire], path)
    if (req.method !== 'POST' || !endpoint) {
      return fail(res, 404, 'Unknown model bridge endpoint')
    }
    const {handle, auxiliaryPath} = endpoint
    const closed = new AbortController()
    const disconnect = () => closed.abort()
    res.once('close',disconnect)
    try {
      const {provider,model:primaryModel,sessionId,client,selection,titleModel,pendingEffort} = binding
      const engine = client.wire
      const selectedReasoning = pendingEffort ?? binding.reasoningEffort
      const requestSignal = AbortSignal.any([binding.lifetime.signal,closed.signal])
      const preparing = AbortSignal.any([requestSignal,selection.signal])
      const routeChanged = () => new NativeDshRequestError(409,'The dsh model route changed during the request')
      const assertSelected = () => {
        if (preparing.aborted || tokens.get(token)!==binding) throw routeChanged()
      }
      let requestEpoch: AbortController
      let model = primaryModel
      let route: ResolvedNativeRoute | undefined
      let details: ProviderDetails | undefined
      let parsedBody: unknown
      const store = attachmentStore()
      if (engine==='agy' && titleModel) {
        try { parsedBody = await readBody(req) }
        catch (error) {
          if (error instanceof BridgeError) return fail(res, Number(error.status), error.message)
          return fail(res, 400, error instanceof Error ? error.message : 'Invalid request body')
        }
      }
      do {
        assertSelected()
        requestEpoch = metadata
        const profiles = binding.epoch===requestEpoch ? catalog : await refresh()
        if (requestEpoch!==metadata) continue
        const profile = profiles.find(row=>row.provider===provider)
        if (!profile?.models.some(row=>row.id===primaryModel)) return fail(res,404,'The selected dsh model is unavailable')
        const refreshing = binding.epoch !== requestEpoch
        details = refreshing ? prefetch(profile, new Set([primaryModel])) : binding.details
        if (refreshing || pendingEffort !== undefined) {
          await details?.entries.get(primaryModel)?.promise
          assertSelected()
          if (requestEpoch !== metadata) continue
        }
        model = primaryModel
        if (parsedBody && titleModel && details) {
          const titleInput = {model:primaryModel,titleModel,models:profile.models}
          const candidate = agyTitleModel(parsedBody,req.url,{...titleInput,imageMimeTypesFor:()=>bridgeImageMimeTypes})
          if (candidate) {
            details.prioritize(new Set([candidate]))
            await details.entries.get(candidate)?.promise
            model = agyTitleModel(parsedBody,req.url,{...titleInput,
              imageMimeTypesFor:target=>imageMimeTypes({...binding,model:target,details,reasoningEffort:undefined},store)}) ?? primaryModel
          }
        }
        assertSelected()
        route = await probes.ensure(client,provider,model,preparing)
      } while (requestEpoch!==metadata)
      assertSelected()
      const entry = details?.entries.get(model)
      const reasoningEffort = model===primaryModel ? selectedEffort(entry?.effort,selectedReasoning) : undefined
      const current = routeSelection(client,provider,model)
      if (current.blocked) return fail(res,409,directOriginError)
      route = compatibleRoute(engine,model,route,reasoningEffort,current.forcedDirect)
      if (auxiliaryPath && !route) return fail(res,404,'This endpoint requires a native protocol route')
      const identity = routeIdentity(current,model)
      const ref = provider==='deepseek-account' ? accountGrant : (current.source ?? current.route)?.ref
      if (ref && !credentialRevisions.has(ref)) credentialRevisions.set(ref,Symbol())
      const credentialRevision = ref && credentialRevisions.get(ref)
      const dispatch = async <T,>(operation: () => T | Promise<T>): Promise<T> => {
        while (requestEpoch!==metadata) {
          assertSelected()
          const epoch = metadata
          const profiles = await refresh()
          if (epoch!==metadata) continue
          const models = profiles.find(row=>row.provider===provider)?.models
          const next = routeSelection(client,provider,model)
          if (!models?.some(row=>row.id===primaryModel) || !models.some(row=>row.id===model) ||
              next.blocked || routeIdentity(next,model)!==identity) throw routeChanged()
          requestEpoch = epoch
        }
        assertSelected()
        if (ref && credentialRevisions.get(ref)!==credentialRevision) throw routeChanged()
        return operation()
      }
      if (route?.requiresVertexApiKey) {
        // A named Pi credential can still be an ADC marker. Resolve it before committing to direct routing.
        const vertex = route
        const auth = await dispatch(() => readMetadata(() => nativeDshProbeAuth(ctx,vertex,engine),preparing).catch(()=>undefined))
        assertSelected()
        route = auth ? {...route,authFingerprint:auth.authFingerprint} : undefined
      }
      const reportDispatch = (mode: Dispatch['routeMode']) => {
        try {
          const finished = onDispatch?.(sessionId,{provider,model,routeMode:mode})
          if (typeof finished==='function') res.once('finish',()=>{
            if (res.statusCode>=400) {
              try { finished(res.statusCode) } catch { /* The observer cannot change the response. */ }
            }
          })
        } catch { /* The observer cannot change routing. */ }
      }
      if (route) {
        if (current.source && route.authFingerprint && !auxiliaryPath) res.once('finish',()=>{
          if (!selection.signal.aborted && requestEpoch===metadata && [401,403,404,410].includes(res.statusCode)) probes.forget(client,provider,model,route)
        })
        const lazy = Boolean(route.lazyFallback && !auxiliaryPath)
        if (!lazy) reportDispatch('direct')
        const outcome = await forwardNativeDshRequest(ctx,req,res,{route,engine,model,sessionId,auxiliaryPath,reasoningEffort,
          defaultEffort:entry?.defaultEffort,signal:requestSignal,parsedBody,dispatch,
          thinkingConfig:engine==='agy' ? nativeAgyThinkingConfig(route,model,reasoningEffort) : undefined,
          ...(lazy ? {fallbackStatuses:route.fallbackOnForbidden ? lazyFallbackWithForbiddenStatuses : lazyFallbackStatuses,onCommit:()=>reportDispatch('direct')} : {})})
        if (!outcome?.fallbackStatus) return
        assertSelected()
        if (current.id) probes.reject(current.id,client,provider)
        parsedBody = outcome.body
      }
      if (!handle) return fail(res, 404, 'This endpoint requires a native protocol route')
      reportDispatch('converted')
      const imageSupported = imageMimeTypes({...binding,model,details}, store, false).length > 0
      const attachments = store?.admitPromptContent ? { admitPromptContent: store.admitPromptContent.bind(store) } : undefined
      const maxTokens = entry?.maxTokens
      const llm = ctx.llm
      if (!llm) return fail(res, 502, 'The dsh model request failed')
      const authorizedLlm = {
        resolveModelInfo: llm.resolveModelInfo?.bind(llm),
        async *stream(options: GenerateOptions) {
          const signal = options.signal ? AbortSignal.any([requestSignal, options.signal]) : requestSignal
          yield* await dispatch(() => {
            if (!llm.stream) throw new Error('The dsh model stream is unavailable')
            return llm.stream({...options, signal})
          })
        },
      }
      const deferReasoningStop = supportsDeepSeekReplay(provider)
      await handle(req, res, { maxTokens, llm:authorizedLlm, provider, model, sessionId, reasoningEffort, attachments, imageSupported, parsedBody, deferReasoningStop })
    } catch (error) {
      if (res.destroyed) return
      if (res.headersSent) res.destroy()
      else if (error instanceof NativeDshRequestError) fail(res,error.status,error.message)
      else fail(res, 502, 'The dsh model request failed')
    } finally {
      res.off('close',disconnect)
    }
  }

  function listen() {
    if (listening) return listening
    server = createServer(serve)
    const instance = server
    listening = new Promise<string>((resolve, reject) => {
      instance.once('error', reject)
      instance.listen(0, '127.0.0.1', () => {
        instance.off('error', reject)
        instance.unref()
        const address = instance.address()
        if (!address || typeof address === 'string') return reject(new Error('The dsh model bridge has stopped'))
        resolve('http://127.0.0.1:' + address.port)
      })
    }).catch(error => {
      listening = undefined
      throw error
    })
    return listening
  }

  function revoke(sessionId: string, expectedToken?: string) {
    const token = sessions.get(sessionId)
    if (expectedToken !== undefined && token !== expectedToken) return
    if (expectedToken === undefined) pendingLaunches.delete(sessionId)
    if (token === undefined) return
    tokens.get(token)?.lifetime.abort()
    tokens.delete(token)
    sessions.delete(sessionId)
  }

  async function launch(profileId: string, sessionId: string, modelId?: string, reasoningEffort?: string,
    signal?: AbortSignal, engine = 'claude', titleModel?: string) {
    const client = resolveClient(engine)
    if (!client) throw new Error('Unsupported dsh model bridge engine')
    if (disposed || !sessionId) throw new Error('The dsh bridge session is unavailable')
    const attempt = Symbol()
    pendingLaunches.set(sessionId,attempt)
    try {
      return await launchBinding(profileId,sessionId,modelId,reasoningEffort,signal,client,titleModel,attempt)
    } finally {
      if (pendingLaunches.get(sessionId)===attempt) pendingLaunches.delete(sessionId)
    }
  }

  async function launchBinding(profileId: string, sessionId: string, modelId: string | undefined, reasoningEffort: string | undefined,
    signal: AbortSignal | undefined, client: DshClient, titleModel: string | undefined, attempt: symbol) {
    const engine = client.wire
    function assertLaunching() {
      signal?.throwIfAborted()
      if (disposed) throw new Error('The dsh model bridge has stopped')
      if (pendingLaunches.get(sessionId)!==attempt) throw new DOMException('The dsh session launch was superseded','AbortError')
    }
    let profile, model, details, url, epoch
    for (;;) {
      epoch = metadata
      profile = (await refresh()).find(row => row.id === profileId)
      assertLaunching()
      if (epoch !== metadata) continue
      model = modelId === undefined ? profile?.models[0] : profile?.models.find(row => row.id === modelId)
      if (!profile || !model) throw unavailableModel()
      details = prefetch(profile, new Set([model.id]), model.id)
      await details.entries.get(model.id)?.promise
      assertLaunching()
      url = await listen()
      assertLaunching()
      if (epoch === metadata) break
    }
    const effort = selectedEffort(details.entries.get(model.id)?.effort, reasoningEffort)
    const selected = modelRoute(client,profile.provider,model.id,effort)
    if (selected.routeBlocked) throw new NativeDshRequestError(409,directOriginError)
    revoke(sessionId)
    const key = randomBytes(32).toString('hex')
    sessions.set(sessionId, key)
    const binding: ModelBinding = { client, provider: profile.provider, model: model.id, profile, details, sessionId, epoch,
      lifetime:new AbortController(),selection:new AbortController(),
      titleModel:engine==='agy' && profile.models.some(row=>row.id===titleModel) ? titleModel : undefined,
      reasoningEffort: effort }
    tokens.set(key, binding)
    warmRoute(client,profile,model.id,AbortSignal.any([binding.lifetime.signal,binding.selection.signal]))
    const currentEffort = () => binding.details?.entries.get(binding.model)?.effort
    return {
      revoke: () => revoke(sessionId, key),
      connection: client.external ? {protocol:nativeDshProtocols[engine],baseUrl:url,token:key} : undefined,
      get env() { return launchEnv[engine](url, key, model.id, selected.routeMode) },
      get models() { return binding.profile ? profileModels(binding.profile,client,binding) : [] },
      get model() { return binding.model },
      get routeMode() { return binding.profile ? modelRoute(client,binding.provider,binding.model,binding.reasoningEffort).routeMode : undefined },
      get contextWindow() { return binding.details?.entries.get(binding.model)?.contextWindow },
      get titleModel() { return binding.titleModel },
      get imageMimeTypes() { return imageMimeTypes(binding, attachmentStore()) },
      get reasoningEffort() { return binding.reasoningEffort },
      get effort() {
        const effort = currentEffort()
        if (effort) return { currentValue: binding.reasoningEffort ?? effort.defaultValue, options: effort.options }
      },
      setEffort(value: string) {
        binding.lifetime.signal.throwIfAborted()
        const effort = currentEffort()
        if (!effort?.options.some(choice => choice.value === value)) {
          throw Object.assign(new Error('The selected dsh reasoning effort is unavailable'), { status: 409 })
        }
        binding.pendingEffort = undefined
        binding.reasoningEffort = selectedEffort(effort, value)
      },
      async setModel(value: string, preferredEffort?: string) {
        signal?.throwIfAborted()
        binding.lifetime.signal.throwIfAborted()
        if (!binding.details || !binding.profile?.models.some(row => row.id === value)) throw unavailableModel()
        if (routeSelection(client,binding.provider,value).blocked) throw new NativeDshRequestError(409,directOriginError)
        if (binding.model!==value) {
          binding.selection.abort()
          binding.selection = new AbortController()
        }
        binding.model = value
        binding.details.prioritize(new Set([value]))
        const effort = binding.details.entries.get(value)?.effort
        binding.reasoningEffort = preferredEffort !== undefined ? selectedEffort(effort, preferredEffort) : undefined
        binding.pendingEffort = !effort && preferredEffort !== undefined ? preferredEffort : undefined
        const signals = [binding.lifetime.signal,binding.selection.signal]
        if (signal) signals.push(signal)
        warmRoute(client,binding.profile,value,AbortSignal.any(signals))
      },
      setTitleModel(value: string) {
        signal?.throwIfAborted()
        binding.lifetime.signal.throwIfAborted()
        if (engine!=='agy' || typeof value!=='string' || (value && !binding.profile?.models.some(row=>row.id===value))) throw unavailableModel()
        if (value && routeSelection(client,binding.provider,value).blocked) throw new NativeDshRequestError(409,directOriginError)
        if (binding.titleModel!==(value || undefined)) {
          binding.selection.abort()
          binding.selection = new AbortController()
          binding.titleModel = value || undefined
        }
        if (value) binding.details?.prioritize(new Set([value]))
      },
    }
  }

  function contextWindow(profileId: string, modelId?: string) {
    const profile = catalog.find(row => row.id === profileId)
    return profile && modelId ? providers.get(profile.provider)?.entries.get(modelId)?.contextWindow : undefined
  }

  function invalidateRoutes(engine: string, provider: string) {
    if (disposed) return
    probes.clear(probeScope(engine, provider))
    for (const binding of tokens.values()) {
      if (binding.client.id !== engine || binding.provider !== provider) continue
      // Invalidate preparation and fallback, not a response already streaming to the CLI.
      binding.selection.abort()
      binding.selection = new AbortController()
      notify(binding, true)
    }
  }

  return {
    supports: (engine: string) => !!resolveClient(engine), refresh, allowsDirectBaseUrl,
    protocol(engine: string) {
      const client = resolveClient(engine)
      return client && nativeDshProtocols[client.wire]
    },
    profiles(engine = 'claude') {
      const client = resolveClient(engine)
      if (!client) return []
      return catalog.map(profile=>{
        const models = profileModels(profile,client)
        return {...profile,models,...(models.some(model=>model.routeBlocked) ? {routeBlocked:true} : {})}
      })
    },
    warm, launch, revoke, contextWindow, invalidateRoutes,
    dispose() {
      disposed = true
      clearImmediate(refreshTimer)
      metadata.abort()
      probes.clear()
      providers.clear()
      for (const binding of tokens.values()) binding.lifetime.abort()
      for (const stop of unsubscribe) if (typeof stop === 'function') stop()
      tokens.clear()
      sessions.clear()
      pendingLaunches.clear()
      server?.close()
      server?.closeAllConnections()
    },
  }
}
