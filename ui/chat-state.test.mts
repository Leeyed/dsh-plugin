import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyEvent, applySessionConfigResponse, type Session } from './session-events.mts'
import { accountChoiceLabel, composerAccount, dshDraftSelection, createEngineCatalog, engineLabel, draftSessionConfig, draftSessionKey, liveSessionConfig } from './engine-catalog.mts'
import { configGroups, pendingSteerText, promptDelivery, stageCommand } from './composer-state.mts'
import { createSession, deleteSession, followSessionConfigMcp, listEngines, previewAttachment, previewFile, sessionAction } from './chat-api.mts'

function posted(init?: RequestInit) {
  assert.ok(typeof init?.body === 'string')
  return JSON.parse(init.body) as unknown
}

test('opening a composer prepares an ephemeral session in the picked directory', async ({ mock }) => {
  const request = mock.method(globalThis, 'fetch', async () => new Response('{"id":"draft"}', { status: 201 }))
  assert.deepEqual(await createSession('agy', '/tmp/example'), { id: 'draft' })
  const [url, init] = request.mock.calls[0].arguments
  assert.equal(url, '/api/direct-chat/sessions')
  assert.deepEqual(posted(init), { engine: 'agy', cwd: '/tmp/example', draft: true })
})

test('group draft creation adds only the explicit group to the normal engine selections', async ({ mock }) => {
  const request = mock.method(globalThis, 'fetch', async () => Response.json({ id: 'draft' }, { status: 201 }))
  await createSession('codex', '/project', 'dsh:team', 'team/fast', 'work', 'review')
  assert.deepEqual(posted(request.mock.calls[0].arguments[1]), {
    engine: 'codex', cwd: '/project', profileId: 'dsh:team', dshModel: 'team/fast', configId: 'work', draft: true, groupId: 'review',
  })
})

test('opening a Claude DSH composer passes the provider and model independently', async ({ mock }) => {
  const request = mock.method(globalThis, 'fetch', async () => Response.json({ id: 'draft' }, { status: 201 }))
  await createSession('claude', '/tmp/example', 'dsh:team', 'team/fast')
  const [url, init] = request.mock.calls[0].arguments
  assert.equal(url, '/api/direct-chat/sessions')
  assert.deepEqual(posted(init), {
    engine: 'claude', cwd: '/tmp/example', profileId: 'dsh:team', dshModel: 'team/fast', draft: true,
  })
})

test('draft creation sends the selected configuration without replacing it on rejection', async ({ mock }) => {
  const request = mock.method(globalThis, 'fetch', async () => Response.json({ code: 'session_config_unsupported' }, { status: 409 }))
  await assert.rejects(createSession('claude', '/repo', 'api-key', undefined, 'work'), { code: 'session_config_unsupported' })
  assert.equal(request.mock.calls.length, 1)
  assert.deepEqual(posted(request.mock.calls[0].arguments[1]), {
    engine: 'claude', cwd: '/repo', profileId: 'api-key', configId: 'work', draft: true,
  })
})

test('draft configurations follow the selected available profile and never fall back implicitly', async ({ mock }) => {
  const work = { id: 'work', name: 'Work' }
  const engines = [{ id: 'claude', defaultProfileId: 'api-key', profiles: [
    { id: 'default', kind: 'default' },
    { id: 'api-key', kind: 'env', sessionConfigs: [work] },
    { id: 'other-key', kind: 'env', sessionConfigs: [work] },
    { id: 'limited', kind: 'env', sessionConfigs: [{ id: 'review', name: 'Review' }] },
    { id: 'disabled', kind: 'env', disabled: true, sessionConfigs: [work] },
  ] }]
  mock.method(globalThis, 'fetch', async () => Response.json({ engines }))
  const [engine] = await listEngines()
  for (const profileId of [undefined, 'api-key', 'other-key']) {
    assert.deepEqual(draftSessionConfig(engine, profileId, 'work'), { choices: [work], blocked: false })
  }
  for (const profileId of ['default', 'disabled', 'removed', 'limited']) {
    assert.equal(draftSessionConfig(engine, profileId, 'work').blocked, true)
    assert.equal(draftSessionConfig(engine, profileId, 'default').blocked, false)
  }
  assert.deepEqual(draftSessionConfig(engine, 'default', 'work'), { choices: [], blocked: true })
  assert.equal(draftSessionConfig(undefined, undefined, 'work').blocked, true)
  assert.equal(draftSessionConfig({ ...engine, defaultProfileId: 'default' }, undefined, 'work').blocked, true)
})

