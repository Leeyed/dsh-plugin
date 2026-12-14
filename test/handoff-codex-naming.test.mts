import { fixturePlugin } from './fixture-runtime.mts'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { copyFixtureRuntime } from './fixture-runtime.mts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { cleanHandoffTitle } from '../server/handoff.mjs'
import codexEngine from '../engines/codex.mjs'
import claudeEngine from '../engines/claude.mjs'

type FixtureRequest = Readable & { method: string; url: string; headers: { cookie: string } }
type Dispatch = (req: FixtureRequest, res: FixtureResponse) => Promise<void>
type Dispose = () => void | Promise<void>

class FixtureResponse extends EventEmitter {
  status?: number
  data: unknown
  writeHead(status: number) { this.status = status }
  write() {}
  end(str?: string) { this.data = str && JSON.parse(str) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sessionRows(data: unknown) {
  assert(isRecord(data) && Array.isArray(data.sessions) && data.sessions.every(isRecord))
  return data.sessions
}

test('cleanHandoffTitle extracts source_title from multi-line or collapsed handoff envelopes and falls back cleanly', () => {
  const multiline = `<conversation_handoff>\n\n<metadata>\nsource_agent: Claude Code\nsource_session_id: abc\nsource_title: Fix OAuth token refresh\nworkspace: /repo\n</metadata>\n</conversation_handoff>\n\ncontinue`
  assert.equal(cleanHandoffTitle(multiline), 'Fix OAuth token refresh')

  const collapsed = '<conversation_handoff> <metadata> source_agent: Claude Code source_session_id: abc source_title: 修复分页排序 Bug workspace: /repo total_turns: 4 </metadata>'
  assert.equal(cleanHandoffTitle(collapsed), '修复分页排序 Bug')

  const noSourceTitle = '<conversation_handoff>\n<metadata>\nsource_agent: Claude Code\n</metadata>\n</conversation_handoff>\n\n帮我检查下载逻辑'
  assert.equal(cleanHandoffTitle(noSourceTitle), '帮我检查下载逻辑')

  const truncatedOnly = '<conversation_handoff> <metadata> source_agent: Codex'
  assert.equal(cleanHandoffTitle(truncatedOnly), '')

  assert.equal(cleanHandoffTitle('Normal session title'), 'Normal session title')
})

test('codex and claude history readers sanitize raw <conversation_handoff> fallback titles', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dchat-handoff-title-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  // Codex fixture: rollout without session_index.jsonl title, whose user_message starts with <conversation_handoff>.
  const codexDir = join(root, '.codex')
  const codexId = randomUUID()
  const renamedId = randomUUID()
  const sessionDir = join(codexDir, 'sessions', '2026', '12', '08')
  await mkdir(sessionDir, { recursive: true })
  const handoffPrompt = '<conversation_handoff>\n\n<metadata>\nsource_agent: Antigravity\nsource_title: 设计下载文件夹方案\nworkspace: /repo\n</metadata>\n</conversation_handoff>\n\n继续实现'
  const rollout = [
    JSON.stringify({ timestamp: '2026-12-08T01:00:00Z', type: 'session_meta', payload: { id: codexId, cwd: '/repo', source: 'cli', timestamp: '2026-12-08T01:00:00Z' } }),
    JSON.stringify({ timestamp: '2026-12-08T01:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: handoffPrompt } }),
  ].join('\n') + '\n'
  await writeFile(join(sessionDir, `rollout-2026-12-08T01-00-00-${codexId}.jsonl`), rollout)

  const renamedRollout = [
    JSON.stringify({ timestamp: '2026-12-08T02:00:00Z', type: 'session_meta', payload: { id: renamedId, cwd: '/repo', source: 'cli', timestamp: '2026-12-08T02:00:00Z' } }),
    JSON.stringify({ timestamp: '2026-12-08T02:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: handoffPrompt } }),
  ].join('\n') + '\n'
  await writeFile(join(sessionDir, `rollout-2026-12-08T02-00-00-${renamedId}.jsonl`), renamedRollout)
  await writeFile(join(codexDir, 'session_index.jsonl'), JSON.stringify({ id: renamedId, thread_name: 'Explicit Codex Title' }) + '\n')
  const db = new DatabaseSync(join(codexDir, 'state_5.sqlite'))
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, preview TEXT, source TEXT, archived INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER)`)
  const insert = db.prepare(`INSERT INTO threads (id, cwd, title, preview, source, archived, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
  insert.run(codexId, '/repo', handoffPrompt, handoffPrompt, 'cli', 0, Date.now(), Date.now())
  insert.run(renamedId, '/repo', handoffPrompt, handoffPrompt, 'cli', 0, Date.now(), Date.now())
  db.close()

  const codexRows = await codexEngine.history.list({ directory: codexDir })
  assert.equal(codexRows.find(r => r.remoteId === codexId)?.title, '设计下载文件夹方案')
  assert.equal(codexRows.find(r => r.remoteId === renamedId)?.title, 'Explicit Codex Title')

  // Claude fixture: first user message starts with <conversation_handoff> and no ai-title/custom-title.
  const claudeDir = join(root, '.claude')
  const claudeId = randomUUID()
  const projectDir = join(claudeDir, 'projects', '-repo')
  await mkdir(projectDir, { recursive: true })
  await writeFile(join(projectDir, `${claudeId}.jsonl`), JSON.stringify({
    type: 'user',
    sessionId: claudeId,
    cwd: '/repo',
    timestamp: '2026-12-08T03:00:00Z',
    message: { role: 'user', content: handoffPrompt },
  }) + '\n')

  const claudeRows = await claudeEngine.history.list({ home: root, directory: claudeDir })
  assert.equal(claudeRows.find(r => r.remoteId === claudeId)?.title, '设计下载文件夹方案')
})

test('codex handoff protects title before native rename and invokes adapter.rename on Turn 1 completion', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dchat-handoff-host-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  t.after(async () => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(temp, { recursive: true, force: true })
  })

  await copyFixtureRuntime(temp)

  const codexRemoteId = randomUUID()
  await writeFile(join(temp, 'server', 'native-history.mjs'), `
    export { nativeId, nativeUuid, openNativeDatabase } from ${JSON.stringify(new URL('../server/native-history.mjs', import.meta.url).href)}
    export const entries = new Map()
    export const nativeCatalog = () => ({
      async find(engine, remoteId) { return [...entries.values()].findLast(e => e.engine === engine && e.remoteId === remoteId) },
      async list() { return new Map(entries) },
      async refreshEngine() {},
      async children() { return [] },
      async metrics() {},
      async messages(entry) { return entry.messages || [] },
    })
  `)
  await writeFile(join(temp, 'registry.mjs'), `
    export const renamed = []
    export const renaming = Promise.withResolvers()
    export const finishRename = Promise.withResolvers()
    export let lastPrompt = ''
    async function start({ resumeId }) {
      return {
        id: resumeId || ${JSON.stringify(codexRemoteId)},
        options: [],
        async close() {},
        async rename(title) { renamed.push(title); renaming.resolve(); await finishRename.promise },
        async prompt(text) { lastPrompt = text; return { stopReason: 'end_turn' } },
      }
    }
    const codex = { id: 'codex', label: 'Codex', start }
    const claude = { id: 'claude', label: 'Claude Code', start }
    const engines = new Map([['codex', codex], ['claude', claude]])
    export const createEngineRegistry = () => ({ ready: Promise.resolve(), has: id => engines.has(id), get: id => engines.get(id), list: () => [...engines.values()] })
  `)

  const { apply } = await fixturePlugin<Dispatch>(pathToFileURL(join(temp, 'index.mjs')).href)
  const registry: { lastPrompt: string; renamed: string[]; renaming: PromiseWithResolvers<void>; finishRename: PromiseWithResolvers<void> } =
    await import(pathToFileURL(join(temp, 'registry.mjs')).href)
  const { entries }: { entries: Map<string, unknown> } = await import(pathToFileURL(join(temp, 'server', 'native-history.mjs')).href)
  const { nativeId } = await import('../server/native-history.mjs')

  let dispatch: Dispatch | undefined
  let dispose: Dispose | undefined
  apply({
    effect(fn: () => Dispose) { dispose = fn() },
    connection: { admit(req: FixtureRequest) { return req.headers.cookie ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } } },
    webServer: { register(route: { handler: Dispatch }) { dispatch = route.handler; return () => {} } },
  })
  t.after(() => dispose?.())

  const call = async (method: string, url: string, body?: unknown) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      url, method, headers: { 'content-type': 'application/json', cookie: 'auth' },
    })
    const res = new FixtureResponse()
    assert(dispatch)
    await dispatch(req, res)
    return res
  }

