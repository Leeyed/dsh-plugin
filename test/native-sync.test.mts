import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { copyFixtureRuntime, fixtureHome } from './fixture-runtime.mts'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { nativeId } from '../server/native-history.mjs'

type Message = {role:string; text:string}
type Snapshot = {messages:Message[]; observedAgentStatus?:string; busy?:boolean; capabilities?:{readOnly:boolean}}
type NativeRecord = Snapshot & {id:string; remoteId:string; engine:string; cwd:string; updatedAt:number;
  nativeParent?:string; parentId?:string; nativeTitle?:string; status?:string; resumable?:boolean; agentId?:string}
type Resume = {resumeId:string; context:string[]}
type View = Snapshot & {id:string; title:string; parentId?:string; nativeConflict?:boolean;
  metrics:{outputTokens:number}; agents:{remoteId:string; status:string}[]}
type Sync = {status:string}
type List = {sessions:{id:string}[]}
type Reply<T> = {status:number; data:T & {error?:string}}
type Request = Readable & {url:string; method:string; headers:Record<string,string>}
type Response = EventEmitter & {writeHead(code:number):void; write(chunk:string):void; end(body:string):void}
type Dispatch = (req:Request, res:Response) => Promise<void>
type Dispose = () => void | Promise<void>
type Apply = (ctx:{effect(fn:()=>Dispose):void; connection:{admit():{peer:{principal:{kind:'owner'}}}};
  webServer:{register(route:{handler:Dispatch}):()=>void}}) => void

