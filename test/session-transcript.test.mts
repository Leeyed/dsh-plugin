import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { fixture, last, type Result } from './session-account-fixture.mts'
import { createTranscriptView } from '../server/session-transcript.mjs'
import { createSessionResidency } from '../server/session-residency.mjs'
import { createLiveSession } from '../server/live-session.mjs'
import type { SessionMessage } from '../server/session-storage.mjs'
import { transcriptVersion } from '../server/transcript-activity.mjs'

test('overlapping requests protect their own histories without pinning unrelated sessions', async () => {
  const records = Array.from({length:6}, (_,index) => createLiveSession({id:String(index),engine:'fourth',cwd:'/',
    createdAt:1,updatedAt:2,messages:[{role:'user',text:'request'}]}))
  const sessions = new Map(records.map(s => [s.record.id,s]))
  const warm = new Set(sessions.keys())
  const cache = createSessionResidency(sessions,{
    load:() => undefined,residentIds:() => warm.keys(),release:row => warm.delete(row.id),committed:() => true,
  },createTranscriptView(), () => false,new AbortController().signal)
  const gate = Promise.withResolvers<void>()
  const slow = cache.reading(async load => {
    load(records[0].record)
    load(records[1].record)
    await gate.promise
  })
  await cache.reading(async load => { load(records[0].record) })
  assert.deepEqual([...warm],['0','1','4','5'])
  gate.resolve()
  await slow
  assert.deepEqual([...warm],['4','5'])
})

test('only idle histories are evicted; activity references survive reload but not a late tool change', async t => {
  const {store,dir,call,mount,engine} = await fixture(t,{fourth:{}})
  const ids = Array.from({length:4}, () => randomUUID())
  for (const id of ids) await writeFile(join(store,id+'.json'), JSON.stringify({id,remoteId:randomUUID(),engine:'fourth',cwd:dir,
    messages:[{role:'assistant',text:id,tools:[{toolCallId:'job',status:'completed',title:'first'}]}]}))
  await mount()
  await call('GET','/sessions')
  const reads = t.mock.method(DatabaseSync.prototype,'prepare')
  const loaded = () => reads.mock.calls.filter(call => String(call.arguments[0]).startsWith('SELECT pos,body FROM messages')).length
  const open = await call('GET',`/sessions/${ids[0]}/events?activity=deferred`)
  t.after(open.close)
  const path = `/sessions/${ids[1]}`
  const first = await call('GET',path+'?activity=deferred')
  const ref = first.data.messages[0].activityRef
  assert.ok(ref)
  const detail = () => call('GET',`${path}/activity?index=0&ref=${ref}`)
  for (const id of ids.slice(2)) await call('GET',`/sessions/${id}`)
  assert.equal(loaded(),4)
  await call('GET',`/sessions/${ids[0]}`)
  assert.equal(loaded(),4)
  assert.equal((await detail()).status,200)
  assert.equal(loaded(),5)
  assert.equal((await call('POST',`${path}/prompt`,{text:'continue'})).status,202)
  last(engine.emitters)('update',{update:{sessionUpdate:'tool_call_update',toolCallId:'job',status:'completed',title:'updated'}})
  assert.equal((await detail()).status,409)
  assert.ok(JSON.stringify((await call('GET',path)).data.messages[0]).includes('updated'))
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
})

test('live steps, background work and artifact locations survive projection; superseded references fail closed', () => {
  const view = createTranscriptView()
  const command = { kind:'execute', toolCallId:'first', status:'completed', execution:{ output:'folded' } }
  const job = { ...command, toolCallId:'job', execution:{ stdout:'running as a background task' } }
  const pending = { ...command, toolCallId:'pending', status:'in_progress', execution:{output:'still running'} }
  const row: SessionMessage = { role:'assistant', text:'done', tools:[command,job,pending], steps:[
    {kind:'tool', tool:{ ...command, locations:[{ path:'plan.md' }] }},
  ] }
  const messages: SessionMessage[] = [row, {role:'user',text:'go'}, {role:'assistant',text:'live',tools:[command]}]
  const projected = view.messages(messages,true)
  assert.deepEqual(projected[2],messages[2])
  assert.equal(projected[0].tools?.length, 3)
  assert.deepEqual(projected[0].tools?.slice(1), [job,pending])
  assert.ok(JSON.stringify(projected[0]).includes('plan.md'))
  assert.ok(!JSON.stringify(projected[0]).includes('folded'))
  const first = projected[0]
  assert.ok('activityRef' in first)
  const query = new URLSearchParams({index:'0', ref:first.activityRef})
  assert.equal(view.detail(messages,query).tools, row.tools)
  row.tools = [job]
  assert.throws(() => view.detail(messages,query), {status:409})
  assert.notDeepEqual(view.messages(messages,false)[0], first)
})

