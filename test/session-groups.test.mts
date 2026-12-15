import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { sessionGroupStore } from '../server/session-groups.mjs'

test('group metadata is lazy, private and consistent across plugin instances',t=>{
  const dir=mkdtempSync(join(tmpdir(),'direct-chat-groups-')), path=join(dir,'groups.sqlite')
  const first=sessionGroupStore(path), second=sessionGroupStore(path)
  t.after(()=>{first.close(); second.close(); rmSync(dir,{recursive:true,force:true})})
  assert.deepEqual(first.list(),[]); assert.equal(second.directMembers().size,0)
  assert.equal(existsSync(path),false)
  const [{id}]=first.change({action:'create',cwd:'/project',name:'Review'})
  const info = statSync(path)
  assert.ok(info.isFile())
  if (process.platform !== 'win32') assert.equal(info.mode & 0o777,0o600)
  const move=(db: typeof first,kind: 'native'|'direct',ids: string[],groupId: string|null=id)=>db.change({action:'move',kind,groupId,cwd:'/project/'},ids)
  move(second,'native',['same-id']); move(first,'direct',['native-cli-alias'])
  move(second,'direct',['same-id','native-cli-alias'])
  assert.deepEqual([...first.directMembers().keys()],['same-id'])
  assert.throws(()=>move(first,'direct',['same-id'],'stale'),{status:404})
  assert.deepEqual([...second.directMembers().keys()],['same-id'])
  second.forgetDirect(['same-id'])
  assert.equal(first.directMembers().size,0)
  assert.deepEqual(first.list()[0].nativeIds,['same-id'])
  move(first,'native',['same-id'],null)
  assert.deepEqual(second.list()[0].nativeIds,[])
  first.change({action:'remove',groupId:id})
  assert.deepEqual(second.list(),[])
})

test('a temporary SQLite initialization failure does not poison the next group operation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-chat-group-init-'))
  const store = sessionGroupStore(join(dir, 'groups.sqlite'))
  t.after(() => { store.close(); rmSync(dir, {recursive: true, force: true}) })
  t.mock.method(DatabaseSync.prototype, 'exec', () => { throw new Error('temporary schema lock') }, { times: 1 })
  const create = () => store.change({action:'create', cwd:'/project', name:'Review'})
  assert.throws(create, /temporary schema lock/)
  assert.equal(create()[0].name, 'Review')
})
