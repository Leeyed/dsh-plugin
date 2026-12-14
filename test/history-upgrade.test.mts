import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createAdapterShutdown } from '../server/adapter-shutdown.mjs'
import { scheduleHistoryUpgrade } from '../server/history-upgrade.mjs'
import { createProfileDirectories } from '../server/profile-directories.mjs'
import { createProfileStore } from '../server/profile-store.mjs'

const linux = { skip:process.platform !== 'linux' }
const account = { id:'a1234567', kind:'isolated' }

function setup(t: TestContext, engine = 'codex', list = [account]) {
  const store = fs.mkdtempSync(join(tmpdir(), 'dc-history-upgrade-'))
  const native = fs.mkdtempSync(join(tmpdir(), 'dc-native-'))
  const key = engine === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'
  const previous = process.env[key]
  process.env[key] = native
  const controller = new AbortController()
  t.after(() => {
    controller.abort()
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
    t.mock.restoreAll()
    syncBuiltinESMExports()
    for (const root of [store, native]) fs.rmSync(root,{recursive:true,force:true})
  })
  t.mock.method(fs, 'readdirSync', new Proxy(fs.readdirSync, {
    apply: (fn, self, args) => args[0] === '/proc' ? [String(process.pid)] : Reflect.apply(fn,self,args),
  }))
  syncBuiltinESMExports()
  t.mock.timers.enable({apis:['setTimeout']})
  const {readProfiles,writeProfiles} = createProfileStore(store, () => {})
  writeProfiles({[engine]:{list}})
  const local = join(store, 'profiles', engine, account.id)
  fs.mkdirSync(local,{recursive:true})
  const warnings:string[] = [], changes:string[] = []
  const start = (requireIdle: Parameters<typeof scheduleHistoryUpgrade>[0]['requireIdle'] = () => {}) =>
    scheduleHistoryUpgrade({store,signal:controller.signal,readProfiles,requireIdle,
      changed:id => changes.push(id),warn:message => warnings.push(message)})
  const tick = (ms = 300) => t.mock.timers.tick(ms)
  return {store, local, native, changes, warnings, start, tick, controller, writeProfiles}
}

for (const outcome of ['closed', 'failed', 'unloaded']) {
  test(`startup waits for adapter shutdown: ${outcome}`, linux, async t => {
    const {local, native, start, tick, controller, changes, warnings} = setup(t)
    const path = join(local, 'sessions')
    fs.mkdirSync(path)
    const shutdown = createAdapterShutdown()
    const gate = Promise.withResolvers<void>()
    const closing = shutdown.close({id:'remote', close:() => gate.promise}, {id:'web',engine:'codex'})
    let checks = 0
    start(([engine], afterClose) => {
      checks++
      assert.equal(afterClose, true)
      shutdown.requireClosed(engine)
    })
    tick()
    assert.equal(checks, 1)
    assert.deepEqual(warnings, [])
    assert.ok(fs.lstatSync(path).isDirectory())
    if (outcome === 'unloaded') controller.abort()
    if (outcome === 'failed') {
      gate.reject(new Error('private shutdown detail'))
      await assert.rejects(closing, {status:409})
    } else {
      gate.resolve()
      await closing
    }
    tick(1000)
    tick(30000)
    assert.equal(checks, outcome === 'unloaded' ? 1 : 2)
    assert.equal(warnings.length, outcome === 'failed' ? 1 : 0)
    assert.doesNotMatch(warnings.join(''), /private shutdown detail/)
    assert.deepEqual(changes, outcome === 'closed' ? ['codex'] : [])
    if (outcome === 'closed') assert.equal(fs.realpathSync(path), join(native, 'sessions'))
    else assert.ok(fs.lstatSync(path).isDirectory())
  })
}

function database(path:string, value:string) {
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT)')
    db.prepare('INSERT INTO threads VALUES (?, ?)').run(value,value)
  } finally { db.close() }
}

