import assert from 'node:assert/strict'
import fs, { mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { prepareClaudeConfigDirectory, startWithClaudeConfig } from '../server/claude-config-directory.mjs'

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'dc-claude-config-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const parent = join(home, 'leases'), nativeRoot = join(home, '.claude')
  await mkdir(parent)
  return { parent, nativeRoot, skills: [], mcpServers: {} }
}

test('missing native settings block named launch without initializing the native home', async t => {
  const layout = await fixture(t)
  const unexpectedStart = () => assert.fail('Started Claude without native user settings')
  const blocked = { status: 409, message: /settings\.json.*native default configuration/ }

  await assert.rejects(startWithClaudeConfig(layout, {}, unexpectedStart), blocked)
  await assert.rejects(stat(layout.nativeRoot), { code: 'ENOENT' })

  await mkdir(layout.nativeRoot)
  await assert.rejects(startWithClaudeConfig(layout, {}, unexpectedStart), blocked)
  assert.deepEqual(await readdir(layout.nativeRoot), [])
  assert.deepEqual(await readdir(layout.parent), [])
})

test('zero-byte Claude MCP file also permits named launch without project overrides', async t => {
  const layout = await fixture(t), cwd = layout.nativeRoot, nativeMcpFile = join(cwd, '.claude.json')
  await mkdir(cwd)
  await writeFile(join(cwd, 'settings.json'), '{}')
  await writeFile(nativeMcpFile, '')
  const lease = await prepareClaudeConfigDirectory({ ...layout, cwd, nativeMcpFile })
  try {
    assert.deepEqual(JSON.parse(await readFile(join(lease.directory, '.claude.json'), 'utf8')), { mcpServers: {} })
    assert.equal((await stat(nativeMcpFile)).size, 0)
  } finally { await lease.dispose() }
})

test('invalid local project configuration blocks startup and disposes the temporary directory', async t => {
  const layout=await fixture(t), cwd=layout.nativeRoot, nativeMcpFile=join(cwd,'.claude.json')
  await mkdir(cwd);await writeFile(join(cwd,'settings.json'),'{}')
  for (const json of ['{','null','{"projects":[]}',JSON.stringify({projects:{[cwd]:null}})]) {
    await writeFile(nativeMcpFile,json)
    await assert.rejects(prepareClaudeConfigDirectory({...layout,cwd,nativeMcpFile}),{status:409})
    assert.deepEqual(await readdir(layout.parent),[])
  }
})

test('an already aborted launch does not initialize native history', async t => {
  const layout = await fixture(t)
  await mkdir(layout.nativeRoot)
  await writeFile(join(layout.nativeRoot, 'settings.json'), '{}')
  await assert.rejects(startWithClaudeConfig(layout, { signal: AbortSignal.abort() },
    () => assert.fail('Started Claude after abort')), { name: 'AbortError' })
  assert.deepEqual(await readdir(layout.nativeRoot), ['settings.json'])
  assert.deepEqual(await readdir(layout.parent), [])
})

test('project MCP selection preserves native keys, limits ancestors and respects platform path rules', async t => {
  const layout = await fixture(t)
  const nativeMcpFile = join(layout.nativeRoot, '.claude.json')
  await mkdir(layout.nativeRoot)
  await writeFile(join(layout.nativeRoot, 'settings.json'), '{}')
  const root = await realpath(layout.nativeRoot)
  const cwd = join(root, 'WorkTree')
  await mkdir(cwd)
  const alternate = cwd.replaceAll('\\', '/').toUpperCase()
  const servers = { mcpServers: { local: { command: 'fixture-only' } } }
  const switches = { disabledMcpServers: ['disabled'] }
  await writeFile(nativeMcpFile, JSON.stringify({ projects: {
    [root]: { ...switches, unrelated: 'ignored' },
    [alternate]: { ...servers, unrelated: 'ignored' },
    [cwd + '-other']: null,
    [join(cwd, 'child')]: servers,
  } }))
  const lease = await prepareClaudeConfigDirectory({ ...layout, nativeMcpFile, cwd })
  t.after(lease.dispose)
  assert.deepEqual(JSON.parse(await readFile(join(lease.directory, '.claude.json'), 'utf8')), {
    mcpServers: {},
    projects: { [root]: switches, ...(process.platform === 'win32' ? { [alternate]: servers } : {}) },
  })
})

