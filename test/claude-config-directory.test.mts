import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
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
  assert.equal((await stat(history)).mode & 0o077, 0)
  await Promise.all(leases.map(async ({ directory }, i) => {
    assert.equal(await readlink(join(directory, 'projects')), history)
    assert.equal(await readlink(join(directory, 'settings.json')), settings)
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

test('dangling native settings are not replaced or treated as defaults', async t => {
  const layout = await fixture(t)
  const settings = join(layout.nativeRoot, 'settings.json')
  const target = join(layout.nativeRoot, 'missing-policy.json')
  await mkdir(layout.nativeRoot)
  await symlink(target, settings, 'file')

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
  await symlink(target, history, 'dir')
  await assert.rejects(prepareClaudeConfigDirectory(layout), /Claude history is not a directory/)
  assert.equal(await readlink(history), target)
  await assert.rejects(stat(target), { code: 'ENOENT' })
  assert.deepEqual(await readdir(layout.parent), [])
})
