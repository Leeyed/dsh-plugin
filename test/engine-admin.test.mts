import assert from 'node:assert/strict'
import test from 'node:test'
import { createEngineAdmin } from '../server/engine-admin.mts'

type Dependencies = Parameters<typeof createEngineAdmin>[0]

function fixture(overrides: Partial<Dependencies> = {}) {
  const signal = new AbortController().signal
  const admin = createEngineAdmin({
    signal,
    engineProfiles: () => ({ defaultProfileId: 'default', list: [], overrides: {} }),
    nativeDefaultProfileId: (_, id) => id,
    resolveProfileEnv: () => undefined,
    profileAuthStatus: () => ({ authenticated: false }),
    profileLoginCommand: provider => provider.loginCommand ?? '',
    closeIdleAfterUpdate: () => 0,
    ...overrides,
  })
  return { ...admin, signal }
}

test('an older inspection cannot overwrite a completed update or pin its pending promise', async () => {
  const { engineAdmin, inspectEngineAdmin, updateEngineAdmin } = fixture()
  const check = Promise.withResolvers<{ version: string }>()
  const provider = { id: 'test', cliInfo: () => check.promise, updateCli: () => ({ version: '2.0.0' }) }
  const pending = inspectEngineAdmin(provider)
  const updated = await updateEngineAdmin(provider)
  assert.ok(!('pending' in updated))
  check.resolve({ version: '1.0.0' })
  assert.deepEqual(await pending, updated)
  assert.equal(engineAdmin.get(provider.id)?.version, '2.0.0')
  assert.equal(engineAdmin.get(provider.id)?.pending, undefined)
})

test('a rejected profile lookup releases the inspection slot and allows a retry', async () => {
  let attempts = 0
  const { engineAdmin, inspectEngineAdmin } = fixture({
    resolveProfileEnv() {
      if (++attempts === 1) throw new Error('fixture profile unavailable')
      return undefined
    },
  })
  const provider = { id: 'test', cliInfo: () => ({ version: '1.2.3' }) }
  await assert.rejects(inspectEngineAdmin(provider), /fixture profile unavailable/)
  assert.equal(engineAdmin.get(provider.id)?.pending, undefined)
  assert.equal((await inspectEngineAdmin(provider))?.version, '1.2.3')
  assert.equal(attempts, 2)
})

test('a provider with no asynchronous checks stores the completed status, not a settled promise', async () => {
  let calls = 0
  const { engineAdmin, inspectEngineAdmin } = fixture({ profileLoginCommand: () => `login-${++calls}` })
  const provider = { id: 'test', loginCommand: 'login' }
  const result = await inspectEngineAdmin(provider)
  assert.equal(engineAdmin.get(provider.id)?.checkedAt, result?.checkedAt)
  assert.equal(engineAdmin.get(provider.id)?.pending, undefined)
  assert.equal((await inspectEngineAdmin(provider))?.loginCommand, 'login-2')
})

test('inspection cannot drop an in-progress update lock or resurrect its pending check on failure', async () => {
  const { engineAdmin, inspectEngineAdmin, updateEngineAdmin } = fixture()
  const update = Promise.withResolvers<{ version: string }>()
  const check = Promise.withResolvers<{ version: string }>()
  const provider = { id: 'test', cliInfo: () => check.promise, updateCli: () => update.promise }
  const checking = inspectEngineAdmin(provider)
  const updating = updateEngineAdmin(provider)
  check.resolve({ version: '1.0.0' })
  await checking
  assert.equal(engineAdmin.get(provider.id)?.updating, true)
  await assert.rejects(updateEngineAdmin(provider), { status: 409, message: 'Engine update already in progress' })
  update.reject(new Error('fixture update failed'))
  await assert.rejects(updating, /fixture update failed/)
  const status = engineAdmin.get(provider.id)
  assert.equal(status?.updating, false)
  assert.equal(status?.pending, undefined)
  assert.equal(status?.error, 'fixture update failed')
})

