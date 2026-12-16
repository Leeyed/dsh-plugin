import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { writeCli } from './fixtures/node-cli.mts'
import { engine } from '../engines/claude.mjs'
import { planNativeMerge } from '../server/native-merge.mjs'
import { forgetClaudeTranscript, list, localCommand } from '../server/claude-index.mjs'
import { claudeAccountUsage, claudeCachedAccountUsage, claudeContextSummary } from '../server/claude-native.mjs'

interface ControlRequest {
  pid: number
  args: string[]
  request: { subtype: string }
}

test('Claude uses only native control requests for rename, plan limits and cached local context details', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'claude-native-test-'))
  const log = join(cwd, 'requests.jsonl')
  const env = { PATH: cwd, HOME: cwd, CLAUDE_CONFIG_DIR: join(cwd, '.claude'), DSH_HOME: join(cwd, '.dsh') }
  let close: (() => unknown) | undefined
  t.after(async () => {
    await close?.()
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
  })
  await writeCli(cwd, 'claude', `
const { appendFileSync, createReadStream, writeSync } = require('node:fs')
const { createInterface } = require('node:readline')
if (process.argv.includes('--no-session-persistence')) setInterval(() => {}, 1000)
createInterface({ input: createReadStream(null, { fd: 0 }) }).on('line', line => {
  const request = JSON.parse(line)
  if (request.type !== 'control_request') throw Error('Unexpected prompt')
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), request: request.request }) + '\\n')
  const results = {
    initialize: { claude_code_version: '2.1.316' }, rename_session: {},
    get_usage: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 30, resets_at: '2026-11-20T14:00:00Z' } } },
    get_context_usage: { model: 'claude-model', totalTokens: 20, rawMaxTokens: 100, categories: [
      { name: 'Messages', tokens: 20, kind: 'used' }, { name: 'Free space', tokens: 80, kind: 'free' },
    ] },
  }
  writeSync(1, JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id,
    response: results[request.request.subtype] } }) + '\\n')
})
`)
  const remoteId = randomUUID()
  await engine.rename({ cwd, remoteId, title: 'Fixture title', env, signal: undefined })
  const usage = { status: 'available', limits: [
    { label: '5-hour window', poolId: 'subscription', poolLabel: 'Claude', windowLabel: '5h', usedPercent: 30,
      resetsAt: Date.parse('2026-11-20T14:00:00Z') },
  ] }
  assert.deepEqual(await engine.accountUsage({ cwd, env, signal: undefined }), usage)
  const readRequests = async (): Promise<ControlRequest[]> =>
    (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const quotaProbe = (await readRequests()).find(r => r.request.subtype === 'get_usage')
  assert.ok(quotaProbe)
  assert.ok(quotaProbe.args.includes('--no-session-persistence'))
  process.kill(quotaProbe.pid, 'SIGTERM')
  const adapter = await engine.start({ cwd, resumeId: remoteId, env, forkRecipe: undefined, emit() {} })
  close = () => adapter.close()
  assert.ok(adapter.accountUsage)
  assert.ok(adapter.context)
  assert.deepEqual(await adapter.accountUsage(), usage)
  const expected = { source: 'native', model: 'claude-model', used: 20, size: 100, categories: [{ name: 'Messages', tokens: 20 }] }
  assert.deepEqual(await adapter.context(), expected)
  assert.deepEqual(await adapter.context(), expected)
  const requests = await readRequests()
  const rename = requests.find(r => r.request.subtype === 'rename_session')
  assert.ok(rename)
  assert.deepEqual(rename.request, { subtype: 'rename_session', title: 'Fixture title', source: 'host' })
  assert.ok(rename.args.includes(`--resume=${remoteId}`))
  assert.ok(requests.filter(r => r.request.subtype === 'get_usage').at(-1)?.args.includes(`--resume=${remoteId}`))
  assert.deepEqual(requests.filter(r => !['initialize', 'rename_session'].includes(r.request.subtype)).map(r => r.request), [
    { subtype: 'get_usage', skip_behaviors: true },
    { subtype: 'get_usage', skip_behaviors: true }, { subtype: 'get_context_usage', detail: 'summary' },
  ])
})

test('Claude groups all-model windows and preserves the model-specific quotas', () => {
  const { limits } = claudeAccountUsage({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 20 },
    seven_day: { utilization: 50 },
    seven_day_sonnet: { utilization: 30 },
    model_scoped: [{ display_name: 'Sonnet', utilization: 30 }, { display_name: 'Opus', utilization: 70 }],
  } })
  assert.deepEqual(limits.map(({ poolId, windowLabel, usedPercent }) => [poolId, windowLabel, usedPercent]), [
    ['subscription', '5h', 20], ['subscription', '7d', 50], ['model:Sonnet', '7d', 30], ['model:Opus', '7d', 70],
  ])
})

