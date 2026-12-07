import { applyExplicitDshRoutes } from './dsh-explicit-routes.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { claudeExternalAuthEnvKeys } from '../engines/cli-admin.mjs'
import { handleAgyGemini } from './agy-dsh-gemini.mjs'
import { agyTitleModel } from './agy-title-route.mjs'
import { handleCodexResponses } from './codex-dsh-responses.mjs'
import { handleClaudeMessages, readBody } from './claude-dsh-messages.mjs'
import {
  configuredDshNativeRoutes, discoveredDshRoute, forwardNativeDshRequest, nativeAgyThinkingConfig,
  nativeDshDirectOverride, nativeDshProbeAuth, nativeDshProbeRoute, nativeDshRoute, NativeDshRequestError,
} from './dsh-native-route.mjs'
import { discoverDshEndpoint } from './dsh-protocol-discovery.mjs'

const metadataTimeoutMs = 3000
const parallelModelLookups = 4
const parallelRouteProbes = 4
const parallelRouteWarms = 2
const maxPendingRouteProbes = 32
const maxCachedRoutes = 256
const successfulProbeTtl = 30 * 60 * 1000
const unsuccessfulProbeTtl = 30 * 60 * 1000
const originMissThreshold = 2
const lazyFallbackStatuses = new Set([404, 405, 501])
const lazyFallbackWithForbiddenStatuses = new Set([403, 404, 405, 501])
const claudeImageMimeTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp']

function fail(res, status, message) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ type: 'error', error: {
    type: status === 401 ? 'authentication_error' : status === 404 ? 'not_found_error' : 'api_error', message,
  } }))
}

export function legacyClaudeDshBinding(profileId) {
  const separator = profileId.indexOf(':', 'dsh:'.length)
  if (separator === -1 || separator === 'dsh:'.length || separator === profileId.length - 1) return
  try {
    return { profileId: profileId.slice(0, separator), dshModel: decodeURIComponent(profileId.slice(separator + 1)) }
  } catch { /* Ignore malformed legacy bindings. */ }
}

async function readMetadata(read, signal) {
  signal.throwIfAborted()
  const timeout = new AbortController()
  const bounded = AbortSignal.any([signal, timeout.signal])
  const aborted = Promise.withResolvers()
  const reject = () => aborted.reject(bounded.reason)
  bounded.addEventListener('abort', reject, { once: true })
  const timer = setTimeout(() => timeout.abort(), metadataTimeoutMs)
  try {
    return await Promise.race([aborted.promise, Promise.resolve().then(() => {
      bounded.throwIfAborted()
      return read(bounded)
    })])
  } finally {
    clearTimeout(timer)
    bounded.removeEventListener('abort', reject)
  }
}

function modelEffort(info) {
  if (!info?.reasoning) return
  const options = info.reasoning.efforts.map(({ id, name, description }) => ({
    value: id, name, ...(description === undefined ? {} : { description }),
  }))
  let defaultValue = info.reasoning.defaultEffort
  if (defaultValue === undefined) {
    defaultValue = 'default'
    while (options.some(choice => choice.value === defaultValue)) defaultValue += '-'
    options.unshift({ value: defaultValue, name: 'Default' })
  }
  return { options, defaultValue }
}

function providerModelDetails(llm, provider, signal, onReady) {
  const entries = new Map()
  const queue = []
  let running = 0

  async function load(entry) {
    running++
    try {
      const info = await readMetadata(bounded => llm.resolveModelInfo?.(provider, entry.id, bounded), signal)
      entry.effort = modelEffort(info)
      entry.defaultEffort = info?.reasoning?.defaultEffort
      if (Number.isSafeInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0) entry.maxTokens = info.defaultMaxTokens
      const contextWindow = info?.context?.contextWindow ?? info?.contextWindow ?? info?.maxInputTokens
      if (Number.isSafeInteger(contextWindow) && contextWindow > 0) entry.contextWindow = contextWindow
      entry.image = info?.inputModalities?.includes('image') === true
    } catch {
      entry.failed = true
    } finally {
      entry.resolve()
      running--
      fill()
    }
    if (entry.effort || entry.image) onReady(entry.id)
  }

  function fill() {
    while (queue.length && running < parallelModelLookups) {
      const entry = queue.shift()
      if (signal.aborted) entry.resolve()
      else void load(entry)
    }
  }

  function prioritize(priority) {
    // Selected models should get the first available slots in a new catalog.
    queue.sort((left, right) => Number(priority.has(right.id)) - Number(priority.has(left.id)))
    fill()
  }

  function prefetch(models, priority, retryModel) {
    for (const { id } of models) {
      const previous = entries.get(id)
      if (previous && (id !== retryModel || !previous.failed)) continue
      const entry = { id, ...Promise.withResolvers() }
      entries.set(id, entry)
      queue.push(entry)
    }
    prioritize(priority)
  }
  return { entries, prefetch, prioritize }
}

