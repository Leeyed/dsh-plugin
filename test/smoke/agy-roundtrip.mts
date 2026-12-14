// Linux: node test/smoke/agy-roundtrip.mts [--directory-scope|--mcp-startup|--mcp-overlay] [absolute-path-to-agy]
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, networkInterfaces } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { stripVTControlCharacters, promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type { EngineEvents, EngineOption } from '../../engines/types.d.mts'

const exec = promisify(execFile)
const isolatedHome = '/home/fixture'
const noBus = 'unix:path=/run/no-session-bus'

function keyringFilter() {
  const abis: Partial<Record<NodeJS.Architecture, [number, number, number, number]>> = {
    x64: [0xc000003e, 248, 249, 250],
    arm64: [0xc00000b7, 217, 218, 219],
  }
  const abi = abis[process.arch]
  assert.ok(abi, `Unsupported seccomp architecture: ${process.arch}`)
  const [arch, ...keyring] = abi
  // Reject non-native ABIs (including x32 syscall numbers) and all keyring syscalls.
  const instructions = [
    [0x20, 0, 0, 4], [0x15, 1, 0, arch], [0x06, 0, 0, 0x80000000],
    [0x20, 0, 0, 0], [0x45, 0, 1, 0x40000000], [0x06, 0, 0, 0x80000000],
    ...keyring.map(number => [0x15, 0, 1, number]).flatMap(compare => [compare, [0x06, 0, 0, 0x50001]]),
    [0x06, 0, 0, 0x7fff0000],
  ]
  const filter = Buffer.alloc(instructions.length * 8)
  instructions.forEach(([code, yes, no, value], i) => {
    filter.writeUInt16LE(code, i * 8)
    filter.writeUInt8(yes, i * 8 + 2)
    filter.writeUInt8(no, i * 8 + 3)
    filter.writeUInt32LE(value, i * 8 + 4)
  })
  return filter
}

async function launch() {
  assert.equal(process.platform, 'linux')
  const probe = ['--directory-scope', '--mcp-startup', '--mcp-overlay'].includes(process.argv[2]) ? process.argv[2] : undefined
  const binary = process.argv[probe ? 3 : 2] ?? join(homedir(), '.local/bin/agy')
  assert.ok(isAbsolute(binary) && (await stat(binary)).isFile(), 'Pass an absolute path to the AGY binary')
  const filter = keyringFilter()
  const repo = fileURLToPath(new URL('../..', import.meta.url))
  const sources = probe
    ? ['test/smoke/agy-directory-scope.mts', 'test/smoke/agy-config-scope.mts', 'test/smoke/fixtures/config-mcp.mts', 'test/fixtures/agy-config-recovery-host.mts', 'server/agy-config-directory.mjs',
      'server/agy-config-recovery.mjs', 'server/agy-skill-install.mjs', 'server/agy-config-auth.mjs', 'server/agy-default-mcp.mjs', 'server/session-mcp-definitions.mjs']
    : ['engines/agy.mjs', 'engines/agy-history.mjs', 'engines/agy-archive.mjs', 'engines/agy-delete.mjs', 'engines/cli-delete.mjs', 'engines/agy-cli-admin.mjs', 'engines/cli-admin-common.mjs', 'engines/cli-process.mjs', 'engines/turn-usage.mjs',
      'server/agy.mjs', 'server/agy-acp-options.mjs', 'server/agy-acp-replay.mjs', 'server/agy-artifacts.mjs', 'server/agy-config-auth.mjs', 'server/agy-config-directory.mjs',
      'server/agy-config-recovery.mjs', 'server/agy-skill-install.mjs', 'server/agy-session-history.mjs', 'server/agy-usage.mjs', 'server/native-history.mjs', 'server/persisted-metrics.mjs',
      'server/profile-files.mjs', 'server/profile-sqlite.mjs', 'server/history-write.mjs', 'server/workspace-contained.mjs', 'server/terminal-resume.mjs', 'server/agy-tool-activity.mjs',
      'server/command-execution.mjs', 'server/tool-preview.mjs', 'server/tool-result-text.mjs']
  const child = spawn('/usr/bin/unshare', ['-Urn', '/usr/bin/bash', '-c',
    '/usr/bin/ip link set lo up && exec /usr/bin/bwrap "$@"', 'agy-smoke',
    '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--seccomp', '3',
    '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin',
    '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home', '--dir', isolatedHome,
    '--ro-bind', binary, '/tmp/agy',
    ...sources.flatMap(path => ['--ro-bind', join(repo, path), `/fixture/${path}`]),
    '--ro-bind', fileURLToPath(import.meta.url), '/fixture/test/smoke/agy-roundtrip.mts',
    '--clearenv', '--setenv', 'HOME', isolatedHome, '--setenv', 'PATH', '/tmp:/usr/bin',
    '--setenv', 'DBUS_SESSION_BUS_ADDRESS', noBus, '--setenv', 'LANG', 'C.UTF-8',
    '--chdir', isolatedHome, '/usr/bin/node', '/fixture/test/smoke/agy-roundtrip.mts', '--inside',
    ...(probe ? [probe] : []),
  ], { env: { PATH: '/usr/bin' }, stdio: ['ignore', 'inherit', 'inherit', 'pipe'] })
  const filterInput = child.stdio[3]
  assert.ok(filterInput instanceof Writable)
  filterInput.on('error', () => {})
  filterInput.end(filter)
  const [code, signal] = await once(child, 'close')
  assert.equal(code, 0, `Isolated AGY smoke failed (${signal ?? code})`)
}

async function checkIsolation() {
  assert.equal(process.env.HOME, isolatedHome)
  assert.deepEqual(await readdir('/home'), ['fixture'])
  assert.deepEqual(await readdir('/run'), [])
  assert.equal(process.env.DBUS_SESSION_BUS_ADDRESS, noBus)
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const status = await readFile('/proc/self/status', 'utf8')
  assert.match(status, /^Seccomp:\s+2$/m)
  assert.match(status, /^CapEff:\s+0+$/m)
  const mounts = await readFile('/proc/self/mountinfo', 'utf8')
  for (const path of ['/home', '/run', '/tmp']) assert.ok(mounts.split('\n').some(line =>
    line.split(' ')[4] === path && line.split(' - ')[1]?.startsWith('tmpfs ')), `${path} must be tmpfs`)
  assert.ok(mounts.split('\n').some(line => line.split(' ')[4] === '/tmp/agy' && line.split(' ')[5].startsWith('ro,')))
}

async function smoke() {
  type Message = EngineEvents['history']['messages'][number]
  const { engine } = await import('../../engines/agy.mjs')
  const home = isolatedHome
  const cwd = join(home, 'work')
  const data = join(home, '.gemini', 'antigravity-cli')
  await mkdir(cwd)

  type Turn = { prompt: string; reply: string }
  const turns: Turn[] = ['NATIVE_PRINT_FIRST', 'DIRECT_CHAT_SECOND', 'NATIVE_PRINT_THIRD', 'NATIVE_CONTINUE_FOURTH', 'DIRECT_CHAT_LAST', 'NATIVE_TTY']
    .map(name => ({ prompt: `dc_prompt_${name}`, reply: `dc_reply_${name}` }))
  const requests: { turn: string; path: string; complete: boolean }[] = []
  let generationHits = 0
  const provider = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    if (!/:(streamGenerateContent|generateContent)$/.test(path)) return res.writeHead(404).end()
    generationHits++
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const { contents } = JSON.parse(Buffer.concat(chunks).toString()) as {
        contents: { role: string; parts: { text?: string }[] }[]
      }
      const messages = contents.map(({ role, parts }) => [role, parts.map(part => part.text ?? '').join('')] as const)
      const lastUser = messages.slice().reverse().find(([role, text]) => role === 'user' && !text.includes('<SYSTEM_MESSAGE>'))?.[1] ?? ''
      const index = turns.findIndex(turn => lastUser.includes(turn.prompt))
      if (index < 0) {
        console.log(JSON.stringify({ unmatchedProviderRequest: path, roles: messages.map(([role]) => role) }))
        return res.writeHead(400).end()
      }
      let position = -1
      const has = (role: string, text: string) => (position = messages.findIndex(([r, t], i) => i > position && r === role && t.includes(text))) >= 0
      const complete = turns.slice(0, index).every(turn => has('user', turn.prompt) && has('model', turn.reply))
        && has('user', turns[index].prompt)
      requests.push({ turn: turns[index].prompt, path, complete })
      const candidates = [{ content: { role: 'model', parts: [{ text: complete ? turns[index].reply : 'MISSING_HISTORY' }] }, finishReason: 'STOP' }]
      const json = JSON.stringify({ candidates })
      if (path.endsWith(':streamGenerateContent')) res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${json}\n\n`)
      else res.writeHead(200, { 'content-type': 'application/json' }).end(json)
    } catch (error) {
      console.log(JSON.stringify({ invalidProviderRequest: path, reason: String(error) }))
      res.writeHead(400).end()
    }
  })
  const listening = once(provider, 'listening')
  provider.listen(0, '127.0.0.1')
  await listening
  const address = provider.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = `http://127.0.0.1:${address.port}`
  const env = { ...process.env, GOOGLE_GEMINI_BASE_URL: endpoint, GEMINI_API_KEY: 'local-fixture', TERM: 'xterm-256color' }
  const setting = JSON.stringify({ modelProvider: 'gemini' })
  const cli = async (args: string[], overrides: NodeJS.ProcessEnv = env) => {
    console.log(`$ agy ${args.join(' ')}`)
    return (await exec('agy', args, { cwd, env: overrides, timeout: 12_000 })).stdout.trim()
  }
  const print = (turn: Turn, args: string[] = []) => cli([...args, '--print-timeout=5s', `--print=${turn.prompt}`])

  async function probeUnsignedPrint() {
    const cold = '/tmp/unsigned'
    await mkdir(cold)
    const before = generationHits
    const variants = [
      { name: 'default, API key only', args: [], credentials: { GEMINI_API_KEY: env.GEMINI_API_KEY } },
      { name: 'default, no credentials', args: [], credentials: {} },
      { name: 'Gemini selected, no credentials', args: ['--settings', setting], credentials: {} },
    ]
    for (const { name, args, credentials } of variants) {
      await assert.rejects(cli([...args, '--print-timeout=4s', '--print=dc_unsigned_probe'], {
        ...process.env, ...credentials, HOME: cold, GOOGLE_GEMINI_BASE_URL: endpoint,
      }), (error: Error & { code?: number; stdout?: string; stderr?: string }) => {
        const output = error.stderr || error.stdout || ''
        console.log(JSON.stringify({ unsignedPrint: name, exit: error.code, error: output.trim().split('\n')[0] }))
        return /authentication|not logged in|login|sign.in|api key/i.test(output)
      })
    }
    assert.equal(generationHits, before)
  }

  async function authenticate() {
    console.log('$ agy acp --disable-telemetry --cloud_code_endpoint <loopback>; initialize, authenticate(gemini-api-key)')
    const child = spawn('agy', ['acp', '--disable-telemetry', '--cloud_code_endpoint', endpoint], {
      cwd, env, stdio: ['pipe', 'pipe', 'ignore'],
    })
    const closed = once(child, 'close')
    const lines = createInterface({ input: child.stdout })
    const replies = lines[Symbol.asyncIterator]()
    const timeout = setTimeout(() => child.kill('SIGKILL'), 8000)
    let id = 0
    async function rpc(method: string, params: object) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
      for (;;) {
        const { done, value } = await replies.next()
        assert.ok(!done, `ACP ended during ${method}`)
        const reply = JSON.parse(value)
        if (reply.id !== id) continue
        assert.ok(!reply.error, `${method}: ${reply.error?.message}`)
        return reply.result
      }
    }
    try {
      const hello = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
      assert.ok(hello.authMethods?.some((method: { id: string }) => method.id === 'gemini-api-key'))
      await rpc('authenticate', { methodId: 'gemini-api-key' })
    } finally {
      child.stdin.end()
      lines.close()
      await closed
      clearTimeout(timeout)
    }
  }

  async function pty(id: string, turn: Turn, options: { inline?: boolean; initial?: boolean } = {}) {
    assert.match(id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
    const command = `agy --conversation ${id}${options.inline ? ` --settings '${setting}'` : ''}` +
      (options.initial ? ` --prompt-interactive ${turn.prompt}` : '')
    console.log(`$ ${command}  # PTY`)
    const start = requests.length
    const child = spawn('/usr/bin/script', ['-qefc', `stty rows 36 cols 120 && exec ${command}`, '/dev/null'],
      { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const closed = once(child, 'close')
    const timeout = setTimeout(() => child.kill('SIGTERM'), 12_000)
    let output = ''
    let choseTheme = false
    let optedOut = false
    let trusted = false
    let authFailure = false
    let submitted = false
    let completed = false
    child.stdin.on('error', () => {})
    child.stdout.on('data', chunk => {
      output = (output + chunk.toString()).slice(-64_000)
      const text = stripVTControlCharacters(output)
      if (!choseTheme && text.includes('Choose your color scheme:')) {
        choseTheme = true
        child.stdin.write('\r')
      }
      if (!optedOut && text.includes('Terms of Service & Data Use')) {
        optedOut = true
        child.stdin.write('\r\x1b[B\x1b[C\r')
      }
      if (!trusted && text.includes('Do you trust the contents of this project?')) {
        trusted = true
        child.stdin.write('\r')
      }
      authFailure ||= text.includes('No authentication methods available')
      if (!options.initial && !submitted && text.includes(turns[4].reply)) {
        submitted = true
        child.stdin.write(`${turn.prompt}\r`)
      }
      if (!completed && text.includes(turn.reply)) {
        completed = true
        child.stdin.end('\x03\x03')
      }
    })
    child.stderr.resume()
    try {
      await closed
      const reachedProvider = requests.slice(start).some(request => request.turn === turn.prompt && request.complete)
      if (!completed && !authFailure) console.log(JSON.stringify({ ptyDiagnostic: stripVTControlCharacters(output).replace(/[\x00-\x1f]+/g, ' ').slice(-2200) }))
      console.log(JSON.stringify({ ptyAuth: authFailure ? 'No authentication methods available' : null,
        ptyReplayed: stripVTControlCharacters(output).includes(turns[4].reply), ptyReplied: completed, reachedProvider }))
      if (completed) assert.ok(reachedProvider, 'Interactive reply did not use the real conversation history')
      return completed
    } finally {
      clearTimeout(timeout)
    }
  }

  async function readBack(id: string, count: number, next?: Turn) {
    const rows = (await engine.history.list({ home })).filter(row => row.remoteId === id)
    assert.equal(rows.length, 1)
    const expected = turns.slice(0, count).flatMap(turn => [['user', turn.prompt], ['assistant', turn.reply]])
    const verify = (messages: { role: string; text: string }[]) => {
      assert.deepEqual(messages.filter(message => /dc_(prompt|reply)_/.test(message.text))
        .map(({ role, text }) => [role, text.trim()]), expected)
    }
    verify(await engine.history.messages(rows[0]))
    const replay: Message[] = []
    console.log(`Direct Chat engine.start({ resumeId: '${id}', replayHistory: true })${next ? `; prompt(${next.prompt})` : ''}`)
    const adapter = await engine.start({ cwd, env, resumeId: id, replayHistory: true,
      emit(type, value) {
        if (type === 'history') replay.push(...value.messages)
      }, signal: AbortSignal.timeout(15_000) })
    try {
      assert.equal(adapter.id, id)
      const options: readonly EngineOption[] = adapter.options
      for (const option of options) for (const choice of option.options) {
        if ('options' in choice) assert.ok(choice.group, 'A grouped engine option must have an identifier')
      }
      verify(replay)
      if (next) await adapter.prompt(next.prompt, [])
    } finally {
      await adapter.close()
    }
    console.log(`DB + ACP replay: ${id}, ${count} turn(s), user/assistant markers in order`)
  }

  try {
    console.log(`AGY ${await cli(['--version'])}; Node ${process.version}; ${process.platform}/${process.arch}`)
    await probeUnsignedPrint()
    assert.equal(await print(turns[0], ['--settings', setting]), turns[0].reply)
    const ids = (await readdir(join(data, 'conversations'))).flatMap(name => name.match(/^([a-f0-9-]{36})\.db$/)?.slice(1) ?? [])
    assert.equal(ids.length, 1)
    const [id] = ids
    assert.deepEqual(engine.terminalResumeArgs({ remoteId: id, profileId: 'default', historyProfileId: 'default' }),
      ['agy', '--conversation', id])
    assert.ok((await cli(['conversations', 'list', '--limit', '0'])).includes(id))
    await authenticate()
    await readBack(id, 1, turns[1])
    assert.equal(await print(turns[2], ['--settings', setting, '--conversation', id]), turns[2].reply)
    await writeFile(join(data, 'settings.json'), setting, { mode: 0o600 })
    assert.equal(await print(turns[3], ['--continue']), turns[3].reply)
    await readBack(id, 4, turns[4])
    await readBack(id, 5)
    if (!await pty(id, turns[5])) {
      if (!await pty(id, turns[5], { inline: true })) await pty(id, turns[5], { inline: true, initial: true })
      assert.fail('Bare interactive resume did not complete a turn')
    }
    await readBack(id, 6)
    for (const turn of turns) {
      assert.ok(requests.some(request => request.turn === turn.prompt && request.complete), turn.prompt)
    }
    assert.ok(requests.length === generationHits && requests.every(request => request.complete),
      'At least one provider request was unrecognized or missing context')
    assert.equal((await readdir(join(data, 'conversations'))).filter(name => name.endsWith('.db')).length, 1)
    console.log(JSON.stringify({ conversation: id, files: ['conversations/<id>.db', 'conversation_summaries.db'], requests }))
  } finally {
    provider.closeAllConnections()
    await new Promise<void>(resolve => provider.close(() => resolve()))
  }
}

if (process.argv[2] === '--inside') {
  await checkIsolation()
  if (process.argv[3] === '--mcp-startup' || process.argv[3] === '--mcp-overlay') {
    await import('./agy-config-scope.mts')
  } else if (process.argv[3] === '--directory-scope') {
    const directoryProbe = new URL('./agy-directory-scope.mts', import.meta.url)
    await import(directoryProbe.href)
  } else await smoke()
} else await launch()
