import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgyOptions, type RawAgyOption } from '../server/agy-acp-options.mjs'
import type { EngineOption } from '../engines/types.d.mts'

test('missing group IDs stay distinct without replacing native IDs or changing choice values', () => {
  const options = createAgyOptions(undefined, { requireOpen() {}, getTurn: () => undefined,
    setOption: async () => { throw new Error('unexpected ACP request') } })
  const choices = [{ value: 'native-model', name: 'Model' }]
  const model: RawAgyOption = { id: 'model', name: 'Model', type: 'select', currentValue: 'native-model', options: [
    { name: 'Models', options: choices }, { group: 'Models', name: 'Native', options: choices }, { name: 'Models', options: choices },
  ] }
  options.replace([model])
  const [visible]: EngineOption[] = options.visibleOptions()
  assert.deepEqual(visible.options, [
    { group: 'Models-2', name: 'Models', options: choices }, { group: 'Models', name: 'Native', options: choices },
    { group: 'Models-3', name: 'Models', options: choices },
  ])
  assert.equal('group' in model.options[0], false)
})

test('a native option without choices cannot break the catalog or enable Full Access', async () => {
  const options = createAgyOptions(undefined, { requireOpen() {}, getTurn: () => undefined,
    setOption: async () => { throw new Error('unexpected ACP request') } })
  options.replace(JSON.parse('[{"id":"mode","type":"select"},{"id":"model","name":"Model","type":"select","currentValue":"m","options":[{"value":"m","name":"M"}]}]'))
  assert.deepEqual(options.visibleOptions().map(option => option.id), ['model'])
  await assert.rejects(options.configure('mode', 'full-access'), /did not report a permission mode/)
  assert.equal(options.fullAccess, false)
})
