import assert from 'node:assert/strict'
import { test } from 'node:test'
import { configError, mcpBinding, mcpOwners, parseConfigSnapshot, requestConfigs } from './session-config-settings.mts'

const config = { id: 'a', name: 'A', readOnly: false, skills: [], mcpServers: ['shared'] }
const legacy = { skills: [], mcpServers: ['shared'], configs: [config] }

test('configuration errors distinguish MCP sources and saved settings without displaying raw errors', async t => {
  for (const code of ['config_claude_mcp_unavailable', 'config_agy_mcp_unavailable', 'config_saved_unavailable', 'unknown']) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ code, message: 'private' }, { status: 409 }))
    await assert.rejects(requestConfigs(), (error: unknown) => {
      assert.deepEqual(configError(error, 'fallback'), { key: code === 'unknown' ? 'fallback' : code, error: true, status: 409 })
      return true
    })
    fetch.mock.restore()
  }
})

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
