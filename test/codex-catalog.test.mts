import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import type { EngineOption } from '../engines/types.d.mts'
import {
  codexCapabilities, codexCommandList, codexImageTypes, codexModes, codexOptions, codexPermissionMode,
  defaultCodexModel, inspectCodexModels, inspectCodexThread, readCodexAccountUsage, readCodexGoals, readCodexModels, readCodexSkills,
  renameCodexThread, setCodexArchived,
} from '../server/codex-catalog.mts'

test('paginates models and publishes native or DSH options with a selected effort', async () => {
  const calls: unknown[] = []
  const catalog = await readCodexModels({ async request(method, params, timeout) {
    calls.push({ method, params, timeout })
    return params?.cursor ? { data: [{ model: 'vision', isDefault: true, inputModalities: ['image'],
      defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }], nextCursor: 'next' }
      : { data: [{ model: 'base' }, { model: 'hidden', hidden: true }], nextCursor: 'next' }
  } }, 'openai', {timeout:2500})
  assert.deepEqual(calls, [undefined, 'next'].map(cursor => ({ method: 'model/list', params: { modelProvider: 'openai', cursor }, timeout: 2500 })))
  assert.deepEqual([...catalog.keys()], ['base', 'vision'])
  assert.equal(defaultCodexModel(catalog), 'vision')
  assert.deepEqual(codexCapabilities(catalog, 'vision', true), { steer: true, image: true, imageMimeTypes: codexImageTypes, goal: true })
  assert.equal(codexImageTypes.includes(String('image/webp')), true)

  const mode = codexPermissionMode({ collaborationMode: { mode: 'plan' } })
  assert.equal(mode, codexModes[1])
  assert.equal(codexPermissionMode({ sandbox: { type: 'readOnly' }, approvalPolicy: 'never' }).name, 'Read Only \u00b7 No approvals')
  assert.equal(codexPermissionMode({ sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'never', activePermissionProfile: { id: 'local' } }).value, 'custom')
  const native: EngineOption[] = codexOptions(catalog, 'vision', 'high', mode)
  assert.deepEqual(native.map(({ id, currentValue }) => [id, currentValue]), [['model', 'vision'], ['reasoning_effort', 'high'], ['mode', 'plan']])
  assert.deepEqual(native[1].options.map(option => 'value' in option && option.value), ['low', 'high'])
  const dsh = codexOptions(catalog, 'route', 'high', mode, { models: [{ id: 'route', name: 'Route', routeMode: 'converted' }],
    effort: { currentValue: 'low', options: [{ value: 'low', name: 'Low' }] } })
  assert.deepEqual(dsh[0].options, [{ value: 'route', name: 'Route', routeMode: 'converted' }])
  assert.equal(dsh[1].currentValue, 'low')
})

test('skill discovery drops collisions; command discovery gates goals and compact', async () => {
  const cwd = resolve('catalog-fixture')
  const requests: (string | undefined)[] = []
  const goals = await readCodexGoals({ async request(method, params, timeout) {
    assert.equal(method, 'experimentalFeature/list')
    assert.equal(timeout, 1000)
    assert.equal(params?.threadId, 'fixture-thread')
    const cursor = typeof params?.cursor === 'string' ? params.cursor : undefined
    requests.push(cursor)
    return cursor ? { data: [{ name: 'goals', enabled: true }] } : { nextCursor: 'next' }
  } }, 'fixture-thread')
  assert.deepEqual(requests, [undefined, 'next'])
  assert.equal(goals, true)
  const skills = await readCodexSkills({ async request(method, params, timeout) {
    assert.equal(method, 'skills/list')
    assert.deepEqual(params, { cwds: [cwd] })
    assert.equal(timeout, 1500)
    return { data: [null, { cwd, skills: [
      { name: 'verify', path: join(cwd, 'verify'), enabled: true, interface: { shortDescription: 'Verify fixtures' } },
      { name: 'goal', path: join(cwd, 'goal'), enabled: true },
      { name: 'duplicate', path: join(cwd, 'one'), enabled: true },
      { name: 'duplicate', path: join(cwd, 'two'), enabled: true },
      { name: 'duplicate', path: join(cwd, 'two'), enabled: true },
      { name: 'relative', path: 'relative', enabled: true },
    ] }] }
  } }, cwd)
  assert.deepEqual(codexCommandList(skills, goals, false).map(({ name }) => name), ['mcp', 'goal', 'review', 'verify'])
  assert.deepEqual(codexCommandList(skills, false).map(({ name }) => name), ['compact', 'mcp', 'review', 'verify'])
  assert.deepEqual(codexCommandList(skills, false).at(-1), { name: 'verify', description: 'Verify fixtures' })
})