test('draft preparation identity distinguishes config, source, model and directory', () => {
  const key = draftSessionKey('claude', '/repo', 'api-key', undefined, 'work')
  assert.equal(key, draftSessionKey('claude', '/repo', 'api-key', undefined, 'work'))
  assert.notEqual(key, draftSessionKey('claude', '/repo', 'api-key', undefined, 'default'))
  assert.notEqual(key, draftSessionKey('claude', '/repo', 'other-key', undefined, 'work'))
  assert.notEqual(key, draftSessionKey('claude', '/repo', 'api-key', 'other-model', 'work'))
  assert.notEqual(key, draftSessionKey('claude', '/tree', 'api-key', undefined, 'work'))
})

test('an unavailable named configuration stays selected and only known cross-engine conflicts allow repair', () => {
  const fixed = { id: 'fixed', name: 'Fixed tools', unavailable: true, mcpName: 'tool', origin: 'claude' }
  const unavailable = { id: 'missing', name: 'Missing inventory', unavailable: true }
  const incomplete = { id: 'incomplete', name: 'Incomplete conflict', unavailable: true, mcpName: 'tool' }
  const alternateFlag = { id: 'alternate', name: 'Alternate flag', available: false, mcpName: 'tool', origin: 'claude' }
  const native = { id: 'work', name: 'Work' }
  const choices = [fixed, unavailable, incomplete, alternateFlag, native]
  const engine = { id: 'agy', profiles: [{ id: 'default', sessionConfigs: choices }] }
  assert.deepEqual(draftSessionConfig(engine, undefined, fixed.id), {
    choices, blocked: true, unavailableChoice: fixed, conflict: { id: 'fixed', mcpName: 'tool', origin: 'claude' },
  })
  assert.deepEqual(draftSessionConfig(engine, undefined, alternateFlag.id), {
    choices, blocked: true, unavailableChoice: alternateFlag, conflict: { id: 'alternate', mcpName: 'tool', origin: 'claude' },
  })
  for (const choice of [unavailable, incomplete]) {
    assert.deepEqual(draftSessionConfig(engine, undefined, choice.id), { choices, blocked: true, unavailableChoice: choice })
  }
  for (const id of ['default', native.id]) assert.equal(draftSessionConfig(engine, undefined, id).blocked, false)
  assert.equal(draftSessionConfig({ ...engine, id: 'claude' }, undefined, fixed.id).conflict, undefined)
})

const existingSession: Session = {
  id: 'fixture/session', engine: 'agy', cwd: '/fixture', title: 'Fixture', configId: 'default',
  account: { id: 'bound' }, canSwitchConfig: true, options: [], messages: [], queue: [],
  nativeConflict: false, canFork: false, archived: false, composerReady: false,
}

