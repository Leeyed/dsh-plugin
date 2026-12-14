import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRouteProbeCache, maxCachedRoutes, probeTtlMs } from '../server/dsh-route-probe-cache.mts'

const source = { baseURL: 'https://fixture.invalid/v1', protocol: 'openai-completions', ref: 'TEST_REF' }

test('raw retains expired records; positive and negative results expire at the same boundary', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const cache = createRouteProbeCache()
  assert.equal(probeTtlMs, 30 * 60 * 1000)
  const expiresAt = Date.now() + probeTtlMs
  const hit = { baseURL: source.baseURL, expiresAt }, miss = { expiresAt }
  cache.write('hit', hit)
  cache.write('miss', miss)
  t.mock.timers.tick(probeTtlMs - 1)
  assert.equal(cache.fresh('hit'), hit)
  assert.equal(cache.fresh('miss'), miss)
  t.mock.timers.tick(1)
  assert.equal(cache.fresh('hit'), undefined)
  assert.equal(cache.fresh('miss'), undefined)
  assert.equal(cache.raw('hit'), hit)
  assert.equal(cache.raw('miss'), miss)
})

test('write reports route changes, not fingerprint or deadline refreshes for the same fresh URL', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const cache = createRouteProbeCache()
  const miss = { expiresAt: Date.now() + probeTtlMs }
  const hit = { ...miss, baseURL: source.baseURL, authFingerprint: 'first' }
  assert.equal(cache.write('id'), false)
  assert.equal(cache.write('id', miss), true)
  assert.equal(cache.write('id', { ...miss, authFingerprint: 'first' }), false)
  assert.equal(cache.write('id', hit), true)
  const refreshed = { ...hit, authFingerprint: 'next', expiresAt: hit.expiresAt + 1 }
  assert.equal(cache.write('id', refreshed), false)
  assert.equal(cache.raw('id'), refreshed)
  t.mock.timers.tick(probeTtlMs + 1)
  assert.equal(cache.write('id', { ...refreshed, expiresAt: Date.now() + probeTtlMs }), true)
  assert.equal(cache.write('id', { ...hit, baseURL: source.baseURL + '/other' }), true)
  assert.equal(cache.write('id', miss), true)
  assert.equal(cache.write('id'), true)
  assert.equal(cache.raw('id'), undefined)
  assert.equal(cache.write('id'), false)
})

test('route eviction follows last write order, not read order', () => {
  const cache = createRouteProbeCache()
  assert.equal(maxCachedRoutes, 256)
  const miss = { expiresAt: Date.now() + probeTtlMs }
  for (let i = 0; i < maxCachedRoutes; i++) cache.write(String(i), miss)
  assert.equal(cache.write('0', miss), false)
  assert.equal(cache.fresh('1'), miss)
  cache.write('new', miss)
  assert.equal(cache.raw('0'), miss)
  assert.equal(cache.raw('1'), undefined)
  assert.equal(cache.raw('new'), miss)
})

test('distinct models share a sliding miss window keyed by engine, protocol, full base URL and ref', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const cache = createRouteProbeCache()
  const a = { ...source, provider: 'a' }, b = { ...source, provider: 'b' }
  cache.recordOriginProbe('codex', a, 'first', false)
  t.mock.timers.tick(probeTtlMs - 1)
  cache.recordOriginProbe('codex', b, 'first', false)
  assert.equal(cache.isOriginCircuitOpen('codex', b), false)
  t.mock.timers.tick(1)
  cache.recordOriginProbe('codex', b, 'second', false)
  assert.equal(cache.isOriginCircuitOpen('codex', a), true)
  assert.equal(cache.isOriginCircuitOpen('claude', a), false)
  for (const changed of [{ ref: 'OTHER_REF' }, { protocol: 'openai-responses' }, { baseURL: source.baseURL + '/other' }]) {
    assert.equal(cache.isOriginCircuitOpen('codex', { ...a, ...changed }), false)
  }
  t.mock.timers.tick(probeTtlMs - 1)
  assert.equal(cache.isOriginCircuitOpen('codex', b), true)
  t.mock.timers.tick(1)
  assert.equal(cache.isOriginCircuitOpen('codex', b), false)
  cache.recordOriginProbe('codex', a, 'third', false)
  t.mock.timers.tick(probeTtlMs)
  cache.recordOriginProbe('codex', a, 'fourth', false)
  assert.equal(cache.isOriginCircuitOpen('codex', a), false)
})

test('updating a miss does not move its origin to the end of the eviction order', () => {
  const cache = createRouteProbeCache()
  const at = (i: number) => ({ ...source, baseURL: `${source.baseURL}/${i}` })
  for (let i = 0; i < maxCachedRoutes; i++) cache.recordOriginProbe('agy', at(i), 'first', false)
  cache.recordOriginProbe('agy', at(0), 'second', false)
  cache.recordOriginProbe('agy', at(1), 'second', false)
  assert.equal(cache.isOriginCircuitOpen('agy', at(0)), true)
  cache.recordOriginProbe('agy', at(maxCachedRoutes), 'first', false)
  assert.equal(cache.isOriginCircuitOpen('agy', at(0)), false)
  assert.equal(cache.isOriginCircuitOpen('agy', at(1)), true)
})

test('a hit bypasses suppression until clear resets hits, misses and route records', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 })
  const cache = createRouteProbeCache()
  const other = { ...source, ref: 'OTHER_REF' }
  for (const model of ['first', 'second']) cache.recordOriginProbe('codex', source, model, false)
  assert.equal(cache.isOriginCircuitOpen('codex', source), true)
  cache.recordOriginProbe('codex', source, 'third', true)
  t.mock.timers.tick(probeTtlMs + 1)
  for (const model of ['first', 'second']) {
    cache.recordOriginProbe('codex', source, model, false)
    cache.recordOriginProbe('codex', other, model, false)
  }
  assert.equal(cache.isOriginCircuitOpen('codex', source), false)
  assert.equal(cache.isOriginCircuitOpen('codex', other), true)
  cache.write('route', { expiresAt: Date.now() + probeTtlMs })
  cache.clear()
  assert.equal(cache.raw('route'), undefined)
  assert.equal(cache.isOriginCircuitOpen('codex', other), false)
  for (const model of ['first', 'second']) cache.recordOriginProbe('codex', source, model, false)
  assert.equal(cache.isOriginCircuitOpen('codex', source), true)
})
