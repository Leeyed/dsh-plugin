import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, linkSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createSessionStorage, lastMessageRole, messageCount, type SessionRecord } from '../server/session-storage.mjs'
import { hasSavedSession, savedSession } from './session-db-fixture.mts'

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(),'session-migration-'))
  const id = randomUUID(), path = join(dir,id + '.json'), database = join(dir,'sessions.sqlite')
  const record: SessionRecord = { id, engine:'external', cwd:dir, createdAt:1, updatedAt:2,
    messages:[{role:'user',text:'input'},{role:'assistant',text:'reply'}], queue:[{id:randomUUID(),text:'later'}] }
  const original = JSON.stringify(record)
  writeFileSync(path,original)
  const stores = new Set<ReturnType<typeof createSessionStorage>>()
  t.after(async () => {
    for (const storage of stores) await storage.close()
    await rm(dir,{recursive:true,force:true})
  })
  async function start(signal = new AbortController().signal) {
    const warnings: string[] = [], records:SessionRecord[] = []
    const storage = createSessionStorage(dir, warning => warnings.push(warning))
    stores.add(storage)
    await storage.restore(signal, row => { records.push(row); return true })
    return {storage,warnings,records}
  }
  function edit(fn: (db: DatabaseSync) => void) {
    const db = new DatabaseSync(database)
    try { fn(db) } finally { db.close() }
  }
  return { dir,id,path,database,record,original,start,edit }
}

test('migration verifies packed and ordinary messages; directory edits cannot replace unloaded history', async t => {
  const {id,path,dir,database,record,start} = await fixture(t)
  const tool = {toolCallId:'1',title:'done',status:'completed'}
  const steps = [{kind:'tool' as const,tool}]
  writeFileSync(path, JSON.stringify({...record, messages:[...record.messages,
    {role:'assistant',text:'',steps,toolsFromSteps:1}, {role:'assistant',text:'',steps}]}))
  const {storage,records,warnings} = await start()
  assert.deepEqual(warnings,[])
  assert.equal(existsSync(path),false)
  if (process.platform !== 'win32') assert.equal(statSync(database).mode & 0o777,0o600)
  const [row] = records
  assert.equal(messageCount(row),4)
  assert.equal(lastMessageRole(row),'assistant')
  assert.throws(() => row.messages, /Load conversation/)
  assert.throws(() => storage.write({...row,messages:[]}), /Load conversation/)
  row.title = 'changed'
  storage.write(row)
  assert.equal(JSON.parse(savedSession(dir,id)).messages.length,4)
  const first = storage.load(row)
  assert.equal(storage.load(row),first)
  await first
  assert.deepEqual(row.messages[2].tools,[tool])
  assert.equal(row.messages[3].tools,undefined)
  assert.deepEqual(row.queue,record.queue)
  await storage.close()
  const second = await start()
  await second.storage.load(second.records[0])
  assert.deepEqual(second.records,[row])
})

test('only changed positions are updated and shrinking a tail removes just the old suffix', async t => {
  const {id,dir,start,edit} = await fixture(t)
  const {storage,records:[row]} = await start()
  await storage.load(row)
  edit(db => db.exec(`CREATE TABLE changes(pos INTEGER);
    CREATE TRIGGER changed AFTER UPDATE ON messages BEGIN INSERT INTO changes VALUES(NEW.pos); END;`))
  row.messages[1] = {...row.messages[1],tools:[{toolCallId:'t',status:'running'}]}
  storage.write(row)
  row.messages[1].tools![0].status = 'completed'
  row.messages.push({role:'user',text:'next'})
  row.queue = []
  storage.write(row)
  row.messages.pop()
  storage.write(row)
  assert.deepEqual(JSON.parse(savedSession(dir,id)),row)
  edit(db => assert.deepEqual(db.prepare('SELECT pos FROM changes').all().map(row => row.pos),[1,1]))
})

