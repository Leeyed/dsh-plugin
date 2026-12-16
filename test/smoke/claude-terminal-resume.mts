// Linux: node test/smoke/claude-terminal-resume.mts [absolute-path-to-claude]
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { homedir, networkInterfaces } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify, stripVTControlCharacters } from 'node:util'
import { engine as claude } from '../../engines/claude.mjs'
import type { EngineEvents, EngineHistoryEntry, EngineSession, EngineStartContext, TerminalResumeArgs } from '../../engines/types.d.mts'
import { terminalResumeCommand } from '../../server/terminal-resume.mjs'
import { claudeProvider, type ClaudeFixtureRequest } from './fixtures/claude-provider.mts'

type NativeRow = EngineHistoryEntry & { file: string }
type HistoryMessages = EngineEvents['history']['messages']

// Use the engine contract rather than inferred signatures from the legacy JS adapter.
const engine = claude as unknown as {
  start(context: EngineStartContext): Promise<Pick<EngineSession, 'id' | 'prompt' | 'close'>>
  terminalResumeArgs: TerminalResumeArgs
  history: {
    list(query: { home: string }): Promise<readonly NativeRow[]>
    messages(row: NativeRow): Promise<HistoryMessages>
  }
}

async function isolate() {
  assert.equal(process.platform, 'linux')
  const binary = process.argv[2] ?? join(homedir(), '.local/bin/claude')
  assert.ok(isAbsolute(binary), 'Pass an absolute path to the native Claude binary')
  const repo = fileURLToPath(new URL('../..', import.meta.url))
  const sources = ['package.json', 'engines', 'server', 'test/smoke/fixtures/claude-provider.mts']
  // Block access to inherited kernel keyrings as well as hiding home and session D-Bus.
  const abi = process.arch === 'x64' ? [0xc000003e, 248, 249, 250] :
    process.arch === 'arm64' ? [0xc00000b7, 217, 218, 219] : undefined
  assert.ok(abi, 'Unsupported seccomp architecture')
  const [arch, ...keys] = abi
  const filters = [[0x20, 0, 0, 4], [0x15, 1, 0, arch], [0x06, 0, 0, 0x80000000],
    [0x20, 0, 0, 0], [0x45, 0, 1, 0x40000000], [0x06, 0, 0, 0x80000000],
    ...keys.flatMap(key => [[0x15, 0, 1, key], [0x06, 0, 0, 0x50001]]), [0x06, 0, 0, 0x7fff0000]]
  const filter = Buffer.alloc(filters.length * 8)
  filters.forEach(([code, yes, no, value], i) => {
    filter.writeUInt16LE(code, i * 8)
    filter.writeUInt8(yes, i * 8 + 2)
    filter.writeUInt8(no, i * 8 + 3)
    filter.writeUInt32LE(value, i * 8 + 4)
  })
  const child = spawn('/usr/bin/unshare', ['-Urn', '/usr/bin/bash', '-c',
    '/usr/bin/ip link set lo up && exec /usr/bin/bwrap "$@"', 'claude-smoke',
    '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--cap-drop', 'ALL',
    '--die-with-parent', '--new-session', '--seccomp', '3', '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home',
    '--ro-bind', binary, '/tmp/claude', ...sources.flatMap(path => ['--ro-bind', join(repo, path), `/fixture/${path}`]),
    '--ro-bind', fileURLToPath(import.meta.url), '/fixture/test/smoke/claude-terminal-resume.mts',
    '--clearenv', '--setenv', 'PATH', '/tmp:/usr/bin', '--chdir', '/tmp',
    '/usr/bin/node', '/fixture/test/smoke/claude-terminal-resume.mts', '--inside',
  ], { env: { PATH: '/usr/bin' }, stdio: ['ignore', 'inherit', 'inherit', 'pipe'] })
  const closed = once(child, 'close')
  const filterInput = child.stdio[3]
  assert.ok(filterInput instanceof Writable)
  filterInput.on('error', () => {})
  filterInput.end(filter)
  const [code, signal] = await closed
  assert.equal(code, 0, `Isolated Claude PTY failed (${signal ?? code})`)
}

type TextPair = [string, string]