for (const name of ['projects','session_index.jsonl','state_5.sqlite']) for (const phase of ['before','after']) {
  test(`history upgrade recovers a process killed ${phase} moving ${name}`, linux, t => {
    const engine = name === 'projects' ? 'claude' : 'codex'
    const {store,local,native,start,tick,warnings,changes} = setup(t,engine)
    const entry = join(local,name), target = join(native,name)
    for (const [file,id] of [[entry,'two'],[target,'one']]) {
      if (name === 'projects') {
        fs.mkdirSync(file)
        fs.writeFileSync(join(file,id),id)
      } else if (name === 'session_index.jsonl') fs.writeFileSync(file,JSON.stringify({id})+'\n')
      else database(file,id)
    }
    const check = (file:string, ids:string[]) => {
      if (name === 'projects') {
        assert.deepEqual(fs.readdirSync(file).sort(),ids)
        for (const id of ids) assert.equal(fs.readFileSync(join(file,id),'utf8'),id)
      } else if (name === 'session_index.jsonl') {
        assert.equal(fs.readFileSync(file,'utf8'),ids.map(id => JSON.stringify({id})+'\n').join(''))
      } else {
        const db = new DatabaseSync(file,{readOnly:true})
        try {
          assert.deepEqual(db.prepare('SELECT id,title FROM threads ORDER BY id').all().map(row => ({...row})),
            ids.map(id => ({id,title:id})))
        } finally { db.close() }
      }
    }
    const child = fileURLToPath(new URL('./fixtures/history-upgrade-child.mts',import.meta.url))
    const result = spawnSync(process.execPath,[child,store,entry,phase],{
      cwd:store, env:{HOME:store,CODEX_HOME:native,CLAUDE_CONFIG_DIR:native}, encoding:'utf8', timeout:6000,
    })
    assert.equal(result.signal,'SIGKILL',result.stderr)
    assert.ok(result.stdout)
    check(target,['one','two'])
    assert.equal(fs.existsSync(entry),phase === 'before')
    check(phase === 'before' ? entry : result.stdout,['two'])
    const dirs = createProfileDirectories(store,() => ({list:[account]}))
    for (let attempt=0; attempt<2; attempt++) {
      start()
      tick()
      assert.deepEqual(warnings,[])
      assert.deepEqual(changes,phase === 'before' ? [engine] : [])
      dirs.prepareProfileLinks(engine,account.id)
      assert.equal(fs.realpathSync(entry),target)
      check(entry,['one','two'])
      if (phase === 'after') check(result.stdout,['two'])
    }
  })
}

test('startup retries a busy Codex profile, appends only missing index rows and skips a second upgrade', linux, t => {
  const {local,native,store,changes,warnings,start,tick} = setup(t)
  const name = 'session_index.jsonl', db = 'state_5.sqlite'
  const index = join(native,name), first = '{"id":"one"}', second = '{"id":"two"}'
  fs.writeFileSync(index,first)
  const inode = fs.statSync(index).ino
  fs.writeFileSync(join(local,name),first+'\n'+second)
  database(join(local,db),'two')
  database(join(native,db),'one')
  const held = fs.openSync(index,'r')
  try {
    start()
    tick()
    assert.ok(!fs.existsSync(join(store,'migration-backups')))
    assert.equal(fs.readFileSync(index,'utf8'),first)
  } finally { fs.closeSync(held) }
  tick(1000)
  assert.deepEqual(warnings,[])
  assert.deepEqual(changes,['codex'])
  assert.equal(fs.realpathSync(join(local,name)),index)
  assert.equal(fs.readFileSync(index,'utf8'),first+'\n'+second+'\n')
  assert.equal(fs.statSync(index).ino,inode)
  assert.equal(fs.realpathSync(join(local,db)),join(native,db))
  const conn = new DatabaseSync(join(native,db),{readOnly:true})
  try { assert.equal(conn.prepare('SELECT COUNT(*) AS n FROM threads').get()?.n,2) } finally { conn.close() }
  const saved = fs.readdirSync(join(store,'migration-backups'))
  start()
  tick()
  assert.deepEqual(fs.readdirSync(join(store,'migration-backups')),saved)
  assert.deepEqual(changes,['codex'])
})

test('only published Claude projects move, leaving other directories and unregistered profiles alone', linux, t => {
  const {local,native,start,tick,changes} = setup(t,'claude')
  const orphan = join(dirname(local),'ff001122','projects')
  const projects = join(local,'projects'), plans = join(local,'plans')
  for (const path of [orphan,projects,plans]) fs.mkdirSync(path,{recursive:true})
  fs.writeFileSync(join(projects,'original'),'ok')
  start()
  tick()
  assert.deepEqual(changes,['claude'])
  assert.equal(fs.realpathSync(projects),join(native,'projects'))
  assert.equal(fs.readFileSync(join(native,'projects','original'),'utf8'),'ok')
  assert.ok(fs.lstatSync(plans).isDirectory() && fs.lstatSync(orphan).isDirectory())
  assert.deepEqual(fs.readdirSync(native),['projects'])
})

