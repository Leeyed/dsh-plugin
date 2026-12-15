// Real CLIs with a fixed command and a loopback-only model fixture. No SSE viewer.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { EngineEvents } from '../../engines/types.mjs'
import type { PluginHost } from '../../server/plugin-host.mjs'
import { sendFixtureResponse } from './fixtures/responses-event.mts'

const engine = process.argv[2]
const agent = engine === 'codex' && process.argv.includes('--agent')
assert.ok(engine === 'agy' || engine === 'codex')
if (!process.argv.includes('--inside')) {
  const repo = fileURLToPath(new URL('../..', import.meta.url))
  const fixture = 'test/smoke/background-commands.mts'
  const sources = ['package.json','index.mjs','registry.mjs','server','shared','engines',fixture,'test/smoke/fixtures/responses-event.mts']
  const child = spawnSync('/usr/bin/unshare', ['-Urn', '/usr/bin/bash', '-ec',
    '/usr/bin/ip link set lo up && exec /usr/bin/bwrap "$@"', 'background-command',
    '--unshare-user','--disable-userns','--unshare-pid','--unshare-ipc','--unshare-uts',
    '--cap-drop','ALL','--die-with-parent','--new-session','--ro-bind','/usr','/usr',
    '--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--tmpfs','/run','--tmpfs','/home','--dir','/home/fixture',
    '--ro-bind',join(homedir(),'.local/bin',engine),`/tmp/${engine}`,
    ...sources.flatMap(path=>['--ro-bind',join(repo,path),`/fixture/${path}`]),
    '--clearenv','--setenv','HOME','/home/fixture','--setenv','PATH','/tmp:/usr/bin',
    '--chdir','/home/fixture','/usr/bin/node',`/fixture/${fixture}`,engine,'--inside',...(agent?['--agent']:[]),
  ], { env:{PATH:'/usr/bin'}, stdio:['ignore','inherit','inherit'],timeout:60000 })
  if (child.error) throw child.error
  process.exit(child.status ?? 1)
}
assert.equal(process.env.HOME,'/home/fixture')
assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'Use a loopback-only network namespace')
const mounts = (await readFile('/proc/self/mountinfo','utf8')).split('\n')
for (const dir of ['/home','/run','/tmp']) assert.ok(mounts.some(line=>line.split(' ')[4]===dir && line.includes(' - tmpfs ')),`Isolate ${dir} first`)
const home = await mkdtemp(join(tmpdir(), 'dc-bg-'))
const cwd = join(home, 'work')
const command = 'sleep 12'
const marker = 'fixture-background-check'
let calls = 0, resumedContext = false
async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

const provider = createServer(async (req, res) => {
  if (!/responses$|:generateContent|:streamGenerateContent/.test(req.url ?? '')) return res.writeHead(404).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const { tools, input } = JSON.parse(body) as { input?:unknown[]; tools?: {name?: string; functionDeclarations?: {name:string}[]}[] }
  if (agent && JSON.stringify(input?.at(-1) ?? null).includes('fixture-child')) {
    await delay(4000)
    return sendFixtureResponse(res,'child-complete')
  }
  const primary = tools?.some(t => engine === 'agy' ? t.functionDeclarations?.some(f => f.name === 'run_command') : t.name === 'exec_command')
  if (primary) calls++
  if (primary && body.includes('follow up')) resumedContext = body.includes(marker) && body.includes('fixture-reply-2')
  const launch = primary && calls === 1
  const text = `fixture-reply-${primary ? calls : 'title'}`
  if (engine === 'agy') {
    const parts = launch ? [{functionCall:{name:'run_command', args:{CommandLine:command, WaitMsBeforeAsync:100, toolSummary:'Fixture sleep'}}}] : [{text}]
    const json = JSON.stringify({ candidates: [{content:{role:'model',parts},finishReason:'STOP'}] })
    if (req.url?.includes(':streamGenerateContent')) return res.writeHead(200, {'content-type':'text/event-stream'}).end(`data: ${json}\n\n`)
    return res.writeHead(200, {'content-type':'application/json'}).end(json)
  }
  if (!launch) return sendFixtureResponse(res, text)
  const item = {type:'function_call', id:'fc_001', call_id:'call_fixture', status:'completed',
    ...(agent ? {namespace:'multi_agent_v1',name:'spawn_agent',arguments:JSON.stringify({message:'fixture-child'})}
      : {name:'exec_command',arguments:JSON.stringify({cmd:command, yield_time_ms:100, login:false})})}
  const id = 'resp_background'
  res.writeHead(200, {'content-type':'text/event-stream'})
  for (const event of [
    {type:'response.created', response:{id,status:'in_progress'}},
    {type:'response.output_item.added', output_index:0, item:{...item,status:'in_progress',arguments:''}},
    {type:'response.output_item.done', output_index:0, item},
    {type:'response.completed', response:{id,status:'completed',output:[item]}},
  ]) res.write(`data: ${JSON.stringify(event)}\n\n`)
  res.end()
})

