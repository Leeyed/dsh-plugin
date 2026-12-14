// Linux, isolated loopback only. Run with a trusted local pre-SQLite commit ID.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { PluginHost } from '../../server/plugin-host.mjs'
import { stageRelease } from './fixtures/release-candidate.mts'

const ref = process.argv[2]
assert.match(ref ?? '', /^[a-f0-9]{7,40}$/)
assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
const repo = fileURLToPath(new URL('../..',import.meta.url))
const root = await mkdtemp(join(tmpdir(),'dc-release-'))
const legacy = join(root,'legacy'), candidate = join(root,'candidate'), cwd = join(root,'workspace')
const store = join(root,'dsh','direct-chat')
const web = createServer()
let dispose: (()=>Promise<void>) | undefined
async function unmount() {
  await dispose?.()
  dispose = undefined
}
async function mount(dir:string) {
  const { apply } = await import(pathToFileURL(join(dir,'index.mjs')).href) as typeof import('../../index.mjs')
  const host: PluginHost = {
    effect(start) { dispose=start() },
    connection:{admit(req){ return req.headers['x-test']==='fixture' ? {peer:{principal:{kind:'owner'}}} : {rejection:403} }},
    webServer:{register({handler}){ web.on('request',handler); return ()=>web.off('request',handler) }},
  }
  apply(host,{engines:[],engineModules:[join(root,'echo-engine.mts')]})
  assert.equal(web.listenerCount('request'),1)
}
try {
  const path = process.env.PATH
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env,{HOME:root,DSH_HOME:join(root,'dsh'),PATH:path,LANG:'C.UTF-8'})
  await mkdir(cwd)
  await mkdir(legacy)
  const archive = execFileSync('git',['archive',ref,'package.json','index.mjs','registry.mjs','server','engines','locale'],{cwd:repo,maxBuffer:32*1024*1024})
  execFileSync('tar',['-x','-C',legacy],{input:archive})
  await copyFile(join(repo,'examples/echo-engine.mts'),join(root,'echo-engine.mts'))
  const fileCount = await stageRelease(candidate)
  for (const file of ['registry.mjs','server/session-pet.mjs']) await import(pathToFileURL(join(candidate,file)).href)
  web.listen(0,'127.0.0.1')
  await once(web,'listening')
  const addr = web.address()
  assert.ok(addr && typeof addr !== 'string')
  const base = `http://127.0.0.1:${addr.port}/api/direct-chat/sessions`
  type Snapshot = {id:string;busy:boolean;messages:{role:string;text:string}[]}
  async function call(suffix:string,data?:object) {
    const res = await fetch(base+suffix,{
      method:data?'POST':'GET',body:JSON.stringify(data),headers:{'x-test':'fixture','content-type':'application/json'},signal:AbortSignal.timeout(10000),
    })
    assert.ok(res.ok,`HTTP ${res.status} for sessions${suffix}`)
    return await res.json() as Snapshot
  }
  await mount(legacy)
  const {id} = await call('',{engine:'echo',cwd})
  assert.ok(id)
  const expected:string[][] = []
  async function check(text?:string) {
    if (text) {
      await call(`/${id}/prompt`,{text})
      expected.push(['user',text],['assistant',text])
    }
    const deadline = Date.now()+5000
    let state = await call('/'+id)
    while (state.busy && Date.now()<deadline) { await delay(30); state=await call('/'+id) }
    assert.equal(state.busy,false)
    assert.equal(state.id,id)
    assert.deepEqual(state.messages.map(m=>[m.role,m.text]),expected)
  }
  await check('before upgrade')
  await unmount()
  const original = join(store,id+'.json')
  assert.equal(JSON.parse(await readFile(original,'utf8')).messages.length,2)
  await mount(candidate)
  await check()
  await check('after upgrade')
  await unmount()
  assert.equal(existsSync(original),false)
  assert.equal((await stat(join(store,'sessions.sqlite'))).mode & 0o077,0)
  await mount(candidate)
  await check()
  console.log(`Upgrade from ${ref}: ${fileCount} runtime files, JSON to SQLite, resume and remount passed`)
} finally {
  web.closeAllConnections()
  web.close()
  try { await unmount() } finally { await rm(root,{recursive:true,force:true}) }
}