test('existing configuration choices are scoped to the exact bound engine and account, without draft repair', () => {
  const engines = [{ id: 'claude', label: 'Claude', profiles: [{ id: 'bound', sessionConfigs: [{ id: 'other-engine', name: 'Other engine' }] }] },
    { id: 'agy', label: 'AGY', defaultProfileId: 'preferred', profiles: [
      { id: 'preferred', sessionConfigs: [{ id: 'preferred', name: 'Preferred' }] },
      { id: 'disabled', disabled: true, sessionConfigs: [{ id: 'disabled', name: 'Disabled' }] },
      { id: 'bound', sessionConfigs: [
        { id: 'work', name: 'Work' },
        { id: 'fixed', name: 'Fixed', unavailable: true, mcpName: 'fixture-tool', origin: 'claude' },
        { id: 'missing', name: 'Missing', available: false },
      ] },
    ] }]
  const state = liveSessionConfig(engines, existingSession)
  assert.equal(state.canSwitch, true)
  assert.deepEqual(state.choices.map(({ id, unavailable, selectable }) => [id, unavailable, selectable]), [
    ['work', false, true], ['fixed', true, false], ['missing', true, false],
  ])
  for (const account of [undefined, { id: 'removed' }, { id: 'disabled' }]) {
    assert.deepEqual(liveSessionConfig(engines, { ...existingSession, account }), { choices: [], canSwitch: false })
  }
  for (const overrides of [{ canSwitchConfig: undefined }, { canSwitchConfig: false }, { busy: true },
    { capabilities: { readOnly: true } }, { archived: true }]) {
    assert.deepEqual(liveSessionConfig(engines, { ...existingSession, ...overrides }), { choices: state.choices, canSwitch: false })
  }
  const noNamedChoices = [{ id: 'agy', label: 'AGY', profiles: [{ id: 'bound' }] }]
  assert.equal(liveSessionConfig(noNamedChoices, existingSession).canSwitch, false)
  assert.equal(liveSessionConfig(noNamedChoices, { ...existingSession, configId: 'removed' }).canSwitch, true)
})

test('switching an existing configuration posts only its ID and preserves server rejection details', async ({ mock }) => {
  const switched = { ...existingSession, configId: 'work' }
  const request = mock.method(globalThis, 'fetch', async () => Response.json(switched))
  request.mock.mockImplementationOnce(async () => Response.json({ code: 'config_resources_unavailable', message: 'Fixture rejection' }, { status: 409 }))
  await assert.rejects(sessionAction(existingSession.id, 'config', { configId: 'unavailable' }), {
    status: 409, code: 'config_resources_unavailable', message: 'Fixture rejection',
  })
  assert.deepEqual(await sessionAction(existingSession.id, 'config', { configId: 'work' }), switched)
  assert.equal(request.mock.calls.length, 2)
  for (const [index, configId] of ['unavailable', 'work'].entries()) {
    const [url, init] = request.mock.calls[index].arguments
    assert.equal(url, '/api/direct-chat/sessions/fixture%2Fsession/config')
    assert.equal(new Headers(init?.headers).get('x-direct-chat-activity'), 'deferred')
    assert.equal(init?.method, 'POST')
    assert.deepEqual(posted(init), { configId })
  }
})

test('config response updates before SSE but cannot replace streamed changes or another tab', () => {
  const switched = { ...existingSession, configId: 'work' }
  assert.equal(applySessionConfigResponse(existingSession, existingSession, switched)?.configId, 'work')
  const streamed = applyEvent(existingSession, { type: 'snapshot', data: { ...switched, busy: true } })
  const live = applyEvent(streamed, { type: 'message', data: { index: 0, message: { role: 'user', text: 'New turn' } } })
  assert.equal(applySessionConfigResponse(live, existingSession, switched), live)
  for (const current of [{ ...live, configId: existingSession.configId }, { ...live, configId: 'another' }, { ...existingSession, account: { id: 'another' } },
    { ...existingSession, id: 'different-session' }, null]) {
    assert.equal(applySessionConfigResponse(current, existingSession, switched), current)
  }
})

