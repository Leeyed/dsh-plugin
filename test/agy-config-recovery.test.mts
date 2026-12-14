import assert from 'node:assert/strict'
import { execFileSync, fork, spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { prepareAgyConfigDirectory } from '../server/agy-config-directory.mjs'

const linux = { skip: process.platform !== 'linux', timeout: 20_000 }
const waitMs = 5_000

async function stop(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(waitMs) })
  child.kill('SIGKILL')
  await exited
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-agy-recovery-'))
  const children: ChildProcess[] = []
  t.after(async () => {
    try {
      await Promise.all(children.map(stop))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  const parent = join(root, 'leases')
  const nativeGemini = join(root, 'native')
  const config = join(nativeGemini, 'config')
  const accountDataDirectory = join(nativeGemini, 'antigravity-cli')
  const policies = { 'config.json': '{"fixture":true}', 'hooks.json': '{}', 'GEMINI.md': 'Fixture policy' }
  const accountFile = join(accountDataDirectory, 'fixture-account')
  await Promise.all([parent, config, accountDataDirectory].map(path => mkdir(path, { recursive: true })))
  for (const [name, text] of Object.entries(policies)) await writeFile(join(config, name), text)
  await writeFile(accountFile, 'Fixture account', { mode: 0o600 })

  const input = { parent, nativeGemini, accountDataDirectory, skills: [], mcpServers: {} }
  async function startHost() {
    // Both processes are direct children of the test runner so it can reap them independently.
    const cli = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { env: {}, stdio: 'ignore' })
    children.push(cli)
    await once(cli, 'spawn', { signal: AbortSignal.timeout(waitMs) })
    assert.ok(cli.pid)
    const host = fork(new URL('./fixtures/agy-config-recovery-host.mts', import.meta.url), [],
      { env: {}, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    children.push(host)
    host.send(input)
    const signal = AbortSignal.timeout(waitMs)
    const [directory]: unknown[] = await Promise.race([
      once(host, 'message', { signal }),
      once(host, 'exit', { signal }).then(([code, bySignal]) => {
        throw new Error(`Fixture host exited before registering its child (${code ?? bySignal})`)
      }),
    ])
    assert.ok(typeof directory === 'string')
    host.send(cli.pid)
    assert.equal((await once(host, 'message', { signal }))[0], 'registered')
    assert.ok((await lstat(directory)).isDirectory())
    return { cli, host, directory }
  }

  return { input, startHost, config, policies, accountFile }
}

test('AGY recovers a killed host lease only after its registered child is reaped', linux, async t => {
  const f = await fixture(t)
  const { cli, host, directory } = await f.startHost()
  await stop(host)
  assert.equal(host.signalCode, 'SIGKILL')

  const activeMcp = { active: { command: 'synthetic-only' } }
  const active = await prepareAgyConfigDirectory({ ...f.input, mcpServers: activeMcp })
  assert.equal(cli.exitCode, null)
  assert.equal(cli.signalCode, null)
  assert.equal(await readFile(join(directory, 'config', 'GEMINI.md'), 'utf8'), f.policies['GEMINI.md'],
    'keep the killed host lease while its child lives')

  await stop(cli)
  assert.equal(cli.signalCode, 'SIGKILL')
  const [next, concurrent] = await Promise.all([prepareAgyConfigDirectory(f.input), prepareAgyConfigDirectory(f.input)])
  assert.notEqual(next.geminiDirectory, directory)
  assert.ok((await lstat(concurrent.geminiDirectory)).isDirectory())
  await assert.rejects(lstat(directory), { code: 'ENOENT' })

  const activeConfig = join(active.geminiDirectory, 'config')
  assert.deepEqual(JSON.parse(await readFile(join(activeConfig, 'mcp_config.json'), 'utf8')), { mcpServers: activeMcp })
  for (const [name, text] of Object.entries(f.policies)) {
    assert.equal(await readFile(join(f.config, name), 'utf8'), text)
    assert.equal(await readFile(join(activeConfig, name), 'utf8'), text)
  }
  assert.equal(await readFile(f.accountFile, 'utf8'), 'Fixture account')
  await Promise.all([active.dispose(), next.dispose(), concurrent.dispose()])
})

test('AGY keeps a live host lease after its registered child is reaped', linux, async t => {
  const f = await fixture(t)
  const { cli, host, directory } = await f.startHost()
  await stop(cli)
  assert.equal(cli.signalCode, 'SIGKILL')

  const next = await prepareAgyConfigDirectory(f.input)
  assert.equal(host.exitCode, null)
  assert.equal(host.signalCode, null)
  assert.ok((await lstat(directory)).isDirectory())
  await next.dispose()
})

test('AGY rejects stale markers after config replacement and preserves unrecognized data', linux, async t => {
  const f = await fixture(t)
  const { cli, host, directory } = await f.startHost()
  await Promise.all([stop(host), stop(cli)])
  const config = join(directory, 'config')
  const saved = join(f.input.parent, 'saved')
  await rename(config, saved)
  await symlink(f.config, config)
  const launch = async () => (await prepareAgyConfigDirectory(f.input)).dispose()
  await launch()
  assert.ok((await lstat(config)).isSymbolicLink())
  await rm(config)
  await mkdir(config, { mode: 0o700 })
  await writeFile(join(config, 'mcp_config.json'), 'replacement')
  await launch()
  assert.equal(await readFile(join(config, 'mcp_config.json'), 'utf8'), 'replacement')
  await rm(config, { recursive: true })
  await rename(saved, config)
  await writeFile(join(config, 'unexpected'), 'keep')
  await launch()
  assert.equal(await readFile(join(config, 'unexpected'), 'utf8'), 'keep')
  await rm(join(config, 'unexpected'))
  await mkdir(join(config, 'projects'))
  const project = join(config, 'projects', 'project.json')
  await writeFile(project, 'not disposable')
  await launch()
  assert.equal(await readFile(project, 'utf8'), 'not disposable')
  await rm(project)
  const migrated = join(config, '.migrated')
  await writeFile(migrated, 'keep')
  await launch()
  assert.equal(await readFile(migrated, 'utf8'), 'keep')
  await rm(migrated)
  await symlink(f.accountFile, migrated)
  await launch()
  assert.ok((await lstat(migrated)).isSymbolicLink())
  await rm(migrated)
  const [marker] = (await readdir(directory)).filter(name => name !== 'config')
  await writeFile(join(directory, marker), 'modified')
  await launch()
  assert.equal(await readFile(join(directory, marker), 'utf8'), 'modified')
  assert.equal(await readFile(f.accountFile, 'utf8'), 'Fixture account')
})

// Run only in a disposable mount namespace: unshare -Urmnpf --mount-proc env DC_ISOLATED_MOUNT_TEST=yes node --test test/agy-config-recovery.test.mts
if (process.env.DC_ISOLATED_MOUNT_TEST === 'yes') test('AGY cleanup cannot cross a nested bind mount', linux, async t => {
  const f = await fixture(t)
  const { cli, host, directory } = await f.startHost()
  await Promise.all([stop(host), stop(cli)])
  const target = join(directory, 'config', 'skills')
  execFileSync('/usr/bin/mount', ['--bind', f.config, target])
  try {
    await (await prepareAgyConfigDirectory(f.input)).dispose()
    assert.ok((await lstat(join(directory, 'config', 'mcp_config.json'))).isFile())
    for (const [name, text] of Object.entries(f.policies)) {
      assert.equal(await readFile(join(f.config, name), 'utf8'), text)
    }
  } finally { execFileSync('/usr/bin/umount', [target]) }
})