test('web and imported sessions synchronize terminal history and resume the same native conversation', async t => {
  const { temp, store, defer } = await fixtureHome(t, 'dchat-native-sync-')

  const remoteId = randomUUID()
  const id = nativeId('agy', remoteId)
  const initialMessages = [
    { role: 'user', text: 'first prompt' },
    { role: 'assistant', text: 'first answer' },
  ]
  const entry = {
    id,
    remoteId,
    engine: 'agy',
    cwd: temp,
    title: 'Initial Title',
    nativeTitle: 'Initial Title',
    createdAt: 1000,
    updatedAt: 2000,
    archived: false,
    messages: initialMessages,
    metrics: { inputTokens: 10, outputTokens: 20 },
  }

  await mkdir(join(store, 'workspace-state'), { recursive: true })
  await copyFixtureRuntime(temp)

  await writeFile(join(temp, 'server', 'native-history.mjs'), `
    export { nativeId, nativeUuid, openNativeDatabase } from ${JSON.stringify(new URL('../server/native-history.mjs', import.meta.url).href)}
    export const entries = new Map(${JSON.stringify([[id, entry]])})
    export const scopedEntries = new Map()
    export const nativeCatalog = () => ({
      async find(engine, remoteId) { return [...entries.values()].findLast(e => e.engine === engine && e.remoteId === remoteId) },
      async findInDirectory(engine, remoteId, directory) { return directory ? scopedEntries.get(directory + '/' + remoteId) : [...entries.values()].find(e => e.engine === engine && e.remoteId === remoteId) },
      async list() { return new Map(entries) },
      async refreshEngine() {},
      async children(engine, remoteId) { return [...entries.values()].filter(e => e.engine === engine && e.nativeParent === remoteId) },
      async metrics(item) { return item.metrics },
      async messages(item) { return item.messages ?? [] },
    })
  `)
  await writeFile(join(temp, 'registry.mjs'), `
    import { entries } from './server/native-history.mjs'
    export const resumed = []
    export let settlePrompt
    async function start({ resumeId, emit }) {
      const context = [...entries.values()].find(row => row.remoteId === resumeId)?.messages.map(m => m.text) || []
      resumed.push({ resumeId, context })
      return {
        id: resumeId,
        options: [],
        async close() {},
        async configure() { return [] },
        prompt(text) {
          if (text === 'what was the word?') emit('update', { update: { sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: context.find(value => value.startsWith('remember '))?.slice(9) || 'unknown' } } })
          const p = Promise.withResolvers()
          settlePrompt = p.resolve
          return p.promise
        },
      }
    }
    const agy = { id: 'agy', label: 'Antigravity', start }
    const claude = { id: 'claude', start, history: { messages: entry => entry.messages } }
    const engines = new Map([[agy.id, agy], [claude.id, claude], ['codex', { id: 'codex', start }]])
    export const createEngineRegistry = () => ({
      ready: Promise.resolve(),
      has: key => engines.has(key),
      get: key => engines.get(key),
      list: () => [...engines.values()],
    })
  `)

  const { apply }: {apply:Apply} = await import(pathToFileURL(join(temp, 'index.mjs')).href)
  const historyMod: {entries:Map<string,NativeRecord>; scopedEntries:Map<string,NativeRecord>} =
    await import(pathToFileURL(join(temp, 'server', 'native-history.mjs')).href)
  const registry: {resumed:Resume[]; settlePrompt(result:{stopReason:string}):void} =
    await import(pathToFileURL(join(temp, 'registry.mjs')).href)
  const webId = randomUUID()
  const claudeRemote = randomUUID()
  const webMessage = { role: 'user', text: 'from web', attachments: [{ name: 'image.png' }] }
  const webRecord = { id: webId, engine: 'claude', remoteId: claudeRemote, cwd: temp, title: 'Web',
    updatedAt: 1000, messages: [webMessage], options: [], capabilities: [], queue: [] }
  await writeFile(join(store, webId + '.json'), JSON.stringify(webRecord))
  const terminalEntry = { ...entry, engine: 'claude', remoteId: claudeRemote, file: join(temp, 'claude.jsonl'), updatedAt: 1000,
    messages: [webMessage, { role: 'user', text: 'terminal follow-up' }] }
  await writeFile(terminalEntry.file, 'first append')
  historyMod.entries.set(nativeId('claude', claudeRemote), terminalEntry)
  const originalCodexThread = randomUUID()
  const switchedCodexId = nativeId('codex', originalCodexThread)
  const currentCodexThread = randomUUID()
  const currentCodexId = nativeId('codex', currentCodexThread)
  const currentCodexMessages = [...initialMessages, { role: 'user', text: 'current thread prompt' },
    { role: 'assistant', text: 'current thread answer' }]
  await writeFile(join(store, switchedCodexId + '.json'), JSON.stringify({
    ...webRecord, id: switchedCodexId, remoteId: currentCodexThread, engine: 'codex',
    previousRemoteIds: [originalCodexThread], imported: true, hasWebTurns: true, messages: initialMessages,
  }))
  historyMod.entries.set(switchedCodexId, { ...entry, engine: 'codex', id: switchedCodexId, remoteId: originalCodexThread,
    messages: [{ role: 'user', text: 'unrelated continuation in original CLI thread' }] })
  historyMod.entries.set(currentCodexId, { ...entry, engine: 'codex', id: currentCodexId, remoteId: currentCodexThread,
    nativeParent: originalCodexThread, parentId: switchedCodexId, nativeTitle: 'Current Codex title', messages: currentCodexMessages })
  const repairedId = randomUUID(), repairedRemote = randomUUID()
  const turn = (n: number, skew = 0) => [
    { role: 'user', text: 'continue', timestamp: 1800000000000 + n * 60000 + skew },
    { role: 'assistant', text: `answer ${n}`, timestamp: 1800000010000 + n * 60000, completedAt: 1800000010000 + n * 60000 },
  ]
  const before = [...initialMessages, ...turn(1), ...turn(2)]
  const after = [{ ...turn(6)[0], queueItemId: 'saved' }, ...turn(6).slice(1)]
  const inserted = [...turn(3), turn(4)[0], { ...turn(4)[1], interrupted: true }, ...turn(5)]
  const repairedEntry = { ...entry, engine: 'codex', id: nativeId('codex', repairedRemote), remoteId: repairedRemote,
    messages: [...turn(0), ...turn(1, 90), ...turn(2, 90), ...inserted, ...turn(6, 90)] }
  historyMod.entries.set(repairedEntry.id, repairedEntry)
  await writeFile(join(store, repairedId + '.json'), JSON.stringify({
    ...webRecord, id: repairedId, remoteId: repairedRemote, engine: 'codex', previousRemoteIds: [randomUUID()],
    hasWebTurns: true, messages: [...before, ...after],
  }))
  const saved: Record<string, string> = {}
  const isolated = 'isolated-fixture'
  const remoteByEngine: Record<string, Pick<typeof entry,'remoteId'|'updatedAt'|'messages'>> = {}
  for (const key of ['codex', 'agy', 'isolated']) {
    const engine = key === 'isolated' ? 'agy' : key
    const rid = randomUUID()
    const local = randomUUID()
    const entry = { id: nativeId(engine, rid), remoteId: rid, engine, updatedAt: 2200, cwd: temp,
      messages: [...initialMessages, { role: 'user', text: 'remember hazelnut' }, { role: 'assistant', text: 'stored' }] }
    saved[key] = local
    remoteByEngine[key] = entry
    if (key === 'isolated') {
      const directory = join(store, 'profiles', 'agy', isolated, '.gemini', 'antigravity-cli')
      historyMod.scopedEntries.set(directory + '/' + rid, entry)
      historyMod.entries.set(entry.id, { ...entry, messages: [{ role: 'user', text: 'wrong account' }] })
    } else historyMod.entries.set(entry.id, entry)
    await writeFile(join(store, local + '.json'), JSON.stringify({ ...webRecord, id: local, engine, remoteId: rid,
      messages: initialMessages, ...(key === 'isolated' ? { profileId: 'default', agyHistoryProfileId: isolated } : {}) }))
  }
  await writeFile(join(store, 'profiles.json'), JSON.stringify({ agy: { list: [{ id: isolated, kind: 'isolated', name: 'Work' }] } }))
  const firstMount = mount(apply)
  try {
    const view = await firstMount.call('GET', '/' + repairedId)
    assert.equal(view.data.nativeConflict, false)
    assert.deepEqual(view.data.messages, [...before, ...inserted, ...after])
  } finally { await firstMount.dispose() }
  historyMod.entries.delete(repairedEntry.id)
  const { call, openEvents, dispose } = mount(apply)
  defer(dispose)

  await t.test('a switched Codex thread recovers missing terminal turns between web turns and follows the next append', async () => {
    const path = '/' + repairedId
    const view = await call('GET', path)
    assert.equal(view.data.nativeConflict, false)
    assert.deepEqual(view.data.messages, [...before, ...inserted, ...after])
    historyMod.entries.set(repairedEntry.id, repairedEntry)
    assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'current')
    repairedEntry.messages.push(...turn(7))
    repairedEntry.updatedAt++
    assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'synced')
    assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'current')
    assert.deepEqual((await call('GET', path)).data.messages, [...before, ...inserted, ...after, ...turn(7)])
  })

  await t.test('a switched Codex import merges the current native thread without becoming its own child', async () => {
    const view = await call('GET', '/' + switchedCodexId)
    assert.equal(view.status, 200)
    assert.equal(view.data.id, switchedCodexId)
    assert.deepEqual(view.data.messages, currentCodexMessages)
    assert.equal(view.data.parentId, undefined)
    assert.equal(view.data.title, 'Current Codex title')
    assert.equal((await call('GET', '/' + currentCodexId)).data.id, switchedCodexId)
    const rows = (await call('GET')).data.sessions
    assert.equal(rows.filter(row => [switchedCodexId, currentCodexId].includes(row.id)).length, 1)
    assert.ok(rows.some(row => row.id === switchedCodexId))
    assert.deepEqual((await call('POST', `/${switchedCodexId}/native-preview`)).data.messages, currentCodexMessages)
  })

  await t.test('Claude sees changes before the catalog clock advances and never replaces a divergent CLI branch', async () => {
    const path = '/' + webId
    assert.deepEqual((await call('GET', path)).data.messages, terminalEntry.messages)
    const live: Snapshot[] = [], ended: Snapshot[] = []
    for (const snapshots of [live, ended]) {
      const first = Promise.withResolvers<void>()
      const viewer = openEvents(webId, event => {
        if (event.type !== 'snapshot') return
        snapshots.push(event.data)
        first.resolve()
      })
      defer(viewer.close)
      await first.promise
      if (snapshots === ended) viewer.end()
    }
    terminalEntry.messages.push({ role: 'assistant', text: 'terminal reply' })
    await writeFile(terminalEntry.file, 'second append')
    const saved = terminalEntry.messages
    for (let i = 0; i < 2; i++) assert.deepEqual((await call('GET', path)).data.messages, saved)
    assert.deepEqual(live.at(-1)?.messages, saved)
    assert.equal(ended.length, 1, 'an ended response may still be waiting for the close event')
    terminalEntry.messages = [webMessage, { role: 'user', text: 'different branch' }]
    await writeFile(terminalEntry.file, 'branch')
    assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'conflict')
    assert.deepEqual((await call('GET', path)).data.messages, saved)
  })

  for (const key of ['codex', 'agy', 'isolated']) {
    const path = '/' + saved[key]
    const terminal = remoteByEngine[key]
    if (key !== 'isolated') {
      const additions = terminal.messages.splice(2)
      const stream = openEvents(saved[key])
      defer(stream.close)
      await new Promise(resolve => setTimeout(resolve, 30))
      // A pre-existing adapter loaded the old context.
      if (key === 'codex') await call('POST', path + '/configure', { id: 'fixture', value: 'fixture' })
      terminal.messages.push(...additions)
      terminal.updatedAt++
    }
    assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'synced')
    const loaded = await call('GET', path)
    assert.equal(loaded.status, 200, key + ': ' + loaded.data.error)
    assert.deepEqual(loaded.data.messages, terminal.messages)
    assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'current')
    if (key === 'isolated') {
      historyMod.scopedEntries.clear()
      assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'unavailable')
      assert.equal((await call('POST', `${path}/native-preview`)).status, 404)
      continue
    }
    assert.equal((await call('POST', path + '/prompt', { text: 'what was the word?' })).status, 202)
    const resumed = registry.resumed.at(-1)
    assert.ok(resumed)
    assert.equal(resumed.resumeId, terminal.remoteId)
    assert.ok(resumed.context.includes('remember hazelnut'))
    assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'busy')
    registry.settlePrompt({ stopReason: 'end_turn' })
    await new Promise<void>(resolve => setImmediate(resolve))
    terminal.messages = [{ role: 'user', text: 'separate branch' }]
    terminal.updatedAt++
    assert.equal((await call('POST', `${path}/sync-native`)).data.status, 'conflict')
    assert.equal((await call('GET', path)).data.nativeConflict, true)
    assert.equal((await call('GET', path)).data.messages.at(-1)?.text, 'hazelnut')
    assert.deepEqual((await call('POST', `${path}/native-preview`)).data.messages, terminal.messages)
  }

  await t.test('a read-only child opened before its parent observes status without taking control', async () => {
    const parent = randomUUID(), agentId = 'worker', remoteId = `${parent}/${agentId}`
    const id = nativeId('claude', remoteId)
    const child = { ...entry, engine:'claude', id, remoteId, agentId, nativeParent:parent, resumable:false }
    historyMod.entries.set(id, child)
    assert.equal((await call('GET', '/' + id)).data.observedAgentStatus, 'unknown')
    historyMod.entries.set(id, { ...child, status:'running' })
    const {data} = await call('GET', '/' + id)
    assert.equal(data.observedAgentStatus, 'running')
    assert.equal(data.busy, false)
    assert.equal(data.capabilities?.readOnly, true)
    for (const action of ['cancel','prompt']) assert.equal((await call('POST', `/${id}/${action}`, {text:'no'})).status, 409)
    historyMod.entries.set(id, { ...child, status:'completed' })
    const received = Promise.withResolvers<Snapshot>()
    const stream = openEvents(id, e => { if (e.type === 'snapshot') received.resolve(e.data) })
    try { assert.equal((await received.promise).observedAgentStatus, 'completed') } finally { stream.close() }
  })

  await t.test('an empty AGY primary view retries a changed fallback log without a summary timestamp change', async () => {
    const remoteId = randomUUID(), id = nativeId('agy',remoteId)
    const file = join(temp, 'conversation_summaries.db')
    const logs = join(temp,'brain',remoteId,'.system_generated','logs')
    await mkdir(logs,{recursive:true})
    await writeFile(join(logs,'transcript_full.jsonl'),'invalid')
    const short = join(logs,'transcript.jsonl')
    await writeFile(short,'initial')
    const primary = {...entry,id,remoteId,file,messages:[]}
    historyMod.entries.set(id,primary)
    assert.deepEqual((await call('GET','/'+id)).data.messages,[])
    await writeFile(short,'a stable transcript')
    historyMod.entries.set(id,{...primary,messages:initialMessages})
    assert.deepEqual((await call('GET','/'+id)).data.messages,initialMessages)
    await writeFile(short,'a stable transcript plus another step')
    const messages = [...initialMessages,{role:'assistant',text:'next'}]
    historyMod.entries.set(id,{...primary,messages})
    assert.deepEqual((await call('GET','/'+id)).data.messages,messages)
  })

  await t.test('open AGY child streams new transcript messages while its summary timestamp is unchanged', async t => {
    const remoteId = randomUUID()
    const childId = nativeId('agy', remoteId)
    const file = join(temp, 'conversation_summaries.db')
    const logs = join(temp, 'brain', remoteId, '.system_generated', 'logs')
    await mkdir(logs, { recursive: true })
    const transcript = join(logs, 'transcript_full.jsonl')
    await writeFile(transcript, 'initial')
    const child = { ...entry, id: childId, remoteId, parentId: id, nativeParent: entry.remoteId, file,
      messages: [{ role: 'user', text: 'start' }] }
    historyMod.entries.set(childId, child)
    const parentView = await call('GET', '/' + id)
    assert.equal(parentView.data.agents.find(row => row.remoteId === remoteId)?.status, 'unknown')
    const snapshots: Snapshot[] = []
    t.mock.timers.enable({ apis: ['setInterval'] })
    const statuses: string[] = []
    const stream = openEvents(childId, event => {
      if (event.type === 'snapshot') snapshots.push(event.data)
      if (event.type === 'observedAgentStatus') statuses.push(event.data)
    })
    try {
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(snapshots.at(-1)?.messages.length, 1)
      assert.equal(snapshots.at(-1)?.observedAgentStatus, 'unknown')
      assert.equal(snapshots.at(-1)?.capabilities?.readOnly, false)
      historyMod.entries.set(childId, { ...child, status:'running' })
      t.mock.timers.tick(5000)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.deepEqual(statuses, ['running'])
      assert.equal(snapshots.length, 1)
      child.messages = [...child.messages, { role: 'assistant', text: 'still working' }]
      historyMod.entries.set(childId, { ...child, status:'running' })
      await writeFile(transcript, 'initial plus another step')
      t.mock.timers.tick(5000)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.equal(snapshots.at(-1)?.messages.at(-1)?.text, 'still working')
      assert.equal(snapshots.at(-1)?.observedAgentStatus, 'running')
      assert.equal(snapshots.at(-1)?.busy, false)
      historyMod.entries.set(childId, { ...child, status:'completed' })
      t.mock.timers.tick(5000)
      await new Promise(resolve => setTimeout(resolve, 25))
      assert.deepEqual(statuses, ['running', 'completed'])
      assert.equal((await call('GET', '/' + id)).data.agents.find(row => row.remoteId === remoteId)?.status, 'completed')
      assert.ok(!registry.resumed.some(row => row.resumeId === remoteId))
    } finally { stream.close() }
  })

  const first = await call('GET', `/${id}`)
  assert.equal(first.status, 200)
  assert.equal(first.data.messages.length, 2)

  const stream = openEvents(id)
  defer(stream.close)
  await new Promise(resolve => setTimeout(resolve, 40))

  // Simulate terminal AGY adding a new turn while the DSH adapter is open.
  const updatedEntry = {
    ...entry,
    updatedAt: 3000,
    nativeTitle: 'Updated Title',
    messages: [
      ...initialMessages,
      { role: 'user', text: 'terminal follow-up' },
      { role: 'assistant', text: 'terminal response' },
    ],
    metrics: { inputTokens: 30, outputTokens: 40 },
  }
  historyMod.entries.set(id, updatedEntry)

  const reloaded = await call('GET', `/${id}`)
  assert.equal(reloaded.status, 200)
  assert.equal(reloaded.data.messages.length, 4)
  assert.equal(reloaded.data.messages.at(-1)?.text, 'terminal response')
  assert.equal(reloaded.data.metrics.outputTokens, 40)
  assert.equal(reloaded.data.title, 'Updated Title')

  // Once a web turn occurs (hasWebTurns = true), native updates must not overwrite web messages.
  assert.equal((await call('POST', `/${id}/prompt`, { text: 'web prompt' })).status, 202)
  registry.settlePrompt({ stopReason: 'end_turn' })
  await new Promise<void>(resolve => setImmediate(resolve))

  historyMod.entries.set(id, {
    ...updatedEntry,
    updatedAt: 4000,
    messages: [{ role: 'user', text: 'stale overwrite' }],
  })
  const afterWeb = await call('GET', `/${id}`)
  assert.equal(afterWeb.status, 200)
  assert.equal(afterWeb.data.messages.some(m => m.text === 'web prompt'), true)
  assert.equal(afterWeb.data.messages.some(m => m.text === 'stale overwrite'), false)
})

