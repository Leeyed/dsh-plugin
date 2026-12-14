import { nativeDshEndpoint } from './dsh-native-endpoint.mjs'

type Protocol = { path: string; count: string; input: string; object?: string }
type DiscoveryRequest = {
  engine: string; baseURL: string; model: string; headers?: ConstructorParameters<typeof Headers>[0]
  signal?: AbortSignal; requireCount?: boolean; allowOpenApi?: boolean
}

const protocols = new Map<string, Protocol>([
  ['claude', { path: '/v1/messages', count: '/count_tokens', input: 'messages' }],
  ['codex', { path: '/responses', count: '/input_tokens', input: 'input', object: 'response.input_tokens' }],
])
const discoveryTimeoutMs = 2500
const requestTimeoutMs = 650
const probeBodyLimit = 4096
const documentBodyLimit = 512 * 1024
const maxDocumentCandidates = 4

function candidatePaths(engine: string, pathname: string) {
  const path = pathname.replace(/\/+$/u, '')
  const unversioned = path.replace(/\/v1$/u, '')
  const prefix = unversioned.replace(/\/(?:anthropic|openai)$/u, '')
  const bases = engine === 'claude'
    ? [unversioned, `${prefix}/anthropic`, prefix]
    : [path, `${prefix}/v1`, `${prefix}/openai/v1`, prefix, `${prefix}/openai`]
  const documents = [...new Set([`${prefix}/openapi.json`, '/openapi.json'])]
  return { bases: [...new Set(bases)], documents }
}

async function readJSON(url: string | URL, { headers, signal, body, limit }: {
  headers: Headers; signal: AbortSignal; body?: string; limit: number
}): Promise<unknown> {
  if (signal.aborted) return
  try {
    const response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST', headers, body, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
    })
    if (!response.ok || !/^application\/(?:json|[\w.+-]+\+json)\b/iu.test(response.headers.get('content-type') ?? '') ||
        Number(response.headers.get('content-length')) > limit) {
      void response.body?.cancel().catch(() => {})
      return
    }
    const reader = response.body?.getReader()
    if (!reader) return
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
        size += value.byteLength
        if (size > limit) return
        chunks.push(value)
      }
    } finally {
      void reader.cancel().catch(() => {})
    }
  } catch { /* A discovery request is optional. */ }
}

async function firstMatch(candidates: string[], check: (base: string) => Promise<string | undefined>, signal: AbortSignal) {
  for (let offset = 0; offset < candidates.length && !signal.aborted; offset += 2) {
    const results = await Promise.all(candidates.slice(offset, offset + 2).map(check))
    if (signal.aborted) return
    const result = results.find(value => value !== undefined)
    if (result !== undefined) return result
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fieldAt(value: unknown, ...keys: string[]): unknown {
  for (const key of keys) {
    if (!object(value)) return undefined
    value = value[key]
  }
  return value
}

function localComponent(document: Record<string, unknown>, value: unknown, section: 'requestBodies' | 'schemas') {
  const prefix = `#/components/${section}/`
  const ref = fieldAt(value, '$ref')
  if (typeof ref !== 'string' || !ref.startsWith(prefix)) return value
  return fieldAt(document, 'components', section, ref.slice(prefix.length))
}

function operationListsModel(document: Record<string, unknown>, operation: Record<string, unknown>, protocol: Protocol, model: string) {
  const request = localComponent(document, operation.requestBody, 'requestBodies')
  const schema = localComponent(document, fieldAt(request, 'content', 'application/json', 'schema'), 'schemas')
  const fields = fieldAt(schema, 'properties')
  if (!object(fields) || !fields[protocol.input]) return false
  const modelSchema = localComponent(document, fields.model, 'schemas')
  return object(modelSchema) && (modelSchema.const === model ||
    (Array.isArray(modelSchema.enum) && modelSchema.enum.includes(model)))
}

function documentedCandidates(document: unknown, documentURL: URL, protocol: Protocol, model: string): [string, boolean][] {
  if (!object(document) || typeof document.openapi !== 'string' || !/^3\./u.test(document.openapi) || !object(document.paths)) return []
  const candidates = new Map<string, boolean>()
  for (const [path, item] of Object.entries(document.paths)) {
    if (!/^\/(?:[\w~.-]+\/)*[\w~.-]+$/u.test(path) ||
        path.split('/').some(segment => segment === '.' || segment === '..')) continue
    if (!object(item) || !object(item.post)) continue
    const operation = item.post
    const servers = operation.servers ?? item.servers ?? document.servers ?? [{ url: '/' }]
    if (!Array.isArray(servers)) continue
    const supportsModel = operationListsModel(document, operation, protocol, model)
    for (const server of servers) {
      if (!object(server) || typeof server.url !== 'string' || !server.url || /[{}]/u.test(server.url)) continue
      const target = URL.parse(server.url, documentURL.href)
      if (!target || target.origin !== documentURL.origin || !nativeDshEndpoint(target.href)) continue
      const endpoint = target.pathname.replace(/\/+$/u, '') + path
      if (!endpoint.endsWith(protocol.path)) continue
      const base = endpoint.slice(0, -protocol.path.length)
      candidates.set(base, supportsModel || candidates.get(base) === true)
      if (candidates.size >= maxDocumentCandidates) return [...candidates]
    }
  }
  return [...candidates]
}

export async function discoverDshEndpoint({ engine, baseURL, model, headers, signal, requireCount = false, allowOpenApi = true }: DiscoveryRequest) {
  const protocol = protocols.get(engine)
  const source = nativeDshEndpoint(baseURL)
  if (!protocol || !source || typeof model !== 'string' || !model || signal?.aborted) return

  const configured = new URL(source)
  const { origin } = configured
  const { bases, documents } = candidatePaths(engine, configured.pathname)
  const deadline = AbortSignal.timeout(discoveryTimeoutMs)
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
  const requestHeaders = new Headers(headers)
  requestHeaders.set('accept', 'application/json')
  requestHeaders.set('content-type', 'application/json')
  const input = engine === 'claude' ? [{ role: 'user', content: 'x' }] : 'x'
  const body = JSON.stringify({ model, [protocol.input]: input })

  const { path, count, object: expectedObject } = protocol
  async function probe(base: string) {
    const data = await readJSON(origin + base + path + count, {
      headers: requestHeaders, signal: bounded, body, limit: probeBodyLimit,
    })
    if (!bounded.aborted && object(data) && data.error === undefined && typeof data.input_tokens === 'number' &&
        Number.isSafeInteger(data.input_tokens) && data.input_tokens > 0 && data.object === expectedObject) return origin + base
  }

  const common = await firstMatch(bases, probe, bounded)
  if (common || bounded.aborted || !allowOpenApi) return common

  const documentsFound = await Promise.all(documents.map(async path => {
    const url = new URL(origin + path)
    const document = await readJSON(url, { headers: requestHeaders, signal: bounded, limit: documentBodyLimit })
    return documentedCandidates(document, url, protocol, model)
  }))
  if (bounded.aborted) return
  const candidates = new Set<string>()
  for (const [base, supportsModel] of documentsFound.flat()) {
    if (supportsModel && !requireCount) return origin + base
    if (!bases.includes(base)) candidates.add(base)
  }
  return firstMatch([...candidates].slice(0, maxDocumentCandidates), probe, bounded)
}
