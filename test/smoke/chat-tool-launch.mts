// Run with the release ESM or a temporary compiled copy: node test/smoke/chat-tool-launch.mts <agy|claude|codex>
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startAgy } from '../../server/agy.mjs'
import { startClaude } from '../../server/claude-driver.mjs'
import { startCodex } from '../../server/codex-driver.mjs'
import { createChatToolServer, type ChatTool } from '../../server/chat-tool.mjs'
import { sendFixtureResponse } from './fixtures/responses-event.mts'

const engine = process.argv[2]
assert.ok(engine === 'agy' || engine === 'claude' || engine === 'codex')
const home = '/home/fixture'
if (!process.argv.includes('--inside')) {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const fixture = 'test/smoke/chat-tool-launch.mts'
  const child = spawnSync('/usr/bin/unshare', ['-Urn', '/usr/bin/bash', '-ec',
    '/usr/bin/ip link set lo up && exec /usr/bin/bwrap "$@"', 'chat-tool-launch',
    '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
    '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--ro-bind', '/usr', '/usr',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home', '--dir', home,
    '--ro-bind', join(homedir(), '.local/bin', engine), `/native/${engine}`,
    ...['package.json', 'server', 'shared', 'engines', fixture, 'test/smoke/fixtures/responses-event.mts']
      .flatMap(path => ['--ro-bind', join(root, path), `/fixture/${path}`]),
    '--clearenv', '--setenv', 'HOME', home, '--setenv', 'DSH_HOME', join(home, 'dsh'),
    '--setenv', 'PATH', '/native:/usr/bin', '--setenv', 'LANG', 'C.UTF-8', '--chdir', home,
    '/usr/bin/node', `/fixture/${fixture}`, engine, '--inside',
  ], { env: { PATH: '/usr/bin' }, stdio: ['ignore', 'inherit', 'inherit'], timeout: 60_000 })
  if (child.error) throw child.error
  process.exit(child.status ?? 1)
}

assert.equal(process.env.HOME, home)
assert.equal(process.env.DSH_HOME, join(home, 'dsh'))
assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n')
for (const dir of ['/home', '/run', '/tmp']) {
  assert.ok(mounts.some(line => line.split(' ')[4] === dir && line.includes(' - tmpfs ')), `Isolate ${dir} first`)
}

