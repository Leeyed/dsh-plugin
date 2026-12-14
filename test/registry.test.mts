import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as packageRegistry from 'dsh-direct-chat/registry'
import * as relativeRegistry from '../registry.mjs'

const { createEngineRegistry } = packageRegistry

async function engineFixtures(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-registry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return async (name: string, source: string) => {
    const file = join(root, `${name}.mjs`)
    await writeFile(file, source)
    return file
  }
}

function definition(id: string) {
  return { id, label: id, start() { throw new Error('Fixture engine must not start') } }
}

test('package and relative registry entry points share the same module', () => {
  assert.equal(packageRegistry, relativeRegistry)
})

test('DSH grants require an explicit module, matching ID and declared protocol', async t => {
  const writeEngine = await engineFixtures(t)
  const file = await writeEngine('agent', `export default {id:'agent',label:'Agent',start(){},dshProtocol:'openai-responses'}`)
  const grant = {engineId:'agent',protocol:'openai-responses'} as const
  const inherited = Object.create({dsh:grant}) as {path:string;dsh:typeof grant}
  inherited.path = file
  for (const spec of [file, inherited, {path:file,dsh:{...grant,engineId:'other'}},
    {path:file,dsh:{...grant,protocol:'anthropic-messages' as const}}]) {
    const registry = relativeRegistry.createEngineRegistry({engines:[],engineModules:[spec]})
    await registry.ready
    assert.ok(registry.has('agent'))
    assert.equal(registry.dshClient('agent'), undefined)
  }
  const registry = relativeRegistry.createEngineRegistry({engines:['claude'],engineModules:[{path:pathToFileURL(file).href,dsh:grant}]})
  await registry.ready
  assert.deepEqual(registry.dshClient('agent'),{id:'agent',wire:'codex',external:true})
  assert.deepEqual(registry.dshClient('claude'),{id:'claude',wire:'claude',external:false})
  registry.register({...definition('codex'),dshProtocol:'openai-responses',dshClient:registry.dshClient('agent')})
  assert.equal(registry.dshClient('codex'),undefined)
})

for (const [key, value] of Object.entries({ fork: 'true', forkCapability: '"always"', localArchive: '"no"',
  resumeEmpty: '1', replayHistory: '"false"', history: '{ list() {}, messages() {}, metrics: true }' })) {
  test(`invalid optional ${key} is rejected before a dynamic engine can be used`, async t => {
    const writeEngine = await engineFixtures(t)
    const file = await writeEngine('broken', `export default { id: 'broken', label: 'Broken', start() {}, ${key}: ${value} }`)
    const registry = createEngineRegistry({ engines: [], engineModules: [file] })
    await assert.rejects(registry.ready, new RegExp(key === 'history' ? 'metrics' : key))
    assert.deepEqual(registry.list(), [])
  })
}

test('registration preserves prototype methods and their private receiver', async () => {
  class Example {
    id = 'example'
    label = 'Example'
    #enabled = true
    start(): never { throw Error('Fixture engine must not start') }
    supportsDelete() { return this.#enabled }
  }
  const registry = createEngineRegistry({ engines: [] })
  registry.register(new Example())
  const registered = registry.get('example')
  assert.equal(typeof registered?.start, 'function')
  assert.equal(await registered?.supportsDelete?.(), true)
})

test('a registered history-sharing declaration is validated and cannot be expanded after registration', async () => {
  const registry = createEngineRegistry({ engines: [] })
  await registry.ready
  const entry = definition('profiled')
  assert.throws(() => registry.register({ ...entry, sharedHistoryEnv: ['not a key'] }), /sharedHistoryEnv/)
  const allowed = ['ACCOUNT']
  registry.register({ ...entry, sharedHistoryEnv: allowed })
  allowed.push('OTHER')
  assert.deepEqual(registry.get(entry.id)?.sharedHistoryEnv, ['ACCOUNT'])
})

test('an async engine conflict leaves the existing registry untouched', async t => {
  const writeEngine = await engineFixtures(t)
  const first = await writeEngine('first', `export const engine = { id: 'first', label: 'First', start() {} }`)
  const conflict = await writeEngine('conflict', `export default { id: 'conflict', label: 'Conflict', start() {} }`)
  const registry = createEngineRegistry({ engines: ['codex'], engineModules: [first, pathToFileURL(conflict).href] })
  const builtIn = registry.get('codex')
  assert.ok(builtIn)
  registry.register(definition('conflict'))
  const existing = registry.get('conflict')
  assert.ok(existing)

  await assert.rejects(registry.ready, /already registered: conflict/)
  assert.deepEqual(registry.list().map(({ id }) => id), ['codex', 'conflict'])
  assert.equal(registry.get('codex'), builtIn)
  assert.equal(registry.get('conflict'), existing)
})

test('an invalid dynamic JavaScript export rejects the entire load batch', async t => {
  const writeEngine = await engineFixtures(t)
  const valid = await writeEngine('valid', `export default { id: 'valid', label: 'Valid', start() {} }`)
  const invalid = await writeEngine('invalid', `
    export const engine = { id: 'invalid', label: 'Invalid', start() {}, terminalResumeArgs: [] }
  `)
  const registry = createEngineRegistry({ engines: [], engineModules: [valid, invalid] })

  await assert.rejects(registry.ready, /terminalResumeArgs must be a function/)
  assert.deepEqual(registry.list(), [])
})

test('a stale unregister callback cannot remove a replacement registration', async () => {
  const registry = createEngineRegistry({ engines: [] })
  await registry.ready
  const entry = definition('replaceable')
  const unregister = registry.register(entry)
  const original = registry.get(entry.id)
  assert.ok(original)
  unregister()

  const unregisterReplacement = registry.register(entry)
  const replacement = registry.get(entry.id)
  assert.ok(replacement)
  assert.notEqual(replacement, original)
  unregister()
  assert.equal(registry.get(entry.id), replacement)

  unregisterReplacement()
  assert.equal(registry.has(entry.id), false)
})