function mount(apply:Apply) {
  const hooks: {dispatch?:Dispatch; dispose?:Dispose} = {}
  apply({
    effect(fn) { hooks.dispose = fn() },
    connection: { admit() { return { peer: { principal: { kind: 'owner' } } } } },
    webServer: { register(route) { hooks.dispatch = route.handler; return () => {} } },
  })
  const {dispatch,dispose} = hooks
  assert.ok(dispatch && dispose)
  function call(method:'GET'): Promise<Reply<List>>
  function call(method:'GET', suffix:string): Promise<Reply<View>>
  function call(method:'POST', suffix:`${string}/native-preview`): Promise<Reply<Snapshot>>
  function call(method:'POST', suffix:`${string}/sync-native`): Promise<Reply<Sync>>
  function call(method:'POST', suffix:string, body?:object): Promise<Reply<unknown>>
  async function call(method:string, suffix = '', body?:object) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      url: '/api/direct-chat/sessions' + suffix, method, headers: { 'content-type': 'application/json' },
    })
    let status: number | undefined, data: unknown
    const res = Object.assign(new EventEmitter(), {
      writeHead(code:number) { status = code },
      write() {},
      end(str:string) { data = str && JSON.parse(str) },
    })
    assert.ok(dispatch)
    await dispatch(req, res)
    assert.ok(status)
    return {status,data}
  }
  return {
    dispose, call,
    openEvents(id:string, onEvent?:(event:{type:'snapshot';data:Snapshot}|{type:'observedAgentStatus';data:string})=>void) {
      const req = Object.assign(Readable.from([]), {
        url: `/api/direct-chat/sessions/${id}/events`,
        method: 'GET',
        headers: {},
      })
      const res = Object.assign(new EventEmitter(), {
        writeHead() {},
        write(chunk:string) { if (chunk.startsWith('data: ')) onEvent?.(JSON.parse(chunk.slice(6))) },
        writableEnded: false,
        end() { this.writableEnded = true },
      })
      void dispatch(req, res)
      return { end() { res.end() }, close() { res.emit('close') } }
    },
  }
}
