import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  buildHandoffPackage, composeHandoffPrompt, createHandoffStore,
  extractDirectMessages, extractNativeEvents, groupIntoTurns,
  readNativeSessionForHandoff, stripHandoffEnvelope,
} from '../server/handoff.mjs'
import { summarizeViaDshLlm } from '../server/handoff-summary.mjs'
import { stripClientHandoffEnvelope } from '../ui/chat-state.mjs'

test('stripHandoffEnvelope and composeHandoffPrompt round-trip cleanly without nesting', () => {
  const envelope = '<conversation_handoff>\n<metadata>\nsource_agent: Claude Code\n</metadata>\n</conversation_handoff>'
  const combined = composeHandoffPrompt(envelope, 'Continue writing the tests')
  const parsed = stripHandoffEnvelope(combined)
  assert.equal(parsed.handoff, envelope)
  assert.equal(parsed.userText, 'Continue writing the tests')
  assert.equal(stripClientHandoffEnvelope(combined), 'Continue writing the tests')

  // Plain messages pass through untouched.
  assert.deepEqual(stripHandoffEnvelope('Plain prompt'), { handoff: null, userText: 'Plain prompt' })
  assert.equal(stripClientHandoffEnvelope('Plain prompt'), 'Plain prompt')
})

test('extractDirectMessages cleans prior handoff envelopes and summarizes tools concisely', () => {
  const msgs = [
    {
      role: 'user',
      text: '<conversation_handoff>\nold\n</conversation_handoff>\n\nImplement auth middleware',
    },
    {
      role: 'assistant',
      text: '',
      tools: [
        { kind: 'read', read: { path: 'src/auth.js' } },
        { kind: 'edit', diffs: [{ path: 'src/auth.js' }] },
        { kind: 'execute', execution: { command: 'npm test', exitCode: 0 } },
      ],
    },
    {
      role: 'assistant',
      text: 'Added JWT verification in src/auth.js and verified tests pass.',
    },
  ]
  const normalized = extractDirectMessages(msgs)
  assert.equal(normalized.length, 2)
  assert.equal(normalized[0].text, 'Implement auth middleware')
  assert.equal(normalized[1].text, 'Added JWT verification in src/auth.js and verified tests pass.')
  assert.equal(normalized[1].actions.length, 3)
  assert.match(normalized[1].actions[2].label, /npm test.*exit 0/)
})

