import { nativeDshEndpoint } from './dsh-native-route.mjs'

const protocols = new Map([
  ['claude', { path: '/v1/messages', count: '/count_tokens', input: 'messages' }],
  ['codex', { path: '/responses', count: '/input_tokens', input: 'input', object: 'response.input_tokens' }],
])
const discoveryTimeoutMs = 2500
const requestTimeoutMs = 650
const probeBodyLimit = 4096
const documentBodyLimit = 512 * 1024
const maxDocumentCandidates = 4

function candidatePaths(engine, pathname) {
  const path = pathname.replace(/\/+$/u, '')
  const unversioned = path.replace(/\/v1$/u, '')
  const prefix = unversioned.replace(/\/(?:anthropic|openai)$/u, '')
  const bases = engine === 'claude'
    ? [unversioned, `${prefix}/anthropic`, prefix]
    : [path, `${prefix}/v1`, `${prefix}/openai/v1`, prefix, `${prefix}/openai`]
  const documents = [...new Set([`${prefix}/openapi.json`, '/openapi.json'])]
  return { bases: [...new Set(bases)], documents }
}

async function readJSON(url, { headers, signal, body, limit }) {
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
    const chunks = []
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

async function firstMatch(candidates, check, signal) {
  for (let offset = 0; offset < candidates.length && !signal.aborted; offset += 2) {
    const results = await Promise.all(candidates.slice(offset, offset + 2).map(check))
    if (signal.aborted) return
    const result = results.find(value => value !== undefined)
    if (result !== undefined) return result
  }
}

function localComponent(document, value, section) {
  const prefix = `#/components/${section}/`
  if (typeof value?.$ref !== 'string' || !value.$ref.startsWith(prefix)) return value
  return document.components?.[section]?.[value.$ref.slice(prefix.length)]
}

function operationListsModel(document, operation, protocol, model) {
  const request = localComponent(document, operation.requestBody, 'requestBodies')
  const schema = localComponent(document, request?.content?.['application/json']?.schema, 'schemas')
  const fields = schema?.properties
  const modelSchema = localComponent(document, fields?.model, 'schemas')
  return Boolean(fields?.[protocol.input]) && (modelSchema?.const === model ||
    (Array.isArray(modelSchema?.enum) && modelSchema.enum.includes(model)))
}

function documentedCandidates(document, documentURL, protocol, model) {
  if (typeof document?.openapi !== 'string' || !/^3\./u.test(document.openapi) ||
      !document.paths || typeof document.paths !== 'object' || Array.isArray(document.paths)) return []
  const candidates = new Map()
  for (const [path, item] of Object.entries(document.paths)) {
    if (!/^\/(?:[\w~.-]+\/)*[\w~.-]+$/u.test(path) ||
        path.split('/').some(segment => segment === '.' || segment === '..')) continue
    const operation = item?.post
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) continue
    const servers = operation.servers ?? item.servers ?? document.servers ?? [{ url: '/' }]
    if (!Array.isArray(servers)) continue
    const supportsModel = operationListsModel(document, operation, protocol, model)
    for (const server of servers) {
      if (typeof server?.url !== 'string' || !server.url || /[{}]/u.test(server.url)) continue
      const target = URL.parse(server.url, documentURL)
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

export async function discoverDshEndpoint({ engine, baseURL, model, headers, signal, requireCount = false, allowOpenApi = true }) {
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

  async function probe(base) {
    const data = await readJSON(origin + base + protocol.path + protocol.count, {
      headers: requestHeaders, signal: bounded, body, limit: probeBodyLimit,
    })
    if (!bounded.aborted && data?.error === undefined && Number.isSafeInteger(data?.input_tokens) &&
        data.input_tokens > 0 && data.object === protocol.object) return origin + base
  }

  const common = await firstMatch(bases, probe, bounded)
  if (common || bounded.aborted || !allowOpenApi) return common

  const documentsFound = await Promise.all(documents.map(async path => {
    const url = new URL(origin + path)
    const document = await readJSON(url, { headers: requestHeaders, signal: bounded, limit: documentBodyLimit })
    return documentedCandidates(document, url, protocol, model)
  }))
  if (bounded.aborted) return
  const candidates = new Set()
  for (const [base, supportsModel] of documentsFound.flat()) {
    if (supportsModel && !requireCount) return origin + base
    if (!bases.includes(base)) candidates.add(base)
  }
  return firstMatch([...candidates].slice(0, maxDocumentCandidates), probe, bounded)
}