test('a nonempty unknown SQLite table cannot disappear from the live account', linux, t => {
  const {local,native,start,tick,changes,warnings} = setup(t)
  const path = join(local,'state_5.sqlite')
  database(path,'private')
  database(join(native,'state_5.sqlite'),'original')
  const db = new DatabaseSync(path)
  try { db.exec("CREATE TABLE extra (data TEXT); INSERT INTO extra VALUES ('retain')") } finally { db.close() }
  start()
  tick()
  assert.ok(fs.lstatSync(path).isFile())
  assert.deepEqual(changes,[])
  assert.equal(warnings.length,1)
})

test('a lock acquired after the occupancy check defers rather than abandoning the upgrade', linux, t => {
  const {local,native,start,tick,changes,warnings} = setup(t)
  const file = join(local,'state_5.sqlite')
  database(file,'private')
  const lock = new DatabaseSync(file)
  const {readlinkSync} = fs
  t.mock.method(fs, 'readlinkSync', new Proxy(readlinkSync, {
    apply(fn,self,args) {
      const path = Reflect.apply(fn,self,args)
      return path === file && String(args[0]).startsWith('/proc/') ? 'unrelated' : path
    },
  }))
  syncBuiltinESMExports()
  try {
    lock.exec('BEGIN EXCLUSIVE')
    start()
    tick()
    assert.ok(fs.lstatSync(file).isFile())
  } finally { lock.close() }
  tick(1000)
  assert.deepEqual(warnings,[])
  assert.deepEqual(changes,['codex'])
  assert.equal(fs.realpathSync(file),join(native,'state_5.sqlite'))
})

for (const scenario of ['aborted','unregistered','replaced','unexpected fields','redirected','new entry','stale link']) {
  test(`startup never adopts an unsafe account: ${scenario}`, linux, t => {
    const {local,native,start,tick,controller,writeProfiles,changes} = setup(t)
    const path = join(local,'sessions')
    if (scenario !== 'new entry') fs.mkdirSync(path)
    if (scenario === 'unexpected fields') {
      const experimental = {...account,isolateWorkspaceData:true}
      writeProfiles({codex:{list:[experimental]}})
    }
    if (scenario === 'stale link') fs.symlinkSync(join(native,'missing'),join(local,'archived_sessions'))
    if (scenario === 'redirected') {
      fs.renameSync(local,local+'.other')
      fs.symlinkSync(local+'.other',local)
    }
    start()
    if (scenario === 'aborted') controller.abort()
    if (scenario === 'unregistered') writeProfiles({})
    if (scenario === 'replaced') fs.renameSync(path,path+'.old')
    if (scenario === 'new entry' || scenario === 'replaced') fs.mkdirSync(path)
    tick()
    assert.ok(fs.lstatSync(path).isDirectory())
    assert.deepEqual(changes,[])
    assert.deepEqual(fs.readdirSync(native),[])
  })
}

for (const path of ['sessions','session_index.jsonl','state_5.sqlite']) {
  test(`conflicting ${path} keeps both versions without automatic winner selection`, linux, t => {
    const {local,native,start,tick,warnings,changes} = setup(t)
    for (const [dir,value] of [[local,'private'],[native,'original']]) {
      const file = join(dir,path)
      if (path === 'sessions') {
        fs.mkdirSync(file)
        fs.writeFileSync(join(file,'item'),value)
      } else if (path === 'session_index.jsonl') fs.writeFileSync(file,JSON.stringify({id:'same',value}))
      else {
        database(file,'same')
        const db = new DatabaseSync(file)
        try { db.prepare('UPDATE threads SET title = ?').run(value) } finally { db.close() }
      }
    }
    start()
    tick()
    assert.equal(warnings.length,1)
    assert.deepEqual(changes,[])
    for (const [dir,value] of [[local,'private'],[native,'original']]) {
      const file = join(dir,path)
      assert.ok(!fs.lstatSync(file).isSymbolicLink())
      if (path === 'state_5.sqlite') {
        const db = new DatabaseSync(file,{readOnly:true})
        try { assert.equal(db.prepare('SELECT title FROM threads').get()?.title,value) } finally { db.close() }
      } else assert.ok(fs.readFileSync(path === 'sessions' ? join(file,'item') : file,'utf8').includes(value))
    }
  })
}