test('Claude leaves unavailable or invalid native quota values empty', () => {
  assert.deepEqual(claudeAccountUsage({ rate_limits_available: false, rate_limits: null }), { limits: [], status: 'unavailable' })
  assert.deepEqual(claudeAccountUsage({ rate_limits_available: true, rate_limits: { five_hour: { utilization: -1 } } }),
    { limits: [], status: 'unavailable' })
  assert.deepEqual(claudeContextSummary({ rawMaxTokens: 200 }), { source: 'native', categories: [], size: 200 })
})

test('Claude saved quotas retain the observation time and require the matching native account', () => {
  const now = Date.parse('2026-11-20T14:00:00Z')
  const accountUuid = randomUUID()
  const cachedUsageUtilization = {
    accountUuid, fetchedAtMs: now - 90_000, utilization: {
      five_hour: { utilization: 35, resets_at: '2026-11-20T15:00:00Z' },
      seven_day: { utilization: 10, resets_at: '2026-11-20T13:59:00Z' },
    },
  }
  const config = { oauthAccount: { accountUuid }, cachedUsageUtilization }
  assert.deepEqual(claudeCachedAccountUsage(config, now), { status: 'available', observedAt: now - 90_000, limits: [
    { label: '5-hour window', poolId: 'subscription', poolLabel: 'Claude', windowLabel: '5h', usedPercent: 35,
      resetsAt: Date.parse('2026-11-20T15:00:00Z') },
  ] })
  assert.equal(claudeCachedAccountUsage({ ...config, oauthAccount: { accountUuid: randomUUID() } }, now), undefined)
  assert.equal(claudeCachedAccountUsage(config, now - 100_000), undefined)
  assert.equal(claudeCachedAccountUsage(config, now + 60 * 60_000), undefined)
})

test('Claude terminal continuation keeps repeated prompts and skips prior SDK turns', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-continuation-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const entry = { file: join(dir, 'session.jsonl') }
  const turns = [['cli','user','old'], ['sdk-ts','user','again'], ['sdk-ts','assistant','web answer'],
    ['cli','user','again'], ['cli','assistant','new answer']]
  const rows = turns.map(([entrypoint,type,text], i) => ({ entrypoint, type, uuid: String(i),
    parentUuid: i ? String(i - 1) : null, timestamp: new Date(1000 + i).toISOString(), message: { content: text } }))
  await writeFile(entry.file, rows.map(row => JSON.stringify(row)).join('\n'))
  const first = await engine.history.continuation(entry)
  const web = first.rows.slice(0, 3)
  for (const source of ['cli', 'sdk-cli', 'sdk-ts', 'unknown']) {
    for (const row of rows.slice(3)) row.entrypoint = source
    await writeFile(entry.file, rows.map(row => JSON.stringify(row)).join('\n'))
    const { rows: native, blockedUsers, disconnected } = await engine.history.continuation(entry)
    assert.equal(disconnected, false)
    const result = planNativeMerge(web, native, { blockedUsers, switched: false, verified: 0 })
    assert.equal(result.status, ['cli', 'sdk-cli'].includes(source) ? 'synced' : 'conflict')
    if (result.status === 'synced') assert.deepEqual(result.messages.slice(3).map(m => m.text), ['again','new answer'])
  }
  rows[3].parentUuid = 'missing-parent'
  await writeFile(entry.file, rows.map(row => JSON.stringify(row)).join('\n'))
  assert.equal((await engine.history.continuation(entry)).disconnected, true)
})

