// Synthetic imports only. Keep the catalog free of bodies and measure both
// V8 heap strings and external strings while the deferred views are still live.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { nativeId } from '../../server/native-history.mjs'
import { agyCommandResult, appendExecutionText, claudeCommandResult, claudeToolResult,
  claudeToolTitle, codexCommandResult } from '../../server/tool-activity.mjs'
import { fixture } from '../session-account-fixture.mts'

const mib = 1024 ** 2
async function sample() {
  await setImmediate()
  assert.ok(global.gc, 'Run with --expose-gc')
  global.gc()
  global.gc()
  const { heapUsed, external } = process.memoryUsage()
  return { heapUsed, external }
}

const previews = {
  codex: (text:string) => ({execution:codexCommandResult('Wall time: 1 seconds\nOutput:\n'+text)}),
  claude: (text:string) => ({execution:claudeCommandResult('Bash',{}, {stdout:text})}),
  agy: (text:string) => ({execution:agyCommandResult({output:text},undefined)}),
  stream: (text:string) => ({execution:appendExecutionText(undefined,'output',text)}),
  title: (text:string) => ({title:claudeToolTitle('Bash',{command:text})}),
  read: (text:string) => claudeToolResult('Read',{}, {}, {file:{content:'first line with text\n'+text}}),
}

for (const [kind,preview] of Object.entries(previews)) test(`retained ${kind} previews`, async t => {
  const name = kind === 'agy' || kind === 'codex' ? kind : 'claude'
  const {engine,dir,call} = await fixture(t,{[name]:{}})
  const ids = Array.from({length:8},()=>randomUUID())
  for (const remoteId of ids) engine.imports.push({remoteId,cwd:dir,createdAt:1,updatedAt:2,messages:[]})
  let serial = 0
  engine.engine.history.messages = () => Array.from({length:8},()=>{
    const text = Buffer.alloc(mib,65+(serial++%26)).toString()
    const tool = {toolCallId:String(serial),status:'completed',...preview(text)}
    return {role:'assistant',text:'reply',tools:[tool],steps:[{kind:'tool',tool}]}
  })
  await call('GET','/sessions')
  t.mock.timers.enable({apis:['setTimeout']})
  const base = await sample()
  const paths = ids.map(id=>`/sessions/${nativeId(name,id)}`)
  const refs: string[] = []
  for (const path of paths) {
    const {data,status} = await call('GET',path+'?activity=deferred')
    assert.equal(status,200)
    assert.equal(data.messages.length,8)
    const ref = data.messages[0].activityRef
    assert.ok(ref)
    refs.push(ref)
  }
  const loaded = await sample()
  const detail = () => call<{tools:object[]}>('GET',`${paths[0]}/activity?index=0&ref=${refs[0]}`)
  const first = await detail()
  assert.equal(first.status,200)
  assert.deepEqual(first.data.tools[0],{toolCallId:'1',status:'completed',...preview('A'.repeat(mib))})
  assert.equal(serial,64)
  t.mock.timers.tick(600_000)
  const expired = await sample()
  assert.equal((await detail()).status,404)
  assert.equal(engine.starts.length,0)
  const heap = (loaded.heapUsed-base.heapUsed)/mib, external = (loaded.external-base.external)/mib
  console.log({kind,heap,external,expired:(expired.heapUsed+expired.external-base.heapUsed-base.external)/mib})
  // Wide margin for runtime noise: the previews are at most 1 MiB of text.
  assert.ok(heap+external < 16, 'Small previews retained large source strings')
})

for (const newline of ['\n','\r\n']) test(`large multiline previews (${JSON.stringify(newline)})`,async () => {
  const count = 524288
  const text = ('abc'.slice(newline.length-1)+newline).repeat(count)
  for (const kind of ['file','Read','Grep','Glob']) {
    const base = await sample()
    const start = performance.now()
    const result = kind === 'file' ? claudeToolResult('Read',{},{},{file:{content:text}})
      : claudeToolResult(kind,{},{content:text})
    const ms = performance.now()-start
    const heap = (process.memoryUsage().heapUsed-base.heapUsed)/mib
    assert.equal(result.read?.totalLines ?? result.search?.total,count)
    console.log({kind,ms,heap})
    assert.ok(heap < 16,'Large temporary line arrays')
  }
})
