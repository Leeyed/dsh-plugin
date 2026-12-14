import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { codexUserInputRequest } from '../server/elicitation.mjs'
import { compactMessages, type TranscriptMessage } from '../server/transcript-activity.mjs'
import { fixture, last, required } from './session-account-fixture.mts'
import { blockSessionWrites, savedSession } from './session-db-fixture.mts'

test('form values reach the adapter but only declared ordinary answers reach history and reconnects', async t => {
  const { call, engine, dir, store, unload, mount } = await fixture(t, { codex: {} })
  const original = engine.engine.start
  const marker = randomUUID(), extra = randomUUID()
  const content = { field: marker, pick: marker, pick_other: marker, extra, note: 'visible answer' }
  let received = false
  await unload()
  engine.engine.start = async options => ({ ...await original(options),
    elicit(_id: string, response: { content: typeof content }) {
      received = response.content.field === marker && response.content.pick_other === marker
    },
  })
  await mount()
  const { data: { id } } = await call('POST', '/sessions', { engine:'codex', cwd:dir })
  const path = `/sessions/${id}`
  assert.equal((await call('POST', path + '/prompt', { text:'fixture' })).status, 202)
  const request = codexUserInputRequest({ questions: [
    { id:'field', question:'field', isSecret:true },
    { id:'pick', question:'pick', isSecret:true, isOther:true, options:[{ label:marker }] },
    { id:'note', question:'note' },
  ] })
  last(engine.emitters)('elicitation', { id:'q', ...request })
  const result = await call('POST', path + '/elicit', { id:'q', action:'accept', content })
  last(engine.turns).resolve({ stopReason:'end_turn' })
  await unload()
  assert.ok(received)
  assert.equal(result.status, 200)
  const check = (value: unknown) => {
    const text = JSON.stringify(value)
    assert.equal(text.includes(marker) || text.includes(extra), false)
    assert.ok(text.includes(content.note))
  }
  check(result.data)
  check(savedSession(store, id))
  await mount()
  check((await call('GET', path)).data)
  const stream = await call('GET', `${path}/events`)
  try { check(stream.snapshots) } finally { stream.close() }
  const deferred = await call('GET', `${path}/events?activity=deferred`)
  try {
    const rows = required(deferred.snapshots[0]).messages
    const index = rows.findIndex(row => row.activityRef)
    const detail = await call('GET', `${path}/activity?index=${index}&ref=${required(rows[index]).activityRef}`)
    assert.equal(detail.status, 200)
    check(detail.data)
  } finally { deferred.close() }
})

test('an adapter replacing a pending request cannot transfer a secret to a new public field with the same ID', async t => {
  const { call, engine, dir, store, unload, mount } = await fixture(t, { fourth:{} })
  const original = engine.engine.start, marker = randomUUID()
  await unload()
  engine.engine.start = async options => ({ ...await original(options), elicit() {
    options.emit('elicitation_resolved', {id:'q'})
    options.emit('elicitation', {id:'q', requestedSchema:{properties:{value:{type:'string'}}}})
  } })
  await mount()
  const { data:{id} } = await call('POST','/sessions',{engine:'fourth',cwd:dir})
  const path = `/sessions/${id}`
  await call('POST',path+'/prompt',{text:'fixture'})
  last(engine.emitters)('elicitation',{id:'q',requestedSchema:{properties:{value:{type:'string',format:'password'}}}})
  const result = await call<{elicitations:{id:string}[]}>('POST',path+'/elicit',{id:'q',action:'accept',content:{value:marker}})
  last(engine.turns).resolve({stopReason:'end_turn'})
  await unload()
  assert.equal(JSON.stringify(result.data).includes(marker),false)
  assert.equal(result.data.elicitations[0]?.id,'q')
  assert.equal(savedSession(store,id).includes(marker),false)
})

test('old and imported questions retain safe values without URLs, defaults or opaque answers', () => {
  const marker = randomUUID()
  const properties = {
    secret:{ type:'string', format:'password', default:marker }, secret_other:{ type:'string' },
    token:{ type:'string', writeOnly:true }, nested:{ type:'object' },
    list:{ type:'array', items:{ type:'string', format:'password' } },
    multi:{ type:'array', items:{ type:'string', anyOf:[{const:'ok'}] } },
    flag:{ type:'boolean' }, num:{ type:'integer' }, note:{type:'string',default:marker},
  }
  const answer = { secret:marker, secret_other:marker, token:marker, nested:{ value:marker }, list:[marker],
    multi:['ok'], flag:false, num:0, note:'visible', unknown:marker }
  const question = { id:'q', status:'answered', requestedSchema:{ properties }, answer }
  const messages: TranscriptMessage[] = [{ role:'assistant', text:'', steps:[
    {kind:'question', question}, {kind:'question',question:{id:'url',status:'answered',mode:'url',url:marker,answer}},
    {kind:'question',question:{id:'opaque',status:'answered',answer}},
  ] }]
  const safe = compactMessages(messages)
  assert.equal(JSON.stringify(safe).includes(marker), false)
  const step = required(safe[0].steps?.[0])
  assert.ok(step.kind === 'question')
  assert.deepEqual(step.question.answer, { multi:['ok'], flag:false, num:0, note:'visible' })
  assert.deepEqual(compactMessages(safe), safe)
  assert.ok(JSON.stringify(messages).includes(marker))
})