test('eviction drops only clean, fully committed histories and preserves directory edits and queue', async t => {
  const {id,dir,start} = await fixture(t)
  const {storage,records:[row]} = await start()
  await storage.load(row)
  assert.ok(Object.isFrozen(row.messages[0]))
  row.messages.push({role:'assistant',text:'late',tools:[{toolCallId:'t',status:'completed',execution:{output:'initial'}}]})
  assert.equal(storage.release(row),false)
  storage.write(row)
  row.messages[2].tools![0].execution!.output = 'new'
  assert.equal(storage.release(row),false)
  storage.write(row)
  storage.schedule(id, () => row)
  assert.equal(storage.release(row),false)
  await storage.cancel(id)
  assert.equal(storage.release(row),true)
  assert.equal(messageCount(row),3)
  assert.equal(lastMessageRole(row),'assistant')
  assert.throws(() => row.messages,/Load conversation/)
  row.title = 'cold edit'
  storage.write(row)
  await storage.load(row)
  assert.deepEqual(row, JSON.parse(savedSession(dir,id)))
  assert.equal(row.messages[2].tools?.[0].execution?.output,'new')
  assert.ok(Object.isFrozen(row.messages[2].tools?.[0].execution))
  assert.equal(row.queue[0].text,'later')
})

test('a conflicting legacy copy blocks reads, writes and deletion without replacing either history', async t => {
  const {id,dir,path,record,start} = await fixture(t)
  await (await start()).storage.close()
  const saved = savedSession(dir,id)
  const conflict = JSON.stringify({...record,title:'another writer'})
  writeFileSync(path,conflict)
  const {storage,records,warnings} = await start()
  assert.equal(records.length,0)
  assert.equal(warnings.length,1)
  assert.throws(() => storage.write(record), /Cannot read/)
  await assert.rejects(storage.remove(id), /Cannot read/)
  assert.equal(savedSession(dir,id),saved)
  assert.equal(readFileSync(path,'utf8'),conflict)
})

test('a legacy writer replacing the original during verification keeps both versions protected', async t => {
  const {dir,id,path,record,start} = await fixture(t)
  writeFileSync(path, JSON.stringify({...record,messages:Array(96).fill(record.messages[0])}))
  const pending = start()
  for (let i = 0; i < 100 && !hasSavedSession(dir,id); i++) await setImmediate()
  assert.equal(hasSavedSession(dir,id),true)
  const changed = JSON.stringify({...record,title:'another instance'})
  writeFileSync(path+'.new',changed)
  renameSync(path+'.new',path)
  const {storage,records,warnings} = await pending
  assert.equal(records.length,0)
  assert.equal(warnings.length,1)
  assert.equal(readFileSync(path,'utf8'),changed)
  assert.equal(JSON.parse(savedSession(dir,id)).messages.length,96)
  assert.throws(() => storage.write(record),/Cannot read/)
  await storage.close()
  assert.equal((await start()).records.length,0)
  assert.equal(readFileSync(path,'utf8'),changed)
})

for (const phase of ['staged','verified','renamed','unlinked','tampered']) test(`recovery after ${phase} migration`,async t => {
  const {dir,id,path,record,original,start,edit} = await fixture(t)
  await (await start()).storage.close()
  const hash = createHash('sha256').update(original).digest('hex')
  edit(db => {
    db.prepare('UPDATE sessions SET source=?').run(['staged','tampered'].includes(phase) ? hash : 'verified:' + hash)
    if (phase === 'tampered') db.exec(`UPDATE messages SET body='{}' WHERE pos=1`)
  })
  if (phase !== 'unlinked') writeFileSync(path,original)
  if (phase === 'renamed') renameSync(path,path+'.retiring')
  const {storage,records,warnings} = await start()
  if (phase === 'tampered') {
    assert.equal(warnings.length,1)
    assert.equal(records.length,0)
    assert.equal(readFileSync(path,'utf8'),original)
    return
  }
  assert.deepEqual(warnings,[])
  assert.equal(existsSync(path),false)
  assert.equal(existsSync(path+'.retiring'),false)
  assert.equal(records.length,1)
  await storage.load(records[0])
  assert.deepEqual(records[0],record)
  assert.deepEqual(JSON.parse(savedSession(dir,id)),record)
  edit(db => assert.equal(db.prepare('SELECT source FROM sessions').get()?.source,null))
})