test('following an engine changes only the specified MCP binding and surfaces server rejection', async ({ mock }) => {
  const fetchRequest = mock.method(globalThis, 'fetch', async () => Response.json({ code: 'config_active' }, { status: 409 }))
  const input = { id: 'work', mcpName: 'tool', origin: 'claude', ignored: 'extra' }
  await assert.rejects(followSessionConfigMcp(input), {
    status: 409, code: 'config_active',
  })
  assert.equal(fetchRequest.mock.calls.length, 1)
  const [url, init] = fetchRequest.mock.calls[0].arguments
  assert.equal(url, '/api/direct-chat/session-configs')
  assert.equal(init?.method, 'POST')
  assert.deepEqual(posted(init), { action: 'follow-mcp', id: 'work', mcpName: 'tool', origin: 'claude' })
})

test('permanent deletion sends the exact session ID for confirmation and returns all removed IDs', async ({ mock }) => {
  const deletedIds = ['local-engine/parent', 'local-engine/child']
  const request = mock.method(globalThis, 'fetch', async () => Response.json({ deletedIds }))
  assert.deepEqual(await deleteSession(deletedIds[0]), { deletedIds })
  assert.deepEqual(request.mock.calls[0].arguments, ['/api/direct-chat/sessions/local-engine%2Fparent', {
    method: 'DELETE',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmId: deletedIds[0] }),
  }])
})


test('select choices retain provider groups and ungrouped options in their advertised order', () => {
  const choice = (value: string) => ({ value, name: value })
  const provider = Object.freeze([choice('a'), choice('b')])
  assert.deepEqual(configGroups({ options: [
    choice('first'),
    { name: 'Provider', options: provider },
    choice('last'),
    { name: 'Empty', options: [] },
  ] }), [
    { choices: [choice('first')] },
    { name: 'Provider', choices: provider },
    { choices: [choice('last')] },
  ])
  assert.deepEqual(configGroups(undefined), [])
})

test('ignores malformed model choices and incomplete config notifications', () => {
  assert.deepEqual(configGroups({ options: { value:'invalid' } }), [])
  assert.deepEqual(configGroups({ options: [null, { value: 1 }, { name: 'Models', options: [false,{ name:'Valid',value:'valid' }] }] }), [
    { name: 'Models', choices: [{ name:'Valid',value:'valid' }] },
  ])
  const state = { options: [{ id: 'model' }] }
  assert.equal(applyEvent(state,{type:'update',data:{update:{sessionUpdate:'config_option_update'}}}),state)
})

test('staging a slash command keeps task text and replaces an existing advertised command', () => {
  const commands = [{ name: 'teamwork' }, { name: 'swarm' }]
  assert.equal(stageCommand('/tmp/notes\nReview changes', 'teamwork', commands), '/teamwork /tmp/notes\nReview changes')
  assert.equal(stageCommand('/teamwork  Review changes', 'swarm', commands), '/swarm  Review changes')
  assert.equal(stageCommand('/swarm', 'teamwork', commands), '/teamwork ')
})

test('engine labels come from the host and older engine IDs stay readable', async ({ mock }) => {
  const catalog = [{ id: 'fixture-engine', label: 'Fixture engine' }]
  const request = mock.method(globalThis, 'fetch', async () => Response.json({ engines: catalog }))
  const engines = await listEngines()
  assert.deepEqual(engines, catalog)
  assert.equal(request.mock.calls[0].arguments[0], '/api/direct-chat/engines')
  assert.equal(engineLabel(engines, 'fixture-engine'), 'Fixture engine')
  assert.equal(engineLabel(engines, 'retired-engine'), 'retired-engine')
})

test('file previews use a session-scoped encoded path and preserve rejection status', async ({ mock }) => {
  const request = mock.method(globalThis, 'fetch', async () => Response.json({ error: 'Forbidden' }, { status: 403 }))
  await assert.rejects(previewFile('one/two', 'src/a & b#c.js'), { status: 403 })
  const [url, init] = request.mock.calls[0].arguments
  assert.ok(typeof url === 'string')
  const parsed = new URL(url, 'https://example.test')
  assert.equal(parsed.pathname, '/api/direct-chat/sessions/one%2Ftwo/file')
  assert.equal(parsed.searchParams.get('path'), 'src/a & b#c.js')
  assert.equal(init?.credentials, 'same-origin')
})

