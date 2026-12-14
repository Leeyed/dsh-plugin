import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyExplicitDshRoutes } from '../server/dsh-explicit-routes.mjs'
import type { NativeRoute } from '../server/dsh-native-route-types.mjs'
import { nativeDshDirectOverride, nativeDshRoute } from '../server/dsh-native-selection.mjs'
import { nativeDshProbeAuth } from '../server/dsh-native-auth.mjs'

test('a manual override uses only the selected model origin, independently of explicit routes', () => {
  const source = { kind: 'pi', protocol: 'openai-responses', baseURL: 'https://api.example/v1' } satisfies NativeRoute
  const modelSource = { ...source, baseURL: 'https://model.example/v1' }
  const route: NativeRoute = { ...source, modelRoutes: new Map([['first', source], ['second', modelSource]]) }
  const routes = new Map([['fixture', route]])
  const explicit = { provider: 'fixture', protocol: 'anthropic-messages', baseURL: 'https://edge.example/v1',
    credentialOrigin: 'https://model.example' }
  applyExplicitDshRoutes(routes, [explicit])
  const select = (model: string, endpoint?: string) => nativeDshDirectOverride(routes, 'claude', 'fixture', model, endpoint)

  assert.equal(nativeDshRoute(routes, 'claude', 'fixture', 'second')?.baseURL, explicit.baseURL)
  assert.equal(nativeDshRoute(routes, 'claude', 'fixture', 'first'), undefined)
  assert.equal(select('second')?.baseURL, modelSource.baseURL)
  assert.equal(select('second', 'https://model.example:443/alternate')?.baseURL, 'https://model.example/alternate')
  assert.equal(select('first', 'https://api.example/alternate')?.baseURL, 'https://api.example/alternate')
  assert.equal(select('second', 'https://api.example/alternate'), undefined, 'provider origin is not the model origin')
  assert.equal(select('first', 'https://model.example/alternate'), undefined, 'another model origin is not authorized')
  assert.equal(select('second', explicit.baseURL), undefined, 'explicit route is not a manual override authorization')
})

test('a manual override must match the source port and protocol', () => {
  const routes = new Map<string, NativeRoute>([['fixture', { kind: 'pi', baseURL: 'http://localhost:8080/v1' }]])
  const select = (endpoint: string) => nativeDshDirectOverride(routes, 'claude', 'fixture', 'model', endpoint)
  assert.equal(select('http://localhost:8080/alternate')?.baseURL, 'http://localhost:8080/alternate')
  assert.equal(select('http://localhost:8081/alternate'), undefined)
  assert.equal(select('https://localhost:8080/alternate'), undefined)
})

test('a manual override is rejected when the model source origin cannot be verified', () => {
  for (const baseURL of [undefined, 'invalid URL', 'file:///api', 'blob:https://api.example/id']) {
    const routes = new Map<string, NativeRoute>([['fixture', { kind: 'pi', baseURL }]])
    assert.equal(nativeDshDirectOverride(routes, 'claude', 'fixture', 'model', 'https://api.example/v1'),
      undefined, `source: ${baseURL}`)
  }
})

test('forcing a route retains the Vertex source API-key requirement', async () => {
  const routes = new Map([['fixture', { kind: 'pi' as const, protocol: 'google-vertex', baseURL: 'https://vertex.example' }]])
  assert.equal(nativeDshDirectOverride(routes, 'agy', 'fixture', 'gemini-2.5-pro', 'https://alternate.example/v1'), undefined)
  for (const endpoint of [undefined, 'https://vertex.example/v1']) {
    const selected = nativeDshDirectOverride(routes, 'agy', 'fixture', 'gemini-2.5-pro', endpoint)
    assert.equal(selected?.baseURL, endpoint ?? 'https://vertex.example')
    assert.equal(selected?.requiresVertexApiKey, true)
    assert.ok(selected)
    const auth = (value: string) => nativeDshProbeAuth({ credentials: { resolve: () => ({ value }) } }, { ...selected, ref: 'FIXTURE' }, 'agy')
    assert.equal(await auth('gcp-vertex-credentials'), undefined)
    assert.ok(await auth('fixture-api-key'))
  }
})
