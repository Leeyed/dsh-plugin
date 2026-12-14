import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mcpBinding, mcpOwners, parseConfigSnapshot } from './session-config-settings.mts'

const config = { id: 'a', name: 'A', readOnly: false, skills: [], mcpServers: ['shared'] }
const legacy = { skills: [], mcpServers: ['shared'], configs: [config] }

test('config inventory keeps legacy sources and resolves names as own keys only', () => {
  assert.deepEqual(mcpOwners(parseConfigSnapshot(legacy), 'shared'), ['claude'])
  const bindings = { ['__proto__']: 'engine', shared: 'agy' }
  const snapshot = parseConfigSnapshot({ ...legacy, configs: [{ ...config, mcpBindings: bindings }],
    mcpOrigins: { shared: ['agy', 'claude'], ['__proto__']: ['agy'] } })
  assert.deepEqual(snapshot.mcpServers, ['shared', '__proto__'])
  assert.deepEqual(mcpOwners(snapshot, 'constructor'), [])
  assert.equal(mcpBinding(snapshot.configs[0], '__proto__'), 'engine')
  assert.equal(mcpBinding(snapshot.configs[0], 'shared'), 'agy')
  assert.equal(mcpBinding(config, 'shared'), 'claude')
})

test('config inventory rejects unknown owners and malformed saved bindings', () => {
  for (const fields of [{ mcpOrigins: { shared: ['engine'] } }, { mcpServers: false },
    { configs: [{ ...config, mcpBindings: { shared: 'unknown' } }] }]) {
    assert.throws(() => parseConfigSnapshot({ ...legacy, ...fields }), /Invalid session configuration snapshot/)
  }
})
