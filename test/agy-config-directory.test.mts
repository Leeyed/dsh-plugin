import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { watch } from 'node:fs'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { assertAgyConfigLayout, prepareAgyConfigDirectory } from '../server/agy-config-directory.mjs'

const linux = { skip: process.platform !== 'linux' }
const policies = { 'config.json': '{}', 'hooks.json': '{}', 'GEMINI.md': 'Native instructions' }

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-agy-config-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const parent = join(root, 'leases')
  const nativeGemini = join(root, 'native')
  const config = join(nativeGemini, 'config')
  const accountDataDirectory = join(nativeGemini, 'antigravity-cli')
  const accountMarker = join(accountDataDirectory, 'fixture-marker')
  await Promise.all([parent, config, accountDataDirectory].map(path => mkdir(path, { recursive: true })))
  await writeFile(accountMarker, 'untouched', { mode: 0o600 })
  for (const [name, text] of Object.entries(policies)) await writeFile(join(config, name), text)
  await writeFile(join(config, 'mcp_config.json'), '{"mcpServers":{"unselected":{}}}')
  async function selection(label: string) {
    const path = join(root, label)
    await mkdir(path)
    await writeFile(join(path, 'SKILL.md'), label)
    return {
      parent, nativeGemini, accountDataDirectory, skills: [{ name: 'shared.skill', path }],
      mcpServers: { same: { command: 'fixture', args: [label], env: { FIXTURE: label } },
        remote: { httpUrl: 'http://localhost/fixture', headers: { 'x-fixture': label } } },
    }
  }
  return { parent, config, accountDataDirectory, accountMarker, selection }
}

test('AGY leases isolate selected resources and follow native policy replacements', linux, async t => {
  const f = await fixture(t)
  const inputs = await Promise.all(['A', 'B'].map(f.selection))
  const [a, b] = await Promise.all(inputs.map(prepareAgyConfigDirectory))
  assert.notEqual(a.geminiDirectory, b.geminiDirectory)
  const mode = async (path: string) => (await stat(path)).mode & 0o777
  for (const [index, lease] of [a, b].entries()) {
    const config = join(lease.geminiDirectory, 'config')
    assert.equal(lease.appDataDirectory, f.accountDataDirectory)
    assert.deepEqual(await readdir(lease.geminiDirectory), ['config'])
    assert.equal(await mode(lease.geminiDirectory), 0o700)
    assert.equal(await mode(config), 0o700)
    assert.equal(await mode(join(config, 'skills')), 0o700)
    const mcp = join(config, 'mcp_config.json')
    assert.equal(await mode(mcp), 0o600)
    assert.deepEqual(JSON.parse(await readFile(mcp, 'utf8')), { mcpServers: inputs[index].mcpServers })
    assert.deepEqual(await readdir(join(config, 'skills')), ['shared.skill'])
    assert.equal(await readFile(join(config, 'skills', 'shared.skill', 'SKILL.md'), 'utf8'), ['A', 'B'][index])
    for (const [name, text] of Object.entries(policies)) {
      assert.ok((await lstat(join(config, name))).isSymbolicLink())
      assert.equal(await readFile(join(config, name), 'utf8'), text)
    }
  }
  for (const [name, text] of Object.entries(policies)) assert.equal(await readFile(join(f.config, name), 'utf8'), text)
  const replacement = join(f.config, 'replacement')
  await writeFile(replacement, 'Updated native instructions')
  await rename(replacement, join(f.config, 'GEMINI.md'))
  for (const lease of [a, b]) {
    assert.equal(await readFile(join(lease.geminiDirectory, 'config', 'GEMINI.md'), 'utf8'), 'Updated native instructions')
  }
  await Promise.all([a.dispose(), a.dispose()])
  await assert.rejects(stat(a.geminiDirectory), { code: 'ENOENT' })
  assert.ok((await stat(b.geminiDirectory)).isDirectory())
  await b.dispose()
  assert.deepEqual(await readdir(f.parent), [])
  assert.deepEqual(await readdir(f.accountDataDirectory), ['fixture-marker'])
  assert.equal(await mode(f.accountMarker), 0o600)
  assert.equal(await readFile(f.accountMarker, 'utf8'), 'untouched')
  assert.equal(await readFile(join(f.config, 'mcp_config.json'), 'utf8'), '{"mcpServers":{"unselected":{}}}')
  assert.equal(await readFile(join(f.config, 'config.json'), 'utf8'), '{}')
  assert.equal(await readFile(join(f.config, 'hooks.json'), 'utf8'), '{}')
  assert.equal(await readFile(join(f.config, 'GEMINI.md'), 'utf8'), 'Updated native instructions')
})

