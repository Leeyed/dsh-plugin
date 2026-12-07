import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  accountChoiceLabel, composerAccount, applyEvent, attachmentIssue, attachmentKind, buildElicitationContent, canUseNativeQuestionComposer, dshDraftSelection, hasDraggedFiles, configGroups, createEngineCatalog, createSession, deleteSession, elicitationQuestions, engineLabel, fileUriReference, fromNativeQuestionAnswer, inlineFileReference,
  listEngines, markdownFileReference, nativeApprovalDetail, nativeQuestionsToSchema, normalizeMarkdownFileUrls, previewAttachment, previewFile, projectActivity, pendingSteerText, promptDelivery, resolvePreviewChoice, schemaContentToNativeQuestionAnswer, sessionAction, stageCommand, toNativeQuestionItems,
} from './chat-state.mjs'

const update = (sessionUpdate, fields) => ({ update: { sessionUpdate, ...fields } })
const chunk = text => ({ type: 'update', data: update('agent_message_chunk', { content: { type: 'text', text } }) })
const snapshot = data => ({ type: 'snapshot', data })

test('opening a composer prepares an ephemeral session in the picked directory', async ({ mock }) => {
  const request = mock.method(globalThis, 'fetch', async () => new Response('{"id":"draft"}', { status: 201 }))
  assert.deepEqual(await createSession('agy', '/tmp/example'), { id: 'draft' })
  const [url, init] = request.mock.calls[0].arguments
  assert.equal(url, '/api/direct-chat/sessions')
  assert.deepEqual(JSON.parse(init.body), { engine: 'agy', cwd: '/tmp/example', draft: true })
})

