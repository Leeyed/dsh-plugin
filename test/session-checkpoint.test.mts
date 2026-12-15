import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import timers from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { blockSessionWrites, hasSavedSession, savedSession } from './session-db-fixture.mts'
import { createSessionStorage, type SessionRecord } from '../server/session-storage.mjs'
import { createTranscriptView } from '../server/session-transcript.mjs'
import { fixture, last } from './session-account-fixture.mts'

const { setImmediate } = timers

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-checkpoint-'))
  const warnings: string[] = []
  const storage = createSessionStorage(dir, message => warnings.push(message))
  t.after(async () => { await storage.close(); await rm(dir, { recursive:true, force:true }) })
  await storage.restore(new AbortController().signal, () => true)
  const id = randomUUID(), path = join(dir, 'sessions.sqlite')
  const row: SessionRecord = { id, engine:'fourth', cwd:dir, createdAt:1, updatedAt:2, queue:[], messages:[] }
  storage.write(row)
  t.mock.timers.enable({ apis:['setTimeout'] })
  const start = (record = row) => {
    storage.schedule(record.id, () => record)
    t.mock.timers.tick(750)
  }
  const read = async (): Promise<SessionRecord> => JSON.parse(savedSession(dir,id))
  return { dir, path, row, warnings, storage, start, read }
}

test('a new turn shares only matching, settled snapshots without freezing adapter objects', async t => {
  const {row,storage,read} = await setup(t)
  const view = createTranscriptView()
  const tool = { toolCallId:'done', status:'completed', execution:{output:'original'} }
  const reply = { role:'assistant' as const, text:'done', tools:[tool] }
  const dirty = structuredClone(reply)
  const pending = { ...reply, tools:[{toolCallId:'pending',status:'in_progress'}] }
  const routed = { role:'user' as const, text:'first', dshRoutes:[{provider:'fixture',model:'mock',routeMode:'direct' as const}] }
  const current = {role:'user' as const, text:'next'}
  row.messages = [routed,reply,pending,dirty,current]
  storage.write(row)
  const projected = view.messages(row.messages,true)[1]
  assert.ok('activityRef' in projected)
  const query = new URLSearchParams({index:'1',ref:projected.activityRef})
  dirty.tools[0].execution.output = 'not yet saved'
  const sharing = storage.shareSettledHistory(row,view.transfer)
  assert.equal(row.messages[1],reply)
  await sharing
  assert.equal(row.messages[0],routed)
  assert.equal(row.messages[2],pending)
  assert.equal(row.messages[3],dirty)
  assert.equal(row.messages[4],current)
  const shared = row.messages[1]
  assert.notEqual(shared,reply)
  assert.ok(Object.isFrozen(shared) && Object.isFrozen(shared.tools?.[0].execution))
  tool.execution.output = 'adapter reused its object'
  assert.equal(view.detail(row.messages,query).tools?.[0].execution?.output,'original')
  storage.write(row)
  assert.equal((await read()).messages[3].tools?.[0].execution?.output,'not yet saved')
})

test('a superseding transaction stops deferred sharing without touching the new turn', async t => {
  const {row,storage} = await setup(t)
  const history = Array.from({length:100}, () => ({role:'assistant' as const,text:'old'}))
  row.messages = [...history,{role:'user',text:'new'}]
  storage.write(row)
  let transfers = 0
  const sharing = storage.shareSettledHistory(row,() => { transfers++ })
  await setImmediate()
  assert.ok(transfers > 0 && transfers < history.length)
  const before = transfers
  row.messages.push({role:'assistant',text:'streaming'})
  storage.write(row)
  await sharing
  assert.equal(transfers,before)
  assert.equal(row.messages[before],history[before])
  last(row.messages).text += ' more'
})