test('AGY installs private, independent skill trees from one shared root on each launch', linux, async t => {
  const f = await fixture(t), input = await f.selection('source')
  const source = input.skills[0].path, alias = join(source, '..', 'shared-link')
  await symlink(source, alias)
  input.skills[0].path = alias
  await mkdir(join(source, 'scripts'))
  await mkdir(join(source, 'references', 'empty'), { recursive: true })
  const bytes = Buffer.alloc(145_123, Buffer.from([0, 255, 13, 10, 32]))
  await writeFile(join(source, 'references', 'data.bin'), bytes)
  await writeFile(join(source, 'scripts', 'run'), '#!/bin/sh\n', { mode: 0o755 })
  const launch = async () => {
    const lease = await prepareAgyConfigDirectory(input)
    t.after(lease.dispose)
    return join(lease.geminiDirectory, 'config', 'skills', 'shared.skill')
  }
  const [a, b] = await Promise.all([launch(), launch()])
  for (const dest of [a, b]) {
    assert.ok((await lstat(dest)).isDirectory())
    for (const name of ['', 'scripts', 'scripts/run', 'references/empty', 'references/data.bin', 'SKILL.md']) {
      const file = await lstat(join(dest, name))
      assert.equal(file.mode & 0o7777, file.isDirectory() || name === 'scripts/run' ? 0o700 : 0o600)
      assert.notEqual(file.ino, (await stat(join(source, name))).ino)
    }
    assert.deepEqual(await readFile(join(dest, 'references/data.bin')), bytes)
  }
  await writeFile(join(a, 'SKILL.md'), 'session edit')
  assert.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), 'source')
  await writeFile(join(source, 'SKILL.md'), 'next launch')
  assert.equal(await readFile(join(b, 'SKILL.md'), 'utf8'), 'source')
  assert.equal(await readFile(join(await launch(), 'SKILL.md'), 'utf8'), 'next launch')
})

test('AGY does not grant execution when only other users have the execute bit', { skip: linux.skip || process.getuid?.() === 0 }, async t => {
  const f = await fixture(t), input = await f.selection('source')
  const file = join(input.skills[0].path, 'data')
  await writeFile(file, 'not executable by the owner')
  await chmod(file, 0o601)
  const lease = await prepareAgyConfigDirectory(input)
  t.after(lease.dispose)
  const installed = join(lease.geminiDirectory, 'config', 'skills', 'shared.skill', 'data')
  assert.equal((await stat(installed)).mode & 0o777, 0o600)
})

test('AGY rejects unsafe package entries and removes partially installed selections', linux, async t => {
  const f = await fixture(t), input = await f.selection('first')
  const bad = (await f.selection('private-marker')).skills[0]
  input.skills.push({ ...bad, name: 'second' })
  const reject = async () => {
    await assert.rejects(prepareAgyConfigDirectory(input), (error: Error & {code?: string; status?: number}) => {
      assert.equal(error.code, 'agy_config_unavailable')
      assert.equal(error.status, 409)
      assert.doesNotMatch(error.message, /private-marker|fixture-marker|untouched/)
      return true
    })
    assert.deepEqual(await readdir(f.parent), [])
  }
  const item = join(bad.path, 'item')
  for (const create of [() => symlink(f.accountMarker, item), () => link(f.accountMarker, item),
    () => symlink(bad.path, item), () => execFileSync('mkfifo', [item]),
    () => mkdir(join(item, ...Array<string>(18).fill('dir')), { recursive: true })]) {
    await create()
    await reject()
    await rm(item, { recursive: true })
  }
  await mkdir(item)
  for (const name of ['SKILL.md', '.env', '.git', 'auth.json', 'antigravity-oauth-token']) {
    await writeFile(join(item, name), 'private-marker')
    await reject()
    await rm(join(item, name))
  }
  await writeFile(join(item, 'data'), '')
  await truncate(join(item, 'data'), 64 * 1024 * 1024)
  await reject()
  assert.equal(await readFile(f.accountMarker, 'utf8'), 'untouched')
})