test('a superseded failure cannot evict a replacement check; concurrent readers share the replacement', async () => {
  const { engineAdmin, inspectEngineAdmin, updateEngineAdmin } = fixture({
    profileLoginCommand() { throw new Error('old login failed') },
  })
  const first = Promise.withResolvers<{ version: string }>()
  const second = Promise.withResolvers<{ version: string }>()
  const id = 'test'
  const old = inspectEngineAdmin({ id, loginCommand: 'login', cliInfo: () => first.promise })
  await updateEngineAdmin({ id, updateCli: () => ({ version: '2.0.0' }) })
  let calls = 0
  const provider = { id, cliInfo() { calls++; return second.promise } }
  const checking = inspectEngineAdmin(provider)
  const pending = engineAdmin.get(id)?.pending
  assert.ok(pending)
  first.resolve({ version: '1.0.0' })
  await assert.rejects(old, /old login failed/)
  assert.equal(engineAdmin.get(id)?.pending, pending)
  const shared = inspectEngineAdmin(provider)
  second.resolve({ version: '2.1.0' })
  assert.equal((await checking)?.version, '2.1.0')
  assert.equal(await shared, await checking)
  assert.equal(calls, 1)
  assert.equal(engineAdmin.get(id)?.pending, undefined)
})

test('a check started during an update cannot release its lock, even on a synchronous provider', async () => {
  const { engineAdmin, inspectEngineAdmin, updateEngineAdmin } = fixture()
  const update = Promise.withResolvers<{ version: string }>()
  const provider = { id: 'test', updateCli: () => update.promise }
  const updating = updateEngineAdmin(provider)
  assert.equal((await inspectEngineAdmin(provider))?.updating, true)
  await assert.rejects(updateEngineAdmin(provider), { status: 409 })
  update.resolve({ version: '3.0.0' })
  await updating
  assert.equal(engineAdmin.get(provider.id)?.version, '3.0.0')
  assert.equal(engineAdmin.get(provider.id)?.updating, false)
})

test('a synchronous provider that starts an update during inspection cannot lose the update lock', async () => {
  const { engineAdmin, inspectEngineAdmin, updateEngineAdmin } = fixture()
  const update = Promise.withResolvers<{ version: string }>()
  let updating: ReturnType<typeof updateEngineAdmin> | undefined
  const id = 'test'
  await inspectEngineAdmin({ id, cliInfo() {
    updating = updateEngineAdmin({ id, updateCli: () => update.promise })
    return { version: '1.0.0' }
  } })
  assert.equal(engineAdmin.get(id)?.updating, true)
  update.resolve({ version: '2.0.0' })
  await updating
  assert.equal(engineAdmin.get(id)?.version, '2.0.0')
})

test('local and remote checks use the native profile and compare the numeric version triplet', async () => {
  const env = { FIXTURE_PROFILE: 'selected' }
  const calls: unknown[] = []
  const { inspectEngineAdmin, signal } = fixture({
    engineProfiles: () => ({ defaultProfileId: 'dsh:fixture', list: [], overrides: {} }),
    nativeDefaultProfileId: (engine, id) => { calls.push([engine, id]); return 'default' },
    resolveProfileEnv: (engine, id) => { calls.push([engine, id]); return env },
    profileAuthStatus: (provider, id, options) => {
      calls.push([provider.id, id, options])
      return { authenticated: true, account: 'fixture', label: 'label', identity: 'identity' }
    },
    profileLoginCommand: (provider, options) => `${provider.loginCommand} ${options?.FIXTURE_PROFILE}`,
  })
  const local = await inspectEngineAdmin({
    id: 'test', loginCommand: 'login', authStatus: () => ({}),
    cliInfo(options) { calls.push(options); return { version: 'cli v1.2.9+build', latestVersion: '1.2.10' } },
    checkUpdate() { assert.fail('unexpected remote check') },
  })
  assert.deepEqual(calls, [['test', 'dsh:fixture'], ['test', 'default'], { signal, env }, ['test', 'default', env]])
  assert.deepEqual(local, {
    version: 'cli v1.2.9+build', latestVersion: '1.2.10', updateAvailable: true, installed: true,
    authProfileId: 'default', authenticated: true, account: 'fixture', authLabel: 'label', authIdentity: 'identity',
    loginCommand: 'login selected', checkedAt: local?.checkedAt, updating: false, error: undefined,
  })
  let remoteOptions: unknown
  const remote = await inspectEngineAdmin({
    id: 'test', cliInfo() { assert.fail('unexpected local check') },
    checkUpdate(options) { remoteOptions = options; return { latestVersion: '1.2.9' } },
  }, { remote: true })
  assert.deepEqual(remoteOptions, { signal, env, remote: true })
  assert.equal(remote?.updateAvailable, false)
  assert.equal(remote?.version, local?.version)
  const missing = await inspectEngineAdmin({ id: 'test', cliInfo() { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) } })
  assert.equal(missing?.installed, false)
  for (const key of ['version', 'latestVersion', 'authenticated', 'account', 'authIdentity']) {
    assert.ok(missing && !(key in missing))
  }
})