function selectedEffort(effort, value) {
  if (value !== effort?.defaultValue && effort?.options.some(choice => choice.value === value)) return value
}

function unavailableModel() {
  return Object.assign(new Error('The selected dsh model is unavailable'), { status: 409 })
}

export function createDshGateway(ctx, onChange, onDispatch, nativeEndpoints, getRoutePolicy) {
  const sessions = new Map()
  const tokens = new Map()
  const pendingLaunches = new Map()
  const providers = new Map()
  const checkedRoutes = new Map()
  const originHits = new Set()
  const originMisses = new Map()
  const probeAuthorizations = new Map()
  const pendingProbes = new Map()
  const probeQueue = new Set()
  const warmingRoutes = new Set()
  const warmAttempts = new Map()
  const credentialRevisions = new Map()
  const accountGrant = Symbol('deepseek-account')
  let activeProbes = 0
  let nativeRoutes = new Map()
  let catalog = []
  let catalogAt = 0
  let pendingCatalog
  let metadata = new AbortController()
  let refreshTimer
  let server
  let listening
  let disposed = false
  const attachmentStore = () => ctx.get?.('attachments') ?? ctx.attachments

  function originProbeKey(engine, source) {
    return `${engine}:${source.protocol ?? ''}:${source.baseURL}:${source.ref ?? ''}`
  }

  function isOriginCircuitOpen(engine, source) {
    const key = originProbeKey(engine, source)
    if (originHits.has(key)) return false
    const record = originMisses.get(key)
    if (!record) return false
    if (record.expiresAt <= Date.now()) {
      originMisses.delete(key)
      return false
    }
    return record.models.size >= originMissThreshold
  }

  function recordOriginProbe(engine, source, model, succeeded) {
    const key = originProbeKey(engine, source)
    if (succeeded) {
      originHits.add(key)
      originMisses.delete(key)
      return
    }
    if (originHits.has(key)) return
    const now = Date.now()
    let record = originMisses.get(key)
    if (!record || record.expiresAt <= now) record = { models: new Set(), expiresAt: now + unsuccessfulProbeTtl }
    record.models.add(model)
    record.expiresAt = now + unsuccessfulProbeTtl
    originMisses.set(key, record)
    if (originMisses.size > maxCachedRoutes) originMisses.delete(originMisses.keys().next().value)
  }

  function supportsDeepSeekReplay(provider) {
    const route = nativeRoutes.get(provider)
    if (route) return route.kind === 'official' || route.kind === 'account'
    const directory = ctx.llm?.listConfigurableProviders?.() ?? []
    const item = directory.find(entry => entry.provider === provider)
    const loader = typeof ctx.get === 'function' ? ctx.get('loader') : ctx.loader
    const configEditor = typeof ctx.get === 'function' ? ctx.get('configEditor') : ctx.configEditor
    const loaded = loader?.entries?.() ?? configEditor?.entries?.() ?? []
    const adapterName = item ? loaded.find(entry => entry.options?.id === item.settingsNs)?.options?.name : undefined
    if (adapterName) {
      return adapterName === '@deepseek-ai/dsh-llm-deepseek-api-key' || adapterName === '@deepseek-ai/dsh-llm-deepseek-account'
    }
    return provider === 'deepseek-account' || provider === 'deepseek-official'
  }

  function routeSelection(engine, provider, model) {
    const policy = getRoutePolicy?.(engine, provider)
    if (policy?.mode === 'converted') return {mode:'converted'}
    const forcedDirect = policy?.mode === 'direct'
    const directOverride = baseUrl => {
      const override = nativeDshDirectOverride(nativeRoutes,engine,provider,model,baseUrl)
      if (!override) return
      const id = createHash('sha256').update(JSON.stringify([
        'direct-override',engine,provider,model,override.baseURL,override.ref,[...override.headers ?? []],policy.authStyle ?? '',
      ])).digest('hex')
      const previous = checkedRoutes.get(id)
      const checked = previous?.expiresAt>Date.now() ? previous : undefined
      if (checked && !checked.baseURL) return {mode:'converted'}
      return {id,route:policy.authStyle ? {...override,authStyle:policy.authStyle} : override,mode:'direct',forcedDirect:true}
    }
    if (forcedDirect && policy.baseUrl) {
      const overridden = directOverride(policy.baseUrl)
      if (overridden) return overridden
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
    const id = createHash('sha256').update(JSON.stringify([
      engine,provider,model,source.protocol,source.baseURL,source.ref,[...source.headers ?? []],source.authStyle ?? '',
    ])).digest('hex')
    const previous = checkedRoutes.get(id)
    const checked = previous?.expiresAt>Date.now() ? previous : undefined
    const route = checked?.baseURL && discoveredDshRoute(source,engine,checked.baseURL,checked.authFingerprint)
    if (!route && !checked && isOriginCircuitOpen(engine, source)) return {mode:'converted'}
    return {source,id,route,mode:route ? 'direct' : checked ? 'converted' : 'auto'}
  }

  function routeIdentity({id,route}, model) {
    return id ?? (route && JSON.stringify([route.kind,route.protocol,route.baseURL,route.ref,[...route.headers ?? []],
      route.authStyle,route.lazyFallback,route.reasoning,route.efforts?.get(model),route.thinkingBudgets,route.requiresVertexApiKey]))
  }

  function cacheProbe(id, engine, provider, result) {
    const previous = checkedRoutes.get(id)
    checkedRoutes.delete(id)
    if (result) {
      checkedRoutes.set(id,result)
      if (checkedRoutes.size>maxCachedRoutes) checkedRoutes.delete(checkedRoutes.keys().next().value)
    }
    if (!previous && !result) return
    if (result && previous?.expiresAt>Date.now() && previous.baseURL===result.baseURL) return
    for (const binding of tokens.values()) {
      if (binding.engine===engine && binding.provider===provider) notify(binding)
    }
  }

  function forgetDiscoveredRoute(engine, provider, model, route) {
    const {id} = routeSelection(engine,provider,model)
    const checked = checkedRoutes.get(id)
    if (checked?.baseURL===route.baseURL && checked.authFingerprint===route.authFingerprint) {
      cacheProbe(id,engine,provider)
    }
  }

  function cancelProbe(probe) {
    if (pendingProbes.get(probe.id)===probe) pendingProbes.delete(probe.id)
    probeQueue.delete(probe)
    probe.controller.abort()
    probe.resolve()
  }

  function cancelProbes() {
    for (const probe of pendingProbes.values()) cancelProbe(probe)
    checkedRoutes.clear()
    originHits.clear()
    originMisses.clear()
    probeAuthorizations.clear()
    warmAttempts.clear()
  }

  function startProbes() {
    while (activeProbes<parallelRouteProbes && probeQueue.size) {
      const probe = probeQueue.values().next().value
      probeQueue.delete(probe)
      activeProbes++
      void probe.run().finally(() => {
        activeProbes--
        startProbes()
      })
    }
  }

  async function waitForProbe(probe, signal) {
    probe.waiting++
    const cancel = () => {
      probe.waiting--
      if (!probe.waiting && pendingProbes.get(probe.id)===probe) cancelProbe(probe)
    }
    signal.addEventListener('abort',cancel,{once:true})
    try { return await probe.promise }
    finally {
      signal.removeEventListener('abort',cancel)
      if (!signal.aborted) cancel()
    }
  }

  function probeAuth(id, source, engine) {
    let pending = probeAuthorizations.get(id)
    if (!pending) {
      pending = readMetadata(() => nativeDshProbeAuth(ctx,source,engine),metadata.signal).catch(()=>undefined)
      probeAuthorizations.set(id,pending)
      void pending.then(() => {
        if (probeAuthorizations.get(id)===pending) probeAuthorizations.delete(id)
      })
    }
    return pending
  }

  async function ensureNativeRoute(engine, provider, model, signal) {
    const {source,id,route} = routeSelection(engine,provider,model)
    if (!source) return route
    const previous = checkedRoutes.get(id)
    const scope = signal ? AbortSignal.any([metadata.signal,signal]) : metadata.signal
    try {
      return await readMetadata(async deadline => {
        const auth = await probeAuth(id,source,engine)
        deadline.throwIfAborted()
        const current = routeSelection(engine,provider,model)
        if (current.id!==id) return current.source ? undefined : current.route
        const authFingerprint = auth?.authFingerprint
        const checked = checkedRoutes.get(id)
        if (checked?.authFingerprint===authFingerprint && checked?.expiresAt>Date.now()) {
          return checked.baseURL ? discoveredDshRoute(source,engine,checked.baseURL,authFingerprint) : undefined
        }
        let probe = pendingProbes.get(id)
        if (probe && probe.authFingerprint!==authFingerprint) {
          cancelProbe(probe)
          probe = undefined
        }
        if (!auth) {
          cacheProbe(id,engine,provider,{expiresAt:Date.now()+unsuccessfulProbeTtl})
          return
        }
        if (checked && checked.authFingerprint!==authFingerprint) cacheProbe(id,engine,provider)
        if (!probe) {
          if (pendingProbes.size>=maxPendingRouteProbes) return
          const controller = new AbortController()
          probe = {id,authFingerprint,controller,waiting:0,...Promise.withResolvers(),async run() {
            let result
            try {
              const value = await discoverDshEndpoint({engine,baseURL:source.baseURL,model,headers:auth.headers,requireCount:source.kind==='account',allowOpenApi:false,signal:controller.signal})
              result = discoveredDshRoute(source,engine,value,authFingerprint)
            } catch { /* An unavailable protocol probe leaves the conversion route usable. */ }
            if (controller.signal.aborted) return
            pendingProbes.delete(id)
            if (routeSelection(engine,provider,model).id!==id) {
              this.resolve()
              return
            }
            recordOriginProbe(engine,source,model,Boolean(result))
            cacheProbe(id,engine,provider,{baseURL:result?.baseURL,authFingerprint,
              expiresAt:Date.now()+(result ? successfulProbeTtl : unsuccessfulProbeTtl)})
            this.resolve(result)
          }}
          pendingProbes.set(id,probe)
          probeQueue.add(probe)
          startProbes()
        }
        const result = await waitForProbe(probe,deadline)
        deadline.throwIfAborted()
        return result
      },scope)
    } catch {
      if (!scope.aborted && previous?.baseURL && checkedRoutes.get(id)===previous) {
        cacheProbe(id,engine,provider,{expiresAt:Date.now()+unsuccessfulProbeTtl})
      }
    }
  }

  function warmRoute(engine, profile, model, signal) {
    const {source,id} = routeSelection(engine,profile.provider,model)
    if (disposed || signal?.aborted || !source || warmingRoutes.size>=parallelRouteWarms || warmingRoutes.has(id)) return
    const now = Date.now()
    if (checkedRoutes.get(id)?.expiresAt>now || warmAttempts.get(id)>now) return
    warmAttempts.delete(id)
    warmAttempts.set(id,now+unsuccessfulProbeTtl)
    if (warmAttempts.size>maxCachedRoutes) warmAttempts.delete(warmAttempts.keys().next().value)
    warmingRoutes.add(id)
    void ensureNativeRoute(engine,profile.provider,model,signal).finally(()=>warmingRoutes.delete(id))
  }

  function warm(engine, profileId, modelId) {
    const profile = catalog.find(row=>row.id===profileId)
    const model = modelId===undefined ? profile?.models[0] : profile?.models.find(row=>row.id===modelId)
    if (model) warmRoute(engine,profile,model.id)
  }

  function compatibleRoute(engine, model, route, effort, forcedDirect) {
    if (engine==='agy' && route && !forcedDirect && (effort ?? route.reasoning)!==undefined && !nativeAgyThinkingConfig(route,model,effort)) return
    return route
  }

  function imageMimeTypes(binding, attachments, native) {
    const entry = binding.details?.entries.get(binding.model)
    if (!entry?.image) return []
    if (native===undefined) {
      const {engine,provider,model,reasoningEffort} = binding
      const selected = routeSelection(engine,provider,model)
      native = Boolean(compatibleRoute(engine,model,selected.route,reasoningEffort,selected.forcedDirect))
    }
    if (native) return claudeImageMimeTypes
    return claudeImageMimeTypes.filter(type => attachments?.imageLimits?.mediaTypes?.includes(type))
  }

  function modelRouteMode(engine, provider, modelId, effort) {
    const {route,mode,forcedDirect} = routeSelection(engine,provider,modelId)
    return route && !compatibleRoute(engine,modelId,route,effort,forcedDirect) ? 'converted' : mode
  }

  function profileModels(profile, engine, binding) {
    return profile.models.map(model=>{
      const effort = model.id===binding?.model ? binding.reasoningEffort : undefined
      return {...model,routeMode:modelRouteMode(engine,profile.provider,model.id,effort)}
    })
  }

  async function loadCatalog(signal) {
    const llm = ctx.llm
    if (!llm) return []
    const routes = llm.listProviders()
    const groups = await Promise.all(routes.map(async route => {
      try {
        const models = await readMetadata(() => llm.listModels(route.id), signal)
        if (!models.length) return undefined
        return {
          id: 'dsh:' + encodeURIComponent(route.id),
          name: `dsh · ${route.name}`,
          kind: 'dsh', provider: route.id, models: models.map(({ id, name }) => ({ id, name })),
        }
      } catch {
        return catalog.find(row => row.provider === route.id)
      }
    }))
    return groups.filter(Boolean)
  }

  async function refresh() {
    if (disposed || Date.now() - catalogAt < 15000) return catalog
    if (!pendingCatalog) {
      const epoch = metadata
      const pending = loadCatalog(epoch.signal).then(rows => {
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

  function prefetch(profile, priority, retryModel) {
    let details = providers.get(profile.provider)
    if (!details) {
      const epoch = metadata
      details = providerModelDetails(ctx.llm, profile.provider, epoch.signal, model => {
        if (disposed || epoch !== metadata) return
        for (const binding of tokens.values()) {
          if (binding.details === details && binding.model === model) {
            if (binding.pendingEffort !== undefined) {
              binding.reasoningEffort = selectedEffort(details.entries.get(model)?.effort, binding.pendingEffort)
              binding.pendingEffort = undefined
            }
            notify(binding)
          }
        }
      })
      providers.set(profile.provider, details)
    }
    details.prefetch(profile.models, priority, retryModel)
    return details
  }

  function notify(binding, catalogChanged = false) {
    try { onChange?.(binding.sessionId, catalogChanged) }
    catch (error) { ctx.logger?.error(error) }
  }

  async function updateBindings(epoch) {
    const profiles = await refresh()
    if (disposed || epoch !== metadata) return
    const groups = Map.groupBy(tokens.values(), binding => binding.provider)
    await Promise.all([...groups].flatMap(([provider, bindings]) => {
      const profile = profiles.find(row => row.provider === provider)
      const details = profile && prefetch(profile, new Set(bindings.map(binding => binding.model)))
      return bindings.map(async binding => {
        let model
        do {
          model = binding.model
          details?.prioritize(new Set([model]))
          await details?.entries.get(model)?.promise
          if (disposed || epoch !== metadata || tokens.get(sessions.get(binding.sessionId)) !== binding) return
        } while (model !== binding.model)
        binding.profile = profile
        binding.details = details
        binding.epoch = epoch
        if (binding.titleModel && !profile?.models.some(row=>row.id===binding.titleModel)) binding.titleModel = undefined
        binding.reasoningEffort = selectedEffort(details?.entries.get(model)?.effort, binding.reasoningEffort)
        notify(binding, true)
        if (binding.model===model && details?.entries.has(model)) {
          warmRoute(binding.engine,profile,model,AbortSignal.any([binding.lifetime.signal,binding.selection.signal]))
        }
      })
    }))
  }

  function invalidate() {
    if (disposed) return
    metadata.abort()
    cancelProbes()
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
      if (credentialRevisions.has(ref)) credentialRevisions.set(ref,Symbol())
      if ([...nativeRoutes.values()].some(route=>route.ref===ref)) invalidate()
    }),
    ctx.on?.('settings/document-updated', ns => {
      const directory = ctx.llm?.listConfigurableProviders?.()
      if (!directory?.length || directory.some(entry => entry.settingsNs === ns)) invalidate()
    }),
  ]

  async function serve(req, res) {
    // CLI traffic is server-to-server. Reject browser-originated calls.
    const token = req.headers['x-goog-api-key'] ?? req.headers['x-api-key'] ?? req.headers.authorization?.replace(/^Bearer /i, '')
    const binding = tokens.get(token)
    if (!binding || req.headers.origin) return fail(res, 401, 'Invalid session credential')
    const path = req.url?.split('?')[0]
    const handlers = {
      claude: path === '/v1/messages' && handleClaudeMessages,
      codex: path === '/v1/responses' && handleCodexResponses,
      agy: /^\/v1beta\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(path) && handleAgyGemini,
    }
    const handle = handlers[binding.engine]
    const auxiliaryPath = binding.engine === 'codex' && path === '/v1/responses/compact' ? 'compact'
      : binding.engine === 'claude' && path === '/v1/messages/count_tokens' ? 'count_tokens' : undefined
    if (req.method !== 'POST' || (!handle && !auxiliaryPath)) {
      return fail(res, 404, 'Unknown model bridge endpoint')
    }
    const closed = new AbortController()
    const disconnect = () => closed.abort()
    res.once('close',disconnect)
    try {
      const {provider,model:primaryModel,sessionId,engine,selection,titleModel,reasoningEffort:selectedReasoning} = binding
      const requestSignal = AbortSignal.any([binding.lifetime.signal,closed.signal])
      const preparing = AbortSignal.any([requestSignal,selection.signal])
      const routeChanged = () => new NativeDshRequestError(409,'The dsh model route changed during the request')
      const assertSelected = () => {
        if (preparing.aborted || tokens.get(token)!==binding) throw routeChanged()
      }
      let requestEpoch, model, route, details
      let parsedBody
      const attachments = attachmentStore()
      if (engine==='agy' && titleModel) {
        try { parsedBody = await readBody(req) }
        catch (error) { return fail(res,error.status ?? 400,error.message) }
      }
      do {
        assertSelected()
        requestEpoch = metadata
        const profiles = binding.epoch===requestEpoch ? catalog : await refresh()
        if (requestEpoch!==metadata) continue
        const profile = profiles.find(row=>row.provider===provider)
        if (!profile?.models.some(row=>row.id===primaryModel)) return fail(res,404,'The selected dsh model is unavailable')
        details = binding.details
        if (binding.epoch!==requestEpoch) {
          details = prefetch(profile,new Set([primaryModel]))
          await details.entries.get(primaryModel)?.promise
        }
        model = primaryModel
        if (parsedBody && titleModel) {
          const titleInput = {model:primaryModel,titleModel,models:profile.models}
          const candidate = agyTitleModel(parsedBody,req.url,{...titleInput,imageMimeTypesFor:()=>claudeImageMimeTypes})
          if (candidate) {
            details.prioritize(new Set([candidate]))
            await details.entries.get(candidate)?.promise
            model = agyTitleModel(parsedBody,req.url,{...titleInput,
              imageMimeTypesFor:target=>imageMimeTypes({...binding,model:target,details,reasoningEffort:undefined},attachments)}) ?? primaryModel
          }
        }
        assertSelected()
        route = await ensureNativeRoute(engine,provider,model,preparing)
      } while (requestEpoch!==metadata)
      assertSelected()
      const entry = details?.entries.get(model)
      const reasoningEffort = model===primaryModel ? selectedEffort(entry?.effort,selectedReasoning) : undefined
      const current = routeSelection(engine,provider,model)
      route = compatibleRoute(engine,model,route,reasoningEffort,current.forcedDirect)
      if (auxiliaryPath && !route) return fail(res,404,'This endpoint requires a native protocol route')
      const identity = routeIdentity(current,model)
      const ref = provider==='deepseek-account' ? accountGrant : (current.source ?? current.route)?.ref
      if (ref && !credentialRevisions.has(ref)) credentialRevisions.set(ref,Symbol())
      const credentialRevision = credentialRevisions.get(ref)
      const dispatch = async operation => {
        while (requestEpoch!==metadata) {
          assertSelected()
          const epoch = metadata
          const profiles = await refresh()
          if (epoch!==metadata) continue
          const models = profiles.find(row=>row.provider===provider)?.models
          if (!models?.some(row=>row.id===primaryModel) || !models.some(row=>row.id===model) ||
              routeIdentity(routeSelection(engine,provider,model),model)!==identity) throw routeChanged()
          requestEpoch = epoch
        }
        assertSelected()
        if (credentialRevisions.get(ref)!==credentialRevision) throw routeChanged()
        return operation()
      }
      if (route?.requiresVertexApiKey) {
        // A named Pi credential can still be an ADC marker. Resolve it before committing to direct routing.
        const auth = await dispatch(() => readMetadata(() => nativeDshProbeAuth(ctx,route,engine),preparing).catch(()=>undefined))
        assertSelected()
        route = auth ? {...route,authFingerprint:auth.authFingerprint} : undefined
      }
      const reportDispatch = mode => {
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
          if (requestEpoch===metadata && [401,403,404,410].includes(res.statusCode)) forgetDiscoveredRoute(engine,provider,model,route)
        })
        const lazy = Boolean(route.lazyFallback && !auxiliaryPath)
        if (!lazy) reportDispatch('direct')
        const outcome = await forwardNativeDshRequest(ctx,req,res,{route,engine,model,sessionId,auxiliaryPath,reasoningEffort,
          defaultEffort:entry?.defaultEffort,signal:requestSignal,parsedBody,dispatch,
          thinkingConfig:engine==='agy' ? nativeAgyThinkingConfig(route,model,reasoningEffort) : undefined,
          ...(lazy ? {fallbackStatuses:route.fallbackOnForbidden ? lazyFallbackWithForbiddenStatuses : lazyFallbackStatuses,onCommit:()=>reportDispatch('direct')} : {})})
        if (!outcome?.fallbackStatus) return
        if (current.id) cacheProbe(current.id,engine,provider,{expiresAt:Date.now()+unsuccessfulProbeTtl})
        parsedBody = outcome.body
      }
      reportDispatch('converted')
      const imageSupported = imageMimeTypes({...binding,model,details}, attachments, false).length > 0
      const maxTokens = entry?.maxTokens
      const llm = ctx.llm
      const authorizedLlm = {
        resolveModelInfo: llm.resolveModelInfo?.bind(llm),
        async *stream(options) {
          yield* await dispatch(() => llm.stream({...options,signal:AbortSignal.any([requestSignal,options.signal])}))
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
    listening = new Promise((resolve, reject) => {
      instance.once('error', reject)
      instance.listen(0, '127.0.0.1', () => {
        instance.off('error', reject)
        instance.unref()
        resolve('http://127.0.0.1:' + instance.address().port)
      })
    }).catch(error => {
      listening = undefined
      throw error
    })
    return listening
  }

  function revoke(sessionId, expectedToken) {
    const token = sessions.get(sessionId)
    if (expectedToken !== undefined && token !== expectedToken) return
    if (expectedToken === undefined) pendingLaunches.delete(sessionId)
    tokens.get(token)?.lifetime.abort()
    tokens.delete(token)
    sessions.delete(sessionId)
  }

  async function launch(profileId, sessionId, modelId, reasoningEffort, signal, engine = 'claude', titleModel) {
    if (disposed || !sessionId) throw new Error('The Claude bridge session is unavailable')
    const attempt = Symbol()
    pendingLaunches.set(sessionId,attempt)
    try {
      return await launchBinding(profileId,sessionId,modelId,reasoningEffort,signal,engine,titleModel,attempt)
    } finally {
      if (pendingLaunches.get(sessionId)===attempt) pendingLaunches.delete(sessionId)
    }
  }

  async function launchBinding(profileId, sessionId, modelId, reasoningEffort, signal, engine, titleModel, attempt) {
    function assertLaunching() {
      signal?.throwIfAborted()
      if (disposed) throw new Error('The dsh model bridge has stopped')
      if (pendingLaunches.get(sessionId)!==attempt) throw new DOMException('The dsh session launch was superseded','AbortError')
    }
    let profile, model, details, url, epoch
    do {
      epoch = metadata
      profile = (await refresh()).find(row => row.id === profileId)
      assertLaunching()
      if (epoch !== metadata) continue
      model = modelId === undefined ? profile?.models[0] : profile?.models.find(row => row.id === modelId)
      if (!model) throw unavailableModel()
      details = prefetch(profile, new Set([model.id]), model.id)
      await details.entries.get(model.id).promise
      assertLaunching()
      url = await listen()
      assertLaunching()
    } while (epoch !== metadata)
    revoke(sessionId)
    const key = randomBytes(32).toString('hex')
    sessions.set(sessionId, key)
    const binding = { engine, provider: profile.provider, model: model.id, profile, details, sessionId, epoch,
      lifetime:new AbortController(),selection:new AbortController(),
      titleModel:engine==='agy' && profile.models.some(row=>row.id===titleModel) ? titleModel : undefined,
      reasoningEffort: selectedEffort(details.entries.get(model.id).effort, reasoningEffort) }
    tokens.set(key, binding)
    warmRoute(engine,profile,model.id,AbortSignal.any([binding.lifetime.signal,binding.selection.signal]))
    const currentEffort = () => binding.details?.entries.get(binding.model)?.effort
    const selectedRouteMode = modelRouteMode(engine,profile.provider,model.id,binding.reasoningEffort)
    return {
      revoke: () => revoke(sessionId, key),
      env: engine === 'agy' ? {GEMINI_API_KEY:key,GOOGLE_GEMINI_BASE_URL:url} : engine === 'codex' ? {OPENAI_BASE_URL:url + '/v1',DSH_CODEX_API_KEY:key} : {
        ...Object.fromEntries(claudeExternalAuthEnvKeys.map(name => [name, undefined])),
        // Keep Claude's user/project provider settings from replacing this session's bridge.
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
        ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: key,
        ...(selectedRouteMode==='direct' ? {} : { ENABLE_TOOL_SEARCH: 'false' }),
        ANTHROPIC_MODEL: model.id,
      },
      get models() { return binding.profile ? profileModels(binding.profile,binding.engine,binding) : [] },
      get model() { return binding.model },
      get routeMode() { return binding.profile ? modelRouteMode(binding.engine,binding.provider,binding.model,binding.reasoningEffort) : undefined },
      get contextWindow() { return binding.details?.entries.get(binding.model)?.contextWindow },
      get titleModel() { return binding.titleModel },
      get imageMimeTypes() { return imageMimeTypes(binding, attachmentStore()) },
      get reasoningEffort() { return binding.reasoningEffort },
      get effort() {
        const effort = currentEffort()
        if (effort) return { currentValue: binding.reasoningEffort ?? effort.defaultValue, options: effort.options }
      },
      setEffort(value) {
        binding.lifetime.signal.throwIfAborted()
        const effort = currentEffort()
        if (!effort?.options.some(choice => choice.value === value)) {
          throw Object.assign(new Error('The selected dsh reasoning effort is unavailable'), { status: 409 })
        }
        binding.pendingEffort = undefined
        binding.reasoningEffort = selectedEffort(effort, value)
      },
      async setModel(value, preferredEffort) {
        signal?.throwIfAborted()
        binding.lifetime.signal.throwIfAborted()
        if (!binding.profile?.models.some(row => row.id === value)) throw unavailableModel()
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
        warmRoute(engine,binding.profile,value,AbortSignal.any(signals))
      },
      setTitleModel(value) {
        signal?.throwIfAborted()
        binding.lifetime.signal.throwIfAborted()
        if (binding.engine!=='agy' || typeof value!=='string' || (value && !binding.profile?.models.some(row=>row.id===value))) throw unavailableModel()
        if (binding.titleModel!==(value || undefined)) {
          binding.selection.abort()
          binding.selection = new AbortController()
          binding.titleModel = value || undefined
        }
        if (value) binding.details.prioritize(new Set([value]))
      },
    }
  }

  function contextWindow(profileId, modelId) {
    const profile = catalog.find(row => row.id === profileId)
    return profile && modelId ? providers.get(profile.provider)?.entries.get(modelId)?.contextWindow : undefined
  }

  function invalidateRoutes(engine, provider) {
    if (disposed) return
    cancelProbes()
    for (const binding of tokens.values()) {
      if ((!engine || binding.engine === engine) && (!provider || binding.provider === provider)) notify(binding, true)
    }
  }

  return {
    refresh, profiles: (engine = 'claude') => catalog.map(profile=>({...profile,models:profileModels(profile,engine)})), warm, launch, revoke, contextWindow, invalidateRoutes,
    dispose() {
      disposed = true
      clearImmediate(refreshTimer)
      metadata.abort()
      cancelProbes()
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
