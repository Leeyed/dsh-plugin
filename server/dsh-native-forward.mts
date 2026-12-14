import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { authorizedKey, keyFingerprint, nativeApiKey, nativeAuthHeaders } from './dsh-native-auth.mjs'
import type { NativeEngine, NativeRoute, ResolvedNativeRoute } from './dsh-native-route-types.mjs'
import { vertexModelId, vertexProtocol } from './dsh-native-selection.mjs'

const protocolHeaders = {claude:['anthropic-version','anthropic-beta'],codex:['openai-beta'],agy:[]}
const responseHeaders = ['content-type','cache-control','retry-after','request-id','x-request-id','x-goog-request-id']
const maxBodyBytes = 32 * 1024 * 1024

type Body = Record<string, unknown>
type ThinkingConfig = { includeThoughts: boolean; thinkingLevel: string } | { includeThoughts: boolean; thinkingBudget: number }
type ForwardOptions = {
  route: ResolvedNativeRoute; engine: NativeEngine; model: string; sessionId?: string; auxiliaryPath?: string
  reasoningEffort?: string; defaultEffort?: string; signal?: AbortSignal; parsedBody?: unknown
  dispatch?: <T>(operation: () => Promise<T>) => Promise<T>
  thinkingConfig?: ThinkingConfig; fallbackStatuses?: ReadonlySet<number>; onCommit?: () => void
}

export class NativeDshRequestError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function isBody(value: unknown): value is Body {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function requestBody(req: IncomingMessage, parsedBody: unknown): Promise<Body> {
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) throw new NativeDshRequestError(415,'Expected JSON')
  let body = parsedBody
  if (body===undefined) {
    const chunks: Uint8Array[] = []
    let length = 0
    for await (const chunk of req.iterator({destroyOnReturn:false})) {
      length += chunk.length
      if (length>maxBodyBytes) {
        req.resume()
        throw new NativeDshRequestError(413,'Model requests are limited to 32 MiB')
      }
      chunks.push(chunk)
    }
    try { body = JSON.parse(Buffer.concat(chunks, length).toString('utf8')) }
    catch { /* Report a generic request error. */ }
  }
  if (isBody(body)) return body
  throw new NativeDshRequestError(400,'Invalid JSON model request')
}

function wireEffort(route: NativeRoute, model: string, effort?: string) {
  if (route.kind!=='pi' || effort===undefined) return effort
  const mapping = route.efforts?.get(model)
  if (mapping && Object.hasOwn(mapping,effort)) return mapping[effort]
  return effort
}

export function nativeAgyThinkingConfig(route: NativeRoute, model: string, effort?: string): ThinkingConfig | undefined {
  const selected = effort ?? route.reasoning
  if (selected===undefined) return
  const vertex = route.protocol===vertexProtocol
  const id = vertex ? vertexModelId(model) : model.replace(/^models\//u,'').toLowerCase()
  if (!id) return
  const mapped = wireEffort(route,model,selected)
  if (vertex && mapped===null) return
  const level = typeof mapped==='string' ? mapped.toLowerCase() : ''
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
    const defaults: Record<string, number> = {minimal:!vertex && budgets[1]==='flash-lite' ? 512 : 128,low:2048,medium:8192,high:budgets[1]==='pro' ? 32768 : 24576}
    const thinkingBudget = includeThoughts ? route.thinkingBudgets?.[level] ?? defaults[level] : 0
    return {thinkingBudget,includeThoughts}
  }
}

function geminiURL(route: ResolvedNativeRoute, model: string, method: string) {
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

// Object spread also copies enumerable indices from JSON strings and arrays.
function spreadFields(value: unknown): Body {
  return {...(value as object | null | undefined)}
}

function upstreamRequest(body: Body, route: ResolvedNativeRoute, engine: NativeEngine, model: string,
  effort: string | null | undefined, off: boolean, clientURL: URL, thinkingConfig?: ThinkingConfig) {
  if (engine==='agy') {
    const method = clientURL.pathname.endsWith(':streamGenerateContent') ? 'streamGenerateContent' : 'generateContent'
    const url = geminiURL(route,model,method)
    const alt = clientURL.searchParams.get('alt')
    if (alt==='json' || (method==='streamGenerateContent' && alt==='sse')) url.searchParams.set('alt',alt)
    for (const name of ['fields','prettyPrint']) {
      const value = clientURL.searchParams.get(name)
      if (value!==null) url.searchParams.set(name,value)
    }
    if (thinkingConfig) {
      const generation = spreadFields(body.generationConfig)
      const {thinkingBudget,thinkingLevel,...other} = spreadFields(generation.thinkingConfig)
      body.generationConfig = {...generation,thinkingConfig:{...other,...thinkingConfig}}
    }
    return url
  }
  body.model = model
  if (effort!==undefined && engine==='codex') {
    const reasoning = spreadFields(body.reasoning)
    if ((route.kind==='official' || route.kind==='account') && off) reasoning.effort = 'none'
    else if (effort===null || (off && effort==='off')) delete reasoning.effort
    else reasoning.effort = effort
    if (Object.keys(reasoning).length) body.reasoning = reasoning
    else delete body.reasoning
  }
  if (effort!==undefined && engine==='claude') {
    if (route.kind!=='pi') body.thinking = {type:off ? 'disabled' : 'enabled'}
    else if (off) body.thinking = {type:'disabled'}
    const output = spreadFields(body.output_config)
    if (effort===null || (off && effort==='off')) delete output.effort
    else output.effort = effort
    if (Object.keys(output).length) body.output_config = output
    else delete body.output_config
  }
  if (engine==='codex') return new URL(`${route.baseURL}/responses`)
  const base = route.baseURL.endsWith('/v1') ? route.baseURL : `${route.baseURL}/v1`
  return new URL(`${base}/messages`)
}

export async function forwardNativeDshRequest(ctx: Parameters<typeof authorizedKey>[0], req: IncomingMessage, res: ServerResponse,
  {route,engine,model,sessionId,auxiliaryPath,reasoningEffort,defaultEffort,signal,parsedBody,dispatch=operation=>operation(),
    thinkingConfig,fallbackStatuses,onCommit}: ForwardOptions) {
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
    const clientURL = new URL(req.url ?? '/','http://127.0.0.1')
    const url = upstreamRequest(body,route,engine,model,auxiliaryPath ? undefined : effort,selectedEffort==='off',clientURL,thinkingConfig)
    if (auxiliaryPath) url.pathname += '/' + auxiliaryPath
    if (engine==='claude' && clientURL.searchParams.get('beta')==='true') url.searchParams.set('beta','true')
    const headers = new Headers(route.headers)
    for (const name of ['accept','content-type',...protocolHeaders[engine]]) {
      const value = req.headers[name]
      if (!headers.has(name) && typeof value==='string') headers.set(name,value)
    }
    nativeAuthHeaders(headers,route,engine,key)
    if (route.sessionHeader && !headers.has(route.sessionHeader)) {
      const header = req.headers[route.sessionHeader]
      const incoming = typeof header==='string' ? header.trim() : ''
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
