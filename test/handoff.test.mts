import { fixturePlugin } from './fixture-runtime.mts'
import { fixture } from './session-account-fixture.mts'
import { hasSavedSession, removeSavedSession, savedSession } from './session-db-fixture.mts'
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
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { buildHandoffPackage, composeHandoffPrompt, stripHandoffEnvelope } from '../server/handoff.mjs'
import {
  extractDirectMessages, extractNativeEvents, groupIntoTurns, readNativeSessionForHandoff,
} from '../server/handoff-messages.mjs'
import { createHandoffStore } from '../server/handoff-store.mjs'
import { summarizeViaDshLlm } from '../server/handoff-summary.mjs'

test('stripHandoffEnvelope and composeHandoffPrompt round-trip cleanly without nesting', () => {
  const envelope = '<conversation_handoff>\n<metadata>\nsource_agent: Claude Code\n</metadata>\n</conversation_handoff>'
  const combined = composeHandoffPrompt(envelope, 'Continue writing the tests')
  const parsed = stripHandoffEnvelope(combined)
  assert.equal(parsed.handoff, envelope)
  assert.equal(parsed.userText, 'Continue writing the tests')
  assert.equal(stripHandoffEnvelope('  ' + combined).userText, 'Continue writing the tests')

  // Plain messages pass through untouched.
  assert.deepEqual(stripHandoffEnvelope('Plain prompt'), { handoff: null, userText: 'Plain prompt' })
  assert.equal(stripHandoffEnvelope('  Plain prompt').userText, '  Plain prompt')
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
  assert.equal(normalized[1].actions[2].label, 'ran command (exit 0)')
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
      async observeSession(id: string) {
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
  assert(session)
  assert.equal(session.title, 'Refactor billing API')
  assert.equal(session.turns.length, 1)
  assert(session.modelSpec)
  assert.equal(session.modelSpec.model, 'deepseek-reasoner')
})

test('live DSH handoff uses the session header when storage is not available', async () => {
  const live = { header: { cwd: '/tmp/current', title: 'Current' }, events: [] }
  const source = await readNativeSessionForHandoff({ sessions: { get: () => live } }, 'live')
  assert.equal(source?.cwd, '/tmp/current')
  assert.equal(source?.title, 'Current')
})

test('a header-only DSH observation cannot hide live history or count as an empty transcript', async () => {
  let disposed = false
  const sessionQuery = {
    async observeSession() { return { header: {}, [Symbol.dispose]() { disposed = true } } },
  }
  const live = { events: [{ type: 'user/message', data: { content: 'live question' } }] }
  const source = await readNativeSessionForHandoff({ sessionQuery, sessions: { get: () => live } }, 'live')
  assert.ok(disposed)
  assert.equal(source?.turns[0]?.user?.text, 'live question')
  assert.equal(await readNativeSessionForHandoff({ sessionQuery, sessions: { get: () => ({ header: {} }) } }, 'live'), null)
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
  let captured: GenerateOptions | undefined
  const llm = {
    async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      captured = options
      yield { type: 'text-delta', index: 0, text: '## Goal & Scope\n' }
      yield { type: 'text-delta', index: 0, text: 'Complete cross-agent handoff.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const result = await summarizeViaDshLlm({
    llm,
    provider: 'deepseek',
    model: 'deepseek-chat',
    prompt: 'Summarize this',
  })
  assert(captured)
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

type Dispose = () => void | Promise<void>
type FixtureRequest = Readable & { method: string; url: string; headers: { 'content-type'?: string } }
type FixtureResponse = EventEmitter & {
  destroyed?: boolean
  writeHead(code: number): void
  write(chunk: string | Buffer): boolean
  end(chunk?: string | Buffer): void
}
type Handler = (req: FixtureRequest, res: FixtureResponse) => Promise<void>
type StepMessage = {
  id: string; role: string; content: { type: string; text: string }[]
  source: { kind: string; handoffId?: string; sourceEngine?: string }
}
type Decision = { kind: string; messages: StepMessage[] }
type PreStep = (ctx: { agent: { session: { id: string } }; messages: StepMessage[]; signal: AbortSignal },
  next: () => Promise<Decision>) => Promise<Decision>
type SessionEvent = (session: { id: string }, event: { type: string; data: StepMessage }) => void

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function record(value: unknown) {
  assert(isRecord(value))
  return value
}

function records(value: unknown) {
  assert(Array.isArray(value) && value.every(isRecord))
  return value
}

function text(value: unknown) {
  assert(typeof value === 'string')
  return value
}

function sessionContext(body: unknown) {
  const session = record(record(body).session)
  const turns = records(record(session.handoffContext).turns)
  return { session, turns }
}

test('Claude to Codex to AGY preserves the legacy omission count and middle work without the original session', async t => {
  const { dir, store, mount, unload, call } = await fixture(t, { claude: {}, codex: {}, agy: {} })
  const sourceSessionId = randomUUID()
  const sourceFile = join(store, `${sourceSessionId}.json`)
  const tools = Array.from({length:13}, (_,i) => ({kind:'search', title:`find-${i}`,
    locations:[{path:'NOT_IN_MARKDOWN'}], output:'TOOL_OUTPUT'}))
  const original = { id:sourceSessionId, engine:'claude', cwd:dir, messages:[
    {role:'user',text:'Initial task\n---\n\n### Turn 2\n**Actions:** not a boundary'},
    {role:'assistant',text:'Plan',tools},
  ] }
  await writeFile(sourceFile,JSON.stringify(original))
  await mount()
  const first = await call<Record<string, unknown>>('POST','/handoff/create',{sourceEngine:'claude',sourceSessionId,targetEngine:'codex'})
  assert.equal(first.status,201,first.data.error)
  const {session,turns} = sessionContext(first.data)
  assert.equal(records(record(turns[0].assistant).actions).length,12)
  const contextPath = join(store,'handoffs',`${first.data.handoffId}.context.json`)
  const transcript = text(record(first.data.stats).transcriptPath)
  // Recreate a pre-minimization export: its original labels must still validate as written.
  const oldLabels = Array.from({ length: 12 }, (_, i) => `searched find-${i}`)
  records(record(turns[0].assistant).actions).forEach((action, i) => { action.label = oldLabels[i] })
  // The original exporter wrote only the count beyond the first twelve actions.
  const markdown = (await readFile(transcript, 'utf8')).replace(
    /\*\*Actions:\*\* searched workspace[^\n]+/, `**Actions:** ${oldLabels.join('; ')} (+1 more)`)
  assert.match(markdown, /searched find-11 \(\+1 more\)/)
  assert.match(markdown, /\*\*Actions:\*\* not a boundary/)
  await unload()
  await rm(transcript)
  await writeFile(transcript, markdown, { mode: 0o400 })
  const legacy = JSON.stringify(session.handoffContext)
  await writeFile(contextPath,legacy)
  assert.ok(createHandoffStore(store).readTranscript(text(first.data.handoffId)), 'synthetic legacy export must validate')
  const middleFile = join(store,`${session.id}.json`)
  const middle = record(JSON.parse(savedSession(store,text(session.id))))
  delete middle.pendingHandoff
  middle.messages = [{role:'user',text:'Middle work'}]
  removeSavedSession(store,text(session.id))
  await writeFile(middleFile,JSON.stringify(middle))
  assert.equal(hasSavedSession(store,sourceSessionId),true)
  removeSavedSession(store,sourceSessionId)
  assert.equal(hasSavedSession(store,sourceSessionId),false)
  await mount()
  const input = {sourceEngine:'codex',sourceSessionId:session.id,targetEngine:'agy'}
  const preview = await call('POST','/handoff/preview',input)
  assert.equal(preview.status,200,preview.data.error)
  assert.equal(preview.data.stats.turnCount,2)
  const next = await call<Record<string,unknown>>('POST','/handoff/create',input)
  assert.equal(next.status,201,next.data.error)
  const combined = await readFile(text(record(next.data.stats).transcriptPath),'utf8')
  assert.match(combined, /Initial task/)
  assert.match(combined, /searched workspace \(\+1 more\)/)
  assert.equal(combined.match(/Middle work/g)?.length,1)
  const saved = await readFile(join(store,'handoffs',`${next.data.handoffId}.context.json`),'utf8')
  assert.doesNotMatch(combined + saved, /find-\d+|NOT_IN_MARKDOWN|TOOL_OUTPUT/)
  const restored = createHandoffStore(store).readTranscript(text(next.data.handoffId))
  assert.ok(restored)
  assert.equal(restored.turns[0].assistant?.actions?.length, 12)
  assert.equal(restored.turns[0].assistant?.omittedActions, 1)
  assert.match(buildHandoffPackage(restored).prompt, /searched workspace \(\+1 more\)/)
  const originalExport = createHandoffStore(store).readTranscript(text(first.data.handoffId))
  assert.equal(originalExport?.turns[0].assistant?.actions?.[0].label, oldLabels[0])
  assert.equal(await readFile(contextPath,'utf8'),legacy)
  assert.equal(await readFile(transcript,'utf8'),markdown)
  await unload()
  removeSavedSession(store,text(session.id))
  await writeFile(middleFile, JSON.stringify({ ...middle, handoffFrom: {
    ...record(middle.handoffFrom), sessionId: randomUUID(),
  } }))
  await mount()
  assert.equal((await call('POST', '/handoff/preview', input)).status, 409, 'conflicting source link')
  assert.equal((await call('POST','/handoff/create',input)).status,409)
})

for (const [middle, targetEngine] of [['codex', 'claude'], ['native', 'claude'], ['codex', 'agy']] as const) {
  test(`chained handoff via ${middle} to ${targetEngine} uses the full snapshot after restart without the original session`, async t => {
    const { dir, store, mount, unload, call } = await fixture(t, { claude: {}, codex: {}, agy: {} })
    const sourceSessionId = randomUUID()
    const original = join(store, `${sourceSessionId}.json`)
    const long = 'x'.repeat(9000) + 'PRIVATE_MIDDLE' + 'y'.repeat(9000)
    const messages = Array.from({ length: 65 }, (_, i) => [
      { role: 'user', text: `question-${i}`, ...(i === 64 ? {
        attachments: Array.from({ length: 9 }, (_, j) => ({ name: `file-${j}.png`, data: 'NOT_ATTACHMENT_DATA' })),
      } : {}) },
      { role: 'assistant', text: i === 64 ? long : `answer-${i}`, ...(i === 64 ? {
        tools: Array.from({ length: 14 }, (_, j) => ({ kind: 'read', locations: [{ path: `src/${j}.ts` }], output: 'NOT_TOOL_OUTPUT' })),
      } : {}) },
    ]).flat()
    await writeFile(original, JSON.stringify({ id: sourceSessionId, engine: 'claude', cwd: dir, messages }))
    await mount()
    const first = await call<Record<string, unknown>>('POST', '/handoff/create', {
      sourceEngine: 'claude', sourceSessionId, targetEngine: middle,
      ...(middle === 'native' ? { targetNativeSessionId: 'native-blank' } : {}),
    })
    assert.equal(first.status, 201, first.data.error)
    const id = text(first.data.handoffId)
    const initial = await readFile(text(record(first.data.stats).transcriptPath), 'utf8')
    for (const detail of [long, 'src/13.ts', 'file-8.png']) assert.ok(initial.includes(detail))
    assert.doesNotMatch(JSON.stringify(first.data), /PRIVATE_MIDDLE/)
    const middleId = middle === 'native' ? 'native-blank' : text(record(first.data.session).id)
    await unload()
    assert.equal(hasSavedSession(store,sourceSessionId),true)
    removeSavedSession(store,sourceSessionId)
    assert.equal(hasSavedSession(store,sourceSessionId),false)
    if (middle !== 'native') {
      const file = join(store, `${middleId}.json`)
      const session = record(JSON.parse(savedSession(store,middleId)))
      session.messages = [{ role: 'user', text: 'new question from B' }]
      delete session.pendingHandoff
      removeSavedSession(store,middleId)
      await writeFile(file, JSON.stringify(session))
    }
    await mount()
    const displayed = await call<Record<string, unknown>>('GET', `/handoff/context/${id}`)
    assert.equal(displayed.status, 200)
    assert.equal(records(displayed.data.turns).length, 60)
    assert.equal(displayed.data.omittedTurns, 5)
    assert.doesNotMatch(JSON.stringify(displayed.data), /PRIVATE_MIDDLE/)
    if (middle !== 'native') assert.deepEqual(displayed.data, record(first.data.session).handoffContext)
    const input = { sourceEngine: middle, sourceSessionId: middleId, targetEngine }
    const expected = middle === 'native' ? 65 : 66
    const preview = await call('POST', '/handoff/preview', input)
    assert.equal(preview.status, 200, preview.data.error)
    assert.equal(preview.data.stats.turnCount, expected)
    const next = await call<Record<string, unknown>>('POST', '/handoff/create', input)
    assert.equal(next.status, 201, next.data.error)
    assert.equal(sessionContext(next.data).session.engine, targetEngine)
    const stats = record(next.data.stats)
    assert.equal(stats.turnCount, expected)
    const markdown = await readFile(text(stats.transcriptPath), 'utf8')
    assert.ok(markdown.includes(initial.slice(initial.indexOf('### Turn 1'))))
    assert.equal(markdown.match(/new question from B/g)?.length ?? 0, expected - 65)
    assert.equal(sessionContext(next.data).turns.length, 60)
    assert.doesNotMatch(JSON.stringify(next.data), /PRIVATE_MIDDLE/)
    const contextPath = join(store, 'handoffs', `${id}.context.json`)
    const saved = await readFile(contextPath, 'utf8')
    assert.doesNotMatch(saved, /NOT_ATTACHMENT_DATA|NOT_TOOL_OUTPUT/)
    if (middle === 'native') await rm(contextPath)
    else {
      const damaged = record(JSON.parse(saved))
      damaged.turns = records(damaged.turns).slice(1)
      await writeFile(contextPath, JSON.stringify(damaged))
    }
    for (const path of ['/handoff/preview', '/handoff/create']) {
      const blocked = await call('POST', path, input)
      assert.equal(blocked.status, 409)
      assert.match(text(blocked.data.error), /previous handoff/i)
    }
  })
}

function httpFixture({ requireJson = false } = {}) {
  let handler: Handler | undefined
  const cleanups: Dispose[] = []
  const host = {
    webServer: {
      register(route: { handler: Handler }) {
        handler = route.handler
        return () => { handler = undefined }
      },
    },
    connection: { baseUrl: 'http://127.0.0.1:0', admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    effect(fn: () => void | Dispose) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    logger: { warn() {}, info() {}, error() {} },
  }
  const request = (method: string, url: string, body?: unknown) => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body))
    const req = Object.assign(Readable.from(payload ? [payload] : []), {
      method, url, headers: payload ? { 'content-type': 'application/json' } : {},
    })
    let status = 200
    const chunks: Buffer[] = []
    const res: FixtureResponse = Object.assign(new EventEmitter(), {
      writeHead(code: number) { status = code },
      write(chunk: string | Buffer) { chunks.push(Buffer.from(chunk)); return true },
      end(chunk?: string | Buffer) {
        if (chunk) chunks.push(Buffer.from(chunk))
        res.destroyed = true
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve({ status, body: raw || requireJson ? JSON.parse(raw) : null })
      },
    })
    assert(handler)
    handler(req, res).catch(reject)
  })
  return { host, request, async cleanup() { for (const stop of cleanups) await stop() } }
}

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
  const makeStubModule = async (id: string) => {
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

  const preStepListeners: PreStep[] = []
  const sessionEventListeners: SessionEvent[] = []
  const { host, request, cleanup } = httpFixture()
  const ctx = {
    ...host,
    llm: {
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        yield { type: 'text-delta', index: 0, text: `## Goal & Scope\nSummary via ${options.model}` }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    sessionQuery: {
      async observeSession(sessionId: string) {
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
    on(...[event, listener]: ['agent/pre-step', PreStep] | ['session/event', SessionEvent]) {
      if (event === 'agent/pre-step') preStepListeners.push(listener)
      if (event === 'session/event') sessionEventListeners.push(listener)
      return () => {}
    },
  }

  const modUrl = pathToFileURL(join(process.cwd(), 'index.mjs')).href + `?handoff=${Date.now()}`
  const { apply } = await fixturePlugin<Handler>(modUrl)
  apply(ctx, { engines: [], engineModules: [claudeMod, codexMod] })
  t.after(cleanup)

  // 1. Preview CLI -> CLI
  const previewRes = await request('POST', '/api/direct-chat/handoff/preview', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'codex',
  })
  assert.equal(previewRes.status, 200, JSON.stringify(previewRes.body))
  const preview = record(previewRes.body)
  assert.equal(record(preview.stats).turnCount, 1)
  assert.match(text(preview.previewPrompt), /Fix token refresh race condition/)

  // 2. Create CLI -> CLI handoff session & send first message
  const cliCreate = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'codex',
    summarize: false,
  })
  assert.equal(cliCreate.status, 201)
  const { session: codex, turns: codexTurns } = sessionContext(cliCreate.body)
  const newCodexId = text(codex.id)
  const handoffFrom = record(codex.handoffFrom)
  assert.equal(handoffFrom.engine, 'claude')
  assert.equal(handoffFrom.sessionId, sourceId)
  assert.ok(handoffFrom.id)
  assert.equal(records(codex.messages).length, 0)
  assert.equal(codexTurns.length, 1)
  assert.equal(record(codexTurns[0].user).text, 'Fix token refresh race condition')
  assert.ok(record(codex.pendingHandoff).prompt)

  // Context endpoint serves structured turns on demand (used by both DirectChat and Native DSH)
  const ctxRes = await request('GET', `/api/direct-chat/handoff/context/${text(record(cliCreate.body).handoffId)}`)
  assert.equal(ctxRes.status, 200)
  const context = record(ctxRes.body)
  assert.equal(records(context.turns).length, 1)
  assert.equal(record(context.source).sessionId, sourceId)

  const promptRes = await request('POST', `/api/direct-chat/sessions/${newCodexId}/prompt`, {
    text: 'Write the regression test now',
  })
  assert.equal(promptRes.status, 202)
  await new Promise(resolve => setTimeout(resolve, 60))

  // Adapter received full handoff envelope + user text
  const receivedPrompts = (await readFile(promptsLog, 'utf8')).trim().split('\n').map(line => record(JSON.parse(line)))
  assert.equal(receivedPrompts.length, 1)
  assert.equal(receivedPrompts[0].engine, 'codex')
  const receivedText = text(receivedPrompts[0].text)
  assert.match(receivedText, /^<conversation_handoff>/)
  assert.match(receivedText, /Write the regression test now$/)

  // Stored snapshot keeps clean user bubble and cleared pendingHandoff while retaining handoffFrom
  const afterRecord = record(JSON.parse(savedSession(storeDir, newCodexId)))
  assert.equal(records(afterRecord.messages)[0].text, 'Write the regression test now')
  assert.equal(afterRecord.pendingHandoff, undefined)
  assert.equal(record(afterRecord.handoffFrom).sessionId, sourceId)

  // 3. Create CLI -> Native DSH handoff, attach to blank native session, and verify agent/pre-step injection
  const nativeCreate = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'native',
    summarize: false,
  })
  assert.equal(nativeCreate.status, 201)
  const nativeBody = record(nativeCreate.body)
  assert.equal(nativeBody.targetEngine, 'native')
  const handoffId = text(nativeBody.handoffId)

  const attachRes = await request('POST', '/api/direct-chat/handoff/native/attach', {
    handoffId,
    targetSessionId: 'native-target-7',
  })
  assert.equal(attachRes.status, 200)
  const pending = record(record(attachRes.body).pending)
  assert.equal(record(pending.source).sessionId, sourceId)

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
  const state = record(nativeState.body)
  assert.equal(record(state.pending)['native-target-7'], undefined)
  const link = record(record(state.links)['native-target-7'])
  assert.equal(link.sessionId, sourceId)
  assert.equal(link.id, handoffId)

  // Native target can fetch the structured conversation turns on demand via handoffId
  const nativeCtxRes = await request('GET', `/api/direct-chat/handoff/context/${handoffId}`)
  assert.equal(nativeCtxRes.status, 200)
  const nativeTurns = records(record(nativeCtxRes.body).turns)
  assert.equal(record(nativeTurns[0].user).text, 'Fix token refresh race condition')

  // 4. Native DSH -> CLI with optional source-model summary (reusing native session's deepseek-chat)
  const nativeToCli = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'native',
    sourceSessionId: 'native-source-1',
    targetEngine: 'claude',
    summarize: true,
  })
  assert.equal(nativeToCli.status, 201)
  const cli = record(record(nativeToCli.body).session)
  const nativeSource = record(cli.handoffFrom)
  assert.equal(nativeSource.engine, 'native')
  assert.equal(nativeSource.summaryUsed, true)
  const summaryPrompt = text(record(cli.pendingHandoff).prompt)
  assert.match(summaryPrompt, /Summary via deepseek-chat/)
  assert.match(summaryPrompt, /Design v2 REST endpoints/)

  // 5. Chained handoff (Claude -> Codex [+1 turn] -> Claude) preserves both A's and B's turns cleanly
  const chainedToClaude = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'codex',
    sourceSessionId: newCodexId,
    targetEngine: 'claude',
    summarize: false,
  })
  assert.equal(chainedToClaude.status, 201)
  const chained = sessionContext(chainedToClaude.body)
  assert.equal(chained.turns.length, 2)
  assert.equal(record(chained.turns[0].user).text, 'Fix token refresh race condition')
  assert.equal(record(chained.turns[1].user).text, 'Write the regression test now')
  const chainedPrompt = text(record(chained.session.pendingHandoff).prompt)
  assert.match(chainedPrompt, /Fix token refresh race condition/)
  assert.match(chainedPrompt, /Write the regression test now/)

  // 6. Chained handoff BEFORE sending Turn 1 in a pending Native DSH session (Claude -> Native [0 turns] -> Codex)
  const pendingNativeCreate = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'native',
    summarize: false,
  })
  assert.equal(pendingNativeCreate.status, 201)
  await request('POST', '/api/direct-chat/handoff/native/attach', {
    handoffId: record(pendingNativeCreate.body).handoffId,
    targetSessionId: 'native-blank-99',
  })
  const reSwitchFromPendingNative = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'native',
    sourceSessionId: 'native-blank-99',
    targetEngine: 'codex',
    summarize: false,
  })
  assert.equal(reSwitchFromPendingNative.status, 201)
  const switched = sessionContext(reSwitchFromPendingNative.body)
  assert.equal(switched.turns.length, 1)
  assert.equal(record(switched.turns[0].user).text, 'Fix token refresh race condition')

  // 7. Clearing pending handoff on a CLI session
  const cleared = await request('POST', `/api/direct-chat/sessions/${text(cli.id)}/clear-handoff`, {})
  assert.equal(cleared.status, 200)
  assert.equal(record(cleared.body).pendingHandoff, undefined)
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

  const createdAgents: Record<string, unknown>[] = []
  const attachedSessions: string[] = []
  const { host, request, cleanup } = httpFixture({ requireJson: true })
  const workspaceObj = {
    id: 'ws-1',
    path: repoDir,
    async attachSession(sid: string) { attachedSessions.push(sid) },
  }
  const ctx = {
    ...host,
    sessionQuery: {
      async observeSession(id: string) {
        const created = createdAgents.find(entry => entry.sessionId === id)
        if (!created) return null
        return {
          header: { id, cwd: repoDir },
          events: [...records(created.seed), { type: 'user/message', data: { content: 'native follow-up' } }],
          [Symbol.dispose]() {},
        }
      },
    },
    agents: {
      async create(opts: Record<string, unknown>) {
        createdAgents.push(opts)
        return { agent: { id: opts.sessionId } }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    workspaceRegistry: {
      list: () => [workspaceObj],
      async create(path: string) { return { id: 'ws-new', path, async attachSession(sid: string) { attachedSessions.push(sid) } } },
    },
  }

  const modUrl = pathToFileURL(join(process.cwd(), 'index.mjs')).href + `?seeded=${Date.now()}`
  const { apply } = await fixturePlugin<Handler>(modUrl)
  apply(ctx, { engines: [], engineModules: [stubMod] })
  t.after(cleanup)

  const res = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude',
    sourceSessionId: sourceId,
    targetEngine: 'native',
    summarize: false,
  })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  const body = record(res.body)
  assert.equal(body.seeded, true)
  assert.match(text(body.targetSessionId), /^session-/)
  assert.equal(createdAgents.length, 1)
  assert.equal(attachedSessions[0], body.targetSessionId)

  const created = createdAgents[0]
  assert.deepEqual(created.agentOptions, { provider: 'deepseek', model: 'deepseek-chat' })
  const seed = records(created.seed)
  assert.deepEqual(seed.map(e => e.type), ['turn/start', 'user/message', 'turn/end', 'session/title'])
  assert.equal(seed[1].surfaceOp, 'append')
  const source = record(record(seed[1].data).source)
  assert.equal(source.kind, 'direct-chat:handoff')
  assert.equal(source.handoffId, body.handoffId)
  assert.equal(record(seed[3].data).title, 'Seeded native handoff')
  const next = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'native', sourceSessionId: body.targetSessionId, targetEngine: 'claude',
  })
  assert.equal(next.status, 201)
  const { turns } = sessionContext(next.body)
  assert.equal(turns.length, 2)
  assert.equal(record(turns[1].user).text, 'native follow-up')
  assert.doesNotMatch(JSON.stringify(turns), /conversation_handoff/)

  const preview = () => request('POST', '/api/direct-chat/handoff/preview', {
    sourceEngine: 'native', sourceSessionId: body.targetSessionId, targetEngine: 'claude',
  })
  createdAgents.length = 0
  assert.equal((await preview()).status, 409, 'a committed link alone cannot prove the native history is empty')
  createdAgents.push(created)
  const other = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'native', targetNativeSessionId: body.targetSessionId,
  })
  assert.equal(other.status, 201)
  assert.equal((await preview()).status, 409, 'do not silently pick a committed link over a different pending handoff')
  await request('POST', '/api/direct-chat/handoff/native/clear', { sessionId: body.targetSessionId })
  assert.equal((await preview()).status, 200)
  const notice = record(seed[1].data)
  seed.unshift({ type: 'user/message', data: { ...notice, source: { ...source, handoffId: record(other.body).handoffId } } })
  assert.equal((await preview()).status, 409, 'multiple native notices must not collapse to the last handoff')
})