test('Claude history marks failed file tools, preserves Read/Edit/Search payloads, and exposes plans in readableRoots', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claude-tools-history-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'session.jsonl')
  const rows = [
    { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'Inspect and edit' } },
    {
      type: 'assistant', uuid: 'a1', parentUuid: 'u1',
      message: {
        content: [
          { type: 'tool_use', id: 't-read', name: 'Read', input: { file_path: 'missing.ts', offset: 1 } },
          { type: 'tool_use', id: 't-edit', name: 'Edit', input: { file_path: 'app.ts', old_string: 'a', new_string: 'b' } },
          { type: 'tool_use', id: 't-glob', name: 'Glob', input: { pattern: '*.ts', path: 'src' } },
        ],
      },
    },
    {
      type: 'user', uuid: 'u2', parentUuid: 'a1',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't-read', is_error: true, content: '<tool_use_error>File does not exist</tool_use_error>' },
          { type: 'tool_result', tool_use_id: 't-edit', content: 'Updated app.ts' },
          { type: 'tool_result', tool_use_id: 't-glob', content: 'src/a.ts\nsrc/b.ts' },
        ],
      },
    },
    { type: 'assistant', uuid: 'a2', parentUuid: 'u2', message: { content: 'Done.' } },
  ]
  await writeFile(file, rows.map(row => JSON.stringify(row)).join('\n'))

  const msgs = await engine.history.messages({ file, agentId: undefined })
  const reply = msgs[1]
  assert.ok(reply?.role === 'assistant')
  const tools = reply.tools
  assert.ok(tools)
  assert.equal(tools[0].status, 'failed')
  assert.equal(tools[0].error, 'File does not exist')
  assert.equal(tools[1].status, 'completed')
  assert.deepEqual(tools[1].diffs, [{ path: 'app.ts', oldText: 'a', newText: 'b' }])
  assert.equal(tools[2].status, 'completed')
  assert.deepEqual(tools[2].locations, [{ path: 'src' }])
  assert.deepEqual(tools[2].search, { kind: 'paths', paths: ['src/a.ts', 'src/b.ts'], total: 2, truncated: false })

  const location = { home: dir, cwd: join(dir, 'repo'), env: { CLAUDE_CONFIG_DIR: join(dir, 'isolated-claude') } }
  const roots = engine.readableRoots(location)
  assert.deepEqual(roots, [
    join(dir, 'isolated-claude', 'plans'),
    join(dir, 'repo', '.claude', 'plans'),
  ])
})

test('Claude index lists native conversations and subagents and persists transcript invalidation', async t => {
  const home = await mkdtemp(join(tmpdir(), 'claude-index-test-'))
  const savedDshHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(home, 'dsh')
  t.after(async () => {
    if (savedDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedDshHome
    await rm(home, { recursive: true, force: true })
  })
  const directory = join(home, 'claude')
  const project = join(directory, 'projects', 'repo')
  const remoteId = randomUUID()
  const agentId = 'worker'
  const agents = join(project, remoteId, 'subagents')
  const file = join(project, remoteId + '.jsonl')
  const agent = join(agents, `agent-${agentId}.jsonl`)
  const cwd = join(home, 'repo')
  const cacheFile = join(home, 'dsh', 'direct-chat', 'workspace-state', 'claude-index-cache.json')
  const timestamp = '2026-11-20T14:00:00Z'
  await mkdir(agents, { recursive: true })
  await writeFile(file, [
    { type: 'user', cwd, timestamp, message: { content: '/recap' } },
    { type: 'user', cwd, timestamp, message: { content: 'First prompt' } },
    { type: 'custom-title', customTitle: ' Pinned title ' },
  ].map(row => JSON.stringify(row)).join('\n'))
  await writeFile(agent, JSON.stringify({ type: 'user', sessionId: remoteId, isSidechain: true, agentId, timestamp }))
  await writeFile(join(agents, `agent-${agentId}.meta.json`), JSON.stringify({ name: 'Worker', finished: true }))

  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.ok(localCommand.test('/recap'))
  assert.deepEqual(await list({ home, directory }), [
    { file, remoteId, cwd, title: 'Pinned title', nativeParent: undefined, createdAt: timestamp, updatedAt: Date.parse(timestamp) },
    { file: agent, remoteId: `${remoteId}/${agentId}`, cwd, title: 'Worker', nativeParent: remoteId, agentId,
      createdAt: timestamp, updatedAt: Date.parse(timestamp), status: 'idle', resumable: false },
  ])
  t.mock.timers.tick(500)
  assert.deepEqual(Object.keys(JSON.parse(await readFile(cacheFile, 'utf8'))), [file])

  assert.deepEqual((await list({ home, directory, remoteId })).map(row => row.remoteId), [remoteId])
  const child = `${remoteId}/${agentId}`
  assert.deepEqual((await list({ home, directory, remoteId: child })).map(row => row.remoteId), [child])
  await appendFile(file, '\n' + JSON.stringify({ type: 'custom-title', customTitle: 'Updated in terminal' }))
  await engine.history.continuation({ file, remoteId })
  t.mock.timers.tick(500)
  assert.equal(JSON.parse(await readFile(cacheFile, 'utf8'))[file].metadata.title, 'Updated in terminal')

  forgetClaudeTranscript(file)
  t.mock.timers.tick(500)
  assert.deepEqual(JSON.parse(await readFile(cacheFile, 'utf8')), {})
  assert.equal((await list({ home, directory }))[0]?.title, 'Updated in terminal')
  t.mock.timers.tick(500)
  assert.deepEqual(Object.keys(JSON.parse(await readFile(cacheFile, 'utf8'))), [file])
})