test('concurrent named launches bootstrap one private native history and retain native settings', async t => {
  const layout = await fixture(t)
  const settings = join(layout.nativeRoot, 'settings.json'), history = join(layout.nativeRoot, 'projects')
  const policy = '{"permissions":{"deny":["WebFetch"]}}\n'
  await mkdir(layout.nativeRoot)
  await writeFile(settings, policy, { mode: 0o600 })
  const settingsMode = (await stat(settings)).mode

  const leases = await Promise.all(['first', 'second'].map(name => prepareClaudeConfigDirectory({
    ...layout, mcpServers: { [name]: { command: 'fixture-only' } },
  })))
  assert.notEqual(leases[0].directory, leases[1].directory)
  if (process.platform !== 'win32') assert.equal((await stat(history)).mode & 0o077, 0)
  await Promise.all(leases.map(async ({ directory }, i) => {
    assert.equal(await realpath(join(directory, 'projects')), await realpath(history))
    if (process.platform !== 'win32') assert.equal(await readlink(join(directory, 'settings.json')), settings)
    assert.equal(await readFile(join(directory, 'settings.json'), 'utf8'), policy)
    const config = JSON.parse(await readFile(join(directory, '.claude.json'), 'utf8')) as {mcpServers: Record<string, unknown>}
    assert.deepEqual(Object.keys(config.mcpServers),
      [i === 0 ? 'first' : 'second'])
    await writeFile(join(directory, 'projects', `${i}.jsonl`), `${i}\n`, { flag: 'wx' })
  }))
  await Promise.all(leases.map(({ dispose }) => dispose()))
  assert.deepEqual((await readdir(history)).sort(), ['0.jsonl', '1.jsonl'])
  assert.equal(await readFile(settings, 'utf8'), policy)
  assert.equal((await stat(settings)).mode, settingsMode)
  assert.deepEqual(await readdir(layout.parent), [])
})

test('Windows links native history, skills, rules and policy without symlink privileges', {
  skip: process.platform !== 'win32',
}, async t => {
  const layout = await fixture(t)
  const rules = join(layout.nativeRoot, 'rules'), skill = join(layout.parent, 'example')
  await mkdir(rules, { recursive: true })
  await mkdir(skill)
  await writeFile(join(skill, 'SKILL.md'), 'fixture')
  await writeFile(join(layout.nativeRoot, 'settings.json'), '{}')
  await writeFile(join(layout.nativeRoot, 'CLAUDE.md'), 'instructions')
  const original = fs.symlink
  t.mock.method(fs, 'symlink', async (...args: Parameters<typeof original>) => {
    if (args[2] !== 'junction') throw Object.assign(new Error('symlinks denied'), { code: 'EPERM' })
    return original(...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const lease = await prepareClaudeConfigDirectory({ ...layout, skills: [{ name: 'example', path: skill }] })
  for (const [name, target] of [['projects', join(layout.nativeRoot, 'projects')], ['rules', rules], ['skills/example', skill]]) {
    assert.equal(await realpath(join(lease.directory, name)), await realpath(target))
  }
  for (const name of ['settings.json', 'CLAUDE.md']) {
    const updated = name === 'settings.json' ? '{"permissions":{}}' : 'new instructions'
    await writeFile(join(layout.nativeRoot, name), updated)
    assert.equal(await readFile(join(lease.directory, name), 'utf8'), updated)
  }
  await lease.dispose()
  assert.equal(await readFile(join(skill, 'SKILL.md'), 'utf8'), 'fixture')
  assert.equal(await readFile(join(layout.nativeRoot, 'CLAUDE.md'), 'utf8'), 'new instructions')

  t.mock.method(fs, 'link', async () => { throw Object.assign(new Error('different volumes'), { code: 'EXDEV' }) })
  syncBuiltinESMExports()
  await assert.rejects(prepareClaudeConfigDirectory(layout), { code: 'EXDEV' })
  assert.deepEqual(await readdir(layout.parent), ['example'])
  assert.equal(await readFile(join(layout.nativeRoot, 'settings.json'), 'utf8'), '{"permissions":{}}')
})

test('dangling native settings are not replaced or treated as defaults', async t => {
  const layout = await fixture(t)
  const settings = join(layout.nativeRoot, 'settings.json')
  const target = join(layout.nativeRoot, 'missing-policy.json')
  await mkdir(layout.nativeRoot)
  try { await symlink(target, settings, 'file') }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('Cannot create dangling file symlinks')
    throw error
  }

  await assert.rejects(prepareClaudeConfigDirectory(layout), { status: 409 })
  assert.equal(await readlink(settings), target)
  await assert.rejects(stat(target), { code: 'ENOENT' })
  assert.deepEqual(await readdir(layout.nativeRoot), ['settings.json'])
  assert.deepEqual(await readdir(layout.parent), [])
})

test('a file or dangling link at the native history path is not replaced', async t => {
  const layout = await fixture(t)
  const history = join(layout.nativeRoot, 'projects')
  const target = join(layout.nativeRoot, 'missing-history')
  await mkdir(layout.nativeRoot)
  await writeFile(join(layout.nativeRoot, 'settings.json'), '{}')
  await writeFile(history, 'do not replace')
  await assert.rejects(prepareClaudeConfigDirectory(layout), /Claude history is not a directory/)
  assert.equal(await readFile(history, 'utf8'), 'do not replace')

  await rm(history)
  await symlink(target, history, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(prepareClaudeConfigDirectory(layout), /Claude history is not a directory/)
  assert.equal(await readlink(history), target)
  await assert.rejects(stat(target), { code: 'ENOENT' })
  assert.deepEqual(await readdir(layout.parent), [])
})