test('deferred activity distinguishes a question or failed step from a silent reply', () => {
  const view = createTranscriptView()
  const row:SessionMessage = {role:'assistant', text:'', steps:[
    {kind:'question',question:{ id:'q', status:'answered', message:'deferred question' }},
    {kind:'tool',tool:{status:'failed',execution:{output:'deferred details'}}},
  ]}
  assert.deepEqual(view.messages([row],false)[0].steps, [
    {kind:'question',question:{ id:'q', status:'answered' }},
    {kind:'tool',tool:{status:'failed'}},
  ])
})

for (const name of ['codex', 'claude', 'agy']) test(`${name}: saved web history paints before native I/O but sending waits for reconciliation`, async t => {
  const { call, dir, store, mount, engine } = await fixture(t, { [name]: {} })
  const id = randomUUID(), remoteId = randomUUID(), path = `/sessions/${id}`
  const messages = [{ role: 'user', text: 'saved' }, { role: 'assistant', text: 'reply' }]
  const native = [...messages, { role: 'user', text: 'terminal' }, { role: 'assistant', text: 'new reply' }]
  await writeFile(join(store, id + '.json'), JSON.stringify({ id, remoteId, engine: name, cwd: dir,
    hasWebTurns: true, messages, transcriptVersion: transcriptVersion(name) }))
  engine.imports.push({ remoteId, cwd: dir, messages: native, createdAt: 1, updatedAt: 2 })
  const reading = Promise.withResolvers<void>(), pending = Promise.withResolvers<object[]>()
  engine.engine.history.messages = () => { reading.resolve(); return pending.promise }
  await mount()
  const opening = call('GET', `${path}/events?activity=deferred`)
  await reading.promise
  const ready = await Promise.race([opening, setImmediate().then(() => undefined)])
  try {
    assert.ok(ready, 'the first snapshot cannot wait on a slow native history')
    assert.deepEqual(ready.snapshots[0].messages, messages)
    const sending = call('POST', path + '/prompt', { text: 'next' })
    await setImmediate()
    assert.equal(engine.prompts.length, 0)
    pending.resolve(native)
    assert.equal((await sending).status, 202)
    assert.ok(ready.snapshots.some(view => view.messages[2]?.text === 'terminal'))
    assert.deepEqual((await call('GET', path)).data.messages.filter(m => m.role === 'user').map(m => m.text), ['saved', 'terminal', 'next'])
    last(engine.turns).resolve({stopReason: 'end_turn'})
    await setImmediate()
  } finally {
    pending.resolve(native)
    const viewer = await opening
    viewer.close()
  }
})

test('an unrelated model catalog cannot block a CLI transcript; choices refresh after arrival', async t => {
  const pending = Promise.withResolvers<{id:string; name:string}[]>()
  const { call, dir, store, mount } = await fixture(t, { codex:{} }, {
    listProviders: () => [{id:'fixture',name:'Fixture'}], listModels: () => pending.promise,
  })
  const id = randomUUID()
  await writeFile(join(store, id + '.json'), JSON.stringify({ id, engine:'codex', cwd:dir,
    profileId:'default', messages:[{role:'user',text:'stored'}] }))
  await mount()
  const stream = await call('GET', `/sessions/${id}/events?activity=deferred`)
  try {
    assert.equal(stream.snapshots[0].messages[0].text, 'stored')
    pending.resolve([{id:'model',name:'Model'}])
    await setImmediate()
    assert.ok(last(stream.snapshots).account.choices.some(choice => choice.id === 'dsh:fixture'))
  } finally { stream.close() }
})

