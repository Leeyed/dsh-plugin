import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNavigation } from './navigation.mts'
import { createWorktreePrompt } from './worktree-prompt.mts'

test('worktree first prompt retries in place and opens the configured session', async () => {
  const navigation = createNavigation(() => {}, null)
  const target = navigation.getSnapshot()
  let trees = 0
  let attempts = 0
  const actions: unknown[][] = []
  const send = createWorktreePrompt('/repo', 'main', {
    async createWorktree() { trees++; return { path: '/tree' } },
    async createSession(engine, path, profileId, dshModel, configId) {
      assert.deepEqual([engine, path, profileId, dshModel, configId], ['codex', '/tree', 'account', undefined, 'default'])
      if (++attempts === 1) throw new Error('session unavailable')
      return { id: 'new', options: [] }
    },
    async configure(id, data) {
      assert.equal(id, 'new')
      actions.push(['configure', data])
      return { id, options: [{ id: 'model', currentValue: 'selected' }] }
    },
    async prompt(id, data) {
      assert.equal(id, 'new')
      actions.push(['prompt', data])
      if (actions.length === 2) throw new Error('prompt rejected')
      return { accepted: true }
    },
  })
  const input = { engine: 'codex', profileId: 'account', configId: 'default', options: [{ id: 'model', currentValue: 'selected' }],
    payload: { text: 'hello' }, navigation, target }
  await assert.rejects(send(input), /session unavailable/)
  await assert.rejects(send(input), /prompt rejected/)
  assert.equal(navigation.getSnapshot(), target)
  await send(input)
  assert.equal(navigation.getSnapshot().id, 'new')
  assert.equal(trees, 1)
  assert.equal(attempts, 2)
  assert.deepEqual(actions, [['configure', { id: 'model', value: 'selected' }], ['prompt', input.payload], ['prompt', input.payload]])
})

test('worktree prompt retries the selected DSH model and creates a new draft on model change', async () => {
  const navigation = createNavigation(() => {}, null)
  const target = navigation.getSnapshot()
  const creations: unknown[][] = []
  const actions: unknown[][] = []
  let trees = 0
  const send = createWorktreePrompt('/repo', 'main', {
    async createWorktree() { trees++; return { path: '/tree' } },
    async createSession(...args) {
      creations.push(args)
      assert.ok(args[3])
      return { id: args[3], options: [] }
    },
    async configure() { return assert.fail('DSH model already chosen at creation') },
    async prompt(id, data) {
      actions.push([id, 'prompt', data])
      if (actions.length < 3) throw new Error('prompt rejected')
      return { accepted: true }
    },
  })
  const input = { engine: 'claude', profileId: 'dsh:team', dshModel: 'fast', options: [{ id: 'model', currentValue: 'fast' }],
    payload: { text: 'hello' }, navigation, target }
  await assert.rejects(send(input), /prompt rejected/)
  await assert.rejects(send(input), /prompt rejected/)
  await send({ ...input, dshModel: 'large' })
  assert.equal(navigation.getSnapshot().id, 'large')
  assert.equal(trees, 1)
  assert.deepEqual(creations, [['claude', '/tree', 'dsh:team', 'fast', undefined], ['claude', '/tree', 'dsh:team', 'large', undefined]])
  assert.deepEqual(actions, [['fast', 'prompt', input.payload], ['fast', 'prompt', input.payload], ['large', 'prompt', input.payload]])
})

test('changing configuration replaces the retry session but keeps the worktree', async () => {
  const navigation = createNavigation(() => {}, null)
  const target = navigation.getSnapshot()
  const creations: unknown[][] = []
  const prompted: string[] = []
  let trees = 0
  const send = createWorktreePrompt('/repo', 'main', {
    async createWorktree() { trees++; return { path: '/tree' } },
    async createSession(...args) {
      creations.push(args)
      assert.ok(args[4])
      return { id: args[4], options: [] }
    },
    async configure() { return assert.fail('No options to reconfigure') },
    async prompt(id) {
      prompted.push(id)
      if (id === 'work') throw new Error('prompt rejected')
      return { accepted: true }
    },
  })
  const input = { engine: 'claude', profileId: 'api-key', configId: 'work', options: [], payload: { text: 'hello' }, navigation, target }
  await assert.rejects(send(input), /prompt rejected/)
  await assert.rejects(send(input), /prompt rejected/)
  await send({ ...input, configId: 'default' })
  assert.equal(trees, 1)
  assert.deepEqual(creations, [['claude', '/tree', 'api-key', undefined, 'work'], ['claude', '/tree', 'api-key', undefined, 'default']])
  assert.deepEqual(prompted, ['work', 'work', 'default'])
  assert.equal(navigation.getSnapshot().id, 'default')
})