test('standalone Codex probes use only the fixture server and preserve saved and fallback options', { skip: process.platform === 'win32' }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'dc-codex-catalog-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await symlink(process.execPath, join(cwd, 'node'))
  await writeFile(join(cwd, 'codex'), `#!/usr/bin/env node
const assert = require('node:assert/strict')
const lines = require('node:readline').createInterface({ input: process.stdin })
const variant = process.argv.slice(2, -2)[0]
assert.deepEqual(process.argv.slice(-2), ['app-server', '--stdio'])
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line)
  const send = result => console.log(JSON.stringify({ id, result }))
  const fail = () => console.log(JSON.stringify({ id, error: { code: -32600, message: 'fixture failure' } }))
  if (method === 'initialize') return send({})
  if (method === 'initialized') return
  if (method === 'thread/read') {
    assert.notEqual(variant, 'bound')
    assert.deepEqual(params, { threadId: 'fixture-thread', includeTurns: false })
    return send({ thread: { id: params.threadId, modelProvider: variant === 'custom' ? 'custom' : 'openai', cwd: process.cwd() } })
  }
  if (method === 'model/list') {
    if (variant === 'custom') return fail()
    assert.equal(params.modelProvider,variant === 'bound' ? 'fixture' : 'openai')
    return send({ data: [{ model: 'base', isDefault: true }, { model: 'chosen', defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] }] })
  }
  if (method === 'experimentalFeature/list') { assert.equal(params.threadId, undefined); return fail() }
  if (method === 'skills/list') return fail()
  if (method === 'account/rateLimits/read') {
    if (variant === 'unavailable') return fail()
    return send({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } })
  }
  if (method === 'thread/name/set') { assert.deepEqual(params, { threadId: 'fixture-thread', name: 'Fixture title' }); return send({}) }
  if (method === 'thread/archive' || method === 'thread/unarchive') {
    assert.deepEqual(params, { threadId: 'fixture-thread' }); return send({ method })
  }
  assert.fail(method)
})`, { mode: 0o700 })
  const launch = { cwd, env: { PATH: cwd, HOME: cwd, CODEX_HOME: cwd }, remoteId: 'fixture-thread' }
  const choices = await inspectCodexModels({...launch,extraArgs:['bound'],modelProvider:'fixture'})
  assert.deepEqual(choices.map(choice=>choice.value),['base','chosen'])
  assert.deepEqual(await inspectCodexModels(launch),choices)
  await assert.rejects(inspectCodexModels({...launch,extraArgs:['custom']}))
  const saved = await inspectCodexThread({ ...launch, model: 'base', effort: 'low', savedOptions: [
    { id: 'model', currentValue: 'chosen' }, { id: 'reasoning_effort', currentValue: 'high' },
    { id: 'mode', currentValue: 'custom', options: [{ value: 'custom', name: 'Fixture settings' }] },
  ] })
  assert.deepEqual(saved.options.map(({ id, currentValue }) => [id, currentValue]), [['model', 'chosen'], ['reasoning_effort', 'high'], ['mode', 'custom']])
  assert.equal(saved.options[2].options[0].name, 'Fixture settings')
  assert.deepEqual(saved.capabilities, { steer: true })
  const openai = await inspectCodexThread({ ...launch, model: 'unlisted' })
  assert.equal(openai.options[0].currentValue, 'base')
  const custom = await inspectCodexThread({ ...launch, model: 'unlisted', extraArgs: ['custom'] })
  assert.deepEqual(custom.options[0].options, [{ value: 'unlisted', name: 'unlisted' }])
  assert.equal(custom.options[1].currentValue, 'cli-default')
  await renameCodexThread({ ...launch, title: 'Fixture title' })
  assert.deepEqual(await setCodexArchived({ ...launch, archived: true }), { method: 'thread/archive' })
  assert.deepEqual(await setCodexArchived({ ...launch, archived: false }), { method: 'thread/unarchive' })
  assert.equal((await readCodexAccountUsage(launch)).limits[0].usedPercent, 12)
  assert.deepEqual(await readCodexAccountUsage({ ...launch, extraArgs: ['unavailable'] }), { status: 'unavailable', limits: [] })
  const reason = new Error('fixture abort')
  await assert.rejects(readCodexAccountUsage({ ...launch, signal: AbortSignal.abort(reason) }), reason)
})
