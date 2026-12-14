import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { discoverDshEndpoint } from '../server/dsh-protocol-discovery.mjs'

const model = 'provider/model'
type RequestLine = [IncomingMessage['method'], IncomingMessage['url']]
type ClaudeRequest = [...RequestLine, IncomingMessage['headers']['x-api-key'], IncomingMessage['headers']['anthropic-version'], unknown]
type CodexRequest = [...RequestLine, IncomingMessage['headers']['authorization'], unknown]

async function upstream(t: TestContext, send: RequestListener): Promise<string> {
  const server = createServer(send)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  const address = server.address()
  assert(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

async function parse(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

test('Claude verifies the selected model at a prefixed Anthropic count-tokens endpoint', async t => {
  const requests: ClaudeRequest[] = []
  const origin = await upstream(t, async (req, res) => {
    requests.push([req.method, req.url, req.headers['x-api-key'], req.headers['anthropic-version'], await parse(req)])
    if (req.url === '/tenant/anthropic/v1/messages/count_tokens') return reply(res, 200, { input_tokens: 7 })
    reply(res, 200, { status: 'ok' })
  })
  const headers = { 'x-api-key': 'fixture-key', 'anthropic-version': '2023-06-01' }
  const found = await discoverDshEndpoint({ engine: 'claude', baseURL: origin + '/tenant/openai/v1/', model, headers })
  assert.equal(found, origin + '/tenant/anthropic')
  assert.deepEqual(requests.map(([method, path]) => [method, path]).sort(), [
    ['POST', '/tenant/anthropic/v1/messages/count_tokens'], ['POST', '/tenant/openai/v1/messages/count_tokens'],
  ])
  for (const [, , apiKey, version, body] of requests) {
    assert.equal(apiKey, 'fixture-key')
    assert.equal(version, '2023-06-01')
    assert.deepEqual(body, { model, messages: [{ role: 'user', content: 'x' }] })
  }
})

test('Codex distinguishes Responses usage metadata from generic token counts', async t => {
  const requests: CodexRequest[] = []
  const origin = await upstream(t, async (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, await parse(req)])
    if (req.url === '/gateway/openai/v1/responses/input_tokens') {
      return reply(res, 200, { object: 'response.input_tokens', input_tokens: 5 })
    }
    reply(res, 200, { input_tokens: 10 })
  })
  const found = await discoverDshEndpoint({
    engine: 'codex', baseURL: origin + '/gateway/anthropic', model, headers: { authorization: 'Bearer fixture-key' },
  })
  assert.equal(found, origin + '/gateway/openai/v1')
  for (const [method, path, auth, body] of requests) {
    assert.equal(method, 'POST')
    assert(typeof path === 'string')
    assert.match(path, /^\/gateway\//u)
    assert.match(path, /\/responses\/input_tokens$/u)
    assert.equal(auth, 'Bearer fixture-key')
    assert.deepEqual(body, { model, input: 'x' })
  }
})

test('an OpenAPI document locates an arbitrary SDK base for a zero-generation model probe', async t => {
  const requests: RequestLine[] = []
  const origin = await upstream(t, async (req, res) => {
    requests.push([req.method, req.url])
    if (req.url === '/openapi.json') {
      return reply(res, 200, {
        openapi: '3.0.3', servers: [{ url: '/deployments' }], paths: { '/text/edge/v12/responses': { post: {} } },
      })
    }
    if (req.url === '/deployments/text/edge/v12/responses/input_tokens' && req.method === 'POST') {
      const body = await parse(req)
      if (body && typeof body === 'object' && 'model' in body && body.model === model) {
        return reply(res, 200, { object: 'response.input_tokens', input_tokens: 5 })
      }
    }
    reply(res, 404, { error: { message: 'Not Found' } })
  })
  const baseURL = origin + '/gateway/v1'
  assert.equal(await discoverDshEndpoint({ engine: 'codex', baseURL, model }), origin + '/deployments/text/edge/v12')
  assert.equal(await discoverDshEndpoint({ engine: 'codex', baseURL, model: 'other-model' }), undefined)

  requests.length = 0
  assert.equal(await discoverDshEndpoint({ engine: 'codex', baseURL, model, allowOpenApi: false }), undefined)
  assert(requests.length > 0)
  assert(requests.every(([method, path]) => method === 'POST' && path?.endsWith('/responses/input_tokens')))
})

test('OpenAPI resolves a versioned server URL and model declaration without probing the generator', async t => {
  const requests: RequestLine[] = []
  const origin = await upstream(t, (req, res) => {
    requests.push([req.method, req.url])
    if (req.url === '/gateway/openapi.json') {
      return reply(res, 200, {
        openapi: '3.1.0',
        paths: { '/messages': { post: { servers: [{ url: '../dedicated/v1' }], requestBody: { $ref: '#/components/requestBodies/Body' } } } },
        components: {
          requestBodies: { Body: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Messages' } } } } },
          schemas: { Messages: { properties: { model: { enum: [model] }, messages: {} } } },
        },
      })
    }
    reply(res, 404, {})
  })
  const baseURL = origin + '/gateway/v1'
  assert.equal(await discoverDshEndpoint({ engine: 'claude', baseURL, model }), origin + '/dedicated')
  assert(requests.every(([method, path]) => method === 'GET' || path?.endsWith('/count_tokens')))

  requests.length = 0
  assert.equal(await discoverDshEndpoint({ engine: 'claude', baseURL, model, requireCount: true }), undefined)
  assert(requests.some(([method, path]) => method === 'GET' && path === '/gateway/openapi.json'))
  assert(requests.some(([method, path]) => method === 'POST' && path === '/dedicated/v1/messages/count_tokens'))
  assert(requests.every(([method, path]) => method === 'GET' || path?.endsWith('/count_tokens')))
})

test('redirects and advertised cross-origin URLs never receive the account headers', async t => {
  const unexpected: IncomingMessage['url'][] = []
  const other = await upstream(t, (req, res) => {
    unexpected.push(req.url)
    reply(res, 200, { object: 'response.input_tokens', input_tokens: 4 })
  })
  const origin = await upstream(t, (req, res) => {
    if (req.url === '/openapi.json') {
      return reply(res, 200, { openapi: '3.0.3', servers: [{ url: other }], paths: { '/responses': { post: {} } } })
    }
    if (req.url === '/v1/responses/input_tokens') return res.writeHead(307, { location: other + '/capture' }).end()
    if (req.url === '/openai/v1/responses/input_tokens') return reply(res, 401, { object: 'response.input_tokens', input_tokens: 4 })
    reply(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'Not Found' } })
  })
  const found = await discoverDshEndpoint({ engine: 'codex', baseURL: origin + '/v1', model, headers: { authorization: 'Bearer fixture-key' } })
  assert.equal(found, undefined)
  assert.deepEqual(unexpected, [])
})

test('oversized token replies and canceled attempts do not establish a route', async t => {
  let requests = 0
  const origin = await upstream(t, (req, res) => {
    requests++
    if (req.url === '/gateway/v1/messages/count_tokens') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"input_tokens":15,"other":"')
      return res.end('x'.repeat(5000) + '"}')
    }
    reply(res, 200, { status: 'ok' })
  })
  const baseURL = origin + '/gateway'
  assert.equal(await discoverDshEndpoint({ engine: 'claude', baseURL, model }), undefined)
  const count = requests
  assert.equal(await discoverDshEndpoint({ engine: 'claude', baseURL, model, signal: AbortSignal.abort() }), undefined)
  assert.equal(requests, count)
})

test('cancellation discards a positive probe while an alternative is still pending', async t => {
  const tokenCountSent = Promise.withResolvers<void>()
  const origin = await upstream(t, (req, res) => {
    if (req.url !== '/gateway/v1/messages/count_tokens') return
    res.once('finish', tokenCountSent.resolve)
    reply(res, 200, { input_tokens: 2 })
  })
  const controller = new AbortController()
  const discovery = discoverDshEndpoint({ engine: 'claude', baseURL: origin + '/gateway', model, signal: controller.signal })
  await tokenCountSent.promise
  await setTimeout(50)
  controller.abort()
  assert.equal(await discovery, undefined)
})

test('a stalled provider remains converted within the discovery budget', async t => {
  const origin = await upstream(t, () => {})
  const started = performance.now()
  assert.equal(await discoverDshEndpoint({ engine: 'codex', baseURL: origin + '/gateway/v1', model }), undefined)
  assert(performance.now() - started < 3500)
})