test('migrating and forking a legacy question retains only safe answers', async t => {
  const { call, dir, store, unload, mount } = await fixture(t, { codex:{} })
  await unload()
  const id = randomUUID(), marker = randomUUID(), source = join(store,id+'.json')
  const question = { id:'q', status:'answered', requestedSchema:{ properties:{
    secret:{ type:'string', format:'password' }, note:{type:'string'},
  } }, answer:{secret:marker, note:'visible'} }
  const data = JSON.stringify({ id, engine:'codex', cwd:dir, remoteId:randomUUID(), profileId:'default', messages:[
    {role:'user', text:'input'}, {role:'assistant', text:'done', steps:[{kind:'question',question}]},
  ] })
  await writeFile(source, data)
  await mount()
  assert.equal((await call('GET','/sessions')).status,200)
  const imported = savedSession(store,id)
  assert.ok(imported.includes('visible'))
  assert.equal(imported.includes(marker),false)
  await assert.rejects(readFile(source),{code:'ENOENT'})
  const path = `/sessions/${id}`
  const opened = await call('GET',path)
  assert.equal(opened.status,200)
  assert.equal(JSON.stringify(opened.data).includes(marker),false)
  assert.equal(savedSession(store,id),imported)
  const fork = await call('POST',path+'/fork',{})
  assert.equal(fork.status,201)
  const child = savedSession(store,fork.data.id)
  assert.equal(child.includes(marker),false)
  assert.ok(child.includes('visible'))
})

test('a rejected handoff target leaves no export and cannot remove an earlier handoff', async t => {
  const { call, dir, store, unload, mount } = await fixture(t, { claude:{}, codex:{} })
  const id = randomUUID(), root = join(store, 'handoffs')
  await unload()
  await writeFile(join(store, id + '.json'), JSON.stringify({ id, engine:'claude', cwd:dir,
    messages:[{role:'user',text:'fixture'},{role:'assistant',text:'answer'}] }))
  await mount()
  const input = { sourceEngine:'claude', sourceSessionId:id, targetEngine:'codex' }
  assert.equal((await call('POST', '/handoff/create', input)).status, 201)
  const before = await readdir(root)
  assert.ok(before.some(name => name.endsWith('.context.json')))
  assert.equal((await call('POST', '/handoff/create', { ...input, configId:'missing' })).status, 409)
  assert.deepEqual(await readdir(root), before)
})

for (const failAt of ['context','session','attach']) test(`handoff export ownership on ${failAt} failure`, async t => {
  let seeded = false
  const { call, dir, store, unload, mount } = await fixture(t, { claude:{}, codex:{} }, undefined, [], {
    agents:{ create() { seeded = true } },
    workspaceRegistry:{ create() { return { attachSession() { throw new Error('fixture attach failure') } } } },
  })
  const id = randomUUID(), root = join(store, 'handoffs')
  await unload()
  await writeFile(join(store, id + '.json'), JSON.stringify({ id, engine:'claude', cwd:dir, profileId:'default',
    messages:[{role:'user',text:'fixture'},{role:'assistant',text:'answer'}] }))
  await mount()
  assert.deepEqual((await call('GET','/sessions')).data.sessions.map(s=>s.id),[id])
  const original = savedSession(store,id)
  const rename = fs.renameSync
  const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (typeof to === 'string' && failAt === 'context' && to.endsWith('.context.json')) throw new Error('fixture write failure')
    return rename(from, to)
  })
  syncBuiltinESMExports()
  let unlock: (() => void) | undefined
  try {
    if (failAt === 'session') unlock = blockSessionWrites(store)
    const response = await call('POST', '/handoff/create', { sourceEngine:'claude', sourceSessionId:id,
      targetEngine:failAt === 'attach' ? 'native' : 'codex' })
    assert.ok(response.status >= 400)
  } finally { unlock?.(); mock.mock.restore(); syncBuiltinESMExports() }
  assert.equal(seeded, failAt === 'attach')
  const exports = (await readdir(root)).filter(file => file.endsWith('.md') || file.endsWith('.context.json'))
  assert.equal(exports.length, seeded ? 2 : 0)
  assert.equal(savedSession(store,id),original)
  assert.deepEqual((await call('GET','/sessions')).data.sessions.map(s=>s.id),[id])
})