test('prepared history and failed nested updates cannot be evicted', async t => {
  const {row,storage,path,read} = await setup(t)
  row.messages = Array.from({length:32}, () => ({role:'assistant',text:'saved',tools:[{toolCallId:'task',status:'completed'}]}))
  storage.write(row)
  const pending = storage.prepareHistory(row)
  assert.equal(storage.release(row),false)
  const history = await pending
  assert.ok(history)
  assert.equal(storage.release(row),false)
  history.discard()
  const db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TRIGGER fail BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'write failed'); END`)
    row.messages[1].tools![0].status = 'failed'
    assert.throws(() => storage.write(row),/write failed/)
    assert.equal(storage.release(row),false)
    assert.equal((await read()).messages[1].tools?.[0].status,'completed')
    db.exec('DROP TRIGGER fail')
  } finally { db.close() }
  storage.write(row)
  assert.equal(storage.release(row),true)
  await storage.load(row)
  assert.equal(row.messages[1].tools?.[0].status,'failed')
})

test('all write paths store identical ordered tools once and restore only explicitly packed rows', async t => {
  const { row, storage, dir, start } = await setup(t)
  const marker = randomUUID()
  const tool = { toolCallId:'x', execution:{ output:marker } }
  const steps = [{kind:'thought' as const,text:'before'}, {kind:'tool' as const,tool}]
  const duplicate = {role:'assistant' as const, text:'', tools:[structuredClone(tool)], steps}
  const different = { ...duplicate, tools:[{toolCallId:'x',execution:{output:'different'}}] }
  const legacy = {role:'assistant' as const, text:'', steps}
  row.messages = [{role:'user',text:'x'.repeat(1100000)}, duplicate, different, legacy]
  const verify = async (expected: number) => {
    const data = savedSession(dir,row.id)
    assert.equal(data.split(marker).length - 1, expected)
    assert.equal(JSON.parse(data).messages[1].toolsFromSteps,1)
  }
  storage.write(row)
  await verify(3)
  start()
  await storage.drain()
  await verify(3)
  const prep = await storage.prepareHistory(row)
  assert.ok(prep)
  row.messages.push(duplicate)
  try { storage.write(row, prep) } finally { prep.discard() }
  await verify(4)
  await storage.close()
  const reopened = createSessionStorage(dir, message => assert.fail(message))
  try {
    const restored: SessionRecord[] = []
    await reopened.restore(new AbortController().signal, record => { restored.push(record); return true })
    const tail = await reopened.recent(restored[0], 1, new AbortController().signal)
    assert.equal(tail.total, row.messages.length)
    assert.deepEqual(tail.messages, row.messages.slice(-1))
    assert.throws(() => restored[0].messages, /Load conversation/)
    await reopened.load(restored[0])
    assert.deepEqual(restored[0], row)
    const restoredStep = restored[0].messages[1].steps?.[1]
    assert.ok(restoredStep?.kind === 'tool')
    assert.notEqual(restoredStep.tool, restored[0].messages[1].tools?.[0])
  } finally { await reopened.close() }
})

test('a stale foreground write is neither published nor overwritten by the next commit', async t => {
  const { row, storage, dir, read } = await setup(t)
  const path = join(dir, row.id + '.json')
  await writeFile(path + '.tmp', 'stale')
  row.title = 'new'
  storage.write(row)
  assert.deepEqual(await read(), row)
  assert.equal(await readFile(path + '.tmp', 'utf8'), 'stale')
})

test('incomplete packed tools block overwrites rather than silently losing activity', async t => {
  const { row, storage, dir } = await setup(t)
  await storage.close()
  const path = join(dir, row.id + '.json')
  const reader = createSessionStorage(dir, () => {})
  const data = JSON.stringify({ ...row, messages:[{role:'assistant',text:'',toolsFromSteps:1,steps:[]}] })
  await writeFile(path, data)
  await reader.restore(new AbortController().signal, () => assert.fail('corrupt record attached'))
  assert.throws(() => reader.write(row), /Cannot read/)
  await assert.rejects(reader.remove(row.id), /Cannot read/)
  await reader.close()
  assert.equal(await readFile(path,'utf8'), data)
})

test('an adapter cannot inject the storage codec marker into a saved conversation', async t => {
  const { row, storage, warnings, read } = await setup(t)
  const adapterRow = { role:'assistant' as const, text:'from adapter', toolsFromSteps:1, extra:'preserved' }
  row.messages = [adapterRow]
  storage.write(row)
  assert.deepEqual(warnings, [])
  assert.deepEqual((await read()).messages, [{ role:'assistant', text:'from adapter', extra:'preserved' }])
  assert.equal(adapterRow.toolsFromSteps, 1)
})

test('stream checkpoints yield, preserve a coherent UTF-8 snapshot and save later edits separately', async t => {
  const { row, storage, path, start, read } = await setup(t)
  const output = 'test \u4e2d\ud83d\ude80\n'.repeat(12000)
  row.messages = Array.from({length:32}, () => ({ role:'assistant', text:'one', tools:[{ execution:{output} }] }))
  const message = last(row.messages)
  const route = { provider:'fixture', model:'model', routeMode:'direct' as const, lastHttpError:401 }
  message.dshRoutes = [route]
  row.metrics = { inputTokens:5 }
  start()
  message.text = 'two'
  message.tools = []
  route.lastHttpError = 403
  row.metrics.inputTokens = 10
  row.messages.push({role:'user',text:'next'})
  storage.schedule(row.id, () => row)
  assert.equal((await read()).messages.length, 0)
  await storage.drain()
  const saved = await read()
  assert.equal(saved.messages.length, 32)
  assert.equal(last(saved.messages).text, 'one')
  assert.equal(last(saved.messages).tools?.[0].execution?.output, output)
  assert.equal(last(saved.messages).dshRoutes?.[0].lastHttpError, 401)
  assert.equal(saved.metrics?.inputTokens, 5)
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
  t.mock.timers.tick(750)
  await storage.drain()
  assert.deepEqual(await read(), row)
  assert.equal(storage.pending(row.id), false)
})

test('a synchronous commit and deletion supersede in-flight checkpoints without affecting other sessions', async t => {
  const { row, storage, dir, path, start, read, warnings } = await setup(t)
  const other = { ...row, id:randomUUID(), title:'unrelated' }
  start(other)
  start()
  row.title = 'committed'
  storage.write(row)
  await storage.drain()
  assert.deepEqual(await read(), row)
  assert.deepEqual(JSON.parse(savedSession(dir, other.id)), other)
  start()
  await storage.remove(row.id)
  await storage.drain()
  await storage.remove(row.id)
  await assert.rejects(storage.remove('profiles'), /Invalid session ID/)
  assert.equal(hasSavedSession(dir,row.id),false)
  assert.deepEqual(JSON.parse(savedSession(dir,other.id)),other)
  assert.deepEqual(warnings, [])
})

test('checkpoint failure keeps the previous file and allows a later retry', async t => {
  const { row, storage, dir, start, read, warnings } = await setup(t)
  const broken = {role:'assistant' as const,text:'private content', toJSON(){ throw Error('private content') }}
  row.messages = [broken]
  start()
  await storage.drain()
  assert.equal((await read()).messages.length, 0)
  assert.equal(hasSavedSession(dir,row.id),true)
  assert.equal(warnings.length, 1)
  assert.equal(storage.pending(row.id), true)
  assert.doesNotMatch(warnings[0], /private content/)
  row.messages = [{role:'assistant',text:'ok'}]
  start()
  await storage.drain()
  assert.deepEqual(await read(), row)
})

test('a failed foreground transaction cannot publish the checkpoint it superseded', async t => {
  const { storage, dir, row, read, start } = await setup(t)
  const release = blockSessionWrites(dir)
  row.title = 'in progress'
  start()
  try { assert.throws(() => storage.write({...row,title:'transaction'}), /locked/) } finally { release() }
  await storage.drain()
  assert.equal((await read()).title, undefined)
})

test('large prompt writes yield and publish the complete history only on commit', async t => {
  const { row, storage, path, dir, read } = await setup(t)
  assert.equal(storage.prepareHistory(row), undefined)
  row.messages = Array.from({ length: 64 }, () => ({ role: 'assistant', text: '\u4e2d\n'.repeat(16000) }))
  storage.write(row)
  const pending = storage.prepareHistory(row)
  assert.ok(pending)
  const prepared = await pending
  assert.ok(prepared)
  try {
    assert.deepEqual(await read(), row)
    const next = { ...row, messages: [...row.messages, { role: 'user' as const, text: 'next' }], title: 'latest' }
    storage.write(next, prepared)
    assert.deepEqual(await read(), next)
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
  } finally { prepared.discard() }
  assert.equal((await readdir(dir)).some(name => name.endsWith('.tmp')),false)
})

test('a superseded prompt cannot overwrite new activity and a discarded prompt leaves no files', async t => {
  const { row, storage, dir, read } = await setup(t)
  row.messages = Array.from({ length: 48 }, () => ({ role: 'assistant', text: 'x'.repeat(64000) }))
  storage.write(row)
  const pending = storage.prepareHistory(row)
  assert.ok(pending)
  row.messages[0].text = 'concurrent update'
  row.queue.push({ id: 'other', text: 'queued' })
  storage.write(row)
  assert.equal(await pending, undefined)
  const prepared = await storage.prepareHistory(row)
  assert.ok(prepared)
  prepared.discard()
  await storage.drain()
  assert.deepEqual(await read(), row)
  assert.equal((await readdir(dir)).some(name => name.endsWith('.tmp')),false)
})

test('late route diagnostics invalidate the prepared rows even when message identity is unchanged', async t => {
  const { row, storage, read } = await setup(t)
  const route = { provider:'fixture', model:'one', routeMode:'direct' as const, lastHttpError:401 }
  row.messages = [{ role:'user', text:'x'.repeat(1100000), dshRoutes:[route] }]
  storage.write(row)
  const prepared = await storage.prepareHistory(row)
  assert.ok(prepared)
  route.lastHttpError = 403
  try { storage.write(row, prepared) } finally { prepared.discard() }
  assert.deepEqual(await read(), row)
})

test('a changed database revision cannot publish just the last message', async t => {
  const { row, storage, dir, read } = await setup(t)
  row.messages = Array.from({ length: 24 }, () => ({ role: 'assistant', text: 'x'.repeat(64000) }))
  storage.write(row)
  const prepared = await storage.prepareHistory(row)
  assert.ok(prepared)
  const db = new DatabaseSync(join(dir,'sessions.sqlite'))
  db.prepare('UPDATE sessions SET revision=? WHERE id=?').run(randomUUID(),row.id)
  db.close()
  try {
    assert.throws(() => storage.write({ ...row, messages: [...row.messages, { role: 'user', text: 'next' }] }, prepared))
    assert.deepEqual(await read(), row)
  } finally { prepared.discard() }
})

for (const warm of [false, true]) for (const stop of ['cancel', 'unload']) test(`${stop} during ${warm ? 'prompt' : 'adapter'} preparation leaves the engine and history untouched`, async t => {
  const { engine, call, unload, prompt, url, read, messages, temporary } = await largeSession(t)
  if (warm) assert.equal((await call('POST', `${url}/configure?activity=deferred`, { id:'model',value:'first' })).status, 200)
  const response = prompt('never accepted')
  await until(temporary)
  if (stop === 'cancel') assert.equal((await call('POST', `${url}/cancel?activity=deferred`, {})).status, 200)
  else await unload()
  assert.equal((await response).status, stop === 'cancel' ? 409 : 503)
  assert.equal(engine.prompts.length, 0)
  assert.equal(await temporary(), undefined)
  assert.deepEqual((await read()).messages, messages)
})

async function until(condition: () => unknown) {
  const deadline = Date.now() + 3000
  while (!await condition()) {
    assert.ok(Date.now() < deadline, 'missing expected write window or transition')
    await setImmediate()
  }
}

async function largeSession(t: TestContext) {
  const context = await fixture(t, { codex: {} })
  const { store, dir, mount, unload, call } = context
  await unload()
  const id = randomUUID(), path = join(store, `${id}.json`), url = `/sessions/${id}`
  const messages = Array.from({ length: 96 }, () => ({ role: 'assistant', text: 'x'.repeat(64000) }))
  await writeFile(path, JSON.stringify({ id, engine: 'codex', profileId: 'default', remoteId: randomUUID(), cwd: dir, messages }))
  await mount()
  assert.equal((await call('GET',url)).status,200)
  const read = async (): Promise<SessionRecord> => JSON.parse(savedSession(store,id))
  // Observe the pre-commit yield without adding test hooks to the plugin.
  let preparing = false
  t.mock.method(timers, 'setImmediate', new Proxy(setImmediate, {
    apply(fn, self, args) {
      if (!new Error().stack?.includes('session-checkpoints.mjs')) return Reflect.apply(fn, self, args)
      preparing = true
      return setImmediate().then(() => setImmediate()).finally(() => { preparing = false })
    },
  }))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const temporary = () => preparing || undefined
  const prompt = (text: string, delivery?: 'queue') => call('POST', `${url}/prompt?activity=deferred`, { text, delivery })
  return { ...context, url, messages, prompt, read, temporary }
}

for (const phase of ['open', 'finish']) test(`a failed ${phase} commit does not dispatch or drain pending input`, async t => {
  const { engine, call, url, prompt, temporary, read, messages } = await largeSession(t)
  const stream = await call('GET', `${url}/events?activity=deferred`)
  t.after(() => stream.close())
  if (phase === 'finish') {
    assert.equal((await prompt('first')).status, 202)
    assert.equal((await prompt('queued', 'queue')).status, 202)
  }
  let failed = false
  t.mock.method(DatabaseSync.prototype, 'exec', new Proxy(DatabaseSync.prototype.exec, {
    apply(fn, self, args) {
      if (!failed && args[0] === 'COMMIT') { failed = true; throw new Error('fixture commit failed') }
      return Reflect.apply(fn, self, args)
    },
  }))
  if (phase === 'open') {
    assert.equal((await prompt('first')).status, 500)
    assert.equal(engine.prompts.length, 0)
    assert.equal(engine.closes.length, 1)
    assert.deepEqual((await read()).messages, messages)
  } else {
    engine.turns[0].resolve({ stopReason:'end_turn' })
    await until(() => !last(stream.snapshots).busy)
    assert.equal(last(stream.snapshots).queuePaused, true)
    assert.equal(engine.prompts.length, 1)
    const saved = await read()
    assert.equal(saved.queue[0].text, 'queued')
    assert.equal(saved.lastError, 'fixture commit failed')
    assert.equal(last(saved.messages).text, 'default first')
  }
  assert.equal(await temporary(), undefined)
})

test('cold opening yields before committing adapter fields and preserves concurrent queue changes', async t => {
  const { prompt, temporary, read, engine } = await largeSession(t)
  const response = prompt('first')
  await until(temporary)
  const prior = read()
  assert.equal((await prompt('second', 'queue')).status, 202)
  assert.equal((await prior).modelProvider, undefined)
  assert.equal((await response).status, 202)
  const saved = await read()
  assert.equal(saved.modelProvider, 'openai')
  assert.equal(saved.queue[0].text, 'second')
  assert.equal(last(saved.messages).text, 'first')
  assert.equal(engine.prompts.length, 1)
})

test('a failed turn pauses input arriving during the final write', async t => {
  const { prompt, temporary, engine, call, url } = await largeSession(t)
  assert.equal((await prompt('first')).status, 202)
  const stream = await call('GET', `${url}/events?activity=deferred`)
  t.after(() => stream.close())
  engine.turns[0].reject(new Error('fixture failure'))
  await until(temporary)
  assert.equal((await prompt('queued', 'queue')).status, 202)
  await until(() => last(stream.snapshots).queuePaused || engine.prompts.length > 1)
  assert.equal(engine.prompts.length, 1)
  assert.equal(last(stream.snapshots).queue[0].text, 'queued')
})

test('large startup recovery yields, gates the first request and stops before repairs on unload', async t => {
  const { store, mount, unload, call, dir } = await fixture(t, { codex:{} })
  await unload()
  const ids = [randomUUID(), randomUUID()]
  for (const id of ids) {
    const messages = [{ role:'user', text:'x'.repeat(1100000) }]
    await writeFile(join(store, id + '.json'), JSON.stringify({ id, engine:'codex', cwd:dir, messages, taskStatus:'running' }))
  }
  const states = () => Promise.all(ids.map(async id => JSON.parse(await readFile(join(store, id + '.json'), 'utf8')).taskStatus))
  await mount()
  const pending = call('GET', '/sessions')
  await unload()
  assert.equal((await pending).status, 503)
  assert.deepEqual(await states(), ['running', 'running'])
  await mount()
  const list = await call('GET', '/sessions')
  assert.equal(list.status, 200)
  assert.deepEqual(list.data.sessions.map(s => s.id).sort(), ids.sort())
  assert.deepEqual(ids.map(id => JSON.parse(savedSession(store,id)).taskStatus), ['interrupted', 'interrupted'])
})

for (const action of ['unload', 'queue', 'late tool', 'continuation']) test(`a large finishing turn yields and preserves ${action}`, async t => {
  const { prompt, temporary, read, engine, call, url, unload, messages } = await largeSession(t)
  assert.equal((await prompt('first')).status, 202)
  const stream = await call('GET', `${url}/events?activity=deferred`)
  t.after(() => stream.close())
  engine.turns[0].resolve({ stopReason: 'end_turn' })
  await until(temporary)
  assert.equal(last(stream.snapshots).busy, true)
  if (action === 'unload') await unload()
  else {
    if (action === 'continuation') {
      const resumed = Promise.withResolvers<{stopReason:string}>()
      assert.equal(last(engine.continuations)(resumed.promise),true)
      last(engine.emitters)('update',{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'new work'}}})
      resumed.resolve({stopReason:'end_turn'})
      await until(() => !last(stream.snapshots).busy && last(last(stream.snapshots).messages).text==='new work')
    } else if (action === 'queue') {
      assert.equal((await prompt('queued', 'queue')).status, 202)
      await until(() => engine.prompts.length === 2)
    } else {
      last(engine.emitters)('update', { update: { sessionUpdate: 'tool_call', toolCallId: 'late', status: 'completed', title: 'late' } })
      await until(() => !last(stream.snapshots).busy)
    }
  }
  const saved = await read()
  const reply = saved.messages[messages.length + 1]
  assert.ok(reply.completedAt)
  assert.equal(reply.text, 'default first')
  if (action === 'late tool') {
    const step = last(saved.messages).steps?.find(step => step.kind === 'tool')
    assert.equal(step?.tool.toolCallId, 'late')
  }
  if (action === 'queue') assert.equal(last(saved.messages).text, 'queued')
  if (action === 'continuation') assert.equal(last(saved.messages).text,'new work')
  assert.equal(await temporary(), undefined)
})

test('unload waits for handoff renaming before closing the session database', { timeout:5000 }, async t => {
  const {engine,store,dir,unload,mount,call} = await fixture(t,{codex:{}})
  await unload()
  const id = randomUUID()
  await writeFile(join(store,id+'.json'),JSON.stringify({id,engine:'codex',cwd:dir,profileId:'default',
    messages:[],handoffFrom:{id:randomUUID(),engine:'claude',sessionId:randomUUID()},pendingHandoff:{prompt:'context'}}))
  const gate = engine.delayRename()
  await mount()
  assert.equal((await call('POST',`/sessions/${id}/prompt`,{text:'handoff title'})).status,202)
  last(engine.turns).resolve({stopReason:'end_turn'})
  await gate.entered.promise
  let closed = false
  const closing = unload().then(() => { closed = true })
  await setImmediate()
  const closedEarly = closed
  gate.release.resolve()
  await closing
  assert.equal(closedEarly,false)
  const saved = JSON.parse(savedSession(store,id))
  assert.equal(saved.nativeRenamed,true)
  assert.ok(saved.messages.at(-1).completedAt)
})

test('plugin unload flushes text arriving during a checkpoint and waits for cleanup', async t => {
  const { call, dir, store, engine, unload } = await fixture(t, { fourth:{} })
  const { data } = await call('POST','/sessions',{engine:'fourth',cwd:dir})
  t.mock.timers.enable({ apis:['setTimeout'] })
  await call('POST',`/sessions/${data.id}/prompt`,{text:'first'})
  const send = (text: string) => last(engine.emitters)('update',{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}})
  send('partial')
  t.mock.timers.tick(750)
  send(' reply')
  await unload()
  const saved: SessionRecord = JSON.parse(savedSession(store,data.id))
  assert.equal(last(saved.messages).text, 'default firstpartial reply')
  assert.deepEqual((await readdir(store)).filter(file => file.startsWith(data.id)), [])
})