test('attachment previews use the historical attachment key within its conversation', async ({ mock }) => {
  const image = { path: 'example.png', mimeType: 'image/png', data: 'AA==', truncated: false }
  const request = mock.method(globalThis, 'fetch', async () => Response.json(image))
  assert.deepEqual(await previewAttachment('child', 'key + 1'), image)
  const [url] = request.mock.calls[0].arguments
  assert.ok(typeof url === 'string')
  const parsed = new URL(url, 'https://example.test')
  assert.equal(parsed.pathname, '/api/direct-chat/sessions/child/attachment')
  assert.equal(parsed.searchParams.get('key'), 'key + 1')
})


test('busy Enter follows the DSH delivery preference only when steering is available', () => {
  assert.equal(promptDelivery(false, true, 'steer'), undefined)
  assert.equal(promptDelivery(false, false, 'queue', true), undefined)
  assert.equal(promptDelivery(false, true, 'steer', true, true), 'queue')
  assert.equal(promptDelivery(true, false, 'steer', true), 'queue')
  assert.equal(promptDelivery(true, true, undefined), 'queue')
  assert.equal(promptDelivery(true, true, 'queue', true), 'steer')
  assert.equal(promptDelivery(true, true, 'steer'), 'steer')
  assert.equal(promptDelivery(true, true, 'steer', true), 'queue')
})

test('composer identity follows the selected profile while preparing a draft', () => {
  const catalog = { defaultProfileId: 'work', profiles: [
    { id: 'default', name: 'Default' }, { id: 'work', name: 'Work', account: 'Example User' },
  ] }
  const previous = { id: 'default', label: 'Personal', account: 'Personal User' }
  const selected = composerAccount(previous, catalog, true, 'work')
  assert.ok(selected)
  assert.equal(accountChoiceLabel(selected, 'Default account'), 'Work · Example User')
  assert.equal(composerAccount(undefined, catalog, true)?.id, 'work')
  const existing = composerAccount({id:'work', label:'Work', canSwitch:false, choices:[]}, catalog, false)
  assert.ok(existing)
  assert.equal(existing.account, 'Example User')
  assert.equal(existing.canSwitch, false)
  assert.deepEqual(existing.choices, [])
  assert.equal(accountChoiceLabel({ id: 'default', label: 'Default configuration', account: 'Example User' }, 'Default account'), 'Example User')
  assert.equal(accountChoiceLabel({ id: 'default', label: 'Default', account: 'Google OAuth' }, 'Default account'), 'Default account')
})

for (const engine of ['claude','codex','agy']) test(engine+' draft keeps CLI accounts and uses only the selected DSH provider models', () => {
  const catalog = { id: engine, defaultProfileId: 'default', profiles: [
    { id: 'default', name: 'Default', kind: 'default' },
    { id: 'cli', name: 'CLI Account', kind: 'isolated' },
    { id: 'dsh:team%3Awest', name: 'dsh · West', kind: 'dsh', models: [
      { id: 'fast', name: 'Fast', routeMode:'direct' }, { id: 'vendor/large:latest', name: 'Large', routeMode:'converted' },
    ] },
    { id: 'dsh:east', name: 'dsh · East', kind: 'dsh', models: [{ id: 'east', name: 'East' }] },
  ] }
  assert.deepEqual(dshDraftSelection(catalog), { profileId: undefined })
  assert.deepEqual(dshDraftSelection(catalog, 'cli'), { profileId: 'cli' })
  const west = dshDraftSelection(catalog, 'dsh:team%3Awest')
  assert.ok(west.model)
  assert.equal(west.legacyModelId, undefined)
  assert.equal(west.model.currentValue, 'fast')
  assert.deepEqual(west.model.options, [{ value: 'fast', name: 'Fast', routeMode:'direct' }, { value: 'vendor/large:latest', name: 'Large', routeMode:'converted' }])
  const account = composerAccount(undefined, catalog, true, west.profileId)
  assert.ok(account?.choices)
  assert.deepEqual(account.choices.map(choice => choice.label), ['Default', 'CLI Account', 'dsh · West', 'dsh · East'])
  assert.equal(account.routeMode,'mixed')
  const migrated = dshDraftSelection(catalog, 'dsh:team%3Awest:vendor%2Flarge%3Alatest')
  assert.equal(migrated.profileId, west.profileId)
  assert.equal(migrated.legacyModelId, 'vendor/large:latest')
  assert.equal(migrated.model.currentValue, 'vendor/large:latest')
  assert.equal(dshDraftSelection(catalog, 'dsh:east').model?.currentValue, 'east')
  assert.equal(dshDraftSelection(catalog, 'dsh:team%3Awest:removed').model?.currentValue, 'fast')
  assert.deepEqual(dshDraftSelection(catalog, 'dsh:removed:fast'), { profileId: undefined })
})

