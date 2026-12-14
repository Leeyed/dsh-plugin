// Run with loopback only. The local provider requests a single fixed sleep command.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PluginHost } from '../../server/plugin-host.mjs'

async function listen(server: Server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

let requests = 0, turns = 0
const marker = 'fixture-test-wake'
const provider = createServer(async (req,res) => {
  if (req.url?.split('?')[0] !== '/v1/messages' || req.headers['x-api-key'] !== 'fixture-only') return res.writeHead(404).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const input: { model:string; stream?:boolean; messages:unknown[]; tools?:{name:string}[] } = JSON.parse(body)
  const main = input.tools?.some(tool=>tool.name==='Bash') && JSON.stringify(input.messages).includes(marker)
  if (main) turns++
  const launch = main && turns===1
  const usage = {input_tokens:12,output_tokens:4}
  const message = {type:'message',id:'msg_'+(++requests),role:'assistant',model:input.model,usage}
  const text = `fixture-answer-${turns}`
  if (!input.stream) return res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({
    ...message,content:[{type:'text',text}],stop_reason:'end_turn',stop_sequence:null,
  }))
  const block = launch ? {type:'tool_use',id:'toolu_demo',name:'Bash',input:{}} : {type:'text',text:''}
  const delta = launch ? {type:'input_json_delta',partial_json:JSON.stringify({
    command:'sleep 4',run_in_background:true,description:'fixture sleep',
  })} : {type:'text_delta',text}
  res.writeHead(200,{'content-type':'text/event-stream'})
  for (const event of [
    {type:'message_start',message:{...message,content:[],stop_reason:null,stop_sequence:null}},
    {type:'content_block_start',index:0,content_block:block}, {type:'content_block_delta',index:0,delta},
    {type:'content_block_stop',index:0}, {type:'message_delta',delta:{stop_reason:launch?'tool_use':'end_turn',stop_sequence:null},usage},
    {type:'message_stop'},
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
})

const home = await mkdtemp(join(tmpdir(),'dc-claude-wake-'))
const web = createServer()
let dispose: (()=>Promise<void>) | undefined
try {
  const path = process.env.PATH
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env,{HOME:home,DSH_HOME:join(home,'dsh'),PATH:path,LANG:'C.UTF-8',
    ANTHROPIC_BASE_URL:await listen(provider),ANTHROPIC_API_KEY:'fixture-only',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'})
  const {apply} = await import('../../index.mjs')
  const host: PluginHost = {
    effect(start){ dispose=start() },
    connection:{admit(req){ return req.headers['x-test']==='fixture' ? {peer:{principal:{kind:'owner'}}} : {rejection:403} }},
    webServer:{register({handler}){ web.on('request',handler); return ()=>web.off('request',handler) }},
  }
  const mount = () => apply(host,{engines:['claude']})
  mount()
  const base = await listen(web)+'/api/direct-chat/sessions'
  async function call(suffix:string,data?:object) {
    const response = await fetch(base+suffix,{method:data?'POST':'GET',headers:{'content-type':'application/json','x-test':'fixture'},
      body:JSON.stringify(data),signal:AbortSignal.timeout(30000)})
    assert.ok(response.ok,`HTTP ${response.status}`)
    return await response.json() as {id:string;busy:boolean;messages:{role:string;text:string;tools?:{status:string}[]}[]}
  }
  const session = '/'+(await call('',{engine:'claude',cwd:home})).id
  await call(session+'/prompt',{text:marker})
  for (let attempt=0;attempt<100 && turns<3;attempt++) await delay(150)
  await delay(500)
  for (const phase of ['live','remounted']) {
    if (phase==='remounted') { await dispose?.(); mount() }
    const state = await call(session)
    assert.equal(state.busy,false)
    assert.deepEqual(state.messages.filter(m=>m.text).map(m=>[m.role,m.text]),[
      ['user',marker],['assistant','fixture-answer-2'],['assistant','fixture-answer-3'],
    ])
    assert.deepEqual(state.messages.flatMap(m=>m.tools?.map(tool=>tool.status) ?? []),['completed'])
    assert.equal(turns,3)
    console.log(`Claude background wake (${phase}): one input, two replies, one completed command`)
  }
} finally {
  web.closeAllConnections()
  web.close()
  provider.closeAllConnections()
  provider.close()
  await dispose?.()
  await rm(home,{force:true,recursive:true})
}
