import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { nativeId } from '../server/native-history.mjs'
import { sendDirectoryDownload } from '../server/workspace-archive.mjs'
import { copyFixtureRuntime } from './fixture-runtime.mts'

type FixtureRequest = Readable & { url: string; method: string; headers: { cookie: string } }
type FixtureResponse = EventEmitter & { writeHead(status: number): void; write(): void; end(str?: string): void }
type Dispatch = (req: FixtureRequest, res: FixtureResponse) => Promise<void>
type Dispose = () => void | Promise<void>
type Apply = (ctx: {
  effect(fn: () => Dispose): void
  connection: { admit(req: FixtureRequest): { peer: { principal: { kind: 'owner' } } } | { rejection: 401 } }
  webServer: { register(route: { handler: Dispatch }): () => void }
}) => void
type FixtureRegistry = {
  archivedCalls: { remoteId: string; archived: boolean }[]
  settleTurn(result: { stopReason: 'cancelled' }): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sessionRows(data: unknown) {
  assert(isRecord(data) && Array.isArray(data.sessions) && data.sessions.every(isRecord))
  return data.sessions
}

test('workspace download permits a ..notes directory but not a parent path', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dchat-archive-path-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '..notes'))
  const response = new ServerResponse(new IncomingMessage(new Socket()))
  await sendDirectoryDownload(response, root, '..notes', { headersOnly: true })
  assert.equal(response.statusCode, 200)
  assert.equal(response.writableEnded, true)
  await assert.rejects(sendDirectoryDownload(new ServerResponse(new IncomingMessage(new Socket())), root, '..',
    { headersOnly: true }), { status: 403 })
})

test('workspace download still excludes ..notes inside the private root', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dchat-archive-private-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const privateRoot = join(root, 'private')
  await mkdir(join(privateRoot, '..notes'), { recursive: true })
  const response = new ServerResponse(new IncomingMessage(new Socket()))
  await assert.rejects(sendDirectoryDownload(response, root, 'private/..notes', { privateRoot, headersOnly: true }), { status: 403 })
})