test('a draft with no enabled source has no account to display', () => {
  const catalog = { profiles: [{ id: 'default', disabled: true }] }
  assert.equal(composerAccount({ id: 'default' }, catalog, true), undefined)
  assert.equal(composerAccount({ id: 'default' }, catalog, false)?.id, 'default')
})

test('drafts use the remembered model and skip disabled profiles', () => {
  const catalog = { id: 'agy', defaultProfileId: 'dsh:enabled', profiles: [
    { id: 'default', name: 'Default', kind: 'default' },
    { id: 'dsh:disabled', name: 'Disabled', kind: 'dsh', disabled: true, models: [{ id: 'hidden', name: 'Hidden' }] },
    { id: 'dsh:enabled', name: 'Enabled', kind: 'dsh', defaultModelId: 'large', models: [
      { id: 'fast', name: 'Fast' }, { id: 'large', name: 'Large' },
    ] },
  ] }
  assert.equal(dshDraftSelection(catalog).model?.currentValue, 'large')
  const selection = dshDraftSelection(catalog, 'dsh:disabled:hidden')
  assert.equal(selection.profileId, undefined)
  assert.equal(selection.model?.currentValue, 'large')
  const account = composerAccount(undefined, catalog, true, 'dsh:disabled')
  assert.ok(account?.choices)
  assert.equal(account.id, 'dsh:enabled')
  assert.deepEqual(account.choices.map(({ id, kind, isDefault }) => ({ id, kind, isDefault })), [
    { id: 'default', kind: 'default', isDefault: false }, { id: 'dsh:enabled', kind: 'dsh', isDefault: true },
  ])
  catalog.profiles[2].defaultModelId = 'removed'
  assert.equal(dshDraftSelection(catalog).model?.currentValue, 'fast')
})

test('configuring an existing draft keeps its account and updates the model and effort together', async ({ mock }) => {
  const catalog = { id: 'claude', profiles: [{ id: 'dsh:team', name: 'Catalog label', kind: 'dsh' }] }
  const account = { id: 'dsh:team', label: 'Bound team' }
  const initial = {
    id: 'draft', account, messages: [], options: [
      { id: 'model', category: 'model', currentValue: 'fast' },
      { id: 'reasoning_effort', category: 'thought_level', currentValue: 'low' },
      { id: 'mode', category: 'mode', currentValue: 'plan' },
    ],
  }
  const options = initial.options.map(option => ({
    ...option, currentValue: { model: 'large', thought_level: 'high' }[option.category] ?? option.currentValue,
  }))
  const request = mock.method(globalThis, 'fetch', async () => Response.json({ ...initial, options }))
  const result = await sessionAction(initial.id, 'configure', { id: 'model', value: 'large' })
  const updated = applyEvent(initial, { type: 'snapshot', data: result })
  const [url, init] = request.mock.calls[0].arguments
  assert.equal(url, '/api/direct-chat/sessions/draft/configure')
  assert.deepEqual(posted(init), { id: 'model', value: 'large' })
  assert.equal(updated.id, initial.id)
  assert.equal(composerAccount(updated.account, catalog, true, account.id)?.label, account.label)
  assert.deepEqual(updated.options.map(option => option.currentValue), ['large', 'high', 'plan'])
})