test('subsequent broadcasts and action responses distinguish compact and full subscribers', async t => {
  const { call, dir, engine } = await fixture(t, { fourth:{} })
  const { data } = await call('POST','/sessions',{engine:'fourth',cwd:dir})
  const path = `/sessions/${data.id}`
  const ui = await call('GET',`${path}/events?activity=deferred`)
  const full = await call('GET',`${path}/events`)
  try {
    await call('POST',`${path}/prompt`,{text:'first'})
    last(engine.emitters)('update',{update:{ sessionUpdate:'tool_call', toolCallId:'job', kind:'execute',
      status:'completed', execution:{ output:'fixture-details' } }})
    last(engine.turns).resolve({stopReason:'end_turn'})
    await setImmediate()
    const compact = last(ui.snapshots).messages
    const original = last(full.snapshots).messages
    assert.ok(last(compact).activityRef)
    assert.ok(JSON.stringify(original).includes('fixture-details'))
    assert.ok(!JSON.stringify(compact).includes('fixture-details'))
    assert.deepEqual((await call('POST',`${path}/clear-handoff?activity=deferred`,{})).data.messages,compact)
    assert.deepEqual((await call('POST',`${path}/clear-handoff`,{})).data.messages,original)
    const index = compact.length - 1
    const detail = () => call('GET',`${path}/activity?index=${index}&ref=${last(compact).activityRef}`)
    assert.equal((await call('POST',`${path}/prompt`,{text:'second'})).status,202)
    assert.equal((await detail()).status,200)
    last(engine.emitters)('update',{update:{sessionUpdate:'tool_call_update',toolCallId:'job',status:'failed',title:'late'}})
    assert.equal((await detail()).status,409)
    assert.ok(JSON.stringify((await call('GET',path)).data.messages[index]).includes('late'))
    last(engine.turns).resolve({stopReason:'end_turn'})
    await setImmediate()
  } finally { ui.close(); full.close() }
})

for (const engine of ['claude', 'codex', 'agy', 'fourth']) {
  test(`${engine}: deferred snapshots preserve indices, full clients and session-bound detail`, async t => {
    const { store, dir, call, mount } = await fixture(t, { [engine]: {} })
    const output = 'fixture output '.repeat(900)
    const tool = { kind:'execute', toolCallId:'call', title:'test', status:'completed', execution:{output} }
    const messages = [
      { role:'user', text:'request' },
      { role:'assistant', text:'response', thought:'detail', tools:[tool], steps:[{kind:'tool',tool}] },
      { role:'user', text:'another' },
      { role:'assistant', text:'final', tools:[tool] },
    ]
    const id = randomUUID(), other = randomUUID()
    for (const key of [id, other]) await writeFile(join(store, key + '.json'), JSON.stringify({
      id:key, engine, cwd:dir, messages, resumable:false,
    }))
    await mount()
    const path = `/sessions/${id}`
    const full = await call('GET', `${path}/events`)
    t.after(full.close)
    const ui = await call('GET', `${path}/events?activity=deferred`)
    t.after(ui.close)
    const original = full.snapshots[0].messages
    const projected = ui.snapshots[0].messages
    assert.deepEqual(projected.map(m => m.text), messages.map(m => m.text))
    assert.ok(JSON.stringify(projected).length < JSON.stringify(original).length / 10)
    assert.ok(JSON.stringify(original).includes(output))
    assert.equal(original[1].activityRef, undefined)
    const ref = projected[1].activityRef
    assert.ok(ref)
    const detail = await call('GET', `${path}/activity?index=1&ref=${ref}`)
    assert.equal(detail.status, 200)
    assert.deepEqual(detail.data, { tools:[tool], steps:[{kind:'tool', tool}], thought:'detail' })
    for (const [session, index] of [[id, 3], [other, 1]] as const) {
      const stale: Result<unknown> = await call<unknown>('GET', `/sessions/${session}/activity?index=${index}&ref=${ref}`)
      assert.equal(stale.status, 409)
      assert.ok(!JSON.stringify(stale.data).includes(output))
    }
    assert.equal((await call('GET', `${path}/activity?index=-1&ref=${ref}`)).status, 400)
    assert.deepEqual((await call('GET', path)).data.messages, original)
  })
}