test('workspace archive archives idle archivable sessions for the target cwd and refreshes each engine once', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dchat-ws-archive-'))
  const store = join(temp, 'direct-chat')
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  t.after(async () => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(temp, { recursive: true, force: true })
  })

  const targetDir = join(temp, 'target-project')
  const otherDir = join(temp, 'other-project')
  await mkdir(targetDir, { recursive: true })
  await mkdir(otherDir, { recursive: true })

  const mkRecord = (engine: string, cwd: string, overrides: {
    id?: string; archived?: boolean; imported?: boolean; previousRemoteIds?: string[]
  } = {}) => {
    const id = randomUUID()
    return {
      id,
      engine,
      remoteId: randomUUID(),
      cwd,
      title: id,
      messages: [{ role: 'user', text: 'fixture' }],
      options: [],
      ...overrides,
    }
  }
  const mkIndexed = (r: ReturnType<typeof mkRecord>, extra: {
    archived?: boolean; title?: string; nativeTitle?: string; nativeParent?: string; parentId?: string
  } = {}) => ({
    ...r,
    id: nativeId(r.engine, r.remoteId),
    parentId: undefined,
    ...extra,
  })

  const s1 = mkRecord('codex', targetDir)
  const s2 = mkRecord('codex', targetDir)
  const busy = mkRecord('codex', targetDir)
  const unsupported = mkRecord('claude', targetDir)
  const alreadyArchived = mkRecord('codex', targetDir, { archived: true })
  const other = mkRecord('codex', otherDir)
  // Opened handoff target whose native Codex thread never existed.
  const orphan = mkRecord('codex', targetDir)
  const nativeOnly = mkIndexed(mkRecord('codex', targetDir))
  const previousThread = randomUUID()
  const originalThread = randomUUID()
  const switched = mkRecord('codex', targetDir, {
    id: nativeId('codex', originalThread), imported: true, previousRemoteIds: [originalThread, previousThread],
  })

  const nativeRows = [
    mkIndexed(s1),
    mkIndexed(s2),
    mkIndexed(busy),
    mkIndexed(unsupported),
    mkIndexed(alreadyArchived, { archived: true }),
    mkIndexed(other),
    nativeOnly,
    mkIndexed(switched, { title: 'Current thread', nativeTitle: 'Current thread', nativeParent: previousThread,
      parentId: nativeId('codex', previousThread) }),
    mkIndexed({ ...switched, remoteId: previousThread }, { archived: false }),
    mkIndexed({ ...switched, remoteId: originalThread }, { archived: true, nativeTitle: 'Original thread' }),
  ]

  await mkdir(join(store, 'workspace-state'), { recursive: true })
  for (const item of [s1, s2, busy, unsupported, alreadyArchived, other, switched, orphan]) {
    await writeFile(join(store, item.id + '.json'), JSON.stringify(item))
  }
  await copyFixtureRuntime(temp)

  await writeFile(join(temp, 'server', 'native-history.mjs'), `
    export { nativeId, nativeUuid, openNativeDatabase } from ${JSON.stringify(new URL('../server/native-history.mjs', import.meta.url).href)}
    export const entries = new Map(${JSON.stringify(nativeRows.map(row => [row.id, row]))})
    export const refreshCalls = []
    export const nativeCatalog = () => ({
      async list() { return new Map(entries) },
      async refreshEngine(engine) { refreshCalls.push(engine) },
      async findInDirectory(engine, remoteId) { return [...entries.values()].find(row => row.engine === engine && row.remoteId === remoteId) },
      async children() { return [] },
      async metrics() {},
      async messages(entry) { return entry.messages },
    })
  `)
  await writeFile(join(temp, 'registry.mjs'), `
    import { entries } from './server/native-history.mjs'
    import { engine as codexEngine } from ${JSON.stringify(new URL('../engines/codex.mjs', import.meta.url).href)}
    export let settleTurn
    export const archivedCalls = []
    async function start({ resumeId }) {
      return {
        id: resumeId, options: [], async close() {},
        prompt() {
          const result = Promise.withResolvers()
          settleTurn = result.resolve
          return result.promise
        },
      }
    }
    const codex = {
      id: 'codex', label: 'Codex', start, terminalResumeArgs:codexEngine.terminalResumeArgs,
      history: {
        async list({ remoteId }) { return [...entries.values()].filter(row => row.engine === 'codex' && row.remoteId === remoteId) },
      },
      async setArchived({ remoteId, archived }) {
        archivedCalls.push({ remoteId, archived })
        for (const row of entries.values()) {
          if (row.engine === 'codex' && row.remoteId === remoteId) row.archived = archived
        }
      },
    }
    const claude = { id: 'claude', label: 'Claude Code', start }
    const engines = new Map([[codex.id, codex], [claude.id, claude]])
    export const createEngineRegistry = () => ({
      ready: Promise.resolve(),
      has: id => engines.has(id),
      get: id => engines.get(id),
      list: () => [...engines.values()],
    })
  `)

  const { apply }: { apply: Apply } = await import(pathToFileURL(join(temp, 'index.mjs')).href)
  const registry: FixtureRegistry = await import(pathToFileURL(join(temp, 'registry.mjs')).href)
  const historyMod: { refreshCalls: string[]; entries: Map<string, typeof nativeOnly> } = await import(pathToFileURL(join(temp, 'server', 'native-history.mjs')).href)
  const { call, dispose } = mount(apply)
  t.after(dispose)

  assert.equal((await call('POST', '/workspaces/archive', { cwd: targetDir }, false)).status, 401)
  assert.equal((await call('POST', '/workspaces/archive', { cwd: 123 })).status, 400)

  const before = sessionRows((await call('GET', '/sessions')).data)
  assert.equal(before.find(row => row.id === switched.id)?.title, 'Current thread')
  assert.equal(before.find(row => row.id === switched.id)?.resumeCommand, `codex resume ${switched.remoteId}`)
  assert.equal(before.find(row => row.id === orphan.id)?.resumeCommand, undefined)
  assert.equal(before.find(row => row.id === switched.id)?.archived, false)
  assert.equal(before.some(row => row.id === nativeId('codex', previousThread)), false)
  assert.equal(before.some(row => row.id === nativeId('codex', switched.remoteId)), false)

  assert.equal((await call('POST', `/sessions/${busy.id}/prompt`, { text: 'running' })).status, 202)
  const result = await call('POST', '/workspaces/archive', { cwd: targetDir })
  assert.equal(result.status, 200)
  assert(isRecord(result.data) && Array.isArray(result.data.archivedIds))
  assert.deepEqual(new Set(result.data.archivedIds), new Set([s1.id, s2.id, nativeOnly.id, switched.id, orphan.id]))
  assert.equal(result.data.skippedActive, 1)
  assert.equal(result.data.skippedUnsupported, 1)
  assert.deepEqual(historyMod.refreshCalls, ['codex'])
  assert.equal(registry.archivedCalls.length, 4)
  assert.ok(registry.archivedCalls.some(call => call.remoteId === switched.remoteId))
  const excluded: string[] = [originalThread, previousThread, orphan.remoteId]
  assert.ok(!registry.archivedCalls.some(call => excluded.includes(call.remoteId)))

  const rows = sessionRows((await call('GET', '/sessions')).data)
  assert.equal(rows.find(r => r.id === s1.id)?.archived, true)
  assert.equal(rows.find(r => r.id === s2.id)?.archived, true)
  assert.equal(rows.find(r => r.id === nativeOnly.id)?.archived, true)
  assert.equal(rows.find(r => r.id === busy.id)?.archived, false)
  assert.equal(rows.find(r => r.id === unsupported.id)?.archived, false)
  assert.equal(rows.find(r => r.id === other.id)?.archived, false)
  assert.equal(rows.find(r => r.id === switched.id)?.archived, true)
  assert.equal(rows.find(r => r.id === orphan.id)?.archived, true)
  assert.equal(rows.find(r => r.id === orphan.id)?.archiveMode, 'local')
  assert.equal(rows.find(r => r.id === orphan.id)?.canNativeArchive, false)
  const recovered = mkIndexed(orphan, { archived:false })
  historyMod.entries.set(recovered.id, recovered)
  const restoredIndex = sessionRows((await call('GET', '/sessions')).data).find(r => r.id === orphan.id)
  assert.equal(restoredIndex?.archiveMode, 'legacy')
  assert.equal(restoredIndex?.canNativeArchive, true)
  historyMod.entries.delete(recovered.id)

  const restoreOrphan = await call('POST', `/sessions/${orphan.id}/archive`, { archived: false })
  assert.equal(restoreOrphan.status, 200)
  assert.equal(registry.archivedCalls.length, 4)
  assert.equal(sessionRows((await call('GET', '/sessions')).data).find(r => r.id === orphan.id)?.archived, false)

  const restore = await call('POST', `/sessions/${nativeId('codex', previousThread)}/archive`, { archived: false })
  assert.equal(restore.status, 200)
  assert.deepEqual(restore.data, { id: switched.id, archived: false })
  assert.deepEqual(registry.archivedCalls.at(-1), { remoteId: switched.remoteId, archived: false })

  registry.settleTurn({ stopReason: 'cancelled' })
  await new Promise(resolve => setImmediate(resolve))
})

