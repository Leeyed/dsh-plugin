import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { execCliFile, hasCliSearchOverride, prepareCliFile, resolveCliCommand, spawnCli } from '../engines/cli-process.mjs'
import { claudeCliAdmin } from '../engines/claude-cli-admin.mjs'
import { execSystemTool } from '../engines/cli-admin-common.mjs'
import { prepareClaudeLaunch, prepareCodexLaunch } from '../server/cli-launch.mjs'
import { profileLoginCommand } from '../server/engine-login.mjs'

const script = 'process.stdin.pipe(process.stdout); process.stderr.write("diagnostic")'

function windowsFixture(t: TestContext, source: string) {
  const dir = mkdtempSync(join(tmpdir(), 'CLI 中文 & (test) %OS% '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'fixture.cjs'), source)
  for (const ext of ['cmd', 'bat']) {
    const launch = '"' + process.execPath + '" "%~dp0fixture.cjs" %*'
    const prefix = ext === 'cmd' ? 'setlocal\r\nendlocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ' : ''
    writeFileSync(join(dir, 'fixture.' + ext), '@echo off\r\n' + prefix + launch + '\r\n')
  }
  return dir
}

const windows = { skip: process.platform !== 'win32', timeout: 10_000 }
test('PowerShell profile login isolates overrides and keeps credential values out of the copied command', windows, () => {
  const env = { HOME: "D:\\中文 (A&B)\\O'Brien $test", SSH_CONNECTION: 'fixture', AGY_ACCOUNT: undefined,
    GEMINI_API_KEY: 'private-fixture-value' }
  const loginCommand = 'if ($env:HOME -ne $env:EXPECTED -or $env:SSH_CONNECTION -ne \'fixture\' -or $env:AGY_ACCOUNT) { exit 21 }; exit 23'
  const command = profileLoginCommand({ id: 'agy', loginCommand }, env)
  assert.ok(!command.includes('private-fixture-value'))
  assert.match(command, /^powershell\.exe /)
  // Let PowerShell parse the copied command, but launch both shells from Node.
  // A hidden outer shell can still open Windows Terminal for a nested executable.
  const run = (args: string[]) => spawnSync('powershell.exe', args, {
    env: { SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, PATH: process.env.PATH,
      HOME: 'parent', EXPECTED: env.HOME, AGY_ACCOUNT: 'default' },
    windowsHide: true, timeout: 8000, encoding: 'utf8',
  })
  const parsed = run(['-NoProfile', '-NonInteractive', '-Command', `
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    function Get-LoginArguments { ConvertTo-Json -Compress -InputObject $args }
    ${command.replace(/^powershell\.exe /, 'Get-LoginArguments ')}
    if ($env:HOME -ne 'parent') { exit 22 }
  `])
  assert.equal(parsed.status, 0)
  const args: unknown = JSON.parse(parsed.stdout)
  assert.ok(Array.isArray(args) && args.length === 3 && typeof args[2] === 'string')
  assert.deepEqual(args.slice(0, 2), ['-NoProfile', '-Command'])
  assert.equal(run(args).status, 23)
})

test('Windows batch shims forward CLI configuration and literal arguments through every launch path', windows, async t => {
  const dir = windowsFixture(t, 'console.log(JSON.stringify(process.argv.slice(2)))')
  const chatTool = { url: 'http://127.0.0.1:3000/mcp', token: 'fixture' }
  const args = [...prepareClaudeLaunch({chatTool}).args, ...prepareCodexLaunch({chatTool}).args,
    '', '中文 & | < > ^ (test) ! %OS%', 'a\\"b', 'trailing\\']
  const options = { env: { ...process.env, PATH: dir } }
  const child = spawnCli('fixture.cmd', args, options)
  const [status, output] = await Promise.all([once(child, 'close'), text(child.stdout)])
  assert.deepEqual(status, [0, null])
  assert.deepEqual(JSON.parse(output), args)
  assert.deepEqual(JSON.parse((await execCliFile('fixture.bat', args, options)).stdout), args)
  assert.deepEqual(JSON.parse((await prepareCliFile('fixture.cmd', options)(args, 5000)).stdout), args)
  assert.throws(() => spawnCli('fixture.cmd', ['first\nsecond'], options), /line break/i)
})

