import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canCreateRequestId, createRequestId } from './request-id.mts'

test('uses a UUID supplied by the browser crypto API', () => {
  const id = '11111111-1111-4111-8111-111111111111'
  const cryptoApi = { randomUUID: () => id }
  assert.equal(canCreateRequestId(cryptoApi), true)
  assert.equal(createRequestId(cryptoApi), id)
})

test('rejects missing secure randomness instead of issuing a fixed UUID', () => {
  assert.equal(canCreateRequestId({}), false)
  assert.equal(canCreateRequestId(null), false)
  assert.equal(canCreateRequestId({ randomUUID: true, getRandomValues: 1 }), false)
  assert.throws(() => createRequestId({}), /secure randomness/i)
  assert.throws(() => createRequestId(null), /secure randomness/i)
})

test('uses getRandomValues when randomUUID is unavailable', () => {
  let fill = 0xab
  const cryptoApi = {
    getRandomValues(bytes: Uint8Array) {
      assert.equal(this, cryptoApi)
      return bytes.fill(fill)
    },
  }
  assert.equal(canCreateRequestId(cryptoApi), true)
  assert.equal(createRequestId(cryptoApi), 'abababab-abab-4bab-abab-abababababab')
  fill = 0xcd
  assert.equal(createRequestId(cryptoApi), 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd')
})