const cwd = join(home, 'work')
await mkdir(cwd)
const version = execFileSync(engine, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
let token:string
const toolName = 'send_to_session'
const receipt = 'fixture_receipt_arrived'
let called = false, received = false, asked = false
const prompt = 'fixture-mcp-history-check'
const terminalPrompt = 'fixture-resume-from-an-external-terminal'
const sidePrompt = 'fixture-private-side-question'
const busyPrompt = 'fixture-main-turn-in-progress'
const entered = Promise.withResolvers<void>()
const release = Promise.withResolvers<void>()
const afterPrompt = 'fixture-next-main-turn'
let sideSeen = false, afterSeen = false
const contextReadings: number[] = []
let resumed = false
let modelSawTool = false, modelSawCredential = false
const http = createServer(async (req, res) => {
  const path = req.url?.split('?')[0] ?? ''
  const inference = /(?:\/responses|\/messages|:(?:streamGenerateContent|generateContent))$/.test(path)
  if (!inference) return res.writeHead(404).end()
  if (req.method !== 'POST') return res.writeHead(405).end()
  let body = ''
  for await (const chunk of req) body += chunk
  if (inference) {
    if (body.includes(prompt) && body.includes(toolName) && body.includes('read_session')) modelSawTool = true
    if (body.includes(token) || JSON.stringify(req.headers).includes(token)) modelSawCredential = true
    if (body.includes(afterPrompt)) {
      assert.ok(!body.includes(sidePrompt) && !body.includes('fixture side reply'))
      assert.ok(body.includes(busyPrompt))
      afterSeen = true
    } else if (body.includes(busyPrompt) && !body.includes(sidePrompt)) {
      entered.resolve()
      await release.promise
    }
    if (body.includes(sidePrompt)) {
      assert.ok(body.includes(prompt))
      sideSeen = true
      if (engine === 'codex') assert.doesNotMatch(JSON.stringify(JSON.parse(body).tools ?? []),/send_to_session|read_session/)
    }
    const text = body.includes(sidePrompt) ? 'fixture side reply' : 'fixture reply'
    if (engine === 'codex') return sendFixtureResponse(res, text)
    if (engine === 'agy') {
      if (body.includes(terminalPrompt) && body.includes(prompt)) {
        // The transcript contains the previous tool call. Check the active catalog separately.
        const {systemInstruction} = JSON.parse(body)
        assert.ok(!JSON.stringify(systemInstruction ?? {}).includes(toolName),'Private plugin tool leaked into native resume')
        resumed=true
      }
      if (body.includes(receipt)) received=true
      const {tools=[]}: {tools?:{functionDeclarations?:{name:string}[]}[]} = JSON.parse(body)
      const tool=tools.flatMap(t=>t.functionDeclarations ?? []).find(t=>t.name==='call_mcp_tool')
      const call = !asked && body.includes(prompt) && body.includes(toolName) && tool
      if (call) asked=true
      const args = {ServerName:'dsh_direct_chat',ToolName:toolName,Arguments:{engine:'codex',text:'Fixture message'}}
      const parts = call ? [{functionCall:{name:call.name,args}}] : [{text}]
      const result = JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] })
      return path.endsWith(':streamGenerateContent') ? res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${result}\n\n`)
        : res.writeHead(200, { 'content-type': 'application/json' }).end(result)
    }
    const { model, stream } = JSON.parse(body)
    const input = body.includes(sidePrompt) ? 500 : body.includes(afterPrompt) ? 30000 : body.includes(busyPrompt) ? 20000 : 10000
    const message = { type: 'message', id: `msg_fixture_${input}`, role: 'assistant', model,
      usage: { input_tokens: input, cache_read_input_tokens: 120, cache_creation_input_tokens: 50, output_tokens: 4 } }
    if (!stream) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message,
      content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null }))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of [
      // DSH conversion only knows the request usage at message_delta.
      { type: 'message_start', message: { ...message, content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: message.usage },
      { type: 'message_stop' },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    return res.end()
  }
})
http.listen(0, '127.0.0.1')
await once(http, 'listening')
const address = http.address()
assert.ok(address && typeof address === 'object')
const base = `http://127.0.0.1:${address.port}`
const agyEnv={ GOOGLE_GEMINI_BASE_URL:base, GEMINI_API_KEY:'fixture-provider', DBUS_SESSION_BUS_ADDRESS:'unix:path=/run/no-session-bus' }
const tools = createChatToolServer()

async function tokenFiles(path: string): Promise<string[]> {
  const info = await lstat(path)
  if (info.isDirectory()) {
    const matches: string[] = []
    for (const entry of await readdir(path)) matches.push(...await tokenFiles(join(path, entry)))
    return matches
  }
  if (path.includes(token) || (info.isFile() && (await readFile(path)).includes(token))) {
    return [path.replaceAll(token, '[redacted]')]
  }
  return []
}

async function checkTokenFiles(phase: string) {
  const matches = [...await tokenFiles(home), ...await tokenFiles('/tmp')]
  if (matches.length) console.error(`${engine} (${phase}): plaintext credential in ${matches.join(', ')}`)
  return matches.length === 0
}

async function start(chatTool?:ChatTool) {
  assert.ok(chatTool)
  token = chatTool.token
  const signal = AbortSignal.timeout(35_000)
  if (engine === 'agy') {
    const data = join(home, '.gemini', 'antigravity-cli')
    await mkdir(join(data, 'cache'), { recursive: true })
    await writeFile(join(data, 'cache', 'acp-auth-state.json'), JSON.stringify({ methodId: 'gemini-api-key' }))
    await writeFile(join(data, 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }))
    const session = await startAgy({ cwd, env:agyEnv, chatTool, signal, emit(...event) {
        if (event[0] !== 'permission') return
        const allow = event[1].options.find(option => option.kind==='allow_once')
        assert.ok(allow && JSON.stringify(event[1].toolCall).includes(toolName))
        session.approve(event[1].toolCall.toolCallId,allow.optionId)
      } })
    return session
  } else if (engine === 'claude') {
    const session = await startClaude({ cwd, chatTool, claudeModel: 'claude-sonnet-4-6', signal, emit(...event) {
      if (event[0] === 'usage' && event[1].contextUsed !== undefined) contextReadings.push(event[1].contextUsed)
    }, env: {
      ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'fixture-provider', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    } })
    return session
  } else {
    const session = await startCodex({ cwd, chatTool, signal, emit() {}, extraArgs: ['-c', 'model="gpt-5"',
      '-c', 'model_provider="fixture"', '-c', `model_providers.fixture={name="Fixture",base_url="${base}/v1",wire_api="responses",request_max_retries=0,stream_max_retries=0}`] })
    return session
  }
}
let cleanWhileRunning = false, cleanAfterExit = false
try {
  const session = await tools.launch(async (_adapter,name,args)=>{
    assert.equal(name,toolName)
    assert.deepEqual(args,{engine:'codex',text:'Fixture message'})
    called=true
    return receipt
  },start)
  try {
    await session.prompt(prompt,[])
    if (engine !== 'agy') {
      assert.ok('sideQuestion' in session && typeof session.sideQuestion === 'function')
      let finished = false
      const main = session.prompt(busyPrompt,[]).finally(() => { finished = true })
      try {
        await Promise.race([entered.promise,main.then(()=>assert.fail('Main turn ended before the fixture request'))])
        assert.equal(await session.sideQuestion(sidePrompt, AbortSignal.timeout(10_000)), 'fixture side reply')
        assert.equal(finished,false)
      } finally {
        release.resolve()
        await main
      }
      await session.prompt(afterPrompt,[])
      assert.ok(sideSeen && afterSeen)
      if (engine === 'claude') assert.deepEqual(contextReadings, [10174, 20174, 30174])
    }
    if (engine==='agy') assert.ok(called && received,`AGY: requested=${asked}, called=${called}, received=${received}`)
    cleanWhileRunning = await checkTokenFiles('while running')
  } finally { await session.close() }
  if (engine==='agy') {
    const {stdout}=await promisify(execFile)('agy',['--settings','{"modelProvider":"gemini"}','--conversation',session.id,
      '--print-timeout=6s',`--print=${terminalPrompt}`],{cwd,env:{...process.env,...agyEnv},timeout:10_000})
    assert.equal(stdout.trim(),'fixture reply')
    assert.ok(resumed,'Terminal did not receive the original AGY conversation')
  }
  assert.ok(modelSawTool, 'The fixture provider did not see the advertised tool on the synthetic turn')
  assert.ok(!modelSawCredential, 'The CLI sent the MCP credential to the fixture provider')
} finally {
  try { await tools.dispose() } finally {
    http.closeAllConnections()
    http.close()
    cleanAfterExit = await checkTokenFiles('after exit')
  }
}
assert.ok(cleanWhileRunning && cleanAfterExit, 'A native CLI wrote the plaintext MCP credential')
console.log(`${version}: authenticated MCP discovery${resumed ? ', AGY tool receipt and native terminal resume' : ''}; no plaintext fixture credential in HOME or /tmp`)
