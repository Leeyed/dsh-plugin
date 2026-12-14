// Linux, loopback only: unshare -Urn -- bash -ec 'ip link set lo up; exec node test/smoke/codex-directory-scope.mts'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { migrateCodexSharedHistory } from '../../server/profile-migration.mjs'
import { createProfileDirectories } from '../../server/profile-directories.mjs'
import { preserveCodexResumePaths } from '../../server/codex-account-history.mjs'

type InputMessage = { role?: string }
type ProviderInput = {
  tools: { name?: string; type?: string; tools?: { name?: string }[] }[]
  input: string | InputMessage[]
}
type CliEvent = { type: string; thread_id?: string; item?: { text?: string } }
type TurnOptions = { resume?: string; selectors?: string[]; codexHome?: string }
type Skill = { path: string; enabled: boolean }

const exec = promisify(execFile)
assert.ok(Object.values(networkInterfaces()).flat().every(address => address?.internal),
  'Run inside a loopback-only network namespace; see the command above.')
const root = await mkdtemp('/tmp/dc-codex-directory-scope-')
const home = join(root, 'home'), cwd = join(root, 'repo')
const native = join(home, '.codex'), named = join(root, 'named-codex')
const userSkills = join(home, '.agents', 'skills'), projectSkills = join(cwd, '.agents', 'skills')
const q = JSON.stringify
const env = {
  HOME: home, PATH: process.env.PATH, LANG: 'C.UTF-8', TMPDIR: join(root, 'tmp'),
  GIT_CONFIG_NOSYSTEM: '1', FIXTURE_KEY: 'fixture-codex-key',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
  ALL_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
}
const requests: { input: ProviderInput; route: string }[] = []
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url || !/^\/(native|named)\/v1\/responses$/.test(req.url)) return res.writeHead(404).end()
  if (req.headers.authorization !== 'Bearer fixture-codex-key') return res.writeHead(401).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const input: ProviderInput = JSON.parse(body)
  requests.push({ input, route: req.url.split('/')[1] })
  const reply = `FIXTURE_REPLY_${requests.length}`
  const item = { id: `msg_${requests.length}`, type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: reply, annotations: [] }] }
  const id = `resp_${requests.length}`
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of [
    { type: 'response.created', response: { id, status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, delta: reply },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item] } },
  ]) res.write(`data: ${q(event)}\n\n`)
  res.end()
})

async function skill(base: string, name: string, marker = name) {
  const dir = join(base, name)
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'SKILL.md')
  await writeFile(file, `---\nname: ${name}\ndescription: Catalog marker for ${marker}.\n---\nFixture skill.\n`)
  return file
}

async function turn(route: 'native' | 'named', prompt: string, { resume, selectors, codexHome }: TurnOptions = {}) {
  const start = requests.length
  const pending = exec('codex', [
    'exec', ...(resume ? ['resume'] : []), '--json',
    ...(selectors ? ['-c', `skills.config=[${selectors.join(',')}]`] : []),
    ...(resume ? [resume] : []), prompt,
  ], { cwd, env: { ...env, CODEX_HOME:codexHome ?? (route === 'native' ? undefined : named) }, timeout: 30000, maxBuffer: 4_000_000 })
  assert(pending.child.stdin)
  pending.child.stdin.end()
  const { stdout, stderr } = await pending
  const events: CliEvent[] = stdout.trim().split('\n').map(line => JSON.parse(line))
  const id = events.find(event => event.type === 'thread.started')?.thread_id
  assert.ok(id, `${prompt}: missing thread ID`)
  if (resume) assert.equal(id, resume)
  assert.equal(requests.length, start + 1, `${prompt}: expected one loopback request`)
  assert.equal(requests[start].route, route)
  const { input } = requests[start]
  const wire = q(input)
  assert.ok(wire.includes(prompt))
  assert.ok(wire.includes('DC_PROJECT_AGENTS_MARKER'), `${prompt}: project AGENTS.md missing`)
  assert.ok(input.tools.some(tool => tool.name === 'mcp__fixture_project__marker' ||
    (tool.name === 'mcp__fixture_project' && tool.tools?.some(nested => nested.name === 'marker'))),
    `${prompt}: project MCP tool missing; tools=${q(input.tools.map(tool => tool.name ?? tool.type))}\n${stderr}`)
  const reply = `FIXTURE_REPLY_${start + 1}`
  assert.ok(events.some(event => event.item?.text === reply), `${prompt}: missing fixture reply`)
  const catalogs = (Array.isArray(input.input) ? input.input : [input.input])
    .flatMap((message, index) => {
      const markers = [...q(message).matchAll(/Catalog marker for ([\w-]+)\./g)].map(match => match[1])
      return markers.length ? [{ index, role: typeof message === 'string' ? undefined : message.role, markers }] : []
    })
  return { id, wire, reply, catalogs }
}

