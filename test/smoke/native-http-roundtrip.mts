import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { claudeProvider } from './fixtures/claude-provider.mts'
import { sendFixtureResponse } from './fixtures/responses-event.mts'
import { generateSourceModelSummary } from '../../server/handoff-summary.mjs'

const engine = process.argv[2]
assert.ok(engine === 'codex' || engine === 'claude' || engine === 'agy', 'Pass codex, claude or agy')
assert.equal(process.platform, 'linux', 'Use an isolated Linux test account; other OS credential stores are not isolated by this fixture')
assert.ok(Object.values(networkInterfaces()).flat().every(address => address?.internal), 'Run in a loopback-only network namespace; see docs/native-resume.zh-CN.md')
const root = await mkdtemp(join(tmpdir(), 'dc-native-http-'))
const home = join(root, 'home'), native = join(home, '.' + engine)
const fromCli = join(root, 'from-cli'), fromWeb = join(root, 'from-web')
const requests: { messages: unknown; path?: string }[] = []
const reply = engine === 'claude' ? 'fixture-reply-local' : 'LOCAL_REPLY'
const provider = engine === 'claude' ? claudeProvider('local', requests) : createServer(async (req, res) => {
  if (engine === 'agy') {
    if (!/generateContent/i.test(req.url ?? '')) { res.writeHead(404).end(); return }
    let body = ''; for await (const chunk of req) body += chunk
    requests.push({ messages: JSON.parse(body).contents })
    const message = { candidates: [{ content: { role: 'model', parts: [{ text: reply }] }, finishReason: 'STOP' }] }
    if (/streamGenerateContent/i.test(req.url!)) res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(message)}\n\n`)
    else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message))
    return
  }
  if (!req.url?.endsWith('/responses')) { res.writeHead(404).end(); return }
  let body = ''; for await (const chunk of req) body += chunk
  requests.push({ messages: JSON.parse(body).input, path: req.url })
  sendFixtureResponse(res, reply)
})
async function listen(server: Server) {
  await new Promise<void>((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok))
  const addr = server.address(); assert.ok(addr && typeof addr === 'object')
  return `http://127.0.0.1:${addr.port}`
}

let handler: RequestListener | undefined, dispose: (() => Promise<unknown>) | undefined
const http = createServer((req, res) => { if (handler) handler(req, res); else res.writeHead(503).end() })
try {
  await Promise.all([native, fromCli, fromWeb].map(dir => mkdir(dir, { recursive: true })))
  const upstream = await listen(provider), api = await listen(http) + '/api/direct-chat'
  // This opt-in smoke is a standalone process. Never inherit a live account or a user's CLI settings.
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, DSH_HOME: join(home, '.dsh'),
    LANG: 'C.UTF-8', CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ANTHROPIC_BASE_URL: upstream, ANTHROPIC_API_KEY: 'fixture-local',
    GEMINI_API_KEY: 'fixture-local', GOOGLE_GEMINI_BASE_URL: upstream, DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + join(root, 'no-session-bus') }
  assert.ok(env.PATH)
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  process.chdir(root)
  if (engine === 'agy') {
    const cache = join(home, '.gemini', 'antigravity-cli', 'cache')
    await mkdir(cache, { recursive: true })
    await writeFile(join(cache, 'acp-auth-state.json'), JSON.stringify({methodId:'gemini-api-key'}))
  }
  if (engine === 'codex') await writeFile(join(native, 'config.toml'), `model="gpt-5"\nmodel_provider="localtest"\n[model_providers.localtest]\nname="localtest"\nbase_url="${upstream}/v1"\nwire_api="responses"\nrequest_max_retries=0\nstream_max_retries=0\n`)
  const entry = new URL('../../index.mjs', import.meta.url)
  const { apply } = await import(entry.href)
  const mount = () => apply({
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    effect(fn: () => () => Promise<unknown>) { dispose = fn() },
    webServer: { register(route: { handler: RequestListener }) { handler = route.handler; return () => { handler = undefined } } },
  }, { engines: [engine] })

  type Row = { id: string; cwd: string; origin: string; resumeCommand?: string }
  type Snapshot = { id: string; busy: boolean; error?: string; messages: {role: string; text: string}[] }
  async function json<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(api + path, { ...(body && { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }), signal: AbortSignal.timeout(60000) })
    assert.ok(response.ok, `${path}: ${response.status}`)
    return await response.json() as T
  }
  const rows = async (cwd: string) => (await json<{ sessions: Row[] }>('/sessions')).sessions.filter(row => row.cwd === cwd)
  const requestCount = () => requests.length
  function checkContext(start: number, required: string[]) {
    assert.ok(requests.slice(start).some(r => required.every(token => JSON.stringify(r.messages).includes(token))), `provider missing context: ${required.join(', ')}`)
  }
  async function cli(cwd: string, text: string, id?: string) {
    const args = engine === 'agy' ? ['--settings', '{"modelProvider":"gemini"}', ...(id ? ['--conversation',id] : []), '--print-timeout=10s', `--print=${text}`] :
      engine === 'codex' ? ['exec', ...(id ? ['resume'] : []), '--skip-git-repo-check', '--json', ...(id ? [id] : []), text] :
      ['-p', ...(id ? ['--resume', id] : []), '--output-format', 'json', text]
    const run = promisify(execFile)(engine!, args, { cwd, timeout: 60000, maxBuffer: 2 ** 20 })
    run.child.stdin?.end()
    const { stdout } = await run
    assert.ok(stdout.includes(reply), 'native CLI did not complete a fixture turn')
  }
  async function prompt(id: string, text: string) {
    const path = '/sessions/' + id
    await json(path + '/prompt', { text })
    const until = Date.now() + 60000
    while (Date.now() < until) {
      const state = await json<Snapshot>(path)
      assert.ok(!state.error, 'Direct Chat turn failed')
      if (!state.busy && state.messages.at(-1)?.text === reply) return state
      await delay(100)
    }
    throw Error('Direct Chat turn did not finish')
  }
  if (engine === 'codex') {
    const before = requestCount()
    const result = await generateSourceModelSummary({
      source: {engine, sessionId: 'summary-fixture', cwd: fromCli}, targetEngine: 'native',
      turns: [{user: {text: 'CODEX_SUMMARY_FIXTURE'}}], cliModel: 'gpt-5',
      cliLaunch: {modelProvider: 'summarytest', extraArgs: [
        '-c', 'model_providers.summarytest.name="summarytest"',
        '-c', `model_providers.summarytest.base_url="${upstream}/summarytest/v1"`,
        '-c', 'model_providers.summarytest.wire_api="responses"',
      ]}, timeoutMs: 15000,
    })
    assert.equal(result.summary, reply)
    checkContext(before, ['CODEX_SUMMARY_FIXTURE'])
    assert.ok(requests.slice(before).some(r => r.path === '/summarytest/v1/responses'))
  }
  await cli(fromCli, 'CLI_FIRST')
  mount()
  const imported = await rows(fromCli)
  assert.equal(imported.length, 1); assert.equal(imported[0].origin, 'terminal')
  const importedId = imported[0].id
  let before = requestCount()
  const continued = await prompt(importedId, 'WEB_AFTER_CLI')
  checkContext(before, ['CLI_FIRST', reply, 'WEB_AFTER_CLI'])
  assert.deepEqual(continued.messages.map(m => m.text), ['CLI_FIRST', reply, 'WEB_AFTER_CLI', reply])
  assert.deepEqual((await rows(fromCli)).map(r => r.id), [importedId])

  const { id } = await json<Snapshot>('/sessions', { engine, cwd: fromWeb })
  await prompt(id, 'WEB_FIRST')
  assert.equal((await rows(fromWeb))[0]?.resumeCommand, undefined, 'plugin writer still owns the conversation')
  await dispose?.(); mount()
  const released = await rows(fromWeb)
  assert.deepEqual(released.map(r => r.id), [id])
  const match = released[0].resumeCommand?.match(engine === 'codex' ? /^codex resume(?: --no-daemon)?(?: -c "model_provider='localtest'")? ([\da-f-]{36})$/ : engine === 'agy' ? /^agy --conversation ([\da-f-]{36})$/ : /^claude --resume ([\da-f-]{36})$/)
  assert.ok(match, 'released session has no matching native resume command')
  before = requestCount()
  await cli(fromWeb, 'CLI_AFTER_WEB', match[1])
  checkContext(before, ['WEB_FIRST', reply, 'CLI_AFTER_WEB'])
  const synced = await json<{ status: string }>(`/sessions/${id}/sync-native`, {})
  assert.ok(['synced', 'current'].includes(synced.status), synced.status)
  const returned = await json<Snapshot>('/sessions/' + id)
  assert.deepEqual(returned.messages.map(m => m.text), ['WEB_FIRST', reply, 'CLI_AFTER_WEB', reply])
  assert.equal((await json<{status: string}>(`/sessions/${id}/sync-native`, {})).status, 'current')
  assert.deepEqual((await json<Snapshot>('/sessions/' + id)).messages, returned.messages)
  before = requestCount()
  await prompt(id, 'WEB_BACK')
  checkContext(before, ['WEB_FIRST', 'CLI_AFTER_WEB', reply, 'WEB_BACK'])
  assert.deepEqual((await rows(fromWeb)).map(r => r.id), [id])
  console.log(`${engine}: CLI -> HTTP; HTTP -> native resume -> HTTP. Shared context, same row, no duplicated turns.`)
} finally {
  await dispose?.()
  for (const server of [provider, http]) { server.closeAllConnections(); server.close() }
  process.chdir(tmpdir())
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
}