test('engines with localArchive archive and restore locally in DSH without touching native CLI storage', async t => {
  const { default: claudeEngine } = await import('../engines/claude.mjs')
  assert.equal(claudeEngine.localArchive, true)

  const temp = await mkdtemp(join(tmpdir(), 'dchat-local-archive-'))
  const store = join(temp, 'direct-chat')
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  t.after(async () => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(temp, { recursive: true, force: true })
  })

  const targetDir = join(temp, 'claude-project')
  await mkdir(targetDir, { recursive: true })
  await mkdir(join(store, 'workspace-state'), { recursive: true })

  const remoteId = randomUUID()
  const webSession = {
    id: randomUUID(),
    engine: 'claude',
    remoteId,
    cwd: targetDir,
    title: 'Claude web session',
    messages: [{ role: 'user', text: 'hello' }],
    options: [],
  }
  const terminalOnlyRemoteId = randomUUID()
  const terminalOnly = {
    id: nativeId('claude', terminalOnlyRemoteId),
    engine: 'claude',
    remoteId: terminalOnlyRemoteId,
    cwd: targetDir,
    title: 'Claude terminal session',
    messages: [{ role: 'user', text: 'terminal' }],
    options: [],
    archived: false,
  }
  await writeFile(join(store, webSession.id + '.json'), JSON.stringify(webSession))
  await copyFixtureRuntime(temp)

  await writeFile(join(temp, 'server', 'native-history.mjs'), `
    export { nativeId, nativeUuid, openNativeDatabase } from ${JSON.stringify(new URL('../server/native-history.mjs', import.meta.url).href)}
    export const entries = new Map(${JSON.stringify([
      [nativeId('claude', remoteId), { ...webSession, id: nativeId('claude', remoteId), archived: false }],
      [terminalOnly.id, terminalOnly],
    ])})
    export const refreshCalls = []
    export const nativeCatalog = () => ({
      async list() { return new Map(entries) },
      async refreshEngine(engine) { refreshCalls.push(engine) },
      async findInDirectory(engine, remoteId) { return [...entries.values()].find(row => row.engine === engine && row.remoteId === remoteId) },
      async children() { return [] },
      async metrics() {},
      async messages(entry) { return entry.messages },
    })
  `)
  await writeFile(join(temp, 'registry.mjs'), `
    const claude = { id: 'claude', label: 'Claude Code', localArchive: true, async start() { throw new Error('unused') } }
    const engines = new Map([[claude.id, claude]])
    export const createEngineRegistry = () => ({
      ready: Promise.resolve(),
      has: id => engines.has(id),
      get: id => engines.get(id),
      list: () => [...engines.values()],
    })
  `)

  const { apply }: { apply: Apply } = await import(pathToFileURL(join(temp, 'index.mjs')).href)
  const historyMod: { refreshCalls: string[] } = await import(pathToFileURL(join(temp, 'server', 'native-history.mjs')).href)
  const mounted = mount(apply)
  t.after(() => mounted.dispose())

  const initial = sessionRows((await mounted.call('GET', '/sessions')).data)
  const webRow = initial.find(r => r.id === webSession.id)
  const termRow = initial.find(r => r.id === terminalOnly.id)
  assert(webRow && termRow)
  assert.equal(webRow.archiveMode, 'local')
  assert.equal(webRow.canNativeArchive, false)
  assert.equal(termRow.archiveMode, 'local')

  assert.equal((await mounted.call('POST', `/sessions/${webSession.id}/pin`, { pinned: true })).status, 200)
  const archived = await mounted.call('POST', `/sessions/${webSession.id}/archive`, { archived: true })
  assert.equal(archived.status, 200)
  assert.deepEqual(archived.data, { id: webSession.id, archived: true, archiveMode: 'local' })
  assert.deepEqual(historyMod.refreshCalls, [])

  const afterSingle = sessionRows((await mounted.call('GET', '/sessions')).data)
  const webAfter = afterSingle.find(r => r.id === webSession.id)
  assert(webAfter)
  assert.equal(webAfter.archived, true)
  assert.equal(webAfter.pinned, false)
  assert.equal(webAfter.archiveMode, 'local')

  // Bulk workspace archive should also archive remaining local-archive sessions without calling refreshEngine.
  const bulk = await mounted.call('POST', '/workspaces/archive', { cwd: targetDir })
  assert.equal(bulk.status, 200)
  assert(isRecord(bulk.data))
  assert.deepEqual(bulk.data.archivedIds, [terminalOnly.id])
  assert.equal(bulk.data.skippedUnsupported, 0)
  assert.deepEqual(historyMod.refreshCalls, [])

  // Restore works for both web and terminal-only local-archive sessions.
  const restoreWeb = await mounted.call('POST', `/sessions/${webSession.id}/archive`, { archived: false })
  assert.equal(restoreWeb.status, 200)
  assert.deepEqual(restoreWeb.data, { id: webSession.id, archived: false, archiveMode: 'local' })
  const restoreTerm = await mounted.call('POST', `/sessions/${terminalOnly.id}/archive`, { archived: false })
  assert.equal(restoreTerm.status, 200)
  const finalRows = sessionRows((await mounted.call('GET', '/sessions')).data)
  assert.equal(finalRows.find(r => r.id === webSession.id)?.archived, false)
  assert.equal(finalRows.find(r => r.id === terminalOnly.id)?.archived, false)
})

function mount(apply: Apply) {
  const hooks: { dispatch?: Dispatch; dispose?: Dispose } = {}
  apply({
    effect(fn) { hooks.dispose = fn() },
    connection: { admit(req) { return req.headers.cookie ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } } },
    webServer: { register(route) { hooks.dispatch = route.handler; return () => {} } },
  })
  const {dispatch, dispose} = hooks
  assert(dispatch && dispose)
  return {
    dispose,
    async call(method: string, path = '/sessions', body?: object, authenticated = true) {
      const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
        url: '/api/direct-chat' + path,
        method,
        headers: { 'content-type': 'application/json', cookie: authenticated ? 'auth' : '' },
      })
      let status: number | undefined
      let data: unknown
      const res = Object.assign(new EventEmitter(), {
        writeHead(code: number) { status = code },
        write() {},
        end(str?: string) { data = str && JSON.parse(str) },
      })
      await dispatch(req, res)
      return {status, data}
    },
  }
}