function catalog({ catalogs }: Awaited<ReturnType<typeof turn>>, shown: string[], hidden: string[]) {
  const latest = catalogs.at(-1)?.markers ?? []
  for (const name of shown) assert.ok(latest.includes(name), `missing skill ${name}: ${q(catalogs)}`)
  for (const name of hidden) assert.ok(!latest.includes(name), `unexpected skill ${name}: ${q(catalogs)}`)
}

try {
  for (const dir of [cwd, native, named, env.TMPDIR]) await mkdir(dir, { recursive: true })
  const { stdout } = await exec('codex', ['--version'], { cwd, env })
  console.log(stdout.trim())
  await exec('git', ['init', '-q'], { cwd, env })
  await writeFile(join(cwd, 'AGENTS.md'), 'DC_PROJECT_AGENTS_MARKER\n')
  await mkdir(join(cwd, '.codex'))
  const mcp = fileURLToPath(new URL('./fixtures/config-mcp.mts', import.meta.url))
  // A CLI override is a deep merge, not an independent user-level registration.
  const overlay = join(root, 'overlay')
  await mkdir(overlay)
  await writeFile(join(overlay, 'config.toml'), '[mcp_servers.duplicate]\ncommand="/usr/bin/true"\nargs=["account-argument"]\n')
  const merged = await exec('codex', ['-c','mcp_servers.duplicate={command="/usr/bin/false"}', 'mcp','list','--json'],
    {cwd,env:{...env,CODEX_HOME:overlay},timeout:15000})
  const registrations: {name:string; transport:{command:string; args:string[]}}[] = JSON.parse(merged.stdout)
  const duplicate = registrations.find(item => item.name === 'duplicate')?.transport
  assert.equal(duplicate?.command, '/usr/bin/false')
  assert.deepEqual(duplicate.args, ['account-argument'], 'Revisit MCP overlay: account arguments no longer merged')
  console.log('MCP override changed the executable but retained the account arguments.')
  await writeFile(join(cwd, '.codex', 'config.toml'),
    `[mcp_servers.fixture_project]\ncommand=${q(process.execPath)}\nargs=[${q(mcp)}]\n`)
  const excluded = await skill(userSkills, 'dc-home-excluded')
  await skill(projectSkills, 'dc-project')
  await skill(join(native, 'skills'), 'dc-native-only')
  await skill(join(named, 'skills'), 'dc-selected')
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  for (const [route, directory] of [['native', native], ['named', named]]) {
    await writeFile(join(directory, 'config.toml'), `model="gpt-5"
model_provider="fixture"
approval_policy="never"
sandbox_mode="read-only"
web_search="disabled"
check_for_update_on_startup=false
[analytics]
enabled=false
[features]
plugins=false
remote_models=false
[skills.bundled]
enabled=false
[projects.${q(cwd)}]
trust_level="trusted"
[model_providers.fixture]
name="fixture"
base_url="http://127.0.0.1:${address.port}/${route}/v1"
env_key="FIXTURE_KEY"
wire_api="responses"
request_max_retries=0
stream_max_retries=0
`)
  }
  const empty = join(root,'empty-native')
  const profile = join(root,'profiles','codex','first')
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = empty
  try {
    createProfileDirectories(root, () => ({list:[]})).prepareProfileLinks('codex','first')
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  }
  for (const dir of [empty, profile]) await writeFile(join(dir,'config.toml'),await readFile(join(native,'config.toml')))
  const initial = await turn('native','DC_FIRST_PROFILE',{codexHome:profile})
  assert.equal(await realpath(join(profile,'state_5.sqlite')),join(empty,'state_5.sqlite'))
  preserveCodexResumePaths(empty,profile)
  await rename(profile,profile+'.removed')
  const resumed = await turn('native','DC_RESUME_FIRST_PROFILE',{codexHome:empty,resume:initial.id})
  assert.ok(resumed.wire.includes(initial.reply))
  const state = new DatabaseSync(join(empty,'state_5.sqlite'),{readOnly:true})
  try { assert.ok(state.prepare('SELECT 1 FROM threads WHERE id = ?').get(initial.id)) } finally { state.close() }
  assert.ok(!(await lstat(profile).catch(()=>undefined)))
  console.log('An empty native history initialized through the account links and resumed after account removal.')

  const first = await turn('native', 'DC_NATIVE_FIRST')
  catalog(first, ['dc-native-only', 'dc-home-excluded', 'dc-project'], ['dc-selected'])
  const baseline = await turn('named', 'DC_NAMED_BASELINE')
  catalog(baseline, ['dc-selected', 'dc-home-excluded', 'dc-project'], ['dc-native-only'])
  console.log('Separate CODEX_HOME isolates its own skills, but the same HOME still contributes ~/.agents/skills.')

  // A bare exec need not create a title entry. Seed one in native history before linking.
  await appendFile(join(native, 'session_index.jsonl'), q({ id: first.id, thread_name: 'Fixture history', updated_at: new Date().toISOString() }) + '\n')
  const history = migrateCodexSharedHistory(native, named, {backupDir:join(root,'backups'),rejectConflicts:true})
  const links = ['sessions', 'archived_sessions', 'session_index.jsonl', 'state_5.sqlite']
  async function assertLinks() {
    for (const file of links) {
      assert.ok((await lstat(join(named, file))).isSymbolicLink(), `${file}: ${q(history)}`)
      assert.equal(await realpath(join(named, file)), await realpath(join(native, file)))
    }
  }
  await assertLinks()
  const byName = ['{name="dc-home-excluded",enabled=false}']
  const scoped = await turn('named', 'DC_NAMED_RESUME', { resume: first.id, selectors: byName })
  catalog(scoped, ['dc-selected', 'dc-project'], ['dc-home-excluded', 'dc-native-only'])
  assert.ok(scoped.catalogs.slice(0, -1).some(({ markers }) =>
    markers.includes('dc-home-excluded') && markers.includes('dc-native-only')), 'expected the old native catalog in resumed input')
  console.log('Named resume filters the current catalog, but still sends the earlier native catalog in history.')
  assert.ok(scoped.wire.includes(first.reply))
  const back = await turn('native', 'DC_NATIVE_RESUME', { resume: first.id })
  catalog(back, ['dc-native-only', 'dc-home-excluded', 'dc-project'], ['dc-selected'])
  assert.ok(back.wire.includes(scoped.reply))
  console.log('Exact name exclusion is process-local; native -> named -> native kept the ID and previous replies.')

  const late = await skill(userSkills, 'dc-home-late')
  await skill(projectSkills, 'dc-project-late')
  const selected = ['dc-selected', 'dc-project', 'dc-project-late']
  const byPath = await turn('named', 'DC_NAMED_PATH', {
    resume: first.id, selectors: [`{path=${q(excluded)},enabled=false}`],
  })
  catalog(byPath, [...selected, 'dc-home-late'], ['dc-home-excluded', 'dc-native-only'])
  assert.ok(byPath.wire.includes(back.reply))
  const wildcard = await turn('named', 'DC_NAMED_WILDCARD', {
    selectors: ['{name="*",enabled=false}', '{name="dc-selected",enabled=true}'],
  })
  catalog(wildcard, [...selected, 'dc-home-excluded', 'dc-home-late'], ['dc-native-only'])
  console.log('Exact SKILL.md path excludes only that skill; name="*" is not default-deny. New HOME and project skills are discovered.')
  await skill(projectSkills, 'dc-home-excluded', 'dc-project-same-name')
  const enumerated = await turn('named', 'DC_NAMED_ENUMERATED', {
    selectors: [excluded, late].map(file => `{path=${q(file)},enabled=false}`),
  })
  catalog(enumerated, [...selected, 'dc-project-same-name'], ['dc-home-excluded', 'dc-home-late', 'dc-native-only'])
  console.log('Enumerating both unwanted user paths leaves the same-named project skill in the current catalog.')
  const child=spawn('codex',['-c',`skills.config=[{path=${q(excluded)},enabled=false},{path=${q(late)},enabled=false}]`,'app-server','--stdio'],{
    cwd,env:{...env,CODEX_HOME:named},stdio:['pipe','pipe','ignore'],timeout:15000,
  })
  const closed=once(child,'exit'), lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  let nextId=0
  async function rpc(method: string, params: object) {
    const id=++nextId;child.stdin.write(q({id,method,params})+'\n')
    for (;;) {
      const line=await lines.next();assert.ok(!line.done,`No reply to ${method}`)
      const msg: {id?: number; error?: unknown; result?: unknown} = JSON.parse(line.value)
      if(msg.id!==id) continue
      assert.ok(!msg.error,`${method} failed`);return msg.result
    }
  }
  try {
    await rpc('initialize',{clientInfo:{name:'fixture',version:'1'}})
    child.stdin.write(q({method:'initialized'})+'\n')
    const list=async()=>{
      const result=await rpc('skills/list',{cwds:[cwd],forceReload:true})
      assert(result && typeof result==='object' && 'data' in result && Array.isArray(result.data))
      return result.data.flatMap((row: unknown) => {
        assert(row && typeof row==='object' && 'skills' in row && Array.isArray(row.skills))
        assert(row.skills.every((s: unknown): s is Skill => !!s && typeof s==='object' &&
          'path' in s && typeof s.path==='string' && 'enabled' in s && typeof s.enabled==='boolean'))
        return row.skills
      })
    }
    const initial=await list();assert.ok(!initial.some(s=>s.path===excluded && s.enabled))
    const added=await skill(userSkills,'dc-after-start')
    assert.ok((await list()).some(s=>s.path===added && s.enabled),'Re-evaluate: new user skill stayed disabled')
    console.log('One running app-server: a native catalog reload enabled a newly added, unselected user skill.')
  } finally {child.kill();await closed}
  await assertLinks()
  for (const dir of [native, named]) assert.match(await readFile(join(dir, 'session_index.jsonl'), 'utf8'), new RegExp(first.id))
  console.log('Four history symlinks stayed intact; every turn preserved project AGENTS.md and the project MCP tool.')
} finally {
  server.closeAllConnections()
  if (server.listening) await promisify(server.close.bind(server))()
  await rm(root, { recursive: true, force: true })
}