async function smoke() {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const home = await mkdtemp('/tmp/claude-pty-')
  const cwd = join(home, 'work')
  await mkdir(cwd)
  const seed = 'DC_PTY_PRIOR_USER'
  const prompt = 'DC_PTY_NEW_USER'
  const seen: ClaudeFixtureRequest<string>[] = []
  const routes = ['seed', 'pty'] as const
  const providers = routes.map(route => claudeProvider(route, seen))
  await Promise.all(providers.map(async provider => {
    const listening = once(provider, 'listening')
    provider.listen(0, '127.0.0.1')
    await listening
  }))
  Object.assign(process.env, { HOME: home, DSH_HOME: join(home, '.dsh'), LANG: 'C.UTF-8', TERM: 'xterm-256color',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/no-session-bus', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
  const env = (route: typeof routes[number]) => {
    const address = providers[routes.indexOf(route)].address()
    assert.ok(address && typeof address !== 'string')
    return { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: `fixture-${route}` }
  }
  try {
    await writeFile(join(home, '.claude.json'), JSON.stringify({ theme: 'dark', hasCompletedOnboarding: true,
      customApiKeyResponses: { approved: routes.map(route => `fixture-${route}`), rejected: [] },
      projects: { [cwd]: { hasTrustDialogAccepted: true } } }))
    const { stdout } = await promisify(execFile)('claude', ['--version'], { cwd, env: env('seed'), timeout: 10_000 })
    console.log(`${stdout.trim()} | ${process.platform}/${process.arch} | Node ${process.version}`)
    const adapter = await engine.start({ engine: 'claude', cwd, env: env('seed'), emit() {}, replayHistory: false, signal: AbortSignal.timeout(30_000) })
    try { assert.equal((await adapter.prompt(seed, []))?.stopReason, 'end_turn') } finally { await adapter.close() }
    const id = adapter.id
    const prior: TextPair[] = [['user', seed], ['assistant', 'fixture-reply-seed']]
    const original = (await engine.history.list({ home })).find(row => row.remoteId === id)
    assert.ok(original)
    const pairs = (messages: HistoryMessages) => messages.map(({ role, text }): TextPair => [role, text])
    assert.deepEqual(pairs(await engine.history.messages(original)), prior)
    const command = terminalResumeCommand(engine, { remoteId: id }, 'default')
    assert.equal(command, `claude --resume ${id}`)
    console.log(`$ ${command}  # PTY`)
    const child = spawn('/usr/bin/script', ['-qefc', `test -t 0 && test -t 1 && stty rows 36 cols 120 && exec ${command}`, '/dev/null'],
      { cwd, env: env('pty'), stdio: ['pipe', 'pipe', 'pipe'] })
    let exited = false, output = ''
    const closed = once(child, 'close').then(() => { exited = true })
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8').on('data', chunk => { output = (output + chunk).slice(-64_000) })
    child.stderr.resume()
    const screen = () => stripVTControlCharacters(output)
    async function waitForText(text: string, timeout: number) {
      const deadline = Date.now() + timeout
      while (!exited && !screen().includes(text) && Date.now() < deadline) await delay(50)
      return screen().includes(text)
    }
    let replayed = false, replied = false
    try {
      replayed = await waitForText('fixture-reply-seed', 15_000)
      if (replayed && !exited) {
        child.stdin.write(prompt)
        await delay(120)
        child.stdin.write('\r')
        replied = await waitForText('fixture-reply-pty', 15_000)
      }
    } finally {
      if (!exited) child.stdin.write('\x03')
      await Promise.race([closed, delay(350)])
      if (!exited) child.stdin.end('\x03')
      await Promise.race([closed, delay(1500)])
      if (!exited) child.kill('SIGTERM')
      await closed
    }
    const context = seen.filter(request => request.route === 'pty').map(request => request.messages.flatMap(({ role, content }) =>
      (typeof content === 'string' ? [content] : content.flatMap(block => block.type === 'text' && typeof block.text === 'string' ? [block.text] : []))
        .filter(text => /^(DC_PTY_|fixture-reply-)/.test(text)).map(text => [role, text])))
      .filter(messages => messages.some(([role, text]) => role === 'user' && text === prompt))
    const after = (await engine.history.list({ home })).filter(row => row.remoteId === id)
    assert.equal(after.length, 1)
    assert.equal(after[0].file, original.file)
    const messages = pairs(await engine.history.messages(after[0]))
    console.log(JSON.stringify({ replayed, reachedProvider: context.length > 0, replied,
      persistedInteractiveReply: messages.some(([role, text]) => role === 'assistant' && text === 'fixture-reply-pty') }))
    if (!replied) console.log(screen().replace(/[\x00-\x1f]+/g, ' ').slice(-1600))
    assert.ok(replayed, 'PTY did not display prior conversation')
    assert.ok(context.length, 'PTY input did not reach the provider')
    const continued: TextPair[] = [...prior, ['user', prompt]]
    for (const request of context) assert.deepEqual(request, continued)
    assert.ok(replied, 'PTY did not render the new assistant reply')
    assert.deepEqual(messages, [...continued, ['assistant', 'fixture-reply-pty']])
    const window = await claude.history.continuation(after[0])
    assert.equal(window.disconnected, false)
    assert.equal(window.blockedUsers.has(prior.length), false)
    assert.deepEqual(pairs(window.rows.slice(prior.length)), [['user', prompt], ['assistant', 'fixture-reply-pty']])
    console.log('Interactive continuation reached the provider with prior context and appended to the original transcript.')
  } finally {
    for (const provider of providers) { provider.closeAllConnections(); provider.close() }
  }
}

if (process.argv[2] === '--inside' && process.env.PATH === '/tmp:/usr/bin') await smoke()
else await isolate()