for (const suffix of ['', '-wal', '-shm', '-journal', 'directory']) test(`unsafe permissions block migration: ${suffix || 'database'}`,
  {skip:process.platform === 'win32'}, async t => {
    const {dir,path,database,original,start} = await fixture(t)
    const unsafe = suffix === 'directory' ? dir : database + suffix
    if (unsafe !== dir) writeFileSync(unsafe,'')
    chmodSync(unsafe,unsafe === dir ? 0o777 : 0o644)
    await assert.rejects(start(),/Unsafe session/)
    assert.equal(readFileSync(path,'utf8'),original)
    assert.equal(statSync(unsafe).mode & 0o777, unsafe === dir ? 0o777 : 0o644)
  })

test('a second instance cannot import during ownership and takes over only after close', async t => {
  const {path,original,start} = await fixture(t)
  const first = await start()
  writeFileSync(path,original)
  const controller = new AbortController()
  const second = start(controller.signal)
  await setImmediate()
  controller.abort()
  await assert.rejects(second,{name:'AbortError'})
  assert.equal(readFileSync(path,'utf8'),original)
  unlinkSync(path)
  await first.storage.close()
  assert.equal((await start()).records.length,1)
})

test('delete during a paged load never reattaches a stale record',async t => {
  const {id,dir,path,record,start} = await fixture(t)
  writeFileSync(path,JSON.stringify({...record,messages:Array(96).fill(record.messages[0])}))
  const {storage,records:[row]} = await start()
  const pending = storage.load(row)
  assert.ok(pending)
  await storage.remove(id)
  await assert.rejects(pending,/changed/)
  assert.throws(() => storage.write(record), /deleted/)
  assert.equal(hasSavedSession(dir,id),false)
  assert.throws(() => row.messages,/Load conversation/)
  await storage.close()
  assert.equal((await start()).records.length,0)
})

test('missing message rows are not considered empty and cannot be overwritten',async t => {
  const {id,start,edit} = await fixture(t)
  await (await start()).storage.close()
  edit(db => db.exec('DELETE FROM messages WHERE pos=0'))
  const {storage,records:[row]} = await start()
  assert.equal(messageCount(row),2)
  await assert.rejects(storage.load(row)!,/Cannot read/)
  assert.throws(() => storage.write(row),/Cannot read/)
  await assert.rejects(storage.remove(id),/Cannot read/)
})

test('unrecognized files, links, invalid markers and active staging files survive migration',async t => {
  const {id,dir,path,record,original,start} = await fixture(t)
  const linked = randomUUID(), damaged = randomUUID(), staged = randomUUID()
  linkSync(path,join(dir,'hardlink'))
  if (process.platform !== 'win32') symlinkSync(path,join(dir,linked+'.json'))
  writeFileSync(join(dir,'unrelated.json'),original)
  writeFileSync(join(dir,damaged+'.json'),JSON.stringify({...record,id:damaged,messages:[{role:'user',text:'',toolsFromSteps:3}]}))
  writeFileSync(join(dir,staged+'.json'),JSON.stringify({...record,id:staged}))
  writeFileSync(join(dir,staged+'.json.tmp'),'pending')
  const {records,storage} = await start()
  assert.equal(records.length,0)
  for (const key of [id,damaged,staged,...(process.platform === 'win32' ? [] : [linked])]) {
    assert.equal(existsSync(join(dir,key+'.json')),true)
    assert.equal(hasSavedSession(dir,key),false)
    assert.throws(() => storage.requireReadable(key),/Cannot read/)
  }
  assert.equal(readFileSync(join(dir,'unrelated.json'),'utf8'),original)
})
