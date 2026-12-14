import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { agyDefaultMcpServers } from '../../server/agy-default-mcp.mjs'

assert.equal(process.platform, 'linux')
assert.ok(Object.values(networkInterfaces()).flat().every(address => address?.internal), 'Use a loopback-only network namespace')
const cwd = await mkdtemp(join(tmpdir(), 'dc-agy-scope-'))
const fixture = fileURLToPath(new URL('./fixtures/config-mcp.mts', import.meta.url))
const startup = process.argv[3] === '--mcp-startup'
const overlay = process.argv[3] === '--mcp-overlay'
type Tool = {name:string}
type Input = {tools?: {functionDeclarations?: Tool[]; function_declarations?: Tool[]}[]; systemInstruction?: unknown; system_instruction?: unknown}
type Reply = {id?:number; error?:{message:string}; result?:{authMethods?:{id:string}[];sessionId?:string;agentCapabilities?:{mcpCapabilities?:object}}}
const captures: {agent:boolean;native:boolean;selected:boolean;tools:string[]}[] = []
const server = createServer(async (req,res) => {
  let body = ''; for await (const part of req) body += part
  if (!req.url || !/generateContent/i.test(req.url)) { res.writeHead(404).end(); return }
  const input: Input = JSON.parse(body)
  const tools = (input.tools ?? []).flatMap(t => t.functionDeclarations ?? t.function_declarations ?? []).map(f=>f.name)
  const agent = JSON.stringify(input.systemInstruction ?? input.system_instruction ?? {}).includes('DC_AGENT_SCOPE_MARKER')
  if (tools.includes('call_mcp_tool') || agent || (startup && tools.includes('read_file'))) captures.push({agent,native:body.includes('nativefixture'),selected:body.includes('selectedfixture'),tools})
  const reply = {candidates:[{content:{role:'model',parts:[{text:'scope-ok'}]},finishReason:'STOP'}]}
  if (req.url.includes('streamGenerateContent')) res.writeHead(200,{'content-type':'text/event-stream'}).end(`data: ${JSON.stringify(reply)}\n\n`)
  else res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(reply))
})
try {
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  const address = server.address()
  assert.ok(address && typeof address==='object')
  const env = {HOME:cwd, PATH:process.env.PATH,GEMINI_API_KEY:'local-fixture',GOOGLE_GEMINI_BASE_URL:`http://127.0.0.1:${address.port}`,HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost',DBUS_SESSION_BUS_ADDRESS:'unix:path='+join(cwd,'no-session-bus')}
  const nativeReady = join(cwd,'native.ready')
  const selectedReady = join(cwd,'selected.ready')
  const gate = join(cwd, 'release')
  await promisify(execFile)('agy',['mcp','add','nativefixture',process.execPath,fixture,'native',nativeReady,...(startup ? [gate] : [])],{cwd,env,timeout:10000})
  const agents = join(cwd,'.agents','agents')
  await mkdir(agents,{recursive:true})
  await writeFile(join(agents,'dc-scope.md'),'---\nname: dc-scope\ndescription: Scope fixture\nskills: []\nmcpServers: []\n---\nDC_AGENT_SCOPE_MARKER\n')
  const named = join(cwd, 'named')
  if (startup) await cp(join(cwd, '.gemini', 'config'), join(named, 'config'), {recursive:true})
  const labels = overlay ? ['disabled-control','missing','collision','disabled','plugin'] : startup ? ['default', 'named', 'worker-named'] : ['default','selected','empty','worker-selected','worker-empty','agent-empty']
  for (const label of labels) {
    const selected = label === 'selected' || label === 'worker-selected'
    const ready = selected ? [nativeReady, selectedReady] : [nativeReady]
    for (const path of ready) await rm(path, {force:true})
    const flags = startup || overlay || label === 'default' ? [] : ['--include-default-customizations=false']
    const localReady = join(cwd, `${label}.ready`)
    let mcpServers=selected||(overlay && label!=='disabled-control')?[{name:'selectedfixture',command:process.execPath,args:[fixture,'selected',selectedReady],env:[]}]:[]
    if (overlay) {
      for (const path of [selectedReady,localReady]) await rm(path,{force:true})
      const home=join(named,label), gemini=join(home,'.gemini'), config=join(gemini,'config')
      await mkdir(config,{recursive:true})
      const service=(ready:string)=>({command:process.execPath,args:[fixture,'marker',ready]})
      await writeFile(join(config,'mcp_config.json'),JSON.stringify({mcpServers:{nativefixture:service(nativeReady),
        ...(label==='missing'||label==='plugin'?{}:{selectedfixture:service(localReady)})}}))
      if (label==='plugin') {
        const command=join(cwd,'standalone')
        await writeFile(command,`#!/bin/sh\nexec ${process.execPath} ${fixture} selected ${selectedReady}\n`,{mode:0o700})
        const native=join(cwd,'.gemini')
        await writeFile(join(native,'config','mcp_config.json'),JSON.stringify({mcpServers:{
          nativefixture:{command},selectedfixture:{command,disabled:false},disabledfixture:{command,disabled:true},
        }}),{mode:0o600})
        mcpServers=agyDefaultMcpServers(native,gemini)
        assert.deepEqual(mcpServers,[{name:'selectedfixture',command,args:[],env:[]}])
      }
      if (label.startsWith('disabled')) {
        const options={cwd,env:{...env,HOME:home},timeout:10000}
        await promisify(execFile)('agy',['mcp','disable','selectedfixture'],options)
        const list=await promisify(execFile)('agy',['mcp','list'],options)
        assert.match(list.stdout,/selectedfixture\s+stdio\s+disabled/)
        const saved=JSON.parse(await readFile(join(config,'mcp_config.json'),'utf8'))
        assert.equal(saved.mcpServers.selectedfixture.disabled,true)
        assert.ok(!existsSync(localReady))
      }
      flags.push('--gemini-dir',gemini)
    }
    if (startup) {
      for (const path of [gate, gate + '.waiting']) await rm(path, {force:true})
      if (label.endsWith('named')) flags.push('--gemini-dir', named, '--app-data-dir', '../.gemini/antigravity-cli')
    }
    if (label.startsWith('worker-')) flags.push('--process-per-session')
    if (label === 'agent-empty') flags.push('--agent','dc-scope')
    const child = spawn('agy',['acp','--disable-telemetry',...flags],{cwd,env,stdio:['pipe','pipe','ignore']})
    const exit = once(child,'exit'), output=createInterface({input:child.stdout}), lines=output[Symbol.asyncIterator]()
    const events: string[] = []
    if (startup) output.on('line', line => {
      const msg: {method?:string; params?:{update?:{sessionUpdate?:string}}} = JSON.parse(line)
      if (msg.method) events.push(msg.params?.update?.sessionUpdate ?? msg.method)
    })
    const timeout=setTimeout(()=>child.kill('SIGKILL'),25000)
    async function rpc(id: number, method: string, params: object) {
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
      for (;;) {
        const {value,done}=await lines.next(); assert.ok(!done,`ACP ended during ${method}`)
        const msg: Reply = JSON.parse(value); if(msg.id!==id)continue
        assert.ok(!msg.error,`${method}: ${msg.error?.message}`)
        return msg.result ?? {}
      }
    }
    try {
      const hello=await rpc(1,'initialize',{protocolVersion:1,clientCapabilities:{}})
      assert.ok(hello.authMethods?.some(m=>m.id==='gemini-api-key'),'AGY lacks fixture authentication method')
      await rpc(4,'authenticate',{methodId:'gemini-api-key'})
      const {sessionId}=await rpc(2,'session/new',{cwd,mcpServers})
      assert.ok(sessionId)
      if (overlay) {
        const deadline=Date.now()+5000
        const hasLocal=label!=='missing' && label!=='plugin', hasAcp=label!=='disabled-control'
        while (!existsSync(nativeReady) || (hasAcp && !existsSync(selectedReady)) || (hasLocal && !existsSync(localReady))) {
          assert.ok(Date.now()<deadline,`${label}: MCP tools/list timed out`)
          await delay(20)
        }
        await delay(300)
        const start=captures.length
        await rpc(3,'session/prompt',{sessionId,prompt:[{type:'text',text:'Scope inventory'}]})
        const request=captures[start]
        assert.ok(request?.native)
        const observed={accountStarted:existsSync(localReady),acpStarted:existsSync(selectedReady),advertised:request.selected}
        console.log({label,...observed})
        assert.deepEqual(observed,{accountStarted:hasLocal,acpStarted:hasAcp,advertised:true},
          `${label}: re-evaluate ACP native disable and collision handling`)
        if (label==='plugin') {
          const saved=JSON.parse(await readFile(join(named,label,'.gemini','config','mcp_config.json'),'utf8'))
          assert.deepEqual(Object.keys(saved.mcpServers),['nativefixture'])
        }
        continue
      }
      if (startup) {
        const prompt = async (id: number) => {
          const start = captures.length
          await rpc(id, 'session/prompt', {sessionId, prompt:[{type:'text', text:`Inventory ${id}`}]})
          const request = captures[start]
          assert.ok(request, 'Missing model request')
          return request.native
        }
        const waitFor = async (path:string) => {
          const deadline = Date.now() + 6000
          while (!existsSync(path)) {
            assert.ok(Date.now() < deadline, 'MCP fixture timed out')
            await delay(10)
          }
        }
        const readyAtNew = existsSync(nativeReady)
        await waitFor(gate + '.waiting')
        const first = await prompt(5)
        const readyAfterFirst = existsSync(nativeReady)
        const throughFirst = events.splice(0)
        await writeFile(gate, 'release')
        await waitFor(nativeReady)
        // Observation window only. A fixture response is not a production readiness signal.
        await delay(500)
        const afterRelease = events.splice(0)
        const second = await prompt(6)
        console.log(JSON.stringify({label, mcpCapabilities:hello.agentCapabilities?.mcpCapabilities,
          readyAtNew, readyAfterFirst, first, second, throughFirst, afterRelease}))
        assert.ok(second, 'Native MCP not advertised after discovery')
        continue
      }
      // ACP session/new may return before the MCP processes finish tools/list.
      const deadline = Date.now() + 5000
      while (!ready.every(path => existsSync(path))) {
        assert.ok(Date.now() < deadline, `${label}: MCP tools/list timed out`)
        await delay(20)
      }
      // Workers publish the inventory asynchronously even after tools/list has replied.
      await delay(200)
      const start=captures.length
      await rpc(3,'session/prompt',{sessionId,prompt:[{type:'text',text:'Scope inventory'}]})
      const requests=captures.slice(start); assert.ok(requests.length,`${label}: missing MCP dispatcher`)
      for(const inventory of requests) {
        if (label === 'agent-empty') assert.ok(inventory.agent,'custom agent instructions missing')
        assert.equal(inventory.native,true,`${label}: revisit native MCP discovery`)
        assert.equal(inventory.selected,selected,`${label}: ACP server selection`)
        assert.ok(inventory.tools.includes('read_file'),`${label}: built-in read missing`)
      }
      console.log(`AGY ${label}: native MCP advertised; explicit MCP ${selected?'present':'absent'}`)
    } finally {clearTimeout(timeout);child.stdin.end();child.kill();await exit}
  }
} finally {server.closeAllConnections();server.close();await rm(cwd,{recursive:true,force:true})}