test('AGY composer uses the updated session identity when the engine catalog has an older login', () => {
  const profile = { id: 'work', name: 'Work', account: 'old@example.test' }
  const catalog = { id: 'agy', defaultProfileId: 'work', profiles: [profile] }
  const signedOut = { id: 'work', label: 'Work', canSwitch: true, choices: [{ id: 'work', label: 'Work' }] }
  const existing = composerAccount(signedOut, catalog, false)
  assert.ok(existing?.choices)
  assert.equal(existing.label, signedOut.label)
  assert.equal(existing.account, undefined)
  assert.equal(existing.choices[0].account, undefined)
  const draft = composerAccount(signedOut, catalog, true)
  assert.ok(draft)
  assert.equal(draft.account, undefined)
  assert.equal(composerAccount(undefined, catalog, true)?.account, 'old@example.test')
})

test('independent CLI updates overlap while duplicate and all-engine operations wait for idle', async () => {
  const catalog = createEngineCatalog(async () => [])
  const gate = Promise.withResolvers<void>()
  const first = catalog.runOperation('claude', 'update', () => gate.promise)
  const unexpected = () => assert.fail('conflicting action started')
  await catalog.runOperation('claude', 'check', unexpected)
  await catalog.runOperation('all', 'check', unexpected)
  assert.equal(await catalog.runOperation('codex', 'update', async () => 'updated'), 'updated')
  assert.deepEqual([...(catalog.getSnapshot().operations ?? [])], [['claude', 'update']])
  gate.resolve()
  await first
  const all = Promise.withResolvers()
  const check = catalog.runOperation('all', 'check', () => all.promise)
  await catalog.runOperation('agy', 'update', unexpected)
  all.reject(new Error('offline'))
  await assert.rejects(check, /offline/)
  assert.equal(catalog.getSnapshot().operations?.size, 0)
})


test('pending AGY follow-up survives assistant output until a new matching user message arrives', () => {
  const user = { role: 'user', text: 'again' }
  const session = { id: 'a', messages: [user, { role: 'assistant', text: 'reply' }] }
  const echo = { id: 'a', start: 1, text: 'again' }
  assert.equal(pendingSteerText(echo, session), 'again')
  assert.equal(pendingSteerText(echo, { ...session, id: 'b' }), '')
  session.messages.push(user)
  assert.equal(pendingSteerText(echo, session), '')
})

test('pending queued follow-up advances as queue items are acknowledged', () => {
  const session = { id: 'a', queue: [{ id: '1', text: 'one' }, { id: '2', text: 'two' }] }
  const echo = { id: 'a', ids: ['1', '2'] }
  assert.equal(pendingSteerText(echo, session), 'one')
  session.queue.shift()
  assert.equal(pendingSteerText(echo, session), 'two')
  session.queue.shift()
  assert.equal(pendingSteerText(echo, session), '')
})

test('provider changes refresh a loaded engine catalog even during its initial request', async () => {
  const first = Promise.withResolvers<Awaited<ReturnType<typeof listEngines>>>()
  const updated = [{ id: 'fixture', label: 'updated provider' }]
  let loads = 0
  const catalog = createEngineCatalog(() => ++loads === 1 ? first.promise : updated)
  await catalog.invalidate()
  assert.equal(loads,0)
  const unsubscribe = catalog.subscribe(()=>{})
  const changed = catalog.invalidate()
  const duplicate = catalog.invalidate()
  first.resolve([{ id: 'fixture', label: 'old provider' }])
  await Promise.all([changed, duplicate])
  assert.equal(loads,2)
  assert.deepEqual(catalog.getSnapshot().engines,updated)
  unsubscribe()
})