test('AGY refuses recursive sources, other profiles and cancelled installations', linux, async t => {
  const f = await fixture(t), input = await f.selection('source')
  const other = join(f.parent, 'profiles', 'other')
  await mkdir(other, { recursive: true })
  for (const path of [f.parent, f.config, other]) {
    await writeFile(join(path, 'SKILL.md'), 'not a package')
    await assert.rejects(prepareAgyConfigDirectory({ ...input, skills: [{ name: 'skill', path }] }), { status: 409 })
  }
  const signal = AbortSignal.abort()
  await assert.rejects(prepareAgyConfigDirectory({ ...input, signal }), { name: 'AbortError' })
  assert.deepEqual((await readdir(f.parent)).sort(), ['SKILL.md', 'profiles'])
})

test('AGY does not take a shared skill from a concurrent lease through a root alias', linux, async t => {
  const f = await fixture(t), input = await f.selection('source')
  const active = await prepareAgyConfigDirectory(input)
  t.after(active.dispose)
  const path = join(f.parent, '..', 'alias')
  await symlink(join(active.geminiDirectory, 'config', 'skills', 'shared.skill'), path)
  await assert.rejects(prepareAgyConfigDirectory({ ...input, skills: [{ name: 'skill', path }] }), { status: 409 })
  assert.equal(await readFile(join(path, 'SKILL.md'), 'utf8'), 'source')
})

test('AGY removes a partial installation on cancellation without disturbing an active lease', linux, async t => {
  const f = await fixture(t), input = await f.selection('source')
  const active = await prepareAgyConfigDirectory(input)
  t.after(active.dispose)
  const file = join(input.skills[0].path, 'large.bin')
  await writeFile(file, '')
  await truncate(file, 4 * 1024 * 1024)
  const controller = new AbortController()
  const watcher = watch(f.parent, { recursive: true }, (event, name) => {
    if (event === 'change' && name?.endsWith('large.bin')) controller.abort()
  })
  try {
    await assert.rejects(prepareAgyConfigDirectory({ ...input, signal: controller.signal }), { name: 'AbortError' })
  } finally { watcher.close() }
  assert.deepEqual((await readdir(f.parent)).map(name => join(f.parent, name)), [active.geminiDirectory])
  assert.equal((await stat(file)).size, 4 * 1024 * 1024)
})

test('AGY can retry a failed lease removal without exposing private paths', { skip: linux.skip || process.getuid?.() === 0 }, async t => {
  const f = await fixture(t), input = await f.selection('source')
  const lease = await prepareAgyConfigDirectory(input)
  await chmod(f.parent, 0o500)
  try {
    await assert.rejects(lease.dispose(), (error: Error) => !error.message.includes(f.parent))
  } finally { await chmod(f.parent, 0o700) }
  await lease.dispose()
  assert.deepEqual(await readdir(f.parent), [])
})

test('AGY registers only a private process marker and never adopts unmarked or redirected leases', linux, async t => {
  const f = await fixture(t), input = await f.selection('source')
  const active = await prepareAgyConfigDirectory(input)
  t.after(active.dispose)
  active.recordChild(process.pid)
  const [marker] = (await readdir(active.geminiDirectory)).filter(name => name !== 'config')
  assert.ok(marker)
  const info = await lstat(join(active.geminiDirectory, marker))
  assert.equal(info.mode & 0o777, 0o600)
  assert.equal(info.size, 0)
  const unmarked = join(f.parent, 'agy-config-legacy')
  const redirected = join(f.parent, 'agy-config-linked')
  await mkdir(join(unmarked, 'config'), { recursive: true, mode: 0o700 })
  await writeFile(join(unmarked, 'config', 'mcp_config.json'), 'preserved')
  await symlink(unmarked, redirected)
  const other = await prepareAgyConfigDirectory(input)
  await other.dispose()
  assert.equal(await readFile(join(redirected, 'config', 'mcp_config.json'), 'utf8'), 'preserved')
  assert.ok((await lstat(redirected)).isSymbolicLink())
  assert.ok((await lstat(join(active.geminiDirectory, marker))).isFile())
})