test('extractNativeEvents skips synthetic context messages and extracts modelSpec + title + tools', async () => {
  let disposed = false
  const events = [
    { type: 'session/title', data: { title: 'Refactor billing API' } },
    { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-reasoner' } } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: '<conversation_handoff>old</conversation_handoff>' }], source: { kind: 'direct-chat:handoff' } } },
    { type: 'user/message', data: { content: [{ type: 'text', text: 'Split invoice calculator into pure helpers' }], source: { kind: 'user' } } },
    { type: 'tool/call', data: { callId: 'c1', name: 'edit_file', arguments: JSON.stringify({ path: 'src/invoice.ts' }) } },
    { type: 'tool/result', data: { message: { callId: 'c1', name: 'edit_file', isError: false, content: [] } } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Refactored src/invoice.ts cleanly.' }] } } },
  ]
  const extracted = extractNativeEvents(events)
  assert.equal(extracted.title, 'Refactor billing API')
  assert.deepEqual(extracted.modelSpec, { provider: 'deepseek', model: 'deepseek-reasoner' })
  assert.equal(extracted.messages.length, 2)
  assert.equal(extracted.messages[0].text, 'Split invoice calculator into pure helpers')
  assert.match(extracted.messages[1].actions[0].label, /edited src\/invoice\.ts/)

  const ctx = {
    sessionQuery: {
      async observeSession(id) {
        return {
          header: { id, cwd: '/tmp/billing', title: 'Fallback', createdAt: 1, updatedAt: 2 },
          events,
          [Symbol.dispose]() { disposed = true },
        }
      },
    },
  }
  const session = await readNativeSessionForHandoff(ctx, 'native-1')
  assert.equal(disposed, true)
  assert.equal(session.title, 'Refactor billing API')
  assert.equal(session.turns.length, 1)
  assert.equal(session.modelSpec.model, 'deepseek-reasoner')
})

test('buildHandoffPackage switches between full, windowed, and summary modes cleanly', () => {
  const source = { engine: 'claude', sessionId: 's-1', title: 'Build handoff', cwd: '/tmp/repo' }
  const workspace = { cwd: '/tmp/repo', isGit: true, branch: 'main', head: 'abc1234', dirtyCount: 1, statusLines: [' M index.mjs'] }
  const shortTurns = groupIntoTurns([
    { role: 'user', text: 'Fix bug A', actions: [], attachments: [] },
    { role: 'assistant', text: 'Fixed bug A in index.mjs.', actions: [{ kind: 'edit', label: 'edited index.mjs', paths: ['index.mjs'] }], attachments: [] },
  ])

  const full = buildHandoffPackage({ source, turns: shortTurns, workspace })
  assert.equal(full.mode, 'full')
  assert.match(full.prompt, /<conversation_transcript>/)
  assert.match(full.prompt, /git_branch: main/)

  const summary = buildHandoffPackage({
    source,
    turns: shortTurns,
    workspace,
    summary: '## Goal & Scope\nFix bug A.',
    transcriptPath: '/tmp/transcript.md',
  })
  assert.equal(summary.mode, 'summary')
  assert.equal(summary.stats.summaryUsed, true)
  assert.match(summary.prompt, /<handoff_summary>/)
  assert.match(summary.prompt, /<recent_verbatim_turns/)
  assert.match(summary.prompt, /full_transcript_file: \/tmp\/transcript\.md/)
  assert.match(summary.prompt, /<handoff_instructions>[\s\S]*\/tmp\/transcript\.md[\s\S]*<\/handoff_instructions>/)

  // Long conversation triggers windowed mode with initial turn + omitted actions + tail turns + transcript file path.
  const longTurns = Array.from({ length: 14 }, (_, idx) => ({
    user: { role: 'user', text: `Turn ${idx + 1}: ` + 'x'.repeat(1200), actions: [], attachments: [] },
    assistant: {
      role: 'assistant',
      text: `Reply ${idx + 1}: ` + 'y'.repeat(1200),
      actions: [{ kind: 'edit', label: `edited file-${idx + 1}.js`, paths: [`file-${idx + 1}.js`] }],
      attachments: [],
    },
  }))
  const windowed = buildHandoffPackage({
    source,
    turns: longTurns,
    workspace,
    transcriptPath: '/tmp/long.md',
    budgetChars: 10_000,
  })
  assert.equal(windowed.mode, 'windowed')
  assert.match(windowed.prompt, /<initial_turn>/)
  assert.match(windowed.prompt, /<omitted_history_summary>/)
  assert.match(windowed.prompt, /file-2\.js/)
  assert.match(windowed.prompt, /\/tmp\/long\.md/)
})

test('summarizeViaDshLlm collects streamed text using the bound provider and model', async () => {
  let captured
  const llm = {
    async *stream(options) {
      captured = options
      yield { type: 'text-delta', text: '## Goal & Scope\n' }
      yield { type: 'text-delta', text: 'Complete cross-agent handoff.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const result = await summarizeViaDshLlm({
    llm,
    provider: 'deepseek',
    model: 'deepseek-chat',
    prompt: 'Summarize this',
  })
  assert.equal(captured.provider, 'deepseek')
  assert.equal(captured.model, 'deepseek-chat')
  assert.equal(result.model, 'deepseek/deepseek-chat')
  assert.match(result.summary, /Complete cross-agent handoff/)
})

test('createHandoffStore persists pending native handoffs and links across reloads', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dchat-handoff-store-'))
  t.after(() => rm(temp, { recursive: true, force: true }))

  const store1 = createHandoffStore(temp)
  const filePath = store1.writeTranscript('hf-1', '# Transcript\nHello')
  assert.equal(existsSync(filePath), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(filePath).mode & 0o222, 0, 'transcript should be read-only (0o444)')
  }
  assert.match(await readFile(filePath, 'utf8'), /Hello/)

  store1.setPendingNative('native-42', { id: 'hf-1', prompt: '<conversation_handoff>ctx</conversation_handoff>', source: { engine: 'claude', sessionId: 'c1', title: 'T1' }, createdAt: Date.now() })
  store1.setNativeLink('native-99', { engine: 'codex', sessionId: 'x1', title: 'T2' })

  const store2 = createHandoffStore(temp)
  assert.equal(store2.getPendingNative('native-42')?.id, 'hf-1')
  assert.equal(store2.getNativeLink('native-99')?.sessionId, 'x1')
  assert.equal(store2.clearPendingNative('native-42'), true)
  assert.equal(store2.getPendingNative('native-42'), null)
})

test('HTTP handoff routes work end-to-end for CLI->CLI, CLI->Native (with agent/pre-step injection), and Native->CLI', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dchat-handoff-e2e-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  t.after(async () => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(temp, { recursive: true, force: true })
  })

  const repoDir = join(temp, 'workspace')
  await mkdir(repoDir, { recursive: true })
  const storeDir = join(temp, 'direct-chat')
  await mkdir(storeDir, { recursive: true })

  const sourceId = randomUUID()
  await writeFile(join(storeDir, `${sourceId}.json`), JSON.stringify({
    id: sourceId,
    engine: 'claude',
    remoteId: randomUUID(),
    cwd: repoDir,
    title: 'Auth bug fix',
    messages: [
      { role: 'user', text: 'Fix token refresh race condition' },
      { role: 'assistant', text: 'Updated refresh lock in auth.ts; next add regression test.' },
    ],
    options: [],
    createdAt: Date.now() - 1000,
    updatedAt: Date.now(),
  }))

  const promptsLog = join(temp, 'prompts.jsonl')
  const makeStubModule = async id => {
    const modPath = join(temp, `stub-${id}.mjs`)
    await writeFile(modPath, `
      import { randomUUID } from 'node:crypto'
      import { appendFileSync } from 'node:fs'
      export default {
        id: ${JSON.stringify(id)},
        label: ${JSON.stringify(id)},
        async start({ emit }) {
          return {
            id: randomUUID(),
            options: [],
            capabilities: {},
            async prompt(text) {
              appendFileSync(${JSON.stringify(promptsLog)}, JSON.stringify({ engine: ${JSON.stringify(id)}, text }) + '\\n')
              emit('chunk', 'Understood, continuing now.')
              return { stopReason: 'end_turn' }
            },
            close() {},
          }
        },
        history: { async list() { return [] }, async messages() { return [] } },
      }
    `)
    return modPath
  }
  const claudeMod = await makeStubModule('claude')
  const codexMod = await makeStubModule('codex')

  const preStepListeners = []
  const sessionEventListeners = []
  let handler
  const cleanups = []
  const ctx = {
    webServer: {
      register({ handler: fn }) {
        handler = fn
        return () => { handler = null }
      },
    },
    connection: { baseUrl: 'http://127.0.0.1:0', admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    llm: {
      async *stream(options) {
        yield { type: 'text-delta', text: `## Goal & Scope\nSummary via ${options.model}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    sessionQuery: {
      async observeSession(sessionId) {
        if (sessionId !== 'native-source-1') return null
        return {
          header: { id: sessionId, cwd: repoDir, title: 'Native API redesign', createdAt: 10, updatedAt: 20 },
          events: [
            { type: 'request/header', data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } } },
            { type: 'user/message', data: { content: [{ type: 'text', text: 'Design v2 REST endpoints' }], source: { kind: 'user' } } },
            { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Drafted OpenAPI spec for v2.' }] } } },
          ],
          [Symbol.dispose]() {},
        }
      },
    },
    on(event, listener) {
      if (event === 'agent/pre-step') preStepListeners.push(listener)
      if (event === 'session/event') sessionEventListeners.push(listener)
      return () => {}
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    logger: { warn() {}, info() {}, error() {} },
  }

  const modUrl = pathToFileURL(join(process.cwd(), 'index.mjs')).href + `?handoff=${Date.now()}`
  const { apply } = await import(modUrl)
  apply(ctx, { engines: [], engineModules: [claudeMod, codexMod] })
  t.after(async () => {
    for (const stop of cleanups) await stop()
  })

  const request = (method, url, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = Readable.from(payload ? [payload] : [])
    req.method = method
    req.url = url
    req.headers = payload ? { 'content-type': 'application/json' } : {}
    const res = new EventEmitter()
    let status = 200
    const chunks = []
    res.writeHead = code => { status = code }
    res.write = chunk => { chunks.push(Buffer.from(chunk)); return true }
    res.end = chunk => {
      if (chunk) chunks.push(Buffer.from(chunk))
      res.destroyed = true
      const raw = Buffer.concat(chunks).toString('utf8')
      resolve({ status, body: raw ? JSON.parse(raw) : null })
    }
    handler(req, res).catch(reject)
  })

  // 1. Preview CLI -> CLI
  const previewRes = await request('POST', '/api/direct-chat/handoff/preview', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'codex',
  })
  assert.equal(previewRes.status, 200, JSON.stringify(previewRes.body))
  assert.equal(previewRes.body.stats.turnCount, 1)
  assert.match(previewRes.body.previewPrompt, /Fix token refresh race condition/)

  // 2. Create CLI -> CLI handoff session & send first message
  const cliCreate = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'codex',
    summarize: false,
  })
  assert.equal(cliCreate.status, 201)
  const newCodexId = cliCreate.body.session.id
  assert.equal(cliCreate.body.session.handoffFrom.engine, 'claude')
  assert.equal(cliCreate.body.session.handoffFrom.sessionId, sourceId)
  assert.ok(cliCreate.body.session.handoffFrom.id)
  assert.equal(cliCreate.body.session.messages.length, 0)
  assert.equal(cliCreate.body.session.handoffContext.turns.length, 1)
  assert.equal(cliCreate.body.session.handoffContext.turns[0].user.text, 'Fix token refresh race condition')
  assert.ok(cliCreate.body.session.pendingHandoff?.prompt)

  // Context endpoint serves structured turns on demand (used by both DirectChat and Native DSH)
  const ctxRes = await request('GET', `/api/direct-chat/handoff/context/${cliCreate.body.handoffId}`)
  assert.equal(ctxRes.status, 200)
  assert.equal(ctxRes.body.turns.length, 1)
  assert.equal(ctxRes.body.source.sessionId, sourceId)

  const promptRes = await request('POST', `/api/direct-chat/sessions/${newCodexId}/prompt`, {
    text: 'Write the regression test now',
  })
  assert.equal(promptRes.status, 202)
  await new Promise(resolve => setTimeout(resolve, 60))

  // Adapter received full handoff envelope + user text
  const receivedPrompts = (await readFile(promptsLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(receivedPrompts.length, 1)
  assert.equal(receivedPrompts[0].engine, 'codex')
  assert.match(receivedPrompts[0].text, /^<conversation_handoff>/)
  assert.match(receivedPrompts[0].text, /Write the regression test now$/)

  // Stored snapshot keeps clean user bubble and cleared pendingHandoff while retaining handoffFrom
  const afterRecord = JSON.parse(await readFile(join(storeDir, `${newCodexId}.json`), 'utf8'))
  assert.equal(afterRecord.messages[0].text, 'Write the regression test now')
  assert.equal(afterRecord.pendingHandoff, undefined)
  assert.equal(afterRecord.handoffFrom.sessionId, sourceId)

  // 3. Create CLI -> Native DSH handoff, attach to blank native session, and verify agent/pre-step injection
  const nativeCreate = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'native',
    summarize: false,
  })
  assert.equal(nativeCreate.status, 201)
  assert.equal(nativeCreate.body.targetEngine, 'native')
  const handoffId = nativeCreate.body.handoffId

  const attachRes = await request('POST', '/api/direct-chat/handoff/native/attach', {
    handoffId,
    targetSessionId: 'native-target-7',
  })
  assert.equal(attachRes.status, 200)
  assert.equal(attachRes.body.pending.source.sessionId, sourceId)

  const userMsg = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Continue in DSH' }], source: { kind: 'user' } }
  assert.equal(preStepListeners.length, 1)
  const decision = await preStepListeners[0](
    { agent: { session: { id: 'native-target-7' } }, messages: [userMsg], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [userMsg] }),
  )
  assert.equal(decision.kind, 'enter')
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0].source.kind, 'direct-chat:handoff')
  assert.equal(decision.messages[0].source.handoffId, handoffId)
  assert.equal(decision.messages[0].source.sourceEngine, 'claude')
  assert.match(decision.messages[0].content[0].text, /<conversation_handoff>/)
  assert.equal(decision.messages[1].id, 'u1')

  // Simulate durable commit event -> pending native handoff is cleared and native link is persisted
  for (const listener of sessionEventListeners) {
    listener({ id: 'native-target-7' }, { type: 'user/message', data: decision.messages[0] })
  }
  const nativeState = await request('GET', '/api/direct-chat/handoff/native')
  assert.equal(nativeState.body.pending['native-target-7'], undefined)
  assert.equal(nativeState.body.links['native-target-7'].sessionId, sourceId)
  assert.equal(nativeState.body.links['native-target-7'].id, handoffId)

  // Native target can fetch the structured conversation turns on demand via handoffId
  const nativeCtxRes = await request('GET', `/api/direct-chat/handoff/context/${handoffId}`)
  assert.equal(nativeCtxRes.status, 200)
  assert.equal(nativeCtxRes.body.turns[0].user.text, 'Fix token refresh race condition')

  // 4. Native DSH -> CLI with optional source-model summary (reusing native session's deepseek-chat)
  const nativeToCli = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'native',
    sourceSessionId: 'native-source-1',
    targetEngine: 'claude',
    summarize: true,
  })
  assert.equal(nativeToCli.status, 201)
  assert.equal(nativeToCli.body.session.handoffFrom.engine, 'native')
  assert.equal(nativeToCli.body.session.handoffFrom.summaryUsed, true)
  assert.match(nativeToCli.body.session.pendingHandoff.prompt, /Summary via deepseek-chat/)
  assert.match(nativeToCli.body.session.pendingHandoff.prompt, /Design v2 REST endpoints/)

  // 5. Chained handoff (Claude -> Codex [+1 turn] -> Claude) preserves both A's and B's turns cleanly
  const chainedToClaude = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'codex',
    sourceSessionId: newCodexId,
    targetEngine: 'claude',
    summarize: false,
  })
  assert.equal(chainedToClaude.status, 201)
  assert.equal(chainedToClaude.body.session.handoffContext.turns.length, 2)
  assert.equal(chainedToClaude.body.session.handoffContext.turns[0].user.text, 'Fix token refresh race condition')
  assert.equal(chainedToClaude.body.session.handoffContext.turns[1].user.text, 'Write the regression test now')
  assert.match(chainedToClaude.body.session.pendingHandoff.prompt, /Fix token refresh race condition/)
  assert.match(chainedToClaude.body.session.pendingHandoff.prompt, /Write the regression test now/)

  // 6. Chained handoff BEFORE sending Turn 1 in a pending Native DSH session (Claude -> Native [0 turns] -> Codex)
  const pendingNativeCreate = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'native',
    summarize: false,
  })
  assert.equal(pendingNativeCreate.status, 201)
  await request('POST', '/api/direct-chat/handoff/native/attach', {
    handoffId: pendingNativeCreate.body.handoffId,
    targetSessionId: 'native-blank-99',
  })
  const reSwitchFromPendingNative = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'native',
    sourceSessionId: 'native-blank-99',
    targetEngine: 'codex',
    summarize: false,
  })
  assert.equal(reSwitchFromPendingNative.status, 201)
  assert.equal(reSwitchFromPendingNative.body.session.handoffContext.turns.length, 1)
  assert.equal(reSwitchFromPendingNative.body.session.handoffContext.turns[0].user.text, 'Fix token refresh race condition')

  // 7. Clearing pending handoff on a CLI session
  const cleared = await request('POST', `/api/direct-chat/sessions/${nativeToCli.body.session.id}/clear-handoff`, {})
  assert.equal(cleared.status, 200)
  assert.equal(cleared.body.pendingHandoff, undefined)
})

test('CLI -> Native DSH creates a real non-blank seeded DSH session directly when agents + workspaceRegistry are available', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'dchat-handoff-seeded-native-'))
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = temp
  t.after(async () => {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(temp, { recursive: true, force: true })
  })

  const repoDir = join(temp, 'workspace')
  await mkdir(repoDir, { recursive: true })
  const storeDir = join(temp, 'direct-chat')
  await mkdir(storeDir, { recursive: true })

  const sourceId = randomUUID()
  await writeFile(join(storeDir, `${sourceId}.json`), JSON.stringify({
    id: sourceId,
    engine: 'claude',
    remoteId: randomUUID(),
    cwd: repoDir,
    title: 'Seeded native handoff',
    messages: [
      { role: 'user', text: 'Migrate session creation to seeded native DSH' },
      { role: 'assistant', text: 'Ready to test the seeded native path.' },
    ],
    options: [],
    createdAt: Date.now() - 1000,
    updatedAt: Date.now(),
  }))

  const stubMod = join(temp, 'stub-claude.mjs')
  await writeFile(stubMod, `
    import { randomUUID } from 'node:crypto'
    export default {
      id: 'claude',
      label: 'Claude Code',
      async start() { return { id: randomUUID(), options: [], capabilities: {}, async prompt() { return { stopReason: 'end_turn' } }, close() {} } },
      history: { async list() { return [] }, async messages() { return [] } },
    }
  `)

  const createdAgents = []
  const attachedSessions = []
  let handler
  const cleanups = []
  const workspaceObj = {
    id: 'ws-1',
    path: repoDir,
    async attachSession(sid) { attachedSessions.push(sid) },
  }
  const ctx = {
    webServer: { register({ handler: fn }) { handler = fn; return () => { handler = null } } },
    connection: { baseUrl: 'http://127.0.0.1:0', admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    agents: {
      async create(opts) {
        createdAgents.push(opts)
        return { agent: { id: opts.sessionId } }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    workspaceRegistry: {
      list: () => [workspaceObj],
      async create(path) { return { id: 'ws-new', path, async attachSession(sid) { attachedSessions.push(sid) } } },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    logger: { warn() {}, info() {}, error() {} },
  }

  const modUrl = pathToFileURL(join(process.cwd(), 'index.mjs')).href + `?seeded=${Date.now()}`
  const { apply } = await import(modUrl)
  apply(ctx, { engines: [], engineModules: [stubMod] })
  t.after(async () => {
    for (const stop of cleanups) await stop()
  })

  const post = (url, body) => new Promise((resolve, reject) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body))])
    req.method = 'POST'
    req.url = url
    req.headers = { 'content-type': 'application/json' }
    const res = new EventEmitter()
    let status = 200
    const chunks = []
    res.writeHead = code => { status = code }
    res.write = chunk => { chunks.push(Buffer.from(chunk)); return true }
    res.end = chunk => {
      if (chunk) chunks.push(Buffer.from(chunk))
      res.destroyed = true
      resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    }
    handler(req, res).catch(reject)
  })

  const res = await post('/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'native',
    summarize: false,
  })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  assert.equal(res.body.seeded, true)
  assert.match(res.body.targetSessionId, /^session-/)
  assert.equal(createdAgents.length, 1)
  assert.equal(attachedSessions[0], res.body.targetSessionId)

  const created = createdAgents[0]
  assert.deepEqual(created.agentOptions, { provider: 'deepseek', model: 'deepseek-chat' })
  assert.deepEqual(created.seed.map(e => e.type), ['turn/start', 'user/message', 'turn/end', 'session/title'])
  assert.equal(created.seed[1].surfaceOp, 'append')
  assert.equal(created.seed[1].data.source.kind, 'direct-chat:handoff')
  assert.equal(created.seed[1].data.source.handoffId, res.body.handoffId)
  assert.equal(created.seed[3].data.title, 'Seeded native handoff')
})
