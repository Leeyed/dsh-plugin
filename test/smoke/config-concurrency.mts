// Probe native per-process instruction scopes, without real credentials or inference.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

type ClaudeInit = {
  type: 'system'
  subtype: 'init'
  session_id: string
  skills: string[]
  tools: string[]
  slash_commands: string[]
  mcp_servers: { name: string }[]
}

function initialization(stdout: string) {
  const events: { type: string; subtype?: string }[] = stdout.trim().split('\n').map(line=>JSON.parse(line))
  return events.find((e): e is ClaudeInit => e.type==='system' && e.subtype==='init')
}

function hasOutput(error: unknown): error is { stdout: string; code?: unknown; killed?: unknown } {
  return error !== null && typeof error === 'object' && 'stdout' in error && typeof error.stdout === 'string'
}

function expectedExit(error: unknown) {
  if (!hasOutput(error) || error.code !== 1 || error.killed) throw error
  return error
}

const exec = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), 'direct-config-scope-'))
const cwd = join(root, 'workspace')
const cases = ['X', 'Y', 'default']
const captures = new Map<string, string>()
const skillName = 'dc-fixture-native-skill'
const selectedSkill = 'dc-fixture-selected-skill'
const unlistedSkill = 'dc-fixture-new-project-skill'
const commandSets = new Map<string, string[]>()
let claudeSessionId: string | undefined
const server = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const engine = req.url?.includes('/responses') ? 'codex' : req.url?.includes('/messages') ? 'claude' : null
  const label = /DC_TEST_CASE_(X|Y|default)/.exec(body)?.[1]
  if (engine && label) captures.set(`${engine}:${label}`, body)
  // The request is the observation. No inference or tool execution is needed.
  res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({error:{type:'invalid_request_error',message:'End of configuration probe'}}))
})
try {
  await mkdir(cwd)
  await new Promise<void>((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  const address = server.address()
  assert(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const env = { HOME:root, PATH:process.env.PATH, CODEX_HOME:join(root,'codex'), CLAUDE_CONFIG_DIR:join(root,'claude'),
    LANG:'C.UTF-8', NO_PROXY:'127.0.0.1', ANTHROPIC_BASE_URL:url, ANTHROPIC_API_KEY:'fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1' }
  await mkdir(env.CODEX_HOME)
  for (const name of [skillName, selectedSkill, unlistedSkill]) {
    const skillDir = join(name === unlistedSkill ? join(cwd,'.claude') : env.CLAUDE_CONFIG_DIR, 'skills', name)
    await mkdir(skillDir, {recursive:true})
    await writeFile(join(skillDir,'SKILL.md'), `---\nname: ${name}\ndescription: Native configuration smoke marker.\n---\nFixture instruction.\n`)
  }
  const nativeMcp = {command:process.execPath,args:[fileURLToPath(new URL('./fixtures/config-mcp.mts', import.meta.url))]}
  await writeFile(join(env.CLAUDE_CONFIG_DIR,'settings.json'),JSON.stringify({permissions:{deny:['WebFetch']}}))
  await writeFile(join(cwd,'.claude','settings.json'),JSON.stringify({permissions:{deny:['Edit']}}))
  await writeFile(join(cwd,'.claude','settings.local.json'),JSON.stringify({permissions:{deny:['Write']}}))
  await writeFile(join(env.CLAUDE_CONFIG_DIR,'.claude.json'), JSON.stringify({mcpServers:{'dc-fixture-native-mcp':nativeMcp}}))
  const codexServer = `command=${JSON.stringify(nativeMcp.command)}\nargs=${JSON.stringify(nativeMcp.args)}\n`
  await writeFile(join(env.CODEX_HOME,'config.toml'), `model="gpt-5"\nmodel_provider="fixture"\n[model_providers.fixture]\nname="fixture"\nbase_url="${url}/v1"\nwire_api="responses"\n[mcp_servers.fixture_native]\n${codexServer}[mcp_servers.fixture_selected]\nenabled=false\n${codexServer}`)
  for (const engine of ['codex', 'claude']) {
    async function run(label: string) {
      const marker = `DC_CONFIG_${label}`, prompt = `DC_TEST_CASE_${label}`
      const mcp = JSON.stringify({mcpServers: label === 'X' ? {'dc-fixture-selected-mcp':nativeMcp} : {}})
      const settings = JSON.stringify({skillOverrides:{[skillName]:'off', ...(label === 'Y' ? {'*':'off',[selectedSkill]:'off'} : {})}})
      const codexMcp = label === 'X' ? ['-c','mcp_servers.fixture_native.enabled=false','-c','mcp_servers.fixture_selected.enabled=true'] : label === 'Y' ? ['-c','mcp_servers={}'] : []
      if (engine === 'codex') {
        const {stdout} = await exec(engine,['mcp','list','--json',...codexMcp],{cwd,env,timeout:30000})
        const servers: { enabled: boolean; name: string }[] = JSON.parse(stdout)
        const enabled = servers.filter(s=>s.enabled).map(s=>s.name)
        assert.equal(enabled.includes('fixture_native'),label !== 'X',`${label}: native MCP after merge`)
        assert.equal(enabled.includes('fixture_selected'),label === 'X',`${label}: selected MCP after merge`)
      }
      const args = engine === 'codex' ? ['exec','--skip-git-repo-check', ...codexMcp, ...(label === 'default' ? [] : ['-c',`developer_instructions=${JSON.stringify(marker)}`]),prompt]
        : ['-p','--output-format','stream-json','--verbose', ...(label === 'default' ? [] : ['--append-system-prompt',marker,'--settings',settings,'--strict-mcp-config','--mcp-config',mcp]),'--',prompt]
      const pending = exec(engine,args,{cwd,env,timeout:30000})
      assert(pending.child.stdin)
      pending.child.stdin.end()
      let stdout: string
      try { ({stdout} = await pending) } catch (error) {
        if (!captures.has(`${engine}:${label}`) || !hasOutput(error) || error.killed) throw error
        stdout=error.stdout
      }
      const body = captures.get(`${engine}:${label}`)
      assert.ok(body, `${engine} did not send ${label}`)
      for (const other of ['X','Y']) assert.equal(body.includes(`DC_CONFIG_${other}`),other === label, `${engine}/${label}: ${other}`)
      if (engine === 'claude') {
        const init = initialization(stdout)
        assert.ok(init, 'Claude initialization inventory missing')
        if (label === 'X') claudeSessionId = init.session_id
        assert.equal(init.skills.includes(skillName),label==='default',`${label} native skill`)
        assert.equal(init.skills.includes(selectedSkill),label!=='Y',`${label} selected skill`)
        // A literal '*' override is not a default-deny policy for newly discovered skills.
        assert.ok(init.skills.includes(unlistedSkill),`${label}: revisit project skill discovery / wildcard support`)
        assert.equal(init.slash_commands.includes(skillName),label==='default',`${label} native command`)
        assert.equal(init.slash_commands.includes(selectedSkill),label!=='Y',`${label} selected command`)
        commandSets.set(label, init.slash_commands.filter(name => ![skillName,selectedSkill].includes(name)).sort())
        assert.equal(init.mcp_servers.some(s=>s.name==='dc-fixture-native-mcp'),label==='default',`${label} native MCP`)
        assert.equal(init.mcp_servers.some(s=>s.name==='dc-fixture-selected-mcp'),label==='X',`${label} selected MCP`)
        for (const [name, expected] of [['dc-fixture-native-mcp','default'], ['dc-fixture-selected-mcp','X']]) {
          assert.equal(init.tools.includes(`mcp__${name}__marker`), label === expected, `${label}: tool from ${name}`)
        }
        assert.ok(init.tools.includes('Read'), `${label} missing built-in Read`)
        assert.ok(!init.tools.includes('WebFetch'), `${label} user permission missing`)
        for (const tool of ['Edit','Write']) assert.ok(!init.tools.includes(tool),`${label}: workspace denial missing for ${tool}`)
      }
    }
    await Promise.allSettled(['X','Y'].map(run)).then(results => { for(const result of results) if(result.status==='rejected') throw result.reason })
    await run(cases[2])
    console.log(`${engine}: concurrent X/Y instructions stayed separate; default request had neither marker`)
    if (engine === 'claude') {
      assert.ok(commandSets.get('default')?.length, 'missing baseline commands')
      for (const label of ['X','Y']) assert.deepEqual(commandSets.get(label),commandSets.get('default'))
      console.log('Claude: per-name skill exclusions and strict MCP verified; other advertised commands unchanged')
      assert.ok(claudeSessionId)
      for (const strict of [false,true]) {
        const scope = strict ? ['--strict-mcp-config','--mcp-config',JSON.stringify({mcpServers:{'dc-fixture-selected-mcp':nativeMcp}})] : []
        const pending = exec('claude',['-p','--resume',claudeSessionId,'--output-format','stream-json','--verbose',...scope,'--','Resume inventory probe'],{cwd,env,timeout:30000})
        assert(pending.child.stdin)
        pending.child.stdin.end()
        const { stdout } = await pending.catch(expectedExit)
        const init = initialization(stdout)
        assert.equal(init?.session_id,claudeSessionId,'resume must reopen the original session')
        assert.equal(init.tools.includes('mcp__dc-fixture-native-mcp__marker'),!strict)
        assert.equal(init.tools.includes('mcp__dc-fixture-selected-mcp__marker'),strict)
      }
      console.log('Claude resume: bare resume rediscovered native MCP; explicit scope restored selected MCP')
      const plugin=join(root,'scope-plugin')
      await mkdir(join(plugin,'.claude-plugin'),{recursive:true})
      await writeFile(join(plugin,'.claude-plugin','plugin.json'),JSON.stringify({name:'scope-plugin',version:'1.0.0'}))
      const dir=join(plugin,'skills','chosen')
      await mkdir(dir,{recursive:true})
      await writeFile(join(dir,'SKILL.md'),'---\nname: chosen\ndescription: Scope marker\n---\nFixture.\n')
      const probe=exec('claude',['-p','--output-format','stream-json','--verbose','--setting-sources','','--plugin-dir',plugin,'--','Scope probe'],{cwd,env,timeout:30000})
      assert(probe.child.stdin)
      probe.child.stdin.end()
      const result=await probe.catch(expectedExit)
      const init=initialization(result.stdout)
      assert.ok(init && init.skills.includes('scope-plugin:chosen'),'explicit skill plugin missing')
      assert.ok(!init.skills.includes(skillName) && !init.skills.includes(unlistedSkill),'unexpected native skill discovery')
      assert.ok(init.tools.includes('WebFetch'),'re-evaluate source isolation: user-denied tool no longer advertised')
      console.log('Claude: disabling settings sources isolates fixture skills but also drops a user permission denial')
      const scopedArgs=['--setting-sources','','--settings',join(env.CLAUDE_CONFIG_DIR,'settings.json'),'--plugin-dir',plugin,'--strict-mcp-config','--mcp-config',JSON.stringify({mcpServers:{'dc-fixture-selected-mcp':nativeMcp}})]
      let scopedId = ''
      for (const resume of [false,true]) {
        const pending=exec('claude',['-p','--output-format','stream-json','--verbose',...(resume?['--resume',scopedId]:[]),...scopedArgs,'--','Explicit settings scope probe'],{cwd,env,timeout:30000})
        assert(pending.child.stdin)
        pending.child.stdin.end()
        const result=await pending.catch(expectedExit)
        const inventory=initialization(result.stdout)
        assert.ok(inventory?.session_id)
        if (resume) assert.equal(inventory.session_id,scopedId)
        scopedId=inventory.session_id
        assert.ok(inventory.skills.includes('scope-plugin:chosen'))
        for (const name of [skillName,selectedSkill,unlistedSkill]) assert.ok(!inventory.skills.includes(name))
        assert.ok(inventory.tools.includes('Read') && !inventory.tools.includes('WebFetch'))
        for (const tool of ['Edit','Write']) assert.ok(inventory.tools.includes(tool),`re-evaluate explicit user settings: ${tool} no longer advertised`)
        assert.ok(inventory.tools.includes('mcp__dc-fixture-selected-mcp__marker'))
        assert.ok(!inventory.tools.includes('mcp__dc-fixture-native-mcp__marker'))
      }
      console.log('Claude: explicit user settings retain user denial but lose project/local denials on both launch and scoped resume')
    }
  }
} finally { server.closeAllConnections(); server.close(); await rm(root,{recursive:true,force:true}) }
