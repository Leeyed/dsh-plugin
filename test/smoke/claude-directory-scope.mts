// Run a real CLI against disposable homes, a Git workspace and a loopback endpoint.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { engine } from '../../engines/claude.mjs'
import { prepareClaudeConfigDirectory } from '../../server/claude-config-directory.mjs'
import { claudeProvider, type ClaudeFixtureRequest } from './fixtures/claude-provider.mts'

type Route = 0 | 1
type Turn = [prompt: string, route: Route]
type CliEvent = { type: string; subtype?: string; result?: string; session_id?: string; skills?: string[]; tools?: string[] }

const exec = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), 'dc-linked-scope-'))
const home = join(root,'home'), cwd = join(root,'repo'), native = join(home,'.claude'), history = join(native,'projects')
// The history reader has a deferred disk cache; keep it isolated through process exit.
process.env.DSH_HOME = join(root,'dsh')
process.once('exit', () => rmSync(root,{recursive:true,force:true}))
const prepared = new Map<string, Awaited<ReturnType<typeof prepareClaudeConfigDirectory>>>()
const requests: ClaudeFixtureRequest<Route>[] = []
const providers=[claudeProvider(0,requests),claudeProvider(1,requests)]
async function skill(base: string, name: string) {
  const path = join(base,name)
  await mkdir(path,{recursive:true})
  await writeFile(join(path,'SKILL.md'),`---\nname: ${name}\ndescription: Directory scope fixture\n---\nBODY_${name}_END\n`)
  return path
}
try {
  await mkdir(cwd); await exec('git',['init','-q',cwd],{env:{PATH:process.env.PATH,HOME:root}})
  await mkdir(history,{recursive:true})
  await mkdir(join(native,'rules'))
  await writeFile(join(native,'CLAUDE.md'),'Preserve user instruction FIXTURE_GLOBAL_GUIDE.\n')
  await writeFile(join(native,'rules','general.md'),'Preserve user rule FIXTURE_GLOBAL_RULE.\n')
  await writeFile(join(native,'settings.json'),JSON.stringify({permissions:{deny:['WebFetch']}}))
  const projectSkills = join(cwd,'.claude','skills')
  await skill(projectSkills,'dc-project')
  for (const [file,tool] of [['settings.json','Edit'],['settings.local.json','Write']]) {
    await writeFile(join(cwd,'.claude',file),JSON.stringify({permissions:{deny:[tool]},...(file==='settings.local.json'?{enabledMcpjsonServers:['project-allowed'],disabledMcpjsonServers:['project-disabled']}:{})}))
  }
  const mcp = {command:process.execPath,args:[fileURLToPath(new URL('./fixtures/config-mcp.mts',import.meta.url))]}
  await writeFile(join(cwd,'.mcp.json'),JSON.stringify({mcpServers:{'project-allowed':mcp,'project-disabled':mcp}}))
  for (const name of ['native','a','b']) {
    const selected = `dc-${name}`
    const source=await skill(join(root,'library'),selected), mcpServers={[selected]:mcp}
    if (name !== 'native') prepared.set(name,await prepareClaudeConfigDirectory({parent:root,nativeRoot:native,nativeMcpFile:join(home,'.claude.json'),cwd,skills:[{name:selected,path:source}],mcpServers}))
    else {
      await mkdir(join(native,'skills'))
      await symlink(source,join(native,'skills',selected),'dir')
      await writeFile(join(home,'.claude.json'),JSON.stringify({mcpServers,projects:{[cwd]:{mcpServers:{'project-local':mcp}}}}))
    }
  }
  await Promise.all(providers.map(api=>new Promise<void>((ok,fail)=>api.once('error',fail).listen(0,'127.0.0.1',ok))))
  function fixtureEnv(name: string, route: Route) {
    const address = providers[route].address()
    assert(address && typeof address !== 'string')
    const env: NodeJS.ProcessEnv = {HOME:home,PATH:process.env.PATH,LANG:'C.UTF-8',ANTHROPIC_BASE_URL:`http://127.0.0.1:${address.port}`,ANTHROPIC_API_KEY:`fixture-${route}`,CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',HTTPS_PROXY:'http://127.0.0.1:1',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost'}
    if (name !== 'native') {
      const config = prepared.get(name)
      assert(config)
      env.CLAUDE_CONFIG_DIR=config.directory
    }
    return env
  }
  const { stdout: version } = await exec('claude',['--version'],{cwd,env:fixtureEnv('native',0),timeout:45000})
  async function run(name: string, id: string | null, prompt: string, expectedProject: string[], route: Route = 0) {
    const env=fixtureEnv(name,route)
    const pending=exec('claude',['-p','--verbose','--output-format','stream-json',...(id?['--resume',id]:[]),'--',prompt],{cwd,env,timeout:45000,maxBuffer:4000000})
    assert(pending.child.stdin)
    pending.child.stdin.end()
    const result=await pending
    const events: CliEvent[] = result.stdout.trim().split('\n').map(line=>JSON.parse(line))
    assert.equal(events.find(e=>e.type==='result')?.result,`fixture-reply-${route}`)
    const init=events.find(x=>x.type==='system' && x.subtype==='init')
    assert.ok(init?.session_id,`${name}: no inventory`)
    assert(init.skills && init.tools)
    if(id) assert.equal(init.session_id,id)
    for (const label of ['a','b','native']) {
      assert.equal(init.skills.includes(`dc-${label}`),label===name,`${name}: skill ${label}`)
      assert.equal(init.tools.includes(`mcp__dc-${label}__marker`),label===name,`${name}: MCP ${label}`)
    }
    for (const project of expectedProject) assert.ok(init.skills.includes(project),`${name}: project discovery changed`)
    assert.ok(init.tools.includes('mcp__project-allowed__marker'),`${name}: approved project MCP missing`)
    assert.ok(init.tools.includes('mcp__project-local__marker'),`${name}: local-scope project MCP missing`)
    assert.ok(!init.tools.includes('mcp__project-disabled__marker'),`${name}: disabled project MCP active`)
    for (const tool of ['WebFetch','Edit','Write']) assert.ok(!init.tools.includes(tool),`${name}: lost denial ${tool}`)
    assert.ok(init.tools.includes('Read'))
    return init.session_id
  }
  async function runNamedAdapter(id: string | undefined, prompt: string, route: Route) {
    // The adapter merges custom env onto process.env; exclude all inherited credentials.
    const env={...Object.fromEntries(Object.keys(process.env).map(key=>[key,undefined])),...fixtureEnv('a',route)}
    const chunks: string[]=[]
    const adapter=await engine.start({cwd,env,resumeId:id,signal:AbortSignal.timeout(45000),emit(type,event){
      if (type==='update' && event.update.sessionUpdate==='agent_message_chunk') chunks.push(event.update.content.text)
    }})
    try {
      assert.ok(adapter.id)
      if (id) assert.equal(adapter.id,id)
      assert.equal((await adapter.prompt(prompt)).stopReason,'end_turn')
      assert.equal(chunks.join(''),`fixture-reply-${route}`)
      assert.match(adapter.mcpStatus(),/\*\*dc-a\*\*/)
      assert.doesNotMatch(adapter.mcpStatus(),/\*\*dc-(?:native|b)\*\*/)
      return adapter.id
    } finally {await adapter.close()}
  }
  function conversation(turns: Turn[]) {
    return turns.flatMap(([prompt,route])=>[['user',prompt],['assistant',`fixture-reply-${route}`]])
  }
  function assertProviderContext(since: number, turns: Turn[]) {
    const last = turns.at(-1)
    assert(last)
    const [prompt,route]=last
    const expected=conversation(turns).slice(0,-1)
    let matched=false
    for (const request of requests.slice(since)) {
      const messages=request.messages.flatMap(({role,content})=>{
        const blocks=typeof content==='string'?[{type:'text',text:content}]:content
        return blocks.filter(({type,text})=>type==='text' && typeof text==='string' && /^(ROUNDTRIP_|fixture-reply-)/.test(text))
          .map(({text})=>[role,text])
      })
      if (!messages.some(([role,text])=>role==='user' && text===prompt)) continue
      matched=true
      assert.equal(request.route,route,`${prompt}: wrong provider`)
      assert.deepEqual(messages,expected,`${prompt}: provider context`)
    }
    assert.ok(matched,`${prompt}: no provider request`)
  }
  async function assertNativeHistory(id: string, turns: Turn[], file?: string) {
    const rows=(await engine.history.list({home,directory:native})).filter(row=>row.remoteId===id)
    assert.equal(rows.length,1,`${id}: native history match count`)
    const [entry]=rows
    assert.equal(entry.cwd,cwd)
    if (file) assert.equal(entry.file,file)
    const messages=await engine.history.messages(entry)
    assert.deepEqual(messages.map(({role,text})=>[role,text]),conversation(turns),`${id}: native conversation`)
    return entry.file
  }
  const assertUserPolicy=(name: string, turns: ClaudeFixtureRequest<Route>[])=>{for(const marker of ['FIXTURE_GLOBAL_GUIDE','FIXTURE_GLOBAL_RULE']) assert.ok(turns.some(r=>JSON.stringify(r).includes(marker)),`${name}: lost ${marker}`)}
  const cliTurns: Turn[]=[['ROUNDTRIP_CLI_FIRST',0],['ROUNDTRIP_ADAPTER_RESUMES_CLI',1],['ROUNDTRIP_CLI_RETURNS',0]]
  const cliId=await run('native',null,cliTurns[0][0],['dc-project'])
  assertUserPolicy('native',requests)
  assertProviderContext(0,cliTurns.slice(0,1))
  const cliFile=await assertNativeHistory(cliId,cliTurns.slice(0,1))
  const namedStart=requests.length
  const results=await Promise.allSettled(['a','b'].map(name=>run(name,null,`/dc-${name}`,['dc-project'])))
  const ids=results.map(r=>{
    if(r.status==='rejected') throw r.reason
    return r.value
  })
  for(const name of ['a','b']) assertUserPolicy(name,requests.slice(namedStart).filter(r=>JSON.stringify(r.messages).includes(`BODY_dc-${name}_END`)))
  for(const name of ['a','b']) assert.ok(requests.some(r=>JSON.stringify(r.messages).includes(`BODY_dc-${name}_END`)),`${name}: selected skill body was not sent`)
  const [a,b]=ids; assert.notEqual(a,b)
  const files=await readdir(history,{recursive:true}); for(const id of [a,b]) assert.ok(files.some(f=>f.endsWith(`/${id}.jsonl`)))
  const beforeSwitch=requests.length
  const switches=await Promise.allSettled([run('a',a,'SECOND_TURN_A',['dc-project'],1),run('b',b,'SECOND_TURN_B',['dc-project'])])
  for(const r of switches) if(r.status==='rejected') throw r.reason
  for(const [marker,route,other] of [['SECOND_TURN_A',1,'SECOND_TURN_B'],['SECOND_TURN_B',0,'SECOND_TURN_A']] as const) {
    const turns=requests.slice(beforeSwitch).filter(r=>JSON.stringify(r.messages).includes(marker))
    assert.ok(turns.length)
    for(const r of turns) {
      assert.equal(r.route,route)
      assert.ok(JSON.stringify(r.messages).includes('fixture-reply-0'),'previous assistant reply missing')
      assert.ok(!JSON.stringify(r.messages).includes(other),'sibling prompt in history')
    }
  }
  await skill(projectSkills,'dc-after-launch')
  for(const name of ['a','native']) {
    const start=requests.length
    await run(name,a,'/dc-after-launch',['dc-project','dc-after-launch'])
    assert.ok(requests.slice(start).some(r=>JSON.stringify(r.messages).includes('BODY_dc-after-launch_END')),`${name}: project skill body was not sent`)
  }
  await run('native',a,'TERMINAL_HANDOFF_MARKER',['dc-project','dc-after-launch'])
  const handoff=requests.length
  await run('a',a,'BACK_IN_A',['dc-project','dc-after-launch'],1)
  assert.ok(requests.slice(handoff).some(r=>r.route===1 && ['TERMINAL_HANDOFF_MARKER','BACK_IN_A'].every(marker=>JSON.stringify(r.messages).includes(marker))),'named configuration did not resume terminal history')
  let before=requests.length
  await runNamedAdapter(a,'DIRECT_CHAT_ADAPTER_TURN',1)
  const resumed=requests.slice(before).find(r=>JSON.stringify(r.messages).includes('DIRECT_CHAT_ADAPTER_TURN'))
  assert.equal(resumed?.route,1)
  for(const text of ['TERMINAL_HANDOFF_MARKER','BACK_IN_A']) assert.ok(JSON.stringify(resumed.messages).includes(text))

  const project=['dc-project','dc-after-launch']
  before=requests.length
  await runNamedAdapter(cliId,...cliTurns[1])
  assertProviderContext(before,cliTurns.slice(0,2))
  await assertNativeHistory(cliId,cliTurns.slice(0,2),cliFile)
  before=requests.length
  await run('native',cliId,cliTurns[2][0],project,cliTurns[2][1])
  assertProviderContext(before,cliTurns)
  await assertNativeHistory(cliId,cliTurns,cliFile)

  const adapterTurns: Turn[]=[['ROUNDTRIP_ADAPTER_FIRST',1],['ROUNDTRIP_CLI_RESUMES_ADAPTER',0]]
  before=requests.length
  const adapterId=await runNamedAdapter(undefined,...adapterTurns[0])
  assert.ok(![cliId,a,b].includes(adapterId),'new adapter session reused an existing ID')
  assertProviderContext(before,adapterTurns.slice(0,1))
  const adapterFile=await assertNativeHistory(adapterId,adapterTurns.slice(0,1))
  before=requests.length
  await run('native',adapterId,adapterTurns[1][0],project,adapterTurns[1][1])
  assertProviderContext(before,adapterTurns)
  await assertNativeHistory(adapterId,adapterTurns,adapterFile)

  console.log(`${version.trim()} | Node ${process.version} | ${process.platform}/${process.arch}`)
  console.log('Concurrent A/B: linked user skills and MCP differed; all three fixture denials held. Both transcripts reached native history.')
  console.log('A resumed on provider 1; B resumed on provider 0. Both completed turns with their original inventories and prior replies.')
  console.log('Resume A: scoped and bare both loaded the new project skill body; bare resume used native user skills/MCP instead of A.')
  console.log('After a bare terminal turn, reopening A restored its named inventory and continued the terminal history on provider 1.')
  console.log('Direct Chat Claude adapter resumed A on provider 1 with terminal history and its selected MCP.')
  console.log('Bare CLI -> named adapter -> bare CLI: same ID and transcript; providers 0 -> 1 -> 0 received ordered prior prompts and replies.')
  console.log('Named adapter -> bare CLI: same ID and transcript; provider 0 received the adapter-created turn and reply.')
} finally {for(const api of providers){api.closeAllConnections();api.close()} for(const p of prepared.values()) await p.dispose()}