test('AGY accepts empty native scaffolding but never ignores customizations or redirected entries', linux, async t => {
  const f = await fixture(t), input = await f.selection('source')
  const projects = join(f.config, 'projects'), migrated = join(f.config, '.migrated')
  await mkdir(projects)
  await writeFile(migrated, '')
  const check = () => assertAgyConfigLayout(input.nativeGemini)
  check()
  await writeFile(migrated, 'modified')
  assert.throws(check, { status: 409 })
  await rm(migrated)
  await symlink(f.accountMarker, migrated)
  assert.throws(check, { status: 409 })
  await rm(migrated)
  await rm(projects, { recursive: true })
  await symlink(f.parent, projects)
  assert.throws(check, { status: 409 })
})

test('AGY rejects missing or dangling policy without creating a lease or a native file', linux, async t => {
  const f = await fixture(t)
  const input = await f.selection('A')
  for (const [name, text] of Object.entries(policies)) {
    const path = join(f.config, name)
    const missing = join(f.config, 'absent')
    await rm(path)
    await assert.rejects(prepareAgyConfigDirectory(input), { status: 409 })
    await assert.rejects(lstat(path), { code: 'ENOENT' })
    await symlink(missing, path)
    await assert.rejects(prepareAgyConfigDirectory(input), { status: 409 })
    await assert.rejects(lstat(missing), { code: 'ENOENT' })
    await rm(path)
    await writeFile(path, text)
  }
  assert.deepEqual(await readdir(f.parent), [])
})

test('AGY rejects invalid selections and leases rooted in source directories', linux, async t => {
  const f = await fixture(t)
  const input = await f.selection('A')
  const [skill] = input.skills
  const alias = join(f.parent, 'alias')
  await mkdir(alias)
  await symlink(f.accountMarker, join(alias, 'SKILL.md'))
  await assert.rejects(prepareAgyConfigDirectory({ ...input, skills: [{ ...skill, path: alias }] }), { status: 409 })
  await rm(alias, { recursive: true })
  for (const override of [
    { skills: [{ ...skill, name: '../escape' }] },
    { skills: [skill, { ...skill, name: skill.name.toUpperCase() }] },
    { skills: [{ ...skill, path: f.accountDataDirectory }] },
    { mcpServers: { bad: [] } },
    { mcpServers: { bad: { env: { MISSING: undefined } } } },
    { parent: f.config },
    { parent: f.accountDataDirectory },
  ]) {
    await assert.rejects(prepareAgyConfigDirectory({ ...input, ...override }), { status: 409 })
  }
  assert.deepEqual(await readdir(f.parent), [])
  assert.deepEqual(await readdir(f.accountDataDirectory), ['fixture-marker'])
})

test('AGY preserves a portable instruction link but does not follow one into account data', linux, async t=>{
  const f=await fixture(t), input=await f.selection('portable')
  const instructionHome=join(f.parent,'home'), shared=join(instructionHome,'.agents','AGENTS.md')
  await mkdir(join(instructionHome,'.agents'),{recursive:true}); await writeFile(shared,'Shared instructions')
  const source=join(f.config,'GEMINI.md')
  await rm(source); await symlink(shared,source)
  assertAgyConfigLayout(input.nativeGemini,instructionHome)
  const lease=await prepareAgyConfigDirectory({...input,instructionHome})
  assert.equal(await readFile(join(lease.geminiDirectory,'config','GEMINI.md'),'utf8'),'Shared instructions')
  await lease.dispose()
  await rm(source); await symlink(f.accountMarker,source)
  assert.throws(()=>assertAgyConfigLayout(input.nativeGemini,instructionHome),{status:409})
  await assert.rejects(prepareAgyConfigDirectory({...input,instructionHome}),{status:409})
})