test('unavailable AGY profiles bypass authentication and login; overrides and excluded quota suppress identity', async () => {
  let calls = 0
  const { inspectEngineAdmin } = fixture({
    engineProfiles: id => ({ defaultProfileId: 'custom', list: [], overrides: id === 'override' ? { custom: { env: { FIXTURE: '1' } } } : {} }),
    profileAuthStatus() { calls++; return { authenticated: true, identity: 'identity' } },
    profileLoginCommand() { calls++; return 'login' },
  })
  const authStatus = () => ({ authenticated: true })
  const agy = await inspectEngineAdmin({ id: 'agy', authStatus, loginCommand: 'login' })
  assert.equal(agy?.authenticated, false)
  assert.equal(agy?.loginCommand, undefined)
  assert.equal(calls, 0)
  const overridden = await inspectEngineAdmin({ id: 'override', authStatus })
  assert.equal(overridden?.authIdentity, undefined)
  const excluded = await inspectEngineAdmin({
    id: 'excluded', authStatus, defaultModelProvider: () => 'external',
    excludesSubscriptionQuota: ({ modelProvider }) => modelProvider === 'external',
  })
  assert.equal(excluded?.authIdentity, undefined)
  assert.equal(calls, 2)
})

test('a successful retry clears the previous update error in the response and cached status', async () => {
  const { engineAdmin, updateEngineAdmin } = fixture()
  const id = 'retry'
  await assert.rejects(updateEngineAdmin({ id, updateCli() { throw new Error('first failure') } }), /first failure/)
  assert.equal(engineAdmin.get(id)?.error, 'first failure')
  const result = await updateEngineAdmin({ id, updateCli: () => ({ version: '2.0.0' }) })
  assert.equal(result.version, '2.0.0')
  assert.equal(result.error, undefined)
  assert.equal(engineAdmin.get(id)?.error, undefined)
})

test('only successful updates close idle sessions and report restart requirements and output', async () => {
  const closed: string[] = []
  const { inspectEngineAdmin, updateEngineAdmin, signal } = fixture({
    closeIdleAfterUpdate(id) { closed.push(id); return id === 'busy' ? 2 : 0 },
  })
  assert.equal(await inspectEngineAdmin(undefined), undefined)
  await assert.rejects(updateEngineAdmin({ id: 'unsupported' }), { status: 400, message: 'This engine does not support CLI updates' })
  await assert.rejects(updateEngineAdmin({ id: 'failed', updateCli() { throw new Error('failure') } }), /failure/)
  assert.deepEqual(closed, [])
  const busy = await updateEngineAdmin({
    id: 'busy', updateCli(options) {
      assert.deepEqual(options, { signal })
      return { version: '1.2.3', output: 'updated' }
    },
  })
  assert.deepEqual(busy, {
    version: '1.2.3', latestVersion: '1.2.3', updating: false, updateAvailable: false, checkedAt: busy.checkedAt,
    restartRequired: true, busySessions: 2, lastOutput: 'updated',
  })
  const idle = await updateEngineAdmin({ id: 'idle', updateCli: () => ({ restartSuggested: true }) })
  assert.equal(idle.restartRequired, true)
  assert.equal(idle.busySessions, 0)
  assert.deepEqual(closed, ['busy', 'idle'])
})