  // Create source Claude session with a meaningful title and one turn.
  const src = await call('POST', '/api/direct-chat/sessions', { engine: 'claude', cwd: temp })
  assert.equal(src.status, 201)
  assert(isRecord(src.data) && typeof src.data.id === 'string')
  await call('POST', `/api/direct-chat/sessions/${src.data.id}/prompt`, { text: '排查内存泄漏问题' })
  await new Promise(resolve => setTimeout(resolve, 20))

  // Hand off to Codex.
  const handoff = await call('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: src.data.id,
    targetEngine: 'codex',
    mode: 'full',
  })
  assert.equal(handoff.status, 201)
  assert(isRecord(handoff.data) && isRecord(handoff.data.session) && typeof handoff.data.session.id === 'string')
  const targetId = handoff.data.session.id

  // Newly handed-off session must already be visible in sidebar list BEFORE Turn 1 is sent.
  const beforeTurnList = await call('GET', '/api/direct-chat/sessions')
  const listedBeforeTurn = sessionRows(beforeTurnList.data).find(item => item.id === targetId)
  assert.ok(listedBeforeTurn, 'handed-off session should appear in sidebar before first message')
  assert.equal(listedBeforeTurn.title, '排查内存泄漏问题')

  // Simulate Codex native catalog reporting a raw <conversation_handoff> title before rename finishes.
  entries.set(nativeId('codex', codexRemoteId), {
    id: nativeId('codex', codexRemoteId),
    engine: 'codex',
    remoteId: codexRemoteId,
    cwd: temp,
    nativeTitle: '<conversation_handoff> <metadata> source_agent: Claude Code',
  })

  // Send first turn on handed-off Codex session.
  const turn = await call('POST', `/api/direct-chat/sessions/${targetId}/prompt`, { text: '继续' })
  assert.equal(turn.status, 202)
  await registry.renaming.promise
  try {
    const concurrent = await call('POST', `/api/direct-chat/sessions/${targetId}/prompt`, { text: 'second' })
    assert.equal(concurrent.status, 409, 'native naming must finish before the next turn starts')
  } finally { registry.finishRename.resolve() }
  await setImmediate()

  assert.ok(registry.lastPrompt.startsWith('<conversation_handoff>'))
  assert.deepEqual(registry.renamed, ['排查内存泄漏问题'])

  const detail = await call('GET', `/api/direct-chat/sessions/${targetId}`)
  assert(isRecord(detail.data))
  assert.equal(detail.data.title, '排查内存泄漏问题')
  const list = await call('GET', '/api/direct-chat/sessions')
  assert.equal(sessionRows(list.data).find(item => item.id === targetId)?.title, '排查内存泄漏问题')
  assert.equal((await call('POST', `/api/direct-chat/sessions/${targetId}/prompt`, { text: 'second' })).status, 202)
  await setImmediate()
  assert.equal(registry.lastPrompt, 'second')
  assert.equal(registry.renamed.length, 1)
})