test('opening a Claude DSH composer passes the provider and model independently', async ({ mock }) => {
  const request = mock.method(globalThis, 'fetch', async () => Response.json({ id: 'draft' }, { status: 201 }))
  await createSession('claude', '/tmp/example', 'dsh:team', 'team/fast')
  const [url, init] = request.mock.calls[0].arguments
  assert.equal(url, '/api/direct-chat/sessions')
  assert.deepEqual(JSON.parse(init.body), {
    engine: 'claude', cwd: '/tmp/example', profileId: 'dsh:team', dshModel: 'team/fast', draft: true,
  })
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

test('a reconnect replaces partial output before appending later chunks', () => {
  const initial = { messages: [{ role: 'user', text: 'Question' }], busy: true, permissions: [], updates: [] }
  const first = applyEvent(applyEvent(null, snapshot(initial)), chunk('Partial'))
  const missed = { ...initial, messages: [...first.messages.slice(0, 1), { role: 'assistant', text: 'Partial update' }] }
  const restored = applyEvent(first, snapshot(missed))
  const finished = applyEvent(applyEvent(restored, chunk('.')), { type: 'done', data: { stopReason: 'end_turn' } })
  assert.equal(finished.messages[1].text, 'Partial update.')
  assert.equal(first.messages[1].text, 'Partial')
  assert.equal(finished.busy, false)
})

test('connection failures keep their localizable code until a snapshot clears it', () => {
  const base = applyEvent(null, snapshot({ messages: [] }))
  const failed = applyEvent(base, { type: 'error', data: { message: 'Cannot reach Antigravity.', code: 'agy_unreachable' } })
  assert.equal(failed.errorCode, 'agy_unreachable')
  const restored = applyEvent(failed, snapshot({ messages: [], error: 'Cannot reach Antigravity.', errorCode: 'agy_unreachable' }))
  assert.equal(restored.errorCode, 'agy_unreachable')
  const recovered = applyEvent(restored, snapshot({ messages: [] }))
  assert.equal(recovered.errorCode, undefined)
  assert.equal(applyEvent(restored, { type: 'error', data: { message: 'Other failure' } }).errorCode, undefined)
})

test('permissions from a snapshot and live events resolve by tool call ID', () => {
  const first = { toolCall: { toolCallId: 'a' } }
  const second = { toolCall: { toolCallId: 'b' }, options: [{ optionId: 'allow' }] }
  const session = applyEvent(null, snapshot({ permissions: [first], busy: true }))
  const pending = applyEvent(session, { type: 'permission', data: second })
  const resolved = applyEvent(pending, { type: 'permission_resolved', data: { id: 'a' } })
  assert.deepEqual(resolved.permissions, [second])
  assert.deepEqual(applyEvent(resolved, { type: 'error', data: { message: 'Fixture failure' } }).permissions, [])
})

test('live metrics and agent lists replace the previous server values', () => {
  const agent = { id: 'one', name: 'Explore', status: 'running' }
  const child = { id: 'two', sessionId: 'child', name: 'Review', status: 'completed' }
  const start = applyEvent(null, snapshot({ metrics: { cacheWriteTokens: 20 }, agents: [agent] }))
  const withMetrics = applyEvent(start, { type: 'metrics', data: { outputTokens: 30, tps: 12.5, cacheReadTokens: 0 } })
  const withAgents = applyEvent(withMetrics, { type: 'agents', data: [child] })
  assert.deepEqual(withAgents.metrics, { outputTokens: 30, tps: 12.5, cacheReadTokens: 0 })
  assert.deepEqual(withAgents.agents, [child])
  assert.deepEqual(start.agents, [agent])
  assert.deepEqual(applyEvent(withAgents, snapshot({ parentId: 'parent', agents: [] })), {
    parentId: 'parent', agents: [], error: '',
  })
})

test('live image capabilities update the attachment kind while preserving the transcript', () => {
  const messages = [{ role:'user',text:'Keep this message' }]
  const image = { size:10,type:'image/png' }
  const start = applyEvent(null,snapshot({messages,capabilities:{image:false}}))
  const capable = applyEvent(start,{type:'capabilities',data:{image:true,imageMimeTypes:['image/png']}})
  assert.equal(capable.messages,messages)
  assert.equal(attachmentKind(image,capable.capabilities),'image')
  const textOnly = applyEvent(capable,{type:'capabilities',data:{image:false}})
  assert.equal(textOnly.messages,messages)
  assert.equal(attachmentKind(image,textOnly.capabilities),'file')
  assert.equal(textOnly.capabilities.imageMimeTypes,undefined)
})

test('select choices retain provider groups and ungrouped options in their advertised order', () => {
  const choice = value => ({ value, name: value })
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
  const parsed = new URL(url, 'https://example.test')
  assert.equal(parsed.pathname, '/api/direct-chat/sessions/one%2Ftwo/file')
  assert.equal(parsed.searchParams.get('path'), 'src/a & b#c.js')
  assert.equal(init.credentials, 'same-origin')
})

test('attachment previews use the historical attachment key within its conversation', async ({ mock }) => {
  const image = { path: 'example.png', mimeType: 'image/png', data: 'AA==', truncated: false }
  const request = mock.method(globalThis, 'fetch', async () => Response.json(image))
  assert.deepEqual(await previewAttachment('child', 'key + 1'), image)
  const [url] = request.mock.calls[0].arguments
  const parsed = new URL(url, 'https://example.test')
  assert.equal(parsed.pathname, '/api/direct-chat/sessions/child/attachment')
  assert.equal(parsed.searchParams.get('key'), 'key + 1')
})

test('inline code recognizes file paths and source lines without treating commands as files', () => {
  assert.deepEqual(inlineFileReference('src/example.ts:12:4'), { path: 'src/example.ts', line: 12 })
  assert.deepEqual(inlineFileReference('/workspace/name with spaces.md#L8-L10'), { path: '/workspace/name with spaces.md', line: 8 })
  assert.deepEqual(inlineFileReference('README.md'), { path: 'README.md', line: undefined })
  assert.equal(inlineFileReference('cat src/example.ts'), undefined)
  assert.equal(inlineFileReference('https://example.test/src/example.ts'), undefined)
  assert.equal(inlineFileReference('package.json#L9-L2'), undefined)
})

test('Markdown file destinations accept colon positions and prefer an explicit line fragment', () => {
  assert.deepEqual(markdownFileReference('/workspace/src/file.js:15:4'), { path: '/workspace/src/file.js', line: 15 })
  assert.deepEqual(markdownFileReference('src/file:15', 3), { path: 'src/file:15', line: 3 })
  assert.deepEqual(markdownFileReference('src/file#L15'), { path: 'src/file#L15', line: undefined })
  assert.deepEqual(markdownFileReference('file:///home/user/notes.md#L10-L20'), { path: '/home/user/notes.md', line: 10 })
  assert.deepEqual(fileUriReference('file:///home/user/my%20file.ts:42'), { path: '/home/user/my file.ts', line: 42 })
  assert.deepEqual(inlineFileReference('file:///home/user/notes.md#L8'), { path: '/home/user/notes.md', line: 8 })
  assert.equal(normalizeMarkdownFileUrls('See [notes.md](file:///home/user/notes.md#L10-L20)'), 'See [notes.md](/home/user/notes.md#L10-L20)')
  assert.equal(fileUriReference('https://example.com/a.md'), undefined)
})

test('activity projects latest command catalog and usage, and folds tool updates', () => {
  const latestCommands = [{ name: 'help', description: 'Help' }]
  const activity = projectActivity([
    update('available_commands_update', { availableCommands: [] }),
    update('available_commands_update', { availableCommands: latestCommands }),
    update('usage_update', { used: 28, size: 100 }),
    update('tool_call', { title: 'Read file', toolCallId: 'a', status: 'pending' }),
    update('tool_call_update', { toolCallId: 'a', status: 'completed' }),
  ])
  assert.equal(activity.commands, latestCommands)
  assert.equal(activity.usage.used, 28)
  assert.deepEqual(activity.tools.map(tool => [tool.title, tool.status]), [['Read file', 'completed']])
})

test('live command snapshots replace output in first-seen order and keep the final result', () => {
  const start = { toolCallId: 'one', kind: 'execute', status: 'in_progress', execution: { command: 'printf first' } }
  const second = { toolCallId: 'two', kind: 'execute', status: 'pending', execution: { command: 'printf second' } }
  const thought = update('agent_thought_chunk', { content: { type: 'text', text: 'Checking output.' } })
  const revision = { ...start.execution, stdout: 'first\n' }
  const initialUpdates = [update('tool_call', start), thought, update('tool_call', second),
    update('tool_call_update', { toolCallId: 'one', execution: revision })]
  const initial = applyEvent(null, snapshot({ messages: [], updates: initialUpdates }))
  assert.equal(initial.updates.length, 3)
  assert.deepEqual(projectActivity(initial.updates).tools[0].execution, revision)

  const send = (session, fields) => applyEvent(session, { type: 'update', data: update('tool_call_update', fields) })
  const settled = { ...revision, stdout: 'first\nlast\n', exitCode: 0 }
  const afterOutput = send(initial, { toolCallId: 'one', execution: settled })
  const finished = send(afterOutput, { toolCallId: 'one', status: 'completed' })
  assert.equal(finished.updates.length, 3)
  const { tools, steps } = projectActivity(finished.updates)
  assert.deepEqual(steps.map(step => step.tool?.toolCallId ?? step.kind), ['one', 'thought', 'two'])
  assert.equal(tools[0].status, 'completed')
  assert.equal(tools[0].execution, settled)
  assert.equal(steps[0].tool, tools[0])
  assert.equal(initial.updates.length, 3)
  assert.equal(initialUpdates.length, 4)
})

test('generic attachments and native media share the size and count checks', () => {
  const png = { type: 'image/png', size: 1024 }
  const wav = { type: 'audio/wav', size: 8 * 1024 * 1024 }
  const markdown = { type: 'text/markdown', size: 0 }
  assert.equal(attachmentKind(png, { image: true }), 'image')
  assert.equal(attachmentKind(png, { image: true, imageMimeTypes: ['image/jpeg'] }), 'file')
  assert.equal(attachmentKind(wav, { audio: true }), 'audio')
  assert.equal(attachmentKind(markdown, { image: true }), 'file')
  assert.equal(attachmentIssue([markdown]), '')
  assert.equal(attachmentIssue([wav, png]), 'attachment.size')
  assert.equal(attachmentIssue(Array(17).fill(png)), 'attachment.count')
  assert.equal(hasDraggedFiles({ types: ['text/uri-list'] }), false)
  assert.equal(hasDraggedFiles({ types: ['Files'] }), true)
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
  assert.equal(accountChoiceLabel(composerAccount(previous, catalog, true, 'work'), 'Default account'), 'Work · Example User')
  assert.equal(composerAccount(undefined, catalog, true).id, 'work')
  const existing = composerAccount({id:'work', label:'Work', canSwitch:false, choices:[]}, catalog, false)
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
  assert.equal(west.legacyModelId, undefined)
  assert.equal(west.model.currentValue, 'fast')
  assert.deepEqual(west.model.options, [{ value: 'fast', name: 'Fast', routeMode:'direct' }, { value: 'vendor/large:latest', name: 'Large', routeMode:'converted' }])
  const account = composerAccount(undefined, catalog, true, west.profileId)
  assert.deepEqual(account.choices.map(choice => choice.label), ['Default', 'CLI Account', 'dsh · West', 'dsh · East'])
  assert.equal(account.routeMode,'mixed')
  const migrated = dshDraftSelection(catalog, 'dsh:team%3Awest:vendor%2Flarge%3Alatest')
  assert.equal(migrated.profileId, west.profileId)
  assert.equal(migrated.legacyModelId, 'vendor/large:latest')
  assert.equal(migrated.model.currentValue, 'vendor/large:latest')
  assert.equal(dshDraftSelection(catalog, 'dsh:east').model.currentValue, 'east')
  assert.equal(dshDraftSelection(catalog, 'dsh:team%3Awest:removed').model.currentValue, 'fast')
  assert.deepEqual(dshDraftSelection(catalog, 'dsh:removed:fast'), { profileId: undefined })
})

test('drafts use the remembered model and skip disabled profiles', () => {
  const catalog = { id: 'agy', defaultProfileId: 'dsh:enabled', profiles: [
    { id: 'default', name: 'Default', kind: 'default' },
    { id: 'dsh:disabled', name: 'Disabled', kind: 'dsh', disabled: true, models: [{ id: 'hidden', name: 'Hidden' }] },
    { id: 'dsh:enabled', name: 'Enabled', kind: 'dsh', defaultModelId: 'large', models: [
      { id: 'fast', name: 'Fast' }, { id: 'large', name: 'Large' },
    ] },
  ] }
  assert.equal(dshDraftSelection(catalog).model.currentValue, 'large')
  const selection = dshDraftSelection(catalog, 'dsh:disabled:hidden')
  assert.equal(selection.profileId, undefined)
  assert.equal(selection.model.currentValue, 'large')
  const account = composerAccount(undefined, catalog, true, 'dsh:disabled')
  assert.equal(account.id, 'dsh:enabled')
  assert.deepEqual(account.choices.map(({ id, kind, isDefault }) => ({ id, kind, isDefault })), [
    { id: 'default', kind: 'default', isDefault: false }, { id: 'dsh:enabled', kind: 'dsh', isDefault: true },
  ])
  catalog.profiles.at(-1).defaultModelId = 'removed'
  assert.equal(dshDraftSelection(catalog).model.currentValue, 'fast')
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
  const updated = applyEvent(initial, snapshot(result))
  const [url, init] = request.mock.calls[0].arguments
  assert.equal(url, '/api/direct-chat/sessions/draft/configure')
  assert.deepEqual(JSON.parse(init.body), { id: 'model', value: 'large' })
  assert.equal(updated.id, initial.id)
  assert.equal(composerAccount(updated.account, catalog, true, account.id).label, account.label)
  assert.deepEqual(updated.options.map(option => option.currentValue), ['large', 'high', 'plan'])
})

test('AGY composer uses the updated session identity when the engine catalog has an older login', () => {
  const profile = { id: 'work', name: 'Work', account: 'old@example.test' }
  const catalog = { id: 'agy', defaultProfileId: 'work', profiles: [profile] }
  const signedOut = { id: 'work', label: 'Work', canSwitch: true, choices: [{ id: 'work', label: 'Work' }] }
  const existing = composerAccount(signedOut, catalog, false)
  assert.equal(existing.label, signedOut.label)
  assert.equal(existing.account, undefined)
  assert.equal(existing.choices[0].account, undefined)
  assert.equal(composerAccount(signedOut, catalog, true).account, undefined)
  assert.equal(composerAccount(undefined, catalog, true).account, 'old@example.test')
})

test('independent CLI updates overlap while duplicate and all-engine operations wait for idle', async () => {
  const catalog = createEngineCatalog(async () => [])
  const gate = Promise.withResolvers()
  const first = catalog.runOperation('claude', 'update', () => gate.promise)
  const unexpected = () => assert.fail('conflicting action started')
  await catalog.runOperation('claude', 'check', unexpected)
  await catalog.runOperation('all', 'check', unexpected)
  assert.equal(await catalog.runOperation('codex', 'update', async () => 'updated'), 'updated')
  assert.deepEqual([...catalog.getSnapshot().operations], [['claude', 'update']])
  gate.resolve()
  await first
  const all = Promise.withResolvers()
  const check = catalog.runOperation('all', 'check', () => all.promise)
  await catalog.runOperation('agy', 'update', unexpected)
  all.reject(new Error('offline'))
  await assert.rejects(check, /offline/)
  assert.equal(catalog.getSnapshot().operations.size, 0)
})

test('elicitations from snapshots and live events track and clear on completion', () => {
  const first = { id: 'el-1', message: 'One question', requestedSchema: { type: 'object', properties: {} } }
  const second = { id: 'el-2', message: 'Two questions', requestedSchema: { type: 'object', properties: {} } }
  const session = applyEvent(null, snapshot({ elicitations: [first], busy: true }))
  const pending = applyEvent(session, { type: 'elicitation', data: second })
  const resolved = applyEvent(pending, { type: 'elicitation_resolved', data: { id: 'el-1' } })
  assert.deepEqual(resolved.elicitations, [second])
  assert.deepEqual(applyEvent(resolved, { type: 'done', data: { stopReason: 'end_turn' } }).elicitations, [])
})

test('elicitationQuestions groups paired _other fields and buildElicitationContent validates answers', () => {
  const schema = {
    type: 'object',
    properties: {
      q1: { type: 'string', title: 'Scope', oneOf: [{ const: 'a', title: 'Alpha' }, { const: 'b', title: 'Beta' }] },
      q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Scope' },
      q2: { type: 'array', title: 'Extras', items: { anyOf: [{ const: 'x', title: 'X' }, { const: 'y', title: 'Y' }] } },
      q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Extras' },
      q3: { type: 'string', title: 'Notes' },
    },
    required: ['q1'],
  }
  const questions = elicitationQuestions(schema)
  assert.equal(questions.length, 3)
  assert.equal(questions[0].otherKey, 'q1_other')
  assert.equal(questions[1].kind, 'multi')
  assert.equal(questions[2].kind, 'text')
  assert.equal(buildElicitationContent(questions, {}).valid, false)
  assert.deepEqual(buildElicitationContent(questions, { q1_other: '  custom scope  ' }), {
    content: { q1_other: 'custom scope' },
    valid: true,
  })
  assert.deepEqual(buildElicitationContent(questions, { q1: 'a', q2: ['x', 'y'], q3: '  ready  ' }), {
    content: { q1: 'a', q2: ['x', 'y'], q3: 'ready' },
    valid: true,
  })
  assert.equal(canUseNativeQuestionComposer(questions), true)
  const nativeItems = toNativeQuestionItems(questions)
  assert.deepEqual(nativeItems, [
    { id: 'q1', question: 'Scope', options: [{ label: 'Alpha' }, { label: 'Beta' }] },
    { id: 'q2', question: 'Extras', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
    { id: 'q3', question: 'Notes' },
  ])
  assert.deepEqual(fromNativeQuestionAnswer(questions, {
    answers: [
      { id: 'q1', selected: ['Beta'] },
      { id: 'q2', selected: ['X'], custom: '  custom extra  ' },
      { id: 'q3', selected: [], custom: '  done  ' },
    ],
  }), {
    q1: 'b',
    q2: ['x'],
    q2_other: 'custom extra',
    q3: 'done',
  })
  const described = elicitationQuestions({
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        header: 'Mode',
        title: 'Choose mode',
        oneOf: [{ const: 'Fast', title: 'Fast', description: 'Quick pass' }],
      },
    },
  })
  assert.deepEqual(toNativeQuestionItems(described), [
    { id: 'mode', header: 'Mode', question: 'Choose mode', options: [{ label: 'Fast', description: 'Quick pass' }] },
  ])
  const freeText = elicitationQuestions({
    type: 'object',
    properties: {
      goal: { type: 'string', title: 'Describe your goal', description: 'Optional context' },
    },
    required: ['goal'],
  })
  assert.equal(freeText[0].kind, 'text')
  assert.equal(canUseNativeQuestionComposer(freeText), true)
  assert.deepEqual(toNativeQuestionItems(freeText), [
    { id: 'goal', question: 'Describe your goal', detail: 'Optional context' },
  ])
  assert.deepEqual(fromNativeQuestionAnswer(freeText, {
    answers: [{ id: 'goal', selected: [], custom: '  ship v2  ' }],
  }), { goal: 'ship v2' })
  const previewSchema = elicitationQuestions({
    type: 'object',
    properties: {
      layout: {
        type: 'string',
        title: 'Choose layout',
        description: 'Pick a panel layout',
        oneOf: [
          { const: 'Split', title: 'Split', description: 'Two columns', preview: '```\nA | B\n```' },
          { const: 'Stack', title: 'Stack', preview: 'A\n---\nB' },
        ],
      },
      token: { type: 'string', title: 'Secret token', format: 'password' },
    },
  })
  assert.equal(canUseNativeQuestionComposer(previewSchema), false)
  assert.equal(canUseNativeQuestionComposer([previewSchema[0]]), false)
  const previewNative = toNativeQuestionItems([previewSchema[0]])
  assert.equal(previewNative[0].detail, 'Pick a panel layout')
  assert.equal(resolvePreviewChoice(previewSchema[0])?.value, 'Split')
  assert.equal(resolvePreviewChoice(previewSchema[0], 'Stack')?.value, 'Stack')
  assert.equal(resolvePreviewChoice(previewSchema[0], 'Split', 'Stack')?.value, 'Stack')
  assert.equal(resolvePreviewChoice(previewSchema[0], ['Split', 'Stack'])?.value, 'Stack')

  assert.equal(nativeApprovalDetail({ displayReason: { zh: '执行命令', en: 'Run command' } }, 'zh-CN'), '执行命令')
  assert.equal(nativeApprovalDetail({ reason: 'Fallback reason' }, 'en'), 'Fallback reason')

  const pendingNativeQuestions = [
    {
      id: 'mode',
      header: 'Mode',
      question: 'Pick mode',
      detail: 'Select one option',
      options: [
        { label: 'Fast', description: 'Quick pass' },
        { label: 'Deep' },
      ],
    },
    {
      id: 'tags',
      question: 'Pick tags',
      multiSelect: true,
      options: [{ label: 'UI' }, { label: 'API' }],
    },
    { id: 'note', question: 'Extra note' },
    {
      id: 'plan',
      question: 'Approve plan?',
      detail: 'Step 1',
      options: [{ label: 'Approve' }, { label: 'Changes' }],
      intent: { kind: 'plan-review', approve: 'Approve' },
    },
  ]
  const converted = elicitationQuestions(nativeQuestionsToSchema(pendingNativeQuestions))
  assert.equal(converted.length, 4)
  assert.equal(converted[0].otherKey, 'question_1_other')
  assert.equal(converted[3].otherKey, undefined)
  assert.deepEqual(
    schemaContentToNativeQuestionAnswer(pendingNativeQuestions, {
      [converted[0].key]: 'Fast',
      [converted[1].key]: ['UI', 'API'],
      [converted[1].otherKey]: 'Docs',
      [converted[2].key]: 'Ship it',
      [converted[3].key]: 'Approve',
    }),
    {
      answers: [
        { id: 'mode', selected: ['Fast'] },
        { id: 'tags', selected: ['UI', 'API'], custom: 'Docs' },
        { id: 'note', selected: [], custom: 'Ship it' },
        { id: 'plan', selected: ['Approve'] },
      ],
    },
  )
  assert.deepEqual(
    schemaContentToNativeQuestionAnswer([pendingNativeQuestions[0]], { [converted[0].key]: 'Fast', [converted[0].otherKey]: 'Custom choice' }),
    { answers: [{ id: 'mode', selected: [], custom: 'Custom choice' }] },
  )

  const overlappingNativeQuestions = [
    pendingNativeQuestions[0],
    { id: 'mode_other', question: 'What is the display name?' },
    { id: '__proto__', question: 'What is the label?' },
  ]
  const overlappingFields = elicitationQuestions(nativeQuestionsToSchema(overlappingNativeQuestions))
  assert.deepEqual(overlappingFields.map(field => field.title), [
    'Pick mode', 'What is the display name?', 'What is the label?',
  ])
  const [mode, displayName, label] = overlappingFields
  assert.equal(buildElicitationContent(overlappingFields, { [mode.key]: 'Fast' }).valid, false)
  const overlappingAnswer = buildElicitationContent(overlappingFields, {
    [mode.key]: 'Fast',
    [displayName.key]: 'Nightly build',
    [label.key]: 'Production',
  })
  assert.equal(overlappingAnswer.valid, true)
  assert.deepEqual(schemaContentToNativeQuestionAnswer(overlappingNativeQuestions, overlappingAnswer.content), {
    answers: [
      { id: 'mode', selected: ['Fast'] },
      { id: 'mode_other', selected: [], custom: 'Nightly build' },
      { id: '__proto__', selected: [], custom: 'Production' },
    ],
  })

  const errSession = applyEvent(null, { type: 'snapshot', data: { id: 's1', messages: [], error: '401 Unauthorized' } })
  assert.equal(errSession.error, '401 Unauthorized')
  const retrying = applyEvent(errSession, { type: 'retry', data: { attempt: 2, maxAttempts: 10, detail: '401 OpenCode Go' } })
  assert.deepEqual(retrying.retry, { attempt: 2, maxAttempts: 10, detail: '401 OpenCode Go' })
  const streaming = applyEvent(retrying, { type: 'update', data: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
  assert.equal(streaming.retry, null)
  const clearedSession = applyEvent(errSession, { type: 'snapshot', data: { id: 's1', messages: [] } })
  assert.equal(clearedSession.error, '')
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
  const first = Promise.withResolvers()
  let loads = 0
  const catalog = createEngineCatalog(() => ++loads === 1 ? first.promise : ['updated provider'])
  await catalog.invalidate()
  assert.equal(loads,0)
  const unsubscribe = catalog.subscribe(()=>{})
  const changed = catalog.invalidate()
  const duplicate = catalog.invalidate()
  first.resolve(['old provider'])
  await Promise.all([changed, duplicate])
  assert.equal(loads,2)
  assert.deepEqual(catalog.getSnapshot().engines,['updated provider'])
  unsubscribe()
})