type Tool = {toolCallId:string; status:string; execution?:{background?:boolean;exitCode?:number}}
type State = {id:string;busy:boolean;engineReady:boolean;error?:string;permissions:EngineEvents['permission'][];agents:{id:string;status:string}[];
  messages:{role:string;text:string;tools?:Tool[]}[]; updates:{update:Tool}[]}
const web = createServer()
let dispose: (()=>Promise<void>) | undefined
try {
  const path = process.env.PATH
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, {HOME:home, DSH_HOME:join(home,'dsh'), PATH:path, LANG:'C.UTF-8', DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/no-session-bus'})
  await mkdir(cwd)
  const url = await listen(provider)
  if (engine === 'agy') {
    Object.assign(process.env, {GOOGLE_GEMINI_BASE_URL:url, GEMINI_API_KEY:'local-fixture'})
    const data = join(home, '.gemini', 'antigravity-cli')
    await mkdir(join(data,'cache'), {recursive:true})
    await writeFile(join(data,'cache','acp-auth-state.json'), JSON.stringify({methodId:'gemini-api-key'}))
    await writeFile(join(data,'settings.json'), JSON.stringify({modelProvider:'gemini'}))
  } else {
    const data = join(home,'.codex')
    await mkdir(data)
    // The outer bwrap fixture already isolates all files and networking. Nested bwrap cannot map UIDs here.
    await writeFile(join(data,'config.toml'), `model="gpt-5"
model_provider="fixture"
sandbox_mode="danger-full-access"
approval_policy="never"
[projects."${cwd}"]
trust_level="trusted"
[model_providers.fixture]
name="fixture"
base_url="${url}/v1"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
`)
  }
  const {apply} = await import('../../index.mjs')
  const host: PluginHost = {
    effect(start){ dispose=start() },
    connection:{admit(req){ return req.headers['x-test']==='fixture' ? {peer:{principal:{kind:'owner'}}} : {rejection:403} }},
    webServer:{register({handler}){ web.on('request',handler); return ()=>web.off('request',handler) }},
  }
  const mount = () => apply(host,{engines:[engine]})
  mount()
  const base = await listen(web)+'/api/direct-chat/sessions'
  async function call(suffix:string,data?:object) {
    const response = await fetch(base+suffix,{method:data?'POST':'GET',headers:{'content-type':'application/json','x-test':'fixture'},
      body:JSON.stringify(data),signal:AbortSignal.timeout(30000)})
    assert.ok(response.ok,`HTTP ${response.status}`)
    return await response.json() as State
  }
  const session = '/'+(await call('',{engine,cwd})).id
  await call(session+'/prompt',{text:marker})
  const deadline = Date.now()+15000
  while (calls < 2) {
    assert.ok(Date.now()<deadline, 'No command receipt')
    await delay(100)
    const state = await call(session)
    assert.ok(!state.error,state.error)
    for (const {toolCall, options} of state.permissions) {
      const option = options.find(o=>o.kind==='allow_once')
      assert.ok(option)
      await call(session+'/approve',{id:toolCall.toolCallId,option:option.optionId})
    }
  }
  await delay(1200)
  const mid = await call(session)
  const tools = mid.messages.flatMap(m=>m.tools??[]).concat(mid.updates.map(u=>u.update).filter(u=>u.toolCallId))
  assert.equal(mid.busy,engine==='agy')
  if (agent) {
    assert.deepEqual(mid.agents.map(a=>a.status),['running'])
    assert.ok('startedAt' in mid.agents[0] && typeof mid.agents[0].startedAt === 'number')
  }
  else {
    assert.equal(tools.length,1)
    assert.equal(tools[0].status,'in_progress')
    if (engine==='codex') assert.equal(tools[0].execution?.background,true)
  }
  console.log(engine,agent?mid.agents.map(a=>a.status):'command in progress','busy:',mid.busy)
  await delay(agent?4500:12500)
  for (const phase of ['live','remounted']) {
    if (phase==='remounted') { await dispose?.(); mount() }
    const resumed = !agent && phase==='remounted'
    const state = await call(session)
    assert.ok(!state.error,state.error)
    assert.equal(state.busy,false)
    assert.deepEqual(state.messages.filter(m=>m.role==='user').map(m=>m.text),resumed?[marker,'follow up']:[marker])
    const output = state.messages.filter(m=>m.role==='assistant').map(m=>m.text).join(' ').trim().split(/\s+/)
    const expected: string[] = engine==='agy'?['fixture-reply-2','fixture-reply-3']:['fixture-reply-2']
    if (resumed) expected.push(`fixture-reply-${expected.length+2}`)
    assert.deepEqual(output,expected)
    if (agent) {
      assert.deepEqual(state.agents.map(a=>a.status),['completed'])
      assert.ok(!('startedAt' in state.agents[0]))
      assert.equal(state.agents[0].id,mid.agents[0].id)
      console.log(engine,phase,'child completed after parent')
      continue
    }
    const finished = state.messages.flatMap(m=>m.tools??[])
    assert.equal(finished.length,1)
    assert.equal(finished[0].toolCallId,tools[0].toolCallId)
    assert.equal(finished[0].status,'completed')
    assert.equal(finished[0].execution?.exitCode,0)
    assert.equal(calls,expected.length+1)
    console.log(engine,phase,output.length,'reply segments, command completed')
    if (phase==='live') {
      // Only the fixture's own direct CLI child inside the isolated PID namespace.
      assert.equal(state.engineReady,true)
      const children = (await readFile(`/proc/self/task/${process.pid}/children`,'utf8')).trim().split(/\s+/)
      assert.equal(children.length,1)
      const pid = Number(children[0])
      assert.ok(Number.isInteger(pid) && pid>1)
      assert.equal(await readlink(`/proc/${pid}/exe`),`/tmp/${engine}`)
      process.kill(pid,'SIGKILL')
      const deadline = Date.now()+5000
      while ((await call(session)).engineReady) {
        assert.ok(Date.now()<deadline,'Dead CLI still marked ready')
        await delay(50)
      }
      await followUp()
    }
  }
  async function followUp() {
    // A fresh CLI must be able to resume the same conversation, not just display cached history.
    const previous = calls
    await call(session+'/prompt',{text:'follow up'})
    const deadline = Date.now()+10000
    let state = await call(session)
    while (state.busy && Date.now()<deadline) { await delay(50); state=await call(session) }
    assert.ok(!state.error,state.error)
    assert.equal(state.busy,false)
    assert.equal(calls,previous+1)
    assert.equal(resumedContext,true,'Provider did not receive the prior conversation')
    assert.deepEqual(state.messages.filter(m=>m.role==='user').map(m=>m.text),[marker,'follow up'])
    assert.equal(state.messages.at(-1)?.text.trim(),`fixture-reply-${calls}`)
    console.log(engine,'idle exit detected; follow-up delivered once')
  }
} finally {
  web.closeAllConnections()
  web.close()
  provider.closeAllConnections()
  provider.close()
  await dispose?.()
  await rm(home,{force:true,recursive:true})
}
