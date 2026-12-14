import assert from 'node:assert/strict'
import { execFile, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { prepareAgyConfigDirectory } from '../../server/agy-config-directory.mjs'
import { recoverAgyConfigurations } from '../../server/agy-config-recovery.mjs'

// Linux only: node test/smoke/agy-roundtrip.mts --directory-scope
assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'Use a loopback-only network namespace')
const exec = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), 'dc-agy-directories-'))
const home = join(root, 'home')
const cwd = join(root, 'work')
const defaultGemini = join(home, '.gemini')
const alternateGemini = join(root, 'other-gemini')
const alternateApp = join(root, 'other-app')
const xdg = join(root, 'xdg')
const fixture = fileURLToPath(new URL('./fixtures/config-mcp.mts', import.meta.url))
type Update = {sessionUpdate: string; content?: {text?: string}; status?: string}
type Permission = {options: {kind: string; optionId: string}[]}
type Session = {sessionId: string; configOptions?: {id:string; currentValue:string}[]; modes?: {currentModeId:string}}
type Results = {
  initialize: {authMethods?: {id:string}[]}
  'session/new': Session
  'session/resume': Session
  'session/list': {sessions?: Session[]}
  'session/load': unknown
  'session/prompt': unknown
  authenticate: unknown
}
type Reply<T> = {result?: T; error?: {message:string}}
type Rpc = <M extends keyof Results>(method:M, params:object) => Promise<Reply<Results[M]>>
type Scenario = {name:string; env?: NodeJS.ProcessEnv; flags?:string[]}
type ToolResponse = {name:string; response:{output?:string;error?:string}}
function responses(bodies:string[], name:string) {
  return bodies.flatMap(body => {
    const {contents = []}: {contents?:{parts?:{functionResponse?:ToolResponse}[]}[]} = JSON.parse(body)
    return contents.flatMap(c => c.parts ?? []).flatMap(p => p.functionResponse?.name === name ? [p.functionResponse.response] : [])
  })
}
const captures: string[] = []
const oauthRequests: string[] = []
const pendingCalls = new Map<string, {name:string; args:object}>()
const server = createServer(async (req, res) => {
  let body = ''
  for await (const part of req) body += part
  if (req.headers.authorization === 'Bearer dc-fake-oauth-token') oauthRequests.push(req.url ?? '')
  if (!req.url || !/generateContent/i.test(req.url)) {res.writeHead(404).end(); return}
  captures.push(body)
  const match = [...pendingCalls].find(([text, call]) => body.includes(text) && body.includes(`"name":"${call.name}"`))
  const parts = match ? [{ functionCall: match[1] }] : [{ text: 'directory-ok' }]
  if (match) pendingCalls.delete(match[0])
  const reply = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] }
  if (/streamGenerateContent/i.test(req.url)) {
    res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(reply)}\n\n`)
  } else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply))
})

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const endpoint = `http://127.0.0.1:${address.port}`
  const env = { HOME: home, PATH: process.env.PATH, GOOGLE_GEMINI_BASE_URL: endpoint,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, 'no-session-bus')}` }
  const apiEnv = { GEMINI_API_KEY: 'local-fixture' }
  const cli = async (args: string[], overrides?: NodeJS.ProcessEnv) => (await exec('agy', args, { cwd, env: { ...env, ...overrides }, timeout: 8000 })).stdout
  async function acp<T>(overrides: NodeJS.ProcessEnv, flags: string[], run: (rpc:Rpc) => Promise<T>,
    onUpdate?: (update:Update) => void, onPermission?: (params:Permission) => string | undefined,
    onSpawn?: (pid: number | undefined) => void | Promise<void>) {
    const child = spawn('agy', ['acp', '--disable-telemetry', '--cloud_code_endpoint', endpoint, ...flags], {
      cwd, env: { ...env, ...overrides }, stdio: ['pipe', 'pipe', 'ignore'],
    })
    const closed = once(child, 'close')
    const readline = createInterface({ input: child.stdout, crlfDelay: Infinity })
    const lines = readline[Symbol.asyncIterator]()
    const timeout = setTimeout(() => child.kill('SIGKILL'), 12000)
    let id = 0
    async function rpc<M extends keyof Results>(method: M, params:object): Promise<Reply<Results[M]>> {
      const requestId = ++id
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
      for (;;) {
        const { value, done } = await lines.next()
        assert.ok(!done, `ACP ended during ${method}`)
        const msg: Reply<Results[M]> & {id?:number; method?:string; params: Permission & {update:Update}} = JSON.parse(value)
        if (msg.id === requestId) {
          // This probe measures loaded inventory. MCP discovery runs after session/new.
          if ((method === 'session/new' || method === 'session/resume') && !msg.error) await delay(300)
          return msg
        }
        if (msg.method === 'session/update') onUpdate?.(msg.params.update)
        if (msg.method === 'session/request_permission') {
          const optionId = onPermission?.(msg.params)
          const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome } }) + '\n')
        }
      }
    }
    try {
      await onSpawn?.(child.pid)
      const hello = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
      assert.ok(hello.result?.authMethods?.some(m => m.id === 'gemini-api-key'))
      return await run(rpc)
    } finally {
      clearTimeout(timeout)
      child.stdin.end()
      child.kill('SIGKILL')
      readline.close()
      await closed
    }
  }

  const mcpRoots = {
    default: join(defaultGemini, 'config'),
    gemini: join(alternateGemini, 'config'),
    config: join(defaultGemini, 'other-config'),
    both: join(alternateGemini, 'other-config'),
    app: join(alternateApp, 'config'),
    xdg: join(xdg, 'gemini', 'config'),
  }
  const skillRoots = {
    agents: join(home, '.agents', 'skills'),
    default: join(defaultGemini, 'skills'),
    gemini: join(alternateGemini, 'skills'),
    ...Object.fromEntries(Object.entries(mcpRoots).map(([key, dir]) => [`config-${key}`, join(dir, 'skills')])),
  }
  const cases: Scenario[] = [
    { name: 'default' },
    { name: 'app-env', env: { ANTIGRAVITY_APP_DATA_DIR: alternateApp } },
    { name: 'gemini-env', env: { ANTIGRAVITY_GEMINI_DIR: alternateGemini } },
    { name: 'config-env', env: { ANTIGRAVITY_CONFIG_REL_DIR: 'other-config' } },
    { name: 'gemini+config-env', env: { ANTIGRAVITY_GEMINI_DIR: alternateGemini, ANTIGRAVITY_CONFIG_REL_DIR: 'other-config' } },
    { name: 'xdg-env', env: { XDG_CONFIG_HOME: xdg, XDG_DATA_HOME: join(xdg, 'data'), XDG_STATE_HOME: join(xdg, 'state') } },
    { name: 'app-flag', flags: ['--app-data-dir', 'flag-app'] },
    { name: 'gemini-flag', flags: ['--gemini-dir', alternateGemini] },
    { name: 'named-native-data', flags: ['--gemini-dir', alternateGemini, '--app-data-dir', relative(alternateGemini,join(defaultGemini,'antigravity-cli'))] },
    { name: 'cli-flag', flags: ['--cli_dir_name', 'flag-cli'] },
  ]

  await mkdir(cwd)
  for (const [key, dir] of Object.entries(mcpRoots)) {
    const seedHome = join(root, `${key}-seed`)
    await mkdir(seedHome)
    await cli(['mcp', 'add', `${key}fixture`, process.execPath, fixture], { HOME: seedHome })
    await mkdir(dir, { recursive: true })
    await cp(join(seedHome, '.gemini', 'config', 'mcp_config.json'), join(dir, 'mcp_config.json'))
  }
  for (const [key, dir] of Object.entries(skillRoots)) {
    const name = `dc-skill-${key}`
    const path = join(dir, name)
    await mkdir(path, { recursive: true })
    await writeFile(join(path, 'SKILL.md'), `---\nname: ${name}\ndescription: Unique probe ${name}\n---\n${name} body.\n`)
  }

  console.log(`AGY ${(await cli(['--version'])).trim()}`)
  const work = { cwd, mcpServers: [] }
  const result = <T,>({ result, error }: Reply<T>) => {
    assert.ok(!error, error?.message)
    assert.ok(result !== undefined, 'ACP reply missing result')
    return result
  }
  const exists = (path: string) => access(path).then(() => true, () => false)
  const historyRoots = [defaultGemini, alternateGemini].flatMap(dir => ['antigravity-cli', 'flag-app'].map(name => join(dir, name)))
  historyRoots.push(alternateApp, join(xdg, 'data', 'antigravity-cli'))
  const authStateFile = (dir: string) => join(dir, 'cache', 'acp-auth-state.json')
  const short = (path: string) => path.slice(root.length + 1)
  const expectedDirectory = (name: string) => name === 'gemini-flag' ? join(alternateGemini, 'antigravity-cli')
    : name === 'app-flag' ? join(defaultGemini, 'flag-app') : join(defaultGemini, 'antigravity-cli')
  const sessions = new Map<string,string>()
  for (const { name, env: overrides = {}, flags = [] } of cases) {
    for (const dir of historyRoots) await rm(authStateFile(dir), { force: true })
    if(name==='named-native-data') await writeFile(authStateFile(expectedDirectory(name)),JSON.stringify({methodId:'oauth-personal'}))
    const start = captures.length
    const text = `Directory scope ${name}`
    const sessionId = await acp({ ...overrides, ...apiEnv }, flags, async rpc => {
      result(await rpc('authenticate', { methodId: 'gemini-api-key' }))
      const { sessionId } = result(await rpc('session/new', work))
      result(await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }))
      return sessionId
    })
    const requests = captures.slice(start).join('\n')
    assert.ok(requests.includes(text), `${name}: no fixture turn`)
    const mcp = Object.keys(mcpRoots).filter(key => requests.includes(`${key}fixture`))
    const skills = Object.keys(skillRoots).filter(key => new RegExp(`dc-skill-${key}(?![a-z-])`).test(requests))
    const history = (await Promise.all(historyRoots.map(async dir =>
      await exists(join(dir, 'conversations', `${sessionId}.db`)) ? short(dir) : null))).filter(Boolean)
    const cliMcp = await cli(['mcp', 'list'], overrides)
    const cliHistory = await cli(['conversations', 'list', '--limit', '0'], overrides)
    const reopen = await acp({ ...overrides, ...apiEnv }, flags, async rpc => {
      result(await rpc('authenticate', { methodId: 'gemini-api-key' }))
      const list = await rpc('session/list', { cwd })
      const load = await rpc('session/load', { ...work, sessionId })
      return { list: list.result?.sessions?.some(row => row.sessionId === sessionId), load: !load.error }
    })
    sessions.set(name, sessionId)
    const authState = await Promise.all(historyRoots.map(async dir => {
      const file = authStateFile(dir)
      return await exists(file) ? [short(dir), JSON.parse(await readFile(file, 'utf8')).methodId] : null
    }))
    const evidence = { mcp, skills, history, ...reopen,
      cliMcp: Object.keys(mcpRoots).filter(key => cliMcp.includes(`${key}fixture`)), cliHistory: cliHistory.includes(sessionId), authState: authState.filter(Boolean) }
    console.log(JSON.stringify({ name, ...evidence }))
    const geminiSwitch = name === 'gemini-flag' || name === 'named-native-data'
    const appSwitch = name === 'app-flag'
    const expectedHistory = short(expectedDirectory(name))
    assert.deepEqual(evidence, {
      mcp: [geminiSwitch ? 'gemini' : 'default'],
      skills: geminiSwitch ? ['gemini', 'config-gemini'] : ['agents', 'default', 'config-default'],
      history: [expectedHistory], list: true, load: true, cliMcp: ['default'], cliHistory: name!=='gemini-flag' && !appSwitch,
      authState: [[expectedHistory, 'gemini-api-key']],
    }, name)
  }

  const terminalHome = join(root, 'terminal-home')
  await mkdir(terminalHome)
  await symlink(alternateGemini, join(terminalHome, '.gemini'))
  const terminal = { HOME: terminalHome }
  const nativeId = sessions.get('gemini-flag')
  const defaultId = sessions.get('default')
  assert.ok(nativeId && defaultId)
  const terminalHistory = await cli(['conversations', 'list', '--limit', '0'], terminal)
  const terminalMcp = await cli(['mcp', 'list'], terminal)
  assert.ok(terminalHistory.includes(nativeId) && !terminalHistory.includes(defaultId), 'alternate HOME history')
  assert.ok(terminalMcp.includes('geminifixture') && !terminalMcp.includes('defaultfixture'), 'alternate HOME MCP')
  for (const [name, overrides, flags] of [
    ['default-home', {}, []],
    ['alternate-home', terminal, []],
    ['gemini-flag', {}, ['--gemini-dir', alternateGemini]],
  ] as const) {
    const start = captures.length
    const output: string = await cli([...flags, '--settings', '{"modelProvider":"gemini"}', '--conversation', nativeId, '--print-timeout=4s', '--print=Terminal probe'],
      { ...overrides, ...apiEnv }).catch(error => {
      if (/flags provided but not defined/.test(error.stderr)) return 'unknown flag'
      if (/conversation.*not found/i.test(error.stderr)) return 'conversation not found'
      return (error.stderr || error.stdout || error.code || 'command failed').toString().trim().split('\n').slice(0, 2).join(' ')
    })
    const requests = captures.slice(start)
    const resumed = requests.some(body => body.includes('Directory scope gemini-flag') && body.includes('Terminal probe'))
    console.log(JSON.stringify({ terminal: name, resumed, result: output.trim() }))
    assert.equal(output.trim(), { 'alternate-home': 'directory-ok', 'default-home': 'conversation not found', 'gemini-flag': 'unknown flag' }[name])
    assert.equal(resumed, name === 'alternate-home')
  }
  let replay = ''
  await acp(apiEnv, ['--gemini-dir', alternateGemini], async rpc => {
    result(await rpc('authenticate', { methodId: 'gemini-api-key' }))
    result(await rpc('session/load', { ...work, sessionId: nativeId }))
  }, update => {
    if (update.sessionUpdate === 'user_message_chunk') replay += update.content?.text ?? ''
  })
  assert.ok(replay.includes('Terminal probe'), 'ACP did not replay the terminal turn')
  console.log('ACP replay included the terminal turn')

  const nativeApp = expectedDirectory('default')
  const linkedGemini = join(root, 'linked-gemini')
  const linkedApp = join(linkedGemini, 'antigravity-cli')
  const linkedFlags = ['--gemini-dir', linkedGemini]
  await cp(alternateGemini, linkedGemini, {
    recursive: true, filter: path => !path.startsWith(join(alternateGemini, 'antigravity-cli')),
  })
  await mkdir(linkedApp)
  const historyItems = ['conversations', 'conversation_summaries.db']
  for (const name of historyItems) {
    const target = join(nativeApp, name)
    if (name !== 'conversation_summaries.db') await mkdir(target, { recursive: true })
    await symlink(target, join(linkedApp, name))
  }
  const originalHome = await lstat(defaultGemini)
  const linkedTurn = 'Linked ACP first turn'
  const terminalTurn = 'Linked terminal second turn'
  const start = captures.length
  const linkedId = await acp(apiEnv, linkedFlags, async rpc => {
    result(await rpc('authenticate', { methodId: 'gemini-api-key' }))
    const { sessionId } = result(await rpc('session/new', work))
    result(await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: linkedTurn }] }))
    return sessionId
  })
  const linkedBody = captures.slice(start).find(body => body.includes(linkedTurn) && body.includes('call_mcp_tool'))
  assert.ok(linkedBody && linkedBody.includes('geminifixture') && !linkedBody.includes('defaultfixture'))
  assert.ok(linkedBody.includes('dc-skill-gemini') && !/dc-skill-(agents|default|config-default)/.test(linkedBody))
  assert.ok(await exists(join(nativeApp, 'conversations', `${linkedId}.db`)))
  assert.ok((await cli(['conversations', 'list', '--limit', '0'])).includes(linkedId))
  const beforePrint = captures.length
  const linkedReply = await cli(['--settings', '{"modelProvider":"gemini"}', '--conversation', linkedId,
    '--print-timeout=4s', `--print=${terminalTurn}`], apiEnv)
  assert.equal(linkedReply.trim(), 'directory-ok')
  const terminalBody = captures.slice(beforePrint).find(body => body.includes(terminalTurn) && body.includes('call_mcp_tool'))
  assert.ok(terminalBody && terminalBody.includes(linkedTurn) && terminalBody.includes('defaultfixture') && !terminalBody.includes('geminifixture'))
  assert.ok(terminalBody.includes('dc-skill-default') && !terminalBody.includes('dc-skill-gemini'))
  let linkedReplay = ''
  await acp(apiEnv, linkedFlags, async rpc => {
    result(await rpc('authenticate', { methodId: 'gemini-api-key' }))
    result(await rpc('session/load', { ...work, sessionId: linkedId }))
  }, update => {
    if (update.sessionUpdate === 'user_message_chunk') linkedReplay += update.content?.text ?? ''
  })
  assert.ok(linkedReplay.includes(terminalTurn))
  assert.equal((await lstat(defaultGemini)).ino, originalHome.ino)
  assert.ok(originalHome.isDirectory())
  console.log('Linked conversations and summary index only: original HOME terminal listed/resumed ACP ID; ACP replayed terminal turn; skill/MCP inventories differ')

  const peerGemini = join(root, 'peer-gemini')
  const peerApp = join(peerGemini, 'antigravity-cli')
  await mkdir(peerApp, { recursive: true })
  await cp(mcpRoots.default, join(peerGemini, 'config'), { recursive: true })
  for (const name of historyItems) await symlink(join(nativeApp, name), join(peerApp, name))
  const peers = [
    { flags: linkedFlags, key: 'gemini', turn: 'Parallel ACP alpha' },
    { flags: ['--gemini-dir', peerGemini], key: 'default', turn: 'Parallel ACP beta' },
  ]
  const store = join(home, '.dsh', 'direct-chat')
  await mkdir(store, { recursive: true, mode: 0o700 })
  const script = 'scripts/probe.sh'
  const skillFiles = ['SKILL.md', 'references/probe.md', script]
  const skillMarker = (key: string, file: string) => `dc-private-marker:${key}:${file}:end`
  const skillSource = (key: string) => join(home, key === 'gemini' ? '.agents' : '.claude', 'skills', 'dc-shared')
  const sourceScriptModes = new Map<string, number>()
  for (const { key, flags } of peers) {
    const skill = skillSource(key)
    await mkdir(join(skill, 'references'), { recursive: true })
    await mkdir(join(skill, 'scripts'))
    await writeFile(join(skill, 'SKILL.md'), `---\nname: dc-shared\ndescription: Directory fixture\n---\n${skillMarker(key, 'SKILL.md')}\n`)
    await writeFile(join(skill, 'references/probe.md'), `${skillMarker(key, 'references/probe.md')}\n`)
    await writeFile(join(skill, script), `#!/bin/sh\n# ${skillMarker(key, script)}\nexit 1\n`, { mode: 0o700 })
    const mode = (await lstat(join(skill, script))).mode
    assert.ok(mode & 0o100, `${key}: source script must be executable by its owner`)
    sourceScriptModes.set(key, mode)
    await symlink(skill, join(flags[1], 'config', 'skills', 'dc-shared'))
  }
  async function concurrentProfiles(label: 'linked-history' | 'account-directory') {
    const useAccountDirectory = label === 'account-directory'
    const authState = authStateFile(nativeApp)
    if (useAccountDirectory) await writeFile(authState, JSON.stringify({ methodId: 'gemini-api-key' }))
    const policyHome = join(root, 'fixture-global')
    if (useAccountDirectory) {
      await mkdir(join(policyHome, 'config'), { recursive: true })
      for (const [name, content] of [['config.json', '{}'], ['hooks.json', '{}'], ['GEMINI.md', 'Fixture policy.']]) {
        await writeFile(join(policyHome, 'config', name), content)
      }
    }
    type Lease = Awaited<ReturnType<typeof prepareAgyConfigDirectory>>
    async function crashableLease(input: Parameters<typeof prepareAgyConfigDirectory>[0]) {
      const host = fork(new URL('../fixtures/agy-config-recovery-host.mts', import.meta.url), [],
        { env: {}, execArgv: [], timeout: 12000 })
      const signal = AbortSignal.timeout(8000)
      host.send(input)
      const [geminiDirectory]: unknown[] = await once(host, 'message', { signal })
      assert.ok(typeof geminiDirectory === 'string')
      return {
        geminiDirectory, appDataDirectory: input.accountDataDirectory,
        async recordChild(pid: number | undefined) {
          assert.ok(pid)
          host.send(pid)
          assert.equal((await once(host, 'message', { signal }))[0], 'registered')
          const stopped = once(host, 'exit', { signal })
          host.kill('SIGKILL')
          await stopped
          await recoverAgyConfigurations(store)
          assert.ok(await exists(geminiDirectory), 'live AGY lost its configuration after host exit')
        },
        async dispose() { await recoverAgyConfigurations(store) },
      }
    }
    type Profile = typeof peers[number] & {lease?: Lease | Awaited<ReturnType<typeof crashableLease>>}
    const profiles: Profile[] = useAccountDirectory ? await Promise.all(peers.map(async peer => {
      const config = join(peer.flags[1], 'config')
      const mcpFile = join(config, 'mcp_config.json')
      const mcp: {mcpServers: Record<string, unknown>} = JSON.parse(await readFile(mcpFile, 'utf8'))
      mcp.mcpServers.sharedfixture = { command: process.execPath, args: [fixture, `mcp-result-${peer.key}`] }
      const name = `dc-skill-config-${peer.key}`
      const prepare = peer.key === 'gemini' ? crashableLease : prepareAgyConfigDirectory
      const lease = await prepare({ parent: store, nativeGemini: policyHome, accountDataDirectory: nativeApp,
        skills: [{ name, path: join(config, 'skills', name) }, { name: 'dc-shared', path: skillSource(peer.key) }], mcpServers: mcp.mcpServers })
      pendingCalls.set(peer.turn, { name: 'call_mcp_tool', args: { ServerName: 'sharedfixture', ToolName: 'marker', Arguments: '{}' } })
      return { ...peer, lease, flags: ['--gemini-dir', lease.geminiDirectory, '--app-data-dir', relative(lease.geminiDirectory, lease.appDataDirectory)] }
    })) : peers
    let ready = 0
    const {promise:bothReady,resolve:release} = Promise.withResolvers<void>()
    const parallelStart = captures.length
    const ids = await Promise.all(profiles.map(({ flags, key, turn, lease }) => acp(apiEnv, flags, async rpc => {
      if (!useAccountDirectory) result(await rpc('authenticate', { methodId: 'gemini-api-key' }))
      if (++ready === peers.length) release()
      await bothReady
      const { sessionId } = result(await rpc('session/new', work))
      result(await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: turn }] }))
      const skillRoot = join(flags[1], 'config', 'skills')
      const installed = join(skillRoot, 'dc-shared')
      const installedInfo = await lstat(installed)
      const inventory = captures.slice(parallelStart).find(b => b.includes(turn) && b.includes('"name":"read_file"'))
      const advertised = inventory?.match(/- dc-shared \(([^()]+\/SKILL\.md)\): Directory fixture/)?.[1]
      assert.ok(advertised, `${turn}: no path advertised for dc-shared`)
      let scriptMode: number | undefined
      if (useAccountDirectory) {
        assert.ok((await lstat(skillRoot)).isDirectory(), `${turn}: config/skills is not a regular directory`)
        assert.ok(installedInfo.isDirectory(), `${turn}: product did not install a regular skill directory`)
        assert.equal(advertised, join(installed, 'SKILL.md'), `${turn}: wrong advertised skill path`)
        for (const dir of ['references', 'scripts']) assert.ok((await lstat(join(installed, dir))).isDirectory(), `${turn}: ${dir}`)
        scriptMode = (await lstat(join(installed, script))).mode
        assert.ok(scriptMode & 0o100, `${turn}: installed script lost owner execute permission`)
      } else assert.ok(installedInfo.isSymbolicLink(), `${turn}: expected historical skill symlink`)
      for (const file of useAccountDirectory ? skillFiles : ['SKILL.md']) {
        const path = useAccountDirectory ? join(installed, file) : advertised
        if (useAccountDirectory) assert.ok((await lstat(path)).isFile(), `${turn}: ${file} is not a regular file`)
        const text = `Read ${file} for ${turn}`
        const before = captures.length
        pendingCalls.set(text, { name: 'read_file', args: { Path: path } })
        result(await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }))
        assert.ok(!pendingCalls.has(text), `${text}: no read_file fixture injected`)
        const reads = responses(captures.slice(before).filter(body => body.includes(text)), 'read_file')
        const marker = skillMarker(key, file)
        if (useAccountDirectory) {
          assert.ok(reads.some(r => !r.error && r.output?.includes(marker)), `${text}: missing own marker in read_file output`)
        } else {
          assert.ok(reads.some(r => r.error?.includes('hardcoded system protection boundary rule')), `${text}: expected native read_file denial`)
          assert.ok(!reads.some(r => r.output?.includes(marker)), `${text}: historical symlink returned skill content`)
        }
      }
      if (useAccountDirectory) assert.equal((await lstat(join(installed, script))).mode, scriptMode, `${turn}: installed script mode changed`)
      assert.equal((await lstat(join(skillSource(key), script))).mode, sourceScriptModes.get(key), `${turn}: source script mode changed`)
      return sessionId
    }, undefined, params => params.options.find(o => o.kind === 'allow_once')?.optionId, lease?.recordChild)))
    assert.equal(new Set(ids).size, peers.length)
    const bodies = captures.slice(parallelStart)
    const listing = await cli(['conversations', 'list', '--limit', '0'])
    for (const [i, { key, turn }] of peers.entries()) {
      const other = peers[1 - i]
      const body = bodies.find(body => body.includes(turn) && body.includes('call_mcp_tool'))
      assert.ok(body && body.includes(`${key}fixture`) && body.includes(`dc-skill-config-${key}`), turn)
      assert.ok(!body.includes(`${other.key}fixture`) && !body.includes(`dc-skill-config-${other.key}`), turn)
      if (useAccountDirectory) {
        const own = bodies.filter(b => b.includes(turn))
        const results = responses(own, 'call_mcp_tool').map(r=>JSON.stringify(r))
        assert.ok(results.some(r => r.includes(`mcp-result-${key}`)), `${turn}: missing result from its own sharedfixture.marker`)
        assert.ok(!results.some(r => r.includes(`mcp-result-${other.key}`)), `${turn}: wrong MCP returned`)
      }
      for (const file of skillFiles) {
        assert.ok(!bodies.some(b => b.includes(turn) && b.includes(skillMarker(other.key, file))), `${turn}: other skill marker for ${file}`)
      }
      assert.ok(listing.includes(ids[i]), `missing terminal entry for ${turn}`)
      const marker = `Terminal continuation ${i}`
      const before = captures.length
      await cli(['--settings', '{"modelProvider":"gemini"}', '--conversation', ids[i], '--print-timeout=4s', `--print=${marker}`], apiEnv)
      const resumed = captures.slice(before).find(body => body.includes(marker) && body.includes('call_mcp_tool'))
      assert.ok(resumed && resumed.includes(turn), `terminal missing first turn: ${turn}`)
      assert.ok(!resumed.includes(other.turn), `crossed history: ${turn}`)
    }
    if (useAccountDirectory) assert.equal(JSON.parse(await readFile(authState,'utf8')).methodId, 'gemini-api-key')
    if (useAccountDirectory) {
      // History includes the old tool output. Only a new call proves which server is active.
      const sessionId=ids[0], target=profiles[1], text='Use the other configuration after terminal resume'
      const start=captures.length
      pendingCalls.set(text,{name:'call_mcp_tool',args:{ServerName:'sharedfixture',ToolName:'marker',Arguments:'{}'}})
      await acp(apiEnv,target.flags,async rpc=>{
        const session=result(await rpc('session/resume',{...work,sessionId}))
        assert.equal(session.sessionId ?? sessionId,sessionId)
        result(await rpc('session/prompt',{sessionId,prompt:[{type:'text',text}]}))
      },undefined,params=>params.options.find(o=>o.kind==='allow_once')?.optionId)
      const continued=captures.slice(start).filter(body=>body.includes(text))
      assert.ok(continued.some(body=>body.includes(peers[0].turn) && body.includes('Terminal continuation 0') && !body.includes(target.turn)))
      assert.ok(!pendingCalls.has(text))
      assert.ok(JSON.stringify(responses(continued,'call_mcp_tool').at(-1)).includes(`mcp-result-${target.key}`))
      console.log('Same AGY ID: resumed the terminal turn with the other named configuration and called its MCP server')
      for (const [i, profile] of profiles.entries()) {
        assert.ok(profile.lease)
        assert.ok(!await exists(join(profile.flags[1], 'antigravity-cli', 'conversations', `${ids[i]}.db`)))
        await profile.lease.dispose()
        assert.ok(!await exists(profile.lease.geminiDirectory), 'AGY configuration survived disposal or verified crash recovery')
        assert.ok(await exists(join(nativeApp, 'conversations', `${ids[i]}.db`)))
      }
      console.log('Same-name MCP: concurrent sharedfixture.marker calls returned their own configuration markers')
      console.log('Installed same-name skills: read_file returned only session-local document, reference and script markers')
      console.log('Killed host: kept the live AGY configuration and recovered it after ACP exit')
    } else console.log('Native limitation: AGY advertised both linked skills but denied read_file at their real paths')
    console.log(`Concurrent ${label}: distinct skill/MCP inventories; original terminal resumed both IDs with separate transcripts`)
  }
  await concurrentProfiles('linked-history')
  for (const { flags } of peers) await rm(join(flags[1], 'config', 'skills', 'dc-shared'))
  await concurrentProfiles('account-directory')

  await cli(['--new-project', '--settings', '{"modelProvider":"gemini"}', '--print=/config'], apiEnv)
  async function permissionProbe(name: string, flags: readonly string[], option: 'allow_once' | 'reject_once', mayBlockBeforePrompt = false) {
    const prompt = `Permission probe ${name}`
    const command = { name: 'run_command', args: {
      CommandLine: '/usr/bin/pwd', WaitMsBeforeAsync: 1000, toolSummary: 'Print temporary workspace',
    } }
    pendingCalls.set(prompt, command)
    const requests: string[][] = []
    const toolStates: (string|undefined)[] = []
    let mode: string | undefined
    const start = captures.length
    await acp(apiEnv, [...flags], async rpc => {
      if (!flags.includes('--app-data-dir')) result(await rpc('authenticate', { methodId: 'gemini-api-key' }))
      const session = result(await rpc('session/new', work))
      const { sessionId } = session
      mode = session.configOptions?.find(item => item.id === 'mode')?.currentValue ?? session.modes?.currentModeId
      result(await rpc('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }))
    }, update => {
      if (update.sessionUpdate?.startsWith('tool_call')) toolStates.push(update.status)
    }, params => {
      requests.push(params.options.map(o => o.kind))
      return params.options.find(o => o.kind === option)?.optionId
    })
    assert.ok(!pendingCalls.has(prompt), `${name}: no command fixture injected`)
    if (!mayBlockBeforePrompt || requests.length) assert.deepEqual(requests, [['allow_once', 'reject_once']], `${name}: approval requests`)
    if (option === 'reject_once') assert.ok(!toolStates.includes('completed'), `${name}: rejected command completed`)
    assert.ok(toolStates.includes(option === 'allow_once' ? 'completed' : 'failed'), `${name}: ${toolStates}`)
    const inventory = captures.slice(start).filter(body => body.includes(prompt) && body.includes('"name":"run_command"')).join('\n')
    const named = flags.length > 0
    assert.ok(inventory?.includes(named ? 'geminifixture' : 'defaultfixture'), name)
    assert.ok(!inventory.includes(named ? 'defaultfixture' : 'geminifixture'), name)
    assert.ok(inventory.includes(named ? 'dc-skill-gemini' : 'dc-skill-default'), name)
    assert.ok(!inventory.includes(named ? 'dc-skill-default' : 'dc-skill-gemini'), name)
    const outcome = { mode, options: requests[0], result: toolStates.at(-1) }
    console.log(JSON.stringify({ permissionProbe: name, decision: option, ...outcome }))
    return outcome
  }
  const nativeProjects = join(defaultGemini, 'config', 'projects')
  const projectFile = (await readdir(nativeProjects)).find(name => name !== 'default-cli-project.json')
  assert.ok(projectFile, 'terminal did not create the fixture project')
  const nativeProject = join(nativeProjects, projectFile)
  const nativePolicy = join(defaultGemini, 'config', 'config.json')
  const settingsFile = join(nativeApp, 'settings.json')
  assert.ok(!(await exists(join(linkedGemini, 'config', 'projects', projectFile))))
  assert.ok(!await exists(settingsFile), 'expected a fresh native settings fixture')
  await writeFile(settingsFile, JSON.stringify({ modelProvider: 'gemini', agentMode: 'plan' }))
  const nativeFiles = { project: nativeProject, sharedConfig: nativePolicy, cliSettings: settingsFile }
  const readSinceReset = async <T,>(run: () => Promise<T>) => {
    for (const path of Object.values(nativeFiles)) await utimes(path, 1, Date.now() / 1000)
    const outcome = await run()
    const reads = Object.fromEntries(await Promise.all(Object.entries(nativeFiles).map(async ([key, path]) => [key, (await stat(path)).atimeMs > 1000])))
    return { reads, outcome }
  }
  const terminalSettings = await readSinceReset(async () => {
    const project = projectFile.slice(0, -'.json'.length)
    const settings = await cli(['--project', project, '--print=/config'], apiEnv)
    assert.match(settings, /modelProvider\s+gemini/)
    assert.match(settings, /agentMode\s+plan/)
  })
  const native = await readSinceReset(() => permissionProbe('native-deny', [], 'reject_once'))
  const named = await readSinceReset(() => permissionProbe('named-deny', linkedFlags, 'reject_once'))
  const nativeAllow = await permissionProbe('native-allow-once', [], 'allow_once')
  const namedAllow = await permissionProbe('named-allow-once', linkedFlags, 'allow_once')
  assert.deepEqual(terminalSettings.reads, { project: true, sharedConfig: true, cliSettings: true })
  assert.deepEqual(native.reads, { project: false, sharedConfig: true, cliSettings: true })
  assert.deepEqual(named.reads, { project: false, sharedConfig: false, cliSettings: false })
  assert.equal(native.outcome.mode, 'default', 'terminal agent mode did not carry over to native ACP')
  assert.deepEqual(named.outcome, native.outcome, 'ACP denial without policy links')
  assert.deepEqual(namedAllow, nativeAllow, 'ACP approval without policy links')

  const baseSettings = await readFile(settingsFile)
  const denySettings = JSON.stringify({ modelProvider: 'gemini', permissions: { deny: ['command(/usr/bin/pwd)'] } })
  await writeFile(settingsFile, denySettings)
  const nativeRule = await permissionProbe('native-rule-deny', [], 'reject_once', true)
  const unlinkedRule = await permissionProbe('unlinked-rule-deny', linkedFlags, 'reject_once', true)
  console.log(JSON.stringify({ unlinkedRuleMatchesNative: JSON.stringify(unlinkedRule) === JSON.stringify(nativeRule) }))
  await writeFile(settingsFile, baseSettings)

  // These files are fixture-generated. Never link real mixed settings, MCP, or credential stores.
  const namedConfig = join(linkedGemini, 'config')
  const policyLinks = [
    [nativeProject, join(namedConfig, 'projects', projectFile)],
    [nativePolicy, join(namedConfig, 'config.json')],
    [settingsFile, join(linkedApp, 'settings.json')],
  ]
  const originals = await Promise.all(policyLinks.map(async ([source]) => readFile(source)))
  for (const [source, dest] of policyLinks) {
    await rm(dest, { force: true })
    await symlink(source, dest)
  }
  const namedWithPolicy = await readSinceReset(() => permissionProbe('named-policy-deny', linkedFlags, 'reject_once'))
  const policyReads = { terminal: terminalSettings.reads, nativeAcp: native.reads, namedAcp: named.reads, namedWithPolicy: namedWithPolicy.reads }
  console.log(JSON.stringify({ nativePolicyReads: policyReads }))
  assert.deepEqual(namedWithPolicy.reads, native.reads, 'ACP policy file reads with links')
  assert.deepEqual(namedWithPolicy.outcome, native.outcome, 'ACP denial with links')
  const namedWithPolicyAllow = await permissionProbe('named-policy-allow-once', linkedFlags, 'allow_once')
  assert.deepEqual(namedWithPolicyAllow, nativeAllow, 'ACP approval with links')
  await permissionProbe('named-policy-fresh-session', linkedFlags, 'reject_once')
  for (const [i, [source, dest]] of policyLinks.entries()) {
    assert.ok((await lstat(dest)).isSymbolicLink(), `replaced policy link: ${short(dest)}`)
    assert.deepEqual(await readFile(source), originals[i], `modified native policy: ${short(source)}`)
  }

  await writeFile(settingsFile, denySettings)
  const namedRule = await permissionProbe('linked-rule-deny', linkedFlags, 'reject_once', true)
  assert.deepEqual(namedRule, nativeRule, 'linked configuration must preserve native ACP approval behavior')

  // Establish whether native print mode actually distinguishes an allowance from a denial.
  for (const decision of ['allow', 'deny']) {
    const rule = 'command(*)'
    await writeFile(settingsFile, JSON.stringify({ modelProvider: 'gemini', permissions: { [decision]: [rule] } }))
    const listed = await cli(['--print=/permissions'], apiEnv)
    assert.ok(listed.split('\n').includes(`global\t${decision}\t${rule}`), listed)
    const prompt = `Native terminal policy control ${decision}`
    pendingCalls.set(prompt, { name: 'run_command', args: { CommandLine: '/usr/bin/pwd', WaitMsBeforeAsync: 1000, toolSummary: 'Print temporary workspace' } })
    const start = captures.length
    await cli(['--print-timeout=5s', `--print=${prompt}`], apiEnv)
    assert.ok(!pendingCalls.has(prompt), `${decision}: terminal did not receive the fixture`)
    const [response] = responses(captures.slice(start), 'run_command')
    if (decision === 'allow') assert.ok(response?.output?.includes(cwd), 'native allowance did not run pwd')
    else assert.match(response?.error ?? '', /user-configured deny rule/i, 'native denial not attributed to the rule')
  }
  const wildcardNative = await permissionProbe('native-wildcard-deny', [], 'reject_once', true)
  const wildcardNamed = await permissionProbe('linked-wildcard-deny', linkedFlags, 'reject_once', true)
  assert.deepEqual(wildcardNamed, wildcardNative, 'linked config must preserve native ACP wildcard behavior')

  await writeFile(settingsFile, baseSettings)
  const globalHook = join(defaultGemini, 'config', 'hooks.json')
  const projectHooks = join(cwd, '.agents')
  await mkdir(projectHooks, { recursive: true })
  await writeFile(join(defaultGemini, 'config', 'GEMINI.md'), 'Fixture global instructions.\n', { flag: 'wx' })
  for (const [scope, file] of [['global', globalHook], ['workspace', join(projectHooks, 'hooks.json')]]) {
    const reason = `dc-fixture-${scope}-denial`
    const hookResult = JSON.stringify({ decision: 'deny', reason })
    const hook = { type: 'command', command: `/usr/bin/printf '%s' '${hookResult}'` }
    const definition = JSON.stringify({ fixture: { PreToolUse: [{ matcher: 'run_command', hooks: [hook] }] } })
    await writeFile(file, definition, { flag: 'wx' })
    if (scope === 'global') await symlink(globalHook, join(namedConfig, 'hooks.json'))
    else await writeFile(globalHook, '{}', { flag: 'wx' })
    const lease = await prepareAgyConfigDirectory({ parent: store, nativeGemini: defaultGemini, accountDataDirectory: nativeApp,
      skills: [{ name: 'dc-skill-gemini', path: join(skillRoots.gemini, 'dc-skill-gemini') }],
      mcpServers: JSON.parse(await readFile(join(mcpRoots.gemini, 'mcp_config.json'),'utf8')).mcpServers })
    const fixed = ['--gemini-dir', lease.geminiDirectory, '--app-data-dir', relative(lease.geminiDirectory, nativeApp)]
    for (const [name, flags] of [['native', []], ['linked', linkedFlags], ['fixed-account', fixed]] as const) {
      const start = captures.length
      const outcome = await permissionProbe(`${scope}-${name}-deny-hook`, flags, 'reject_once', true)
      assert.equal(outcome.options, undefined, `${scope}/${name}: denial should precede client approval`)
      assert.equal(outcome.result, 'failed')
      assert.ok(responses(captures.slice(start),'run_command').some(r => JSON.stringify(r).includes(reason)), `${scope}/${name}: missing hook denial reason`)
    }
    await lease.dispose()
    assert.equal(await readFile(file, 'utf8'), definition)
    if (scope === 'global') await rm(join(namedConfig, 'hooks.json'))
    else await rm(globalHook)
    await rm(file)
  }

  // Only the synthetic filesystem credential is present; no API key or session bus.
  const authPaths = [nativeApp, alternateApp, join(alternateGemini, 'antigravity-cli'), join(defaultGemini, 'flag-app'), linkedApp]
  const authCases: Scenario[] = [...cases, { name: 'linked-history', flags: linkedFlags }]
  for (const dir of authPaths) await rm(authStateFile(dir), { force: true })
  for (const dir of authPaths) {
    await mkdir(join(dir, 'cache'), { recursive: true })
    const token = join(dir, 'antigravity-oauth-token')
    const state = authStateFile(dir)
    await writeFile(state, JSON.stringify({ methodId: 'oauth-personal' }))
    await writeFile(token, JSON.stringify({ token: { access_token: 'dc-fake-oauth-token', refresh_token: 'dc-fake-refresh-token',
      token_type: 'Bearer', expiry: '2099-01-01T00:00:00Z' } }), { mode: 0o600 })
    const readers = []
    try {
      for (const { name, env: overrides = {}, flags = [] } of authCases) {
        // Backdate atime so Linux relatime records an actual read, not just a path check.
        for (const path of [state, token]) await utimes(path, 1, Date.now() / 1000)
        const before = oauthRequests.length
        const status = await acp(overrides, flags, async rpc => {
          const response = await rpc('session/new', work)
          return response.error?.message ?? 'session/new accepted'
        })
        const readState = (await stat(state)).atimeMs > 1000
        const readToken = (await stat(token)).atimeMs > 1000
        const expectedRead = dir === (name === 'linked-history' ? linkedApp : expectedDirectory(name))
        const evidence = { status, readState, readToken, usedFixtureBearer: oauthRequests.length > before }
        assert.deepEqual(evidence, { status: 'Authentication required', readState: expectedRead,
          readToken: expectedRead, usedFixtureBearer: false }, `${name} with fixture at ${short(dir)}`)
        if (readToken) readers.push(name)
      }
      console.log(JSON.stringify({ oauthFilesAt: short(dir), readers, authenticated: false }))
    } finally {
      await rm(token)
      await rm(state, { force: true })
    }
  }
  // Candidate layout: one account-owned token, per-configuration ACP method selection.
  const tokenName = 'antigravity-oauth-token'
  const owner = join(root, 'fixture-account')
  await mkdir(join(owner, 'cache'), { recursive: true, mode: 0o700 })
  const ownerToken = join(owner, tokenName)
  const oauthMethod = JSON.stringify({ methodId: 'oauth-personal' })
  const fixtureToken = (version: number) => JSON.stringify({ token: { access_token: `dc-fake-access-${version}`,
    refresh_token: 'dc-fake-refresh', token_type: 'Bearer', expiry: '2099-01-01T00:00:00Z' } })
  await writeFile(ownerToken, fixtureToken(1), { mode: 0o600 })
  await writeFile(authStateFile(owner), oauthMethod, { mode: 0o600 })
  const profiles = [linkedApp, peerApp]
  for (const dir of profiles) {
    await writeFile(authStateFile(dir), oauthMethod, { mode: 0o600 })
    await symlink(ownerToken, join(dir, tokenName))
  }
  for (const { flags } of peers) {
    await utimes(ownerToken, 1, Date.now() / 1000)
    await acp({}, flags, async rpc => assert.equal((await rpc('session/new', work)).error?.message, 'Authentication required'))
    assert.ok((await stat(ownerToken)).atimeMs > 1000, 'ACP did not read account-owned fixture')
  }
  await acp(apiEnv, linkedFlags, async rpc => result(await rpc('authenticate', { methodId: 'gemini-api-key' })))
  assert.equal(JSON.parse(await readFile(authStateFile(linkedApp),'utf8')).methodId, 'gemini-api-key')
  for (const dir of [peerApp, owner]) assert.equal(await readFile(authStateFile(dir), 'utf8'), oauthMethod)

  // Filesystem controls, not a simulated Google login or a claim about how AGY handles symlinks.
  async function replaceFixture(path: string, version: number) {
    await writeFile(path + '.next', fixtureToken(version), { mode: 0o600, flag: 'wx' })
    await rename(path + '.next', path)
  }
  await replaceFixture(ownerToken, 2)
  for (const dir of profiles) assert.equal(await readFile(join(dir, tokenName), 'utf8'), fixtureToken(2))
  await replaceFixture(join(linkedApp, tokenName), 3)
  assert.ok(!(await lstat(join(linkedApp, tokenName))).isSymbolicLink())
  assert.equal(await readFile(join(linkedApp, tokenName), 'utf8'), fixtureToken(3))
  for (const dir of [owner, peerApp]) assert.equal(await readFile(join(dir, tokenName), 'utf8'), fixtureToken(2))
  console.log('Account fixture: both ACPs read token; auth method stays local; replacement at alias splits credentials')
} finally {
  server.closeAllConnections()
  server.close()
  await rm(root, { recursive: true, force: true })
}