test('Windows batch cancellation releases the inherited pipes and terminates the real CLI', windows, async t => {
  const dir = windowsFixture(t, 'console.log(process.pid); setInterval(() => {}, 1000)')
  const child = spawnCli(join(dir, 'fixture.cmd'))
  const closed = once(child, 'close')
  const [chunk] = await once(child.stdout, 'data')
  const pid = Number(chunk)
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  const cleanup = () => { try { process.kill(pid) } catch {} }
  t.signal.addEventListener('abort', cleanup, { once: true })
  child.kill()
  await closed
  t.signal.removeEventListener('abort', cleanup)
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('Windows execFile timeout stops the CLI behind a batch shim', windows, async t => {
  const dir = windowsFixture(t, 'console.log(process.pid); setTimeout(() => {}, 6000)')
  const result = execCliFile(join(dir, 'fixture.bat'), [], { timeout: 1500 })
  const [chunk] = await once(result.child.stdout!, 'data')
  const pid = Number(chunk)
  assert.ok(Number.isSafeInteger(pid) && pid > 0)
  await assert.rejects(result, { killed: true })
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
})

test('CLI search overrides follow the execution platform', () => {
  assert.equal(hasCliSearchOverride({ Path: 'tools' }, 'win32'), true)
  assert.equal(hasCliSearchOverride({ PathExt: '.CMD' }, 'win32'), true)
  assert.equal(hasCliSearchOverride({ Path: 'tools', PATHEXT: '.CMD' }, 'linux'), false)
  assert.equal(hasCliSearchOverride({ PATH: 'tools' }, 'darwin'), true)
})

const posix = { skip: !['linux', 'darwin'].includes(process.platform) }
function serviceFixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'dc service '))
  const local = join(home, '.local', 'bin'), system = join(home, 'system')
  const previous = { HOME: process.env.HOME, PATH: process.env.PATH }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  })
  mkdirSync(local, { recursive: true })
  mkdirSync(system)
  process.env.HOME = home
  process.env.PATH = system
  return { home, local, system }
}

test('service CLI discovery uses the host installation for isolated homes without changing PATH', posix, async t => {
  const { home, local, system } = serviceFixture(t)
  const bin = 'fixture-agent'
  const file = join(local, bin)
  writeFileSync(file, '#!/bin/sh\nprintf "%s" "$PATH"\n', { mode: 0o700 })
  const env = { HOME: join(home, 'private'), PATH: system }
  for (const platform of ['linux', 'darwin'] as const) {
    assert.equal(resolveCliCommand(bin, env, platform).command, file)
  }
  assert.equal((await execCliFile(bin, [], { env })).stdout, system)
  await assert.rejects(execSystemTool(bin, []), { code: 'ENOENT' })
  assert.equal((await prepareCliFile(bin, { env })([], 2000)).stdout, system)
  const child = spawnCli(bin, [], { env })
  assert.deepEqual(await Promise.all([once(child, 'close'), text(child.stdout)]), [[0, null], system])
  assert.equal(process.env.PATH, system)
  assert.equal(resolveCliCommand(join(home, bin), env).command, join(home, bin))
  for (const PATH of [home, '', undefined]) {
    await assert.rejects(execCliFile(bin, [], { env: { PATH }, cwd: home }), { code: 'ENOENT' })
  }
  writeFileSync(join(system, bin), '#!/bin/sh\nprintf system\n', { mode: 0o700 })
  assert.equal((await execCliFile(bin)).stdout, 'system')
})

test('a non-executable-format placeholder does not hide an installed CLI from launch or auth', posix, async t => {
  const { local, system } = serviceFixture(t)
  writeFileSync(join(system, 'claude'), 'echo "native binary not installed"\nexit 1\n', { mode: 0o755 })
  writeFileSync(join(local, 'claude'), `#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"fixture"}'; else echo ready; fi
`, { mode: 0o700 })
  assert.equal((await execCliFile('claude')).stdout.trim(), 'ready')
  assert.equal((await claudeCliAdmin.authStatus()).authenticated, true)
  process.env.PATH = `${system}:${local}`
  assert.equal((await execCliFile('claude')).stdout.trim(), 'ready')
  assert.equal(resolveCliCommand('claude', { PATH: system }).command, 'claude')
})

test('spawnCli pipes stdin, stdout, and stderr when requested', async () => {
  const child = spawnCli(process.execPath, ['-e', script], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] })
  const result = Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
  child.stdin.end('input')
  assert.deepEqual(await result, [[0, null], 'input', 'diagnostic'])
})

test('spawnCli keeps stdin and stdout piped when stderr is ignored', async () => {
  const child = spawnCli(process.execPath, ['-e', script], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
  const stderr: null = child.stderr
  assert.equal(stderr, null)
  const result = Promise.all([once(child, 'close'), text(child.stdout)])
  child.stdin.end('input')
  assert.deepEqual(await result, [[0, null], 'input'])
})

test('execCliFile preserves arguments, output encoding, and the child handle', async () => {
  const args = ['-e', 'process.stdout.write(process.argv[1]); process.stderr.write("diagnostic")', 'two words']
  const result = execCliFile(process.execPath, args, { env: {} })
  assert.ok(result.child.pid)
  assert.deepEqual(await result, { stdout: 'two words', stderr: 'diagnostic' })
  assert.deepEqual(await execCliFile(process.execPath, args, { env: {}, encoding: 'buffer' }), {
    stdout: Buffer.from('two words'), stderr: Buffer.from('diagnostic'),
  })
})
