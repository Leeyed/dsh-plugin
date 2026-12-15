import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { workspaceDiscovery } from '../server/workspace-discovery.mjs'
import { fixture as pluginFixture, type SessionList } from './session-account-fixture.mts'

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'workspace-discovery-'))
  t.after(() => rm(home, {recursive:true, force:true}))
  const registered = new Set<string>()
  const added: string[] = []
  const registry = {
    list: () => Array.from(registered, path => ({path})),
    async create(path: string) { added.push(path); registered.add(path); return {path} },
  }
  async function project(name: string) {
    const cwd = join(home, name)
    await mkdir(join(cwd,'.git'), {recursive:true})
    return cwd
  }
  const controller = new AbortController()
  const warnings: string[] = []
  const start = () => workspaceDiscovery({directory:home, home, registry, signal:controller.signal, warn:text => warnings.push(text)})
  return { home, registered, added, registry, project, controller, start, warnings }
}

test('discovery remembers both manual and automatic registrations before removal, across reload and new sessions', async t => {
  const {start, registered, added, project, home} = await fixture(t)
  const cwd = await project('one'), manual = await project('two')
  registered.add(manual)
  const first = start()
  registered.delete(manual)
  first.schedule([{cwd}, {cwd}, {cwd:manual}])
  first.schedule([{cwd}])
  await first.drain()
  assert.deepEqual(added,[cwd])
  registered.clear()
  const second = start()
  second.schedule([{cwd}, {cwd:manual}])
  await second.drain()
  assert.deepEqual(added,[cwd])
  assert.equal((await readFile(join(home,'workspace-discovery.json'),'utf8')).includes(home),false)
})

test('only project roots are eligible, not agent data, unknown directories, children of repositories or archived sessions', async t => {
  const {start, added, project, home} = await fixture(t)
  const data=await project('.gemini/antigravity-cli/scratch/generated'), archived=await project('archived')
  const repo=await project('repo'), child=join(repo,'src'), ordinary=join(home,'notes'), app=join(home,'app')
  await Promise.all([child, ordinary, app].map(dir=>mkdir(dir)))
  await writeFile(join(app,'package.json'),'{}')
  await writeFile(join(home,'package.json'),'{}')
  const link=join(home,'link')
  await symlink(repo,link,'junction')
  const discovery=start()
  discovery.schedule([{cwd:data},{cwd:home},{cwd:archived,archived:true},{cwd:child},{cwd:ordinary},{cwd:join(home,'gone')},
    {cwd:app},{cwd:link},{cwd:repo},{cwd:await project('readonly'),readOnly:true},
    {cwd:await project('ambiguous'),workspaceDiscovery:false},{cwd:await project('.agent-internal/auto')}])
  await discovery.drain()
  assert.deepEqual(added.sort(),[app,repo].sort())
})

test('failed registration is retryable, unreadable state blocks writes and shutdown fences pending candidates', async t => {
  const {start, registry, project, added, controller, home, warnings} = await fixture(t)
  const cwd=await project('retry'), next=await project('next')
  const create=registry.create
  registry.create=async () => {throw new Error('unavailable')}
  const discovery=start()
  discovery.schedule([{cwd}]); await discovery.drain()
  registry.create=create
  discovery.schedule([{cwd}]); await discovery.drain()
  assert.deepEqual(added,[cwd])
  await writeFile(join(home,'workspace-discovery.json'),'invalid')
  const broken=start()
  broken.schedule([{cwd:next}]); await broken.drain()
  discovery.schedule([{cwd:next}]); controller.abort(); await discovery.drain()
  assert.deepEqual(added,[cwd])
  assert.ok(warnings.length>=2)
})

test('a newer sidebar snapshot cancels archived candidates even during directory inspection', async t => {
  const {start, added, project} = await fixture(t)
  const cwd = await project('archived-during-scan')
  const discovery = start()
  discovery.schedule([{cwd}])
  discovery.schedule([{cwd, archived:true}])
  await discovery.drain()
  assert.deepEqual(added,[])
})

test('a manual host registration during inspection survives immediate removal and a restart', async t => {
  const {start, added, project} = await fixture(t)
  const cwd = await project('manual')
  const discovery = start()
  discovery.schedule([{cwd}])
  discovery.remember([cwd])
  await discovery.drain()
  const next = start()
  next.schedule([{cwd}])
  await next.drain()
  assert.deepEqual(added,[])
})

test('only sidebar refresh registers CLI projects, never history reads or new sessions in a removed project', async t => {
  const {home, project, registry, added, registered} = await fixture(t)
  const cwd = await project('existing')
  const fresh = await project('fresh')
  const {engine, call, mount, unload} = await pluginFixture(t, {custom:{}}, undefined, [], {workspaceRegistry:registry})
  await unload()
  process.env.HOME = home
  if (process.platform === 'win32') process.env.USERPROFILE = home
  const entry = (cwd:string) => ({remoteId:randomUUID(), cwd, createdAt:1, updatedAt:2, messages:[{role:'user',text:'test'}]})
  const ambiguous = {...entry(fresh), workspaceDiscovery:false as const}
  engine.imports.push(entry(cwd), ambiguous)
  await mount()
  const history = await call('GET','/sessions')
  assert.equal(history.data.sessions.length,2)
  await unload()
  assert.deepEqual(added,[])
  await mount()
  const sidebar = await call<SessionList>('POST','/sidebar/refresh',{})
  assert.deepEqual(sidebar.data.sessions,history.data.sessions)
  const waitForProject = async (path:string) => {
    const end = Date.now()+3000
    while (!registered.has(path)) { assert.ok(Date.now()<end,'Missing discovered project'); await delay(10) }
  }
  await waitForProject(cwd)
  await unload()
  assert.deepEqual(added,[cwd])
  registered.clear()
  engine.imports.push(entry(cwd),entry(fresh))
  await mount()
  await call('POST','/sidebar/refresh',{})
  await waitForProject(fresh)
  await unload()
  assert.deepEqual(added,[cwd,fresh])
  assert.equal(engine.starts.length,0)
})
