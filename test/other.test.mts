import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { engine as codexEngine } from '../engines/codex.mjs'
import type { EngineMedia, EngineUpdate } from '../engines/types.mjs'
import { startClaude } from '../server/claude-driver.mjs'
import type { CliPromptEvents } from '../server/cli-prompts.mjs'
import { inspectCodexThread } from '../server/codex-catalog.mjs'
import { startCodex } from '../server/codex-driver.mjs'
import { createLiveSession } from '../server/live-session.mjs'
import { pluginVersion } from '../server/plugin-version.mjs'
import { createSessionTurns } from '../server/session-turns.mjs'

const header = `#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createReadStream, existsSync, renameSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
// Direct reads and writes also work when the sandbox restricts fd inspection.
const lines = createInterface({ input: createReadStream(null, { fd: 0 }) })
const send = msg => writeSync(1, JSON.stringify(msg) + '\\n')
`

const codex = header + `
const dsh = process.env.DSH_TEST_CODEX_DSH === '1'
const args = process.argv.slice(2)
assert.deepEqual(args.slice(-2), ['app-server', '--stdio'])
if (dsh) {
  assert.deepEqual(args.slice(0, -2), ['-c', 'model_provider="dsh-direct-chat"', '-c',
    'model_providers.dsh-direct-chat={name="DSH",base_url="http://127.0.0.1:12000/v1",wire_api="responses",env_key="DSH_CODEX_API_KEY",requires_openai_auth=false}'])
  assert.equal(process.env.DSH_CODEX_API_KEY, 'fixture-gateway-token')
} else assert.equal(args.length, 2)
const threadId = 'native-codex-thread'
const alternateAccount = process.env.DSH_TEST_CODEX_PROFILE === 'limited'
const nativePermissions = () => existsSync('codex-auto-review')
  ? { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandbox: { type: 'workspaceWrite' } }
  : existsSync('codex-read-only')
    ? { approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' } }
    : { approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'workspaceWrite' } }
let turnId, serial = 0
let showSkill = true
let compactCount = 0
let reviewCount = 0
let goal
let heldStart, heldSteer
let tokens = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 }
const note = (method, params) => send({ method, params: { threadId, turnId, ...params } })
const complete = status => note('turn/completed', { turn: { id: turnId, status } })
const usage = (last = { totalTokens: 700, outputTokens: 3 }) => note('thread/tokenUsage/updated', {
  tokenUsage: { total: tokens, modelContextWindow: 65536, last },
})
const addUsage = (outputTokens, cachedInputTokens, cacheWriteInputTokens, resumeResponse) => {
  tokens = {
    totalTokens: tokens.totalTokens + 100 + outputTokens,
    inputTokens: tokens.inputTokens + 100,
    outputTokens: tokens.outputTokens + outputTokens,
    cachedInputTokens: tokens.cachedInputTokens + cachedInputTokens,
    cacheWriteInputTokens: tokens.cacheWriteInputTokens + cacheWriteInputTokens,
  }
  const last = { totalTokens: 100 + outputTokens, inputTokens: 100, outputTokens, cachedInputTokens, cacheWriteInputTokens }
  if (!resumeResponse) return usage(last)
  const replay = { method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total: tokens, last } } }
  writeSync(1, [resumeResponse, replay, { ...replay, params: { ...replay.params, threadId: 'other-thread' } }].map(JSON.stringify).join('\\n') + '\\n')
}
lines.on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  const respond = result => send({ id, result })
  if (method === 'initialize') {
    assert.equal(params.clientInfo.version, ${JSON.stringify(pluginVersion)})
    return respond({})
  }
  if (method === 'initialized') return
  if (method === 'thread/name/set') {
    if (params.name === 'fixture finish parent') {
      assert.ok(heldStart || heldSteer)
      complete('completed')
      return respond({})
    }
    if (params.name === 'fixture release acknowledgement') {
      const release = heldStart || heldSteer
      assert.ok(release)
      heldStart = heldSteer = undefined
      release()
      return respond({})
    }
    if (params.name === 'fixture finish worker') {
      for (const [worker, id, status] of [
        ['foreign-worker', 'foreign-turn', 'completed'], ['steer-worker', 'stale-turn', 'failed'],
        ['steer-worker', 'worker-turn', 'completed'], ['steer-worker', 'worker-turn', 'failed'],
      ]) note('turn/completed', { threadId: worker, turn: { id, status } })
      return respond({})
    }
    assert.match(params.threadId, /^[0-9a-f-]{36}$/)
    assert.equal(params.name, 'Native fixture name')
    return respond({})
  }
  if (method === 'account/rateLimits/read') {
    return respond({ rateLimitsByLimitId: { codex: {
      primary: { usedPercent: 21, windowDurationMins: 300, resetsAt: 1_800_000_000 },
      secondary: { usedPercent: 30, windowDurationMins: 10080 },
      credits: { credential: 'fixture-account-secret' },
    }, partner: {
      limitName: 'Codex', primary: { usedPercent: 87, windowDurationMins: 43200 },
    } } })
  }
  if (method === 'experimentalFeature/list') {
    if (params.threadId !== undefined) assert.equal(params.threadId, threadId)
    return respond({ data: [{ name: 'goals', enabled: !existsSync('codex-goals-disabled') }] })
  }
  if (method === 'mcpServerStatus/list') {
    assert.equal(params.threadId, threadId)
    assert.equal(params.detail, 'toolsAndAuthOnly')
    return respond(params.cursor ? { data: [{ name: 'second', runtimeStatus: 'disabled', tools: {} }] } : {
      data: [{ name: 'first', runtimeStatus: 'connected', authStatus: 'bearerToken',
        serverInfo: { token: 'fixture-mcp-secret' }, tools: { smoke: { description: 'fixture-tool-secret' } } }], nextCursor: 'second',
    })
  }
  if (method?.startsWith('thread/goal/')) {
    assert.equal(params.threadId, threadId)
    if (method.endsWith('/get')) return respond({ goal })
    if (method.endsWith('/clear')) {
      goal = undefined
      return respond({ cleared: true })
    }
    assert.equal(params.status, 'paused')
    goal = { threadId, status: 'paused', objective: params.objective ?? goal?.objective, tokensUsed: 0 }
    return respond({ goal })
  }
  if (method === 'thread/archive' || method === 'thread/unarchive') {
    assert.deepEqual(Object.keys(params), ['threadId'])
    const name = 'rollout-' + params.threadId + '.jsonl'
    const active = join(process.env.CODEX_HOME, 'sessions', name)
    const archived = join(process.env.CODEX_HOME, 'archived_sessions', name)
    const archive = method === 'thread/archive'
    const [from, to] = archive ? [active, archived] : [archived, active]
    if (!existsSync(from)) return send({ id, error: { code: -32600, message: 'no rollout found' } })
    renameSync(from, to)
    return respond(archive ? {} : { thread: { id: params.threadId } })
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    assert.equal(params.approvalsReviewer, undefined)
    assert.equal(params.sandbox, undefined)
    assert.equal(params.approvalPolicy, undefined)
    assert.equal(params.cwd, process.cwd())
    if (dsh) {
      const resumed = method === 'thread/resume'
      assert.equal(params.modelProvider, 'dsh-direct-chat')
      assert.equal(params.model, resumed ? 'route/vision' : 'route:base')
      assert.equal(params.threadId, resumed ? threadId : undefined)
      return respond({ thread:{id:threadId}, model:params.model,modelProvider:params.modelProvider,reasoningEffort:'low', ...nativePermissions() })
    }
    if (method === 'thread/resume') {
      if (/^[0-9a-f-]{36}$/.test(params.threadId)) {
        return send({ id, error: { code: -32600,
          message: 'thread ' + params.threadId + ' already has an active writer; private detail fixture-secret' } })
      }
      assert.equal(params.threadId, threadId)
      assert.ok(existsSync('codex-history'))
      assert.notEqual(params.excludeTurns, true)
      turnId = 'restored-turn'
      return addUsage(900, 80, 20, { id, result: { thread: { id: threadId }, model: 'fast', reasoningEffort: 'low',
        ...(alternateAccount ? { modelProvider: 'openai' } : {}), ...nativePermissions() } })
    }
    return respond({ thread: { id: threadId }, model: 'fast', reasoningEffort: 'low', ...nativePermissions() })
  }
  if (method === 'thread/settings/update') {
    if (params.collaborationMode) {
      assert.equal(params.threadId, threadId)
      if (params.collaborationMode.mode === 'default') {
        assert.deepEqual(Object.keys(params), ['threadId', 'collaborationMode'])
        if (existsSync('codex-plan-delay')) {
          writeFileSync('codex-plan-switching', '')
          const wait = setInterval(() => {
            if (!existsSync('codex-plan-release')) return
            clearInterval(wait)
            respond({})
          }, 10)
          wait.unref()
          return
        }
      }
      return respond({})
    }
    assert.deepEqual(params, existsSync('codex-full-access')
      ? { threadId, approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'dangerFullAccess' } }
      : { threadId, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly' } })
    send({ method: 'thread/settings/updated', params: { threadId, threadSettings: params } })
    return respond({})
  }
  if (method === 'model/list') {
    assert.equal(dsh,false)
    if (alternateAccount) return respond({ data: [{ model: 'limited', isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'medium' }], defaultReasoningEffort: 'medium' }] })
    const model = params.cursor ? 'smart' : 'fast'
    const inputModalities = model === 'fast' ? ['text', 'image'] : ['text']
    return respond({ data: [{ model, inputModalities, supportedReasoningEfforts: ['low', 'high'].map(reasoningEffort => ({ reasoningEffort })), defaultReasoningEffort: 'low' }], nextCursor: params.cursor ? null : 'second' })
  }
  if (method === 'skills/list') {
    assert.deepEqual(params.cwds, [process.cwd()])
    const skill = (name, file, enabled = true) => ({ name, path: join(process.cwd(), file), enabled })
    const skills = showSkill ? [
      { ...skill('verify', 'verify/SKILL.md'), description: 'Verify the project' },
      skill('disabled', 'disabled/SKILL.md', false),
      skill('review', 'shadowed/SKILL.md'),
      skill('ambiguous', 'original/SKILL.md'), skill('ambiguous', 'alternate/SKILL.md'),
    ] : []
    return respond({ data: [{ cwd: process.cwd(), skills }] })
  }
  if (method === 'thread/read') {
    assert.equal(params.includeTurns, false)
    if (/^[0-9a-f-]{36}$/.test(params.threadId)) {
      return respond({ thread: { id: params.threadId, cwd: process.cwd(), modelProvider: 'openai' } })
    }
    return respond({ thread: {
      id: params.threadId,
      parentThreadId: params.threadId === 'owned-worker' ? threadId : 'another-root',
    } })
  }
  if (method === 'thread/compact/start') {
    assert.deepEqual(params, { threadId })
    const count = ++compactCount
    turnId = String(++serial)
    respond({})
    return setTimeout(() => {
      const item = { type: 'contextCompaction', id: 'compact-' + count }
      // App-server usually sends turn/started, but the typed compaction item also identifies the turn.
      note('item/started', { item })
      if (count === 2) {
        note('error', { error: { message: 'Compaction failed' }, willRetry: false })
        return complete('completed')
      }
      if (count === 3) return
      note('item/completed', { item })
      complete('completed')
    }, 25)
  }
  if (method === 'review/start') {
    assert.equal(params.threadId, threadId)
    assert.equal(params.delivery, 'inline')
    const targets = [
      { type: 'uncommittedChanges' }, { type: 'baseBranch', branch: 'origin/main' },
      { type: 'commit', sha: 'd34db33f' }, { type: 'custom', instructions: 'Check tests' },
      { type: 'custom', instructions: 'Review failure fixture' },
    ]
    assert.deepEqual(params.target, targets[reviewCount])
    turnId = String(++serial)
    note('turn/started', { turn: { id: turnId } })
    respond({ turn: { id: turnId }, reviewThreadId: threadId })
    if (reviewCount === 4) return complete('failed')
    note('item/completed', { item: { type: 'exitedReviewMode', id: 'review-marker', review: 'Fallback review text' } })
    if (reviewCount++ > 0) note('item/completed', { item: { type: 'agentMessage', id: 'review-output', text: 'Native review text' } })
    return complete('completed')
  }
  if (method === 'turn/start') {
    assert.equal(params.approvalPolicy, undefined)
    assert.equal(params.approvalsReviewer, undefined)
    assert.equal(params.sandboxPolicy, undefined)
    turnId = String(++serial)
    const text = params.input.find(item => item.type === 'text')?.text ?? ''
    assert.doesNotMatch(text, /^\\/(compact|review|mcp|goal)(?=\\s|$)/)
    const image = { type: 'image', url: 'data:image/png;base64,aW1hZ2U=' }
    if (dsh) {
      assert.equal(params.model, text === 'Start on DSH' ? 'route:base' : 'route/vision')
      assert.equal(params.effort,undefined)
      if (text === 'Image on DSH') assert.deepEqual(params.input[0],image)
      note('turn/started', { turn: { id: turnId } })
      respond({turn:{id:turnId}})
      return complete('completed')
    }
    if (text === '$verify test') assert.deepEqual(params.input, [image,
      { type: 'text', text, text_elements: [] },
      { type: 'skill', name: 'verify', path: join(process.cwd(), 'verify/SKILL.md') },
    ])
    else if (!text) assert.deepEqual(params.input, [image])
    else assert.deepEqual(params.input, [{ type: 'text', text, text_elements: [] }])
    if (text === 'cancel') return setTimeout(() => respond({ turn: { id: turnId } }), 40)
    note('turn/started', { turn: { id: turnId } })
    if (text === 'hold start acknowledgement' || text === 'plan-hold-start') {
      const id = turnId
      heldStart = () => respond({ turn: { id } })
    } else respond({ turn: { id: turnId } })
    if (text === 'steering with worker') {
      note('item/completed', { item: { type: 'subAgentActivity', agentThreadId: 'steer-worker', kind: 'started' } })
      for (const [worker, id] of [['steer-worker', 'worker-turn'], ['foreign-worker', 'foreign-turn']]) {
        note('turn/started', { threadId: worker, turn: { id } })
      }
    }
    if (['steering fixture', 'steering with worker', 'hold start acknowledgement'].includes(text)) {
      return note('item/agentMessage/delta', { itemId: 'message', delta: 'Ready' })
    }
    if (text === 'ordered progress') {
      note('item/started', { item: { id: 'progress', type: 'agentMessage', phase: 'commentary' } })
      note('item/agentMessage/delta', { itemId: 'progress', delta: 'Checking.' })
      note('item/completed', { item: { id: 'progress', type: 'agentMessage', phase: 'commentary', text: 'Checking.' } })
      for (let i = 0; i < 5; i++) {
        const command = { type: 'commandExecution', id: 'read-' + i, command: 'echo ' + i }
        note('item/started', { item: command })
        note('item/completed', { item: { ...command, status: 'completed' } })
      }
      note('item/completed', { item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Done.' } })
      return complete('completed')
    }
    if (text === 'skills changed') {
      showSkill = false
      send({ method: 'skills/changed' })
    }
    if (text === 'permission') {
      return send({ id: 'permission', method: 'item/commandExecution/requestApproval', params: { threadId, turnId, command: 'echo safe', cwd: process.cwd() } })
    }
    if (text === 'user-input') {
      return send({ id: 'user-input', method: 'item/tool/requestUserInput', params: {
        threadId, turnId, itemId: 'ask-1', isBlocking: true, autoResolutionMs: null,
        questions: [
          { id: 'scope', header: 'Scope', question: 'Which scope?', isOther: true, isSecret: false,
            options: [{ label: 'Core', description: 'Main module' }, { label: 'UI', description: 'Frontend only' }] },
          { id: 'note', header: 'Note', question: 'Any notes?', isOther: false, isSecret: false, options: null },
        ],
      } })
    }
    if (text === 'mcp-elicit') {
      return send({ id: 'mcp-elicit', method: 'mcpServer/elicitation/request', params: {
        threadId, turnId, serverName: 'github', mode: 'form', _meta: null, message: 'Provide token label',
        requestedSchema: { type: 'object', properties: { label: { type: 'string', title: 'Label' } }, required: ['label'] },
      } })
    }
    if (text === 'resolved-elicit') {
      send({ id: 'resolved-elicit', method: 'item/tool/requestUserInput', params: {
        threadId, turnId, itemId: 'ask-2', isBlocking: true, autoResolutionMs: null,
        questions: [{ id: 'q', header: 'Q', question: 'Pick?', isOther: false, isSecret: false, options: null }],
      } })
      return setTimeout(() => {
        send({ method: 'serverRequest/resolved', params: { threadId, requestId: 'resolved-elicit' } })
        note('item/agentMessage/delta', { itemId: 'message', delta: 'resolved-by-server' })
        complete('completed')
      }, 40)
    }
    if (text === 'persistent-only') {
      return send({ id: 'persistent-only', method: 'item/commandExecution/requestApproval', params: { threadId, turnId, command: 'echo safe', availableDecisions: ['acceptForSession', 'decline'] } })
    }
    if (text === 'owned-worker' || text === 'outside-worker') {
      return send({ id: text, method: 'item/commandExecution/requestApproval', params: {
        threadId: text, turnId: 'worker-turn', command: 'echo worker',
      } })
    }
    if (['plan-only', 'plan-stay', 'plan-hold-start', 'Revise the plan.'].includes(text)) {
      assert.equal(params.collaborationMode?.mode, 'plan')
      note('item/started', { item: { id: 'plan-1', type: 'plan' } })
      const revised = text === 'Revise the plan.'
      if (revised) note('item/plan/delta', { itemId: 'plan-1', delta: '# Revised' })
      note('item/completed', { item: { id: 'plan-1', type: 'plan', text: revised ? '# Revised plan' : '# Plan\\n1. Build feature' } })
      return complete('completed')
    }
    if (text === 'Implement the plan.') {
      writeFileSync('codex-plan-implemented', '')
      assert.equal(params.collaborationMode, undefined)
      note('item/agentMessage/delta', { itemId: 'impl', delta: 'Implemented plan.' })
      return complete('completed')
    }
    writeFileSync('codex-history', text)
    if (text === 'delegate') {
      const worker = (agentThreadId, kind, agentPath) => note('item/completed', { item: {
        type: 'subAgentActivity', agentThreadId, kind, agentPath,
      } })
      worker('native-a', 'started', '/root/alpha')
      worker('native-b', 'started', '/root/beta')
      addUsage(4, 11, 5)
      usage()
      note('item/completed', { item: { type: 'collabAgentToolCall', tool: 'wait', agentsStates: {
        'native-a': { status: 'completed', message: 'Alpha found the answer' },
        'native-b': { status: 'errored', message: 'Beta failed' },
      } } })
      worker('native-a', 'completed', '/root/alpha')
      addUsage(3, 7, 0)
    } else if (text === 'current usage') {
      usage()
      addUsage(5, 0, 0)
    } else if (text === 'replay usage') {
      usage()
    } else if (text === 'file activity') {
      const item = { id: 'file', type: 'fileChange', changes: [{ path: 'notes.md', kind: { type: 'add' }, diff: 'Private fixture content' }] }
      note('item/started', { item })
      note('item/completed', { item: { ...item, status: 'completed' } })
      const command = { id: 'read', type: 'commandExecution', command: 'cat docs/notes.md', cwd: process.cwd(),
        commandActions: [{ type: 'read', path: 'docs/notes.md' }] }
      note('item/started', { item: command })
      note('item/completed', { item: { id: 'read', type: 'commandExecution', status: 'completed' } })
    } else if (text === 'command output') {
      const command = { id: 'shell', type: 'commandExecution', command: 'echo fixture', env: { PRIVATE: 'do not pass through' } }
      note('item/started', { item: command })
      note('command/exec/outputDelta', { itemId: 'shell', delta: 'app server process output' })
      note('item/commandExecution/outputDelta', { itemId: 'unknown', delta: 'unrelated output' })
      note('item/commandExecution/outputDelta', { itemId: 'shell', delta: 'first\\n' })
      note('item/commandExecution/terminalInteraction', { itemId: 'shell', stdin: 'test input\\n' })
      note('item/commandExecution/outputDelta', { itemId: 'shell', delta: 'second\\n' })
      note('item/completed', { item: { id: 'shell', type: 'commandExecution', status: 'failed',
        aggregatedOutput: 'first\\nsecond\\n', exitCode: 7 } })
    }
    note('item/reasoning/summaryTextDelta', { itemId: 'thought', delta: 'thinking' })
    note('item/agentMessage/delta', { itemId: 'message', delta: params.model + '/' + params.effort + ': ' })
    note('item/agentMessage/delta', { itemId: 'message', delta: text })
    note('item/completed', { item: { id: 'message', type: 'agentMessage', text } })
    complete('completed')
  } else if (method === 'turn/steer') {
    assert.equal(params.threadId, threadId)
    assert.equal(params.expectedTurnId, turnId)
    assert.match(params.clientUserMessageId, /^[a-f0-9-]{36}$/)
    const text = params.input.find(item => item.type === 'text')?.text
    if (text === 'reject steering') {
      return send({ id, error: { code: -32600, message: 'expected active turn id did not match' } })
    }
    if (text === 'wrong acknowledgement') return respond({ turnId: 'different-turn' })
    if (text === 'hold steering acknowledgement') {
      const expected = params.expectedTurnId
      heldSteer = () => respond({ turnId: expected })
      return
    }
    assert.deepEqual(params.input, [{ type: 'image', url: 'data:image/png;base64,aW1hZ2U=' },
      { type: 'text', text: 'Follow-up', text_elements: [] }])
    respond({ turnId })
    note('item/agentMessage/delta', { itemId: 'message', delta: ' followed' })
    complete('completed')
  } else if (method === 'turn/interrupt') {
    assert.equal(params.turnId, turnId)
    respond({})
    complete('interrupted')
  } else if (id === 'permission' || id === 'persistent-only' || id === 'owned-worker' || id === 'outside-worker') {
    note('item/agentMessage/delta', { itemId: 'message', delta: result.decision })
    complete('completed')
  } else if (id === 'user-input' || id === 'mcp-elicit') {
    note('item/agentMessage/delta', { itemId: 'message', delta: JSON.stringify(result) })
    complete('completed')
  }
})
`

const claude = header + `
const flags = process.argv.slice(2)
const alternateAccount = process.env.DSH_TEST_CLAUDE_PROFILE === 'limited'
assert.ok(flags.includes('--permission-prompt-tool'))
assert.ok(flags.includes('stdio'))
assert.ok(!flags.includes('--permission-mode'))
assert.equal(flags[flags.indexOf('--permission-prompts') + 1], 'host')
const resume = flags.find(flag => flag.startsWith('--resume='))
const sessionId = (resume ?? flags.find(flag => flag.startsWith('--session-id='))).split('=')[1]
assert.match(sessionId, /^[a-f0-9-]{36}$/)
if (resume) assert.ok(existsSync('claude-history'))
let model = 'default'
let effort = 'default'
let contextMode
let steerRoot, steerCount = 0
const event = (type, fields) => send({ type, session_id: sessionId, ...fields })
const complete = () => event('result', { subtype: 'success' })
lines.on('line', line => {
  const { type, request_id, request, message, response, session_id, parent_tool_use_id, uuid } = JSON.parse(line)
  if (type === 'control_request') {
    const respond = response => send({ type: 'control_response', response: { subtype: 'success', request_id, response } })
    switch (request.subtype) {
      case 'initialize': return respond({
        current_permission_mode: existsSync('claude-plan') ? 'plan' : (existsSync('claude-auto') ? 'auto' : 'default'),
        models: [
          { value: 'default', displayName: 'Default', supportedEffortLevels: ['low', 'high'] },
          alternateAccount ? { value: 'light', displayName: 'Light' }
            : { value: 'smart', displayName: 'Smart', supportedEffortLevels: ['low', 'high'] },
        ],
        commands: [
          { name: 'team-onboarding', description: 'Onboard a team', argumentHint: '[task]' },
          { name: 'exit', description: 'Exit Claude' },
        ],
      })
      case 'set_permission_mode':
        assert.notEqual(request.mode, 'manual')
        return respond({ mode: request.mode })
      case 'set_model': model = request.model; return respond({})
      case 'get_context_usage':
        assert.equal(request.detail, 'summary')
        if (contextMode === 'silence') return
        return setTimeout(() => respond({ totalTokens: 777, rawMaxTokens: 200000, maxTokens: 170000 }), 35)
      case 'apply_flag_settings': effort = request.settings.effortLevel ?? 'default'; return respond({})
      case 'interrupt':
        assert.equal(request.cancel_queued, true)
        if (steerRoot) {
          assert.equal(steerCount, 1)
          respond({})
          complete()
          const task = { subtype: 'task_notification', task_id: 'steer-worker', status: 'completed' }
          event('system', { ...task, run_id: 'stale-run', status: 'failed' })
          event('system', { ...task, run_id: 'worker-run', session_id: 'foreign-session', status: 'failed' })
          return event('system', { ...task, run_id: 'worker-run' })
        }
        respond({})
        return complete()
    }
  } else if (type === 'user') {
    if (message.content.some(item => item.type === 'image')) {
      const last = message.content.at(-1)
      assert.deepEqual(last, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AQID' } })
      assert.ok(message.content.length === 1 || message.content[0].text === 'caption')
      return complete()
    }
    const [{ text }] = message.content
    if (text === 'steering with worker') {
      steerRoot = uuid
      event('system', { subtype: 'task_started', task_id: 'steer-worker', task_type: 'local_agent', run_id: 'worker-run' })
      return event('result', { subtype: 'success', result: 'not the parent result', parent_tool_use_id: 'worker-tool' })
    }
    if (text === 'local steering without echo') {
      assert.equal(session_id, sessionId)
      assert.equal(parent_tool_use_id, null)
      assert.match(steerRoot, /^[a-f0-9-]{36}$/)
      assert.match(uuid, /^[a-f0-9-]{36}$/)
      assert.notEqual(uuid, steerRoot)
      assert.deepEqual(message, { role: 'user', content: [{ type: 'text', text }] })
      steerCount++
      return
    }
    if (text === 'cancel') return
    if (text === 'missing model') {
      event('assistant', { error: 'model_not_found', apiErrorStatus: 404,
        message: { content: [{ type: 'text', text: 'Unknown model fixture-model' }] } })
      return event('result', { subtype: 'success', is_error: true })
    }
    if (text === 'execution failure') return event('result', { subtype: 'error_during_execution', errors: ['Login expired'] })
    if (text === 'empty failure') return event('result', { subtype: 'success', is_error: true })
    if (text === 'api retry sensitive') {
      event('system', { subtype: 'api_error', error: { message: 'Request rejected: Authorization: Bearer fixture-bearer x-api-key: fixture-key' } })
      return event('result', { subtype: 'success', is_error: true })
    }
    if (text === 'api retry failure') {
      event('system', { subtype: 'api_error', retryAttempt: 1, maxRetries: 3, error: { formatted: '401 OpenCode Go requires an API key' } })
      return event('result', { subtype: 'success', is_error: true })
    }
    if (text === 'api retry transcript') {
      const logDir = process.env.DSH_TEST_CLAUDE_LOG_DIR
      if (logDir) {
        setTimeout(() => {
          writeFileSync(join(logDir, sessionId + '.jsonl'),
            JSON.stringify({ type: 'system', subtype: 'api_error', uuid: 'r1', retryAttempt: 2, maxRetries: 10, error: { formatted: '401 OpenCode Go requires an API key' } }) + '\\n',
            { flag: 'a' })
        }, 120)
        return setTimeout(() => event('result', { subtype: 'success', is_error: true }), 1350)
      }
      return event('result', { subtype: 'success', is_error: true })
    }
    if (text.startsWith('context ')) {
      contextMode = text.slice('context '.length)
      event('system', { subtype: 'init', claude_code_version: contextMode === 'legacy' ? '2.1.300' : '2.1.316' })
      event('assistant', { message: { id: 'request', model: 'claude-actual', usage: {
        input_tokens: 30, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5,
      } } })
      event('assistant', { parent_tool_use_id: 'agent-call', message: { id: 'agent', model: 'other-model', usage: {
        input_tokens: 900, output_tokens: 900,
      } } })
      return event('result', { subtype: 'success', usage: { input_tokens: 120, output_tokens: 50 }, modelUsage:
        contextMode === 'reported' ? { alias: { canonicalModel: 'claude-actual', contextWindow: 100000 }, other: { contextWindow: 300000 } }
          : { other: { contextWindow: 300000 } },
      })
    }
    if (text === 'file activity') {
      event('assistant', { message: { content: [{ type: 'tool_use', id: 'file', name: 'Read', input: { file_path: 'notes.md', offset: 5 } }] } })
      event('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'file' }] } })
      return complete()
    }
    if (text === 'command output') {
      event('assistant', { message: { content: [
        { type: 'tool_use', id: 'shell', name: 'Bash', input: { command: 'echo fixture', env: { PRIVATE: 'do not pass through' } } },
      ] } })
      event('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'shell', content: 'not the split streams' }] },
        tool_use_result: { stdout: 'first\\n', stderr: 'second\\n', env: { PRIVATE: 'do not pass through' } } })
      return complete()
    }
    if (text === 'shell launch') {
      event('assistant', { message: { content: [
        { type:'tool_use', id:'job-call', name:'Bash', input:{ command:'fixture', run_in_background:true } },
      ] } })
      event('system', { subtype:'task_started', task_id:'job', task_type:'local_bash', tool_use_id:'job-call', run_id:'now' })
      event('user', { message:{ content:[{ type:'tool_result', tool_use_id:'job-call' }] },
        tool_use_result:{ backgroundTaskId:'job', stdout:'', stderr:'' } })
      return complete()
    }
    if (text === 'shell finish') {
      const task = { subtype:'task_notification', task_id:'job', run_id:'now' }
      event('system', { ...task, status:'failed', run_id:'previous' })
      event('system', { ...task, status:'failed', parent_tool_use_id:'other-agent' })
      event('system', { ...task, status:'completed' })
      event('system', { ...task, status:'failed' })
      return complete()
    }
    if (text === '/team-onboarding once' || text === '/team-onboarding twice') {
      const second = text.endsWith('twice')
      const task = (subtype, fields) => event('system', { subtype, ...fields })
      task('init', { terminal_slash_commands: ['exit'] })
      task('task_started', { task_id: 'shell', task_type: 'local_bash', description: 'Shell' })
      task('task_started', { task_id: 'native-a', task_type: 'local_agent', tool_use_id: 'agent-call', description: 'Alpha' })
      task('task_started', { task_id: 'native-b', task_type: 'in_process_teammate', description: 'Beta' })
      task('task_progress', { task_id: 'native-b', summary: 'Reviewing' })
      task('task_notification', { task_id: 'native-b', status: 'failed', summary: 'Beta failed' })
      event('assistant', { message: { content: [
        { type: 'tool_use', id: 'agent-call', name: 'Agent', input: { description: 'Alpha' } },
      ] } })
      event('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'agent-call' }] },
        tool_use_result: { status: 'completed', agentId: 'native-a', content: [{ type: 'text', text: 'Alpha found the answer' }] } })
      task('task_notification', { task_id: 'native-a', status: 'completed', summary: 'Alpha completed' })
      return event('result', { subtype: 'success', result: text, usage: {
        input_tokens: 30, output_tokens: second ? 5 : 8,
        cache_read_input_tokens: second ? 0 : 20, cache_creation_input_tokens: second ? 3 : 0,
      }, modelUsage: { smart: { outputTokens: 1000 } } })
    }
    if (text === 'permission') {
      return send({ type: 'control_request', request_id: 'permission', request: {
        subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool-1', input: { command: 'echo safe' },
      } })
    }
    if (text === 'ask-user') {
      return send({ type: 'control_request', request_id: 'ask-user', request: {
        subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tool-ask',
        input: {
          questions: [
            { question: 'Choose mode?', header: 'Mode', multiSelect: false,
              options: [
                { label: 'Fast', description: 'Quick', preview: 'mode=fast' },
                { label: 'Safe', description: 'Careful', preview: 'mode=safe' },
              ] },
            { question: 'Features?', header: 'Features', multiSelect: true,
              options: [{ label: 'Lint', description: 'Run linter' }, { label: 'Tests', description: 'Run suite' }] },
          ],
        },
      } })
    }
    if (text === 'mcp-elicit') {
      return send({ type: 'control_request', request_id: 'mcp-elicit', request: {
        subtype: 'elicitation', mcp_server_name: 'oauth', mode: 'url', url: 'https://example.test/auth',
        elicitation_id: 'url-1', message: 'Authorize in browser',
      } })
    }
    if (text === 'cancel-elicit') {
      send({ type: 'control_request', request_id: 'cancel-elicit', request: {
        subtype: 'can_use_tool', tool_name: 'AskUserQuestion', tool_use_id: 'tool-cancel',
        input: { questions: [{ question: 'Pick one?', header: 'One', multiSelect: false, options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }] },
      } })
      return setTimeout(() => {
        send({ type: 'control_cancel_request', request_id: 'cancel-elicit' })
        event('result', { subtype: 'success', result: 'cancelled-by-claude' })
      }, 40)
    }
    if (text === 'ordered progress') {
      const stream = eventData => event('stream_event', { event: eventData })
      const first = { type: 'text', text: 'Checking.' }
      const tool = { type: 'tool_use', id: 'read', name: 'Read', input: { file_path: 'notes.md' } }
      const last = { type: 'text', text: 'Done.' }
      stream({ type: 'message_start' })
      stream({ index: 0, delta: { type: 'text_delta', text: first.text } })
      stream({ type: 'content_block_start', index: 1, content_block: { ...tool, input: {} } })
      stream({ index: 2, delta: { type: 'text_delta', text: last.text } })
      event('assistant', { message: { content: [first, tool, last] } })
      event('user', { message: { content: [{ type: 'tool_result', tool_use_id: tool.id }] } })
      return complete()
    }
    if (text === 'file-tools-rich') {
      event('stream_event', { event: { type: 'message_start' } })
      event('stream_event', { event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } })
      event('stream_event', { event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Plan read.' } } })
      event('stream_event', { event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'r1', name: 'Read', input: {} } } })
      event('stream_event', { event: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"file_path":"notes.md","offset":2}' } } })
      event('stream_event', { event: { type: 'content_block_stop', index: 1 } })
      // Per-block assistant frames place every block at index 0; thinking must not duplicate and tool_use must keep input.
      event('assistant', { message: { content: [{ type: 'thinking', thinking: 'Plan read.' }] } })
      event('assistant', { message: { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'notes.md', offset: 2 } }] } })
      event('assistant', { message: { content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'notes.md', old_string: 'old', new_string: 'new' } }] } })
      event('assistant', { message: { content: [{ type: 'tool_use', id: 'r-fail', name: 'Read', input: { file_path: 'missing.md' } }] } })
      event('user', { message: { content: [
        { type: 'tool_result', tool_use_id: 'r1', content: '     2→hello\\n     3→world' },
        { type: 'tool_result', tool_use_id: 'e1', content: 'ok' },
        { type: 'tool_result', tool_use_id: 'r-fail', is_error: true, content: '<tool_use_error>ENOENT</tool_use_error>' },
      ] } })
      return complete()
    }
    if (text === 'edit-permission') {
      return send({ type: 'control_request', request_id: 'permission-edit', request: {
        subtype: 'can_use_tool', tool_name: 'Edit', tool_use_id: 'tool-edit-perm',
        input: { file_path: 'notes.md', old_string: 'before', new_string: 'after' },
        decision_reason: 'Editing workspace file',
      } })
    }
    if (['exit-plan', 'exit-plan-revise', 'exit-plan-without-write'].includes(text)) {
      const planPath = process.env.DSH_TEST_CLAUDE_PLAN_FILE || join(process.cwd(), '.claude', 'plans', 'demo.md')
      if (text !== 'exit-plan-without-write') {
        event('assistant', { message: { content: [{ type: 'tool_use', id: 'tool-write-plan', name: 'Write', input: { file_path: planPath } }] } })
        event('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'tool-write-plan' }] } })
      }
      return send({ type: 'control_request', request_id: 'exit-plan', request: {
        subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'tool-exit-plan',
        input: { allowedPrompts: [] },
      } })
    }
    writeFileSync('claude-history', text)
    event('stream_event', { event: { type: 'message_start' } })
    event('stream_event', { event: { delta: { type: 'thinking_delta', thinking: 'thinking' } } })
    event('stream_event', { event: { delta: { type: 'text_delta', text: model + '/' + effort + ': ' } } })
    event('stream_event', { event: { delta: { type: 'text_delta', text } } })
    event('assistant', { message: { content: [{ type: 'text', text }] } })
    complete()
  } else if (type === 'control_response' && response.request_id === 'permission') {
    if (response.response.behavior === 'allow') {
      assert.deepEqual(response.response.updatedInput, { command: 'echo safe' })
      assert.equal(response.response.toolUseID, 'tool-1')
    }
    event('result', { subtype: 'success', result: response.response.behavior })
  } else if (type === 'control_response' && response.request_id === 'permission-edit') {
    event('result', { subtype: 'success', result: response.response.behavior })
  } else if (type === 'control_response' && (response.request_id === 'ask-user' || response.request_id === 'mcp-elicit' || response.request_id === 'exit-plan')) {
    event('result', { subtype: 'success', result: JSON.stringify(response.response) })
  }
})
`

const oldPath = process.env.PATH
let cwd: string
before(() => {
  cwd = mkdtempSync(join(tmpdir(), 'dsh-direct-chat-engines-'))
  writeFileSync(join(cwd, 'codex'), codex, { mode: 0o700 })
  writeFileSync(join(cwd, 'claude'), claude, { mode: 0o700 })
  process.env.PATH = cwd + delimiter + oldPath
})
after(() => {
  if (oldPath === undefined) delete process.env.PATH
  else process.env.PATH = oldPath
  if (cwd) rmSync(cwd, { recursive: true, force: true })
})

type Event = Parameters<Parameters<typeof startCodex>[0]['emit']> | Parameters<Parameters<typeof startClaude>[0]['emit']>
type AvailableCommands = Extract<EngineUpdate, { sessionUpdate: 'available_commands_update' }>
type TextUpdate = Extract<EngineUpdate, { content: unknown }>
type ToolUpdate = Extract<EngineUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>

function defined<T>(value: T | undefined): T {
  assert.ok(value !== undefined, 'Expected a value')
  return value
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return typeof value === 'object' && value !== null
}

function field(value: unknown, key: PropertyKey): unknown {
  assert.ok(isRecord(value))
  return value[key]
}

function schemaProperty(elicitation: CliPromptEvents['elicitation'], name: string) {
  return field(field(elicitation.requestedSchema, 'properties'), name)
}

function isAvailableCommands(update: EngineUpdate): update is AvailableCommands {
  return update.sessionUpdate === 'available_commands_update'
}

function isTextUpdate(update: EngineUpdate): update is TextUpdate {
  return update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk'
}

function isToolUpdate(update: EngineUpdate): update is ToolUpdate {
  return update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
}

function collect() {
  const chunks: TextUpdate[] = []
  const permissions: PromiseWithResolvers<CliPromptEvents['permission']>[] = []
  const elicitations: PromiseWithResolvers<CliPromptEvents['elicitation']>[] = []
  const events: Event[] = []
  const emit = (...event: Event) => {
    events.push(event)
    const [type, data] = event
    if (type === 'permission') permissions.shift()?.resolve(data)
    else if (type === 'elicitation') elicitations.shift()?.resolve(data)
    else if (type === 'update' && isTextUpdate(data.update) && data.update.content.type === 'text') chunks.push(data.update)
  }
  return {
    emit,
    events,
    agentStates: () => events.flatMap(event => event[0] === 'agent' ? [[event[1].id, event[1].status]] : []),
    updates: () => events.filter(event => event[0] === 'update').map(([, data]) => data.update),
    nextPermission() {
      const result = Promise.withResolvers<CliPromptEvents['permission']>()
      permissions.push(result)
      return result.promise
    },
    nextElicitation() {
      const result = Promise.withResolvers<CliPromptEvents['elicitation']>()
      elicitations.push(result)
      return result.promise
    },
    text: () => chunks.splice(0).map(chunk => chunk.content.text).join(''),
  }
}

test('Codex DSH uses the shared provider for new and resumed threads and delegates model settings to its binding', {timeout:5000}, async t => {
  const env = {DSH_TEST_CODEX_DSH:'1',OPENAI_BASE_URL:'http://127.0.0.1:12000/v1',DSH_CODEX_API_KEY:'fixture-gateway-token'}
  let model = 'route:base'
  let effort = 'default'
  const effortOptions = [{value:'default',name:'Default'},{value:'adaptive',name:'Adaptive'}]
  const codexDsh: NonNullable<Parameters<typeof startCodex>[0]['codexDsh']> = {
    get model() { return model },
    models:[{id:'route:base',name:'Base'},{id:'route/vision',name:'Vision'}],
    get effort() { return {currentValue:effort,options:effortOptions} },
    get imageMimeTypes() { return model==='route/vision' ? ['image/png'] : [] },
    async setModel(value) { model = value; effort = 'default' },
    setEffort(value) { effort = value },
  }
  const output = collect()
  const open = (resumeId?: string) => startCodex({cwd,env,codexDsh,resumeId,emit:output.emit,signal:t.signal})
  const session = await open()
  t.after(() => session.close())
  assert.equal(session.modelProvider,'dsh-direct-chat')
  assert.equal(session.refreshModels,undefined)
  assert.equal(defined(session.capabilities).image,false)
  assert.deepEqual(defined(session.options.find(option=>option.id==='model')).options,[{value:'route:base',name:'Base'},{value:'route/vision',name:'Vision'}])
  assert.equal((await session.prompt('Start on DSH')).stopReason,'end_turn')
  const commands = defined(output.updates().find(isAvailableCommands)).availableCommands
  assert.ok(commands.some(command => command.name === 'compact'))
  await assert.rejects(session.prompt('/compact unexpected'), /does not accept arguments/)
  assert.deepEqual(await session.prompt('/compact'), { stopReason: 'end_turn' })
  await session.configure('model','route/vision')
  const options = await session.configure('reasoning_effort','adaptive')
  assert.equal(effort,'adaptive')
  assert.equal(defined(options.find(option=>option.id==='reasoning_effort')).currentValue,'adaptive')
  assert.deepEqual(session.capabilities.imageMimeTypes,['image/png'])
  assert.equal((await session.prompt('Image on DSH',[{type:'image',name:'fixture.png',mimeType:'image/png',data:'aW1hZ2U='}])).stopReason,'end_turn')
  await session.close()
  const resumed = await open(session.id)
  t.after(() => resumed.close())
  assert.equal(resumed.id,session.id)
  assert.equal(resumed.modelProvider,session.modelProvider)
  assert.equal(defined(resumed.options.find(option=>option.id==='reasoning_effort')).currentValue,'adaptive')
  assert.equal((await resumed.prompt('Resume on DSH')).stopReason,'end_turn')
})

test('Codex archives and restores native history with idempotent retries', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'archive-fixture')
  const { CODEX_HOME: savedHome } = process.env
  process.env.CODEX_HOME = directory
  t.after(() => {
    if (savedHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = savedHome
  })
  const remoteId = randomUUID()
  mkdirSync(join(directory, 'sessions'), { recursive: true })
  mkdirSync(join(directory, 'archived_sessions'))
  const file = join(directory, 'sessions', 'rollout-' + remoteId + '.jsonl')
  writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { cwd, source: 'cli' } }) + '\n')

  const options = { remoteId, cwd }
  const reason = new Error('Cancelled by caller')
  await assert.rejects(codexEngine.setArchived({ ...options, archived: true, signal: AbortSignal.abort(reason) }), reason)
  assert.equal((await codexEngine.history.list({ directory }))[0].archived, false)
  for (const archived of [true, true, false, false]) {
    await codexEngine.setArchived({ ...options, archived })
    const [thread] = await codexEngine.history.list({ directory })
    assert.equal(thread.remoteId, remoteId)
    assert.equal(thread.archived, archived)
  }
  const missing = { cwd, remoteId: randomUUID(), archived: true }
  await assert.rejects(codexEngine.setArchived(missing), /rejected thread\/archive/)
})

test('Codex displays the native default and preserves it until the user changes it', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'codex-effective-permissions')
  mkdirSync(directory)
  writeFileSync(join(directory, 'codex-auto-review'), '')
  const session = await startCodex({ cwd: directory, emit() {} })
  t.after(() => session.close())
  const mode = () => defined(session.options.find(option => option.id === 'mode'))
  assert.equal(mode().currentValue, 'auto-review')
  assert.equal(defined(mode().options.find(choice => choice.value === 'auto-review')).name, 'Approve for me')
  assert.equal((await session.prompt('use native settings')).stopReason, 'end_turn')
  await session.configure('mode', 'read-only')
  assert.equal(mode().currentValue, 'read-only')
  assert.equal((await session.prompt('use the selected settings')).stopReason, 'end_turn')
  await session.close()
  const resumed = await startCodex({ cwd: directory, resumeId: session.id, emit() {} })
  t.after(() => resumed.close())
  assert.equal(defined(resumed.options.find(option => option.id === 'mode')).currentValue, 'auto-review')
})

test('Codex distinguishes a native read-only sandbox with no approvals from full access', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'codex-read-only-permissions')
  mkdirSync(directory)
  writeFileSync(join(directory, 'codex-read-only'), '')
  const session = await startCodex({ cwd: directory, emit() {} })
  t.after(() => session.close())
  const mode = defined(session.options.find(option => option.id === 'mode'))
  assert.equal(defined(mode.options.find(choice => choice.value === mode.currentValue)).name, 'Read Only · No approvals')
  assert.equal((await session.prompt('use the read-only sandbox')).stopReason, 'end_turn')
})

test('Codex exposes a full access mode without sandbox or approval restrictions', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'codex-full-access')
  mkdirSync(directory)
  writeFileSync(join(directory, 'codex-full-access'), '')
  const session = await startCodex({ cwd: directory, emit() {} })
  t.after(() => session.close())
  const mode = () => defined(session.options.find(option => option.id === 'mode'))
  assert.equal(defined(mode().options.find(choice => choice.value === 'full-access')).name, 'Full Access')
  await session.configure('mode', 'full-access')
  assert.equal(mode().currentValue, 'full-access')
  assert.equal((await session.prompt('use full access')).stopReason, 'end_turn')
})

test('Claude displays native permission modes and confirms explicit changes', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'claude-effective-permissions')
  mkdirSync(directory)
  writeFileSync(join(directory, 'claude-auto'), '')
  const session = await startClaude({ cwd: directory, emit() {} })
  t.after(() => session.close())
  const mode = () => defined(session.options.find(option => option.id === 'mode'))
  assert.equal(mode().currentValue, 'auto')
  await session.configure('mode', 'acceptEdits')
  assert.equal(mode().currentValue, 'acceptEdits')
  await session.configure('mode', 'manual')
  assert.equal(mode().currentValue, 'manual')
})

test('Codex streams native subagent results and reports per-turn token deltas across a resume', { timeout: 7000 }, async t => {
  const output = collect()
  const opts = { cwd, emit: output.emit }
  const session = await startCodex(opts)
  t.after(() => session.close())
  assert.deepEqual(await session.prompt('delegate'), { stopReason: 'end_turn' })
  assert.deepEqual(output.events.filter(([type]) => type === 'agent').map(([, data]) => data), [
    { id: 'native-a', name: '/root/alpha', status: 'running' },
    { id: 'native-b', name: '/root/beta', status: 'running' },
    { id: 'native-a', name: '/root/alpha', status: 'completed', detail: 'Alpha found the answer' },
    { id: 'native-b', name: '/root/beta', status: 'failed', detail: 'Beta failed' },
  ])
  assert.ok(output.events.some(([type, data]) => type === 'update' &&
    data.update.sessionUpdate === 'usage_update' && data.update.used === 700 && data.update.size === 65536))
  assert.deepEqual(await session.prompt('replay usage'), { stopReason: 'end_turn' })
  await session.close()
  const resumed = await startCodex({ ...opts, resumeId: session.id })
  t.after(() => resumed.close())
  assert.deepEqual(await resumed.prompt('current usage'), { stopReason: 'end_turn' })
  assert.deepEqual(output.events.filter(([type]) => type === 'usage').map(([, data]) => data), [
    { outputTokens: 7, cacheReadTokens: 18, cacheWriteTokens: 5, inputTokens: 200,
      sessionTokens: { input: 200, output: 7, cacheRead: 18, total: 207 } },
    { sessionTokens: { input: 200, output: 7, cacheRead: 18, total: 207 } },
    { outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 100,
      sessionTokens: { input: 200, output: 905, cacheRead: 80, total: 1105 } },
  ])
  assert.deepEqual(output.events.filter(([type]) => type === 'turn_usage').map(([, data]) => data), [
    { totalTokens: 207, uncachedInputTokens: 177, outputTokens: 7, cacheReadTokens: 18, cacheWriteTokens: 5 },
    { totalTokens: 105, uncachedInputTokens: 100, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  ])
})

test('Codex advertises callable skills and supports mixed and image-only prompts on capable models', { timeout: 7000 }, async t => {
  const output = collect()
  const changed = Promise.withResolvers<void>()
  const session = await startCodex({ cwd, emit(...event) {
    output.emit(...event)
    const [type, data] = event
    if (type === 'update' && isAvailableCommands(data.update) && !data.update.availableCommands.some(command => command.name === 'verify')) changed.resolve()
  } })
  t.after(() => session.close())
  const commands = defined(output.updates().find(isAvailableCommands)).availableCommands
  assert.deepEqual(commands.map(command => command.name), ['compact', 'mcp', 'goal', 'review', 'verify'])
  assert.deepEqual(commands.at(-1), { name: 'verify', description: 'Verify the project' })
  assert.equal(defined(session.capabilities).image, true)
  const png: EngineMedia = { type: 'image', name: 'fixture.png', mimeType: 'image/png', data: 'aW1hZ2U=' }
  await assert.rejects(session.prompt('Unsupported', [{ ...png, mimeType: 'image/svg+xml' }]), /image format/)
  assert.equal((await session.prompt('/verify test', [png])).stopReason, 'end_turn')
  assert.equal((await session.prompt('', [png])).stopReason, 'end_turn')
  await session.configure('model', 'smart')
  assert.equal(defined(session.capabilities).image, undefined)
  await assert.rejects(session.prompt('Unsupported', [png]), /attachment type/)
  assert.equal((await session.prompt('/clear')).stopReason, 'end_turn')
  await session.prompt('skills changed')
  await changed.promise
  assert.equal((await session.prompt('/verify removed')).stopReason, 'end_turn')
})

test('Codex dispatches compact and inline review through native turns and handles failures and cancellation', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startCodex({ cwd, emit: output.emit })
  t.after(() => session.close())
  await assert.rejects(session.prompt('/compact extra'), /does not accept arguments/)
  await assert.rejects(session.prompt('/review base'), /one branch name/)
  await assert.rejects(session.prompt('/review commit --all'), /commit hash/)
  await assert.rejects(session.prompt('/review', [{ type: 'image', name: 'fixture.png', mimeType: 'image/png', data: 'aW1hZ2U=' }]), /does not accept attachments/)
  assert.deepEqual(await session.prompt('/compact'), { stopReason: 'end_turn' })
  await assert.rejects(session.prompt('/compact'), /context compaction failed/)
  const compact = session.prompt('/compact')
  assert.ok(session.steer)
  await assert.rejects(session.steer('follow-up during compaction'), { status: 409 })
  await session.cancel()
  assert.deepEqual(await compact, { stopReason: 'cancelled' })
  const states = output.updates().filter(isToolUpdate).filter(update => update.sessionUpdate === 'tool_call_update')
  assert.deepEqual(states.map(update => update.status), ['completed', 'failed'])

  assert.deepEqual(await session.prompt('/review'), { stopReason: 'end_turn' })
  assert.equal(output.text(), 'Fallback review text')
  for (const text of ['/review base origin/main', '/review commit d34db33f', '/review custom Check tests']) {
    assert.deepEqual(await session.prompt(text), { stopReason: 'end_turn' })
    assert.equal(output.text(), 'Native review text')
  }
  await assert.rejects(session.prompt('/review Review failure fixture'), /Codex review failed/)
})

test('Codex steers the identified turn and keeps using it after a rejected request', { timeout: 7000 }, async t => {
  const ready = Promise.withResolvers<void>()
  const output = collect()
  const session = await startCodex({ cwd, emit(...event) {
    output.emit(...event)
    const [type, data] = event
    if (type === 'update' && isTextUpdate(data.update) && data.update.content.text === 'Ready') ready.resolve()
  } })
  t.after(() => session.close())
  assert.equal(session.capabilities.steer, true)
  assert.ok(session.steer)
  await assert.rejects(session.steer('no active turn'), { status: 409 })
  const turn = session.prompt('steering fixture')
  await assert.rejects(session.steer('turn identity missing'), { status: 409 })
  await ready.promise
  await assert.rejects(session.steer('reject steering'), { status: 409 })
  await assert.rejects(session.steer('wrong acknowledgement'), /invalid steering acknowledgement/)
  await session.steer('Follow-up', [{ type: 'image', name: 'fixture.png', mimeType: 'image/png', data: 'aW1hZ2U=' }])
  assert.deepEqual(await turn, { stopReason: 'end_turn' })
  assert.equal(output.text(), 'Ready followed')
  await assert.rejects(session.steer('turn is finished'), { status: 409 })
})

function steeringOutput() {
  const output = collect()
  const ready = Promise.withResolvers<void>()
  return { ...output, ready: ready.promise, emit(...event: Event) {
    output.emit(...event)
    const [type, data] = event
    if (type === 'update' && isTextUpdate(data.update) && data.update.content.text === 'Ready') ready.resolve()
  } }
}

async function codexSteeringTurn(t: TestContext) {
  const output = steeringOutput()
  const adapter = await startCodex({ cwd, emit: output.emit, signal: t.signal })
  t.after(() => adapter.close())
  const live = createLiveSession({ id: 'steering-session', engine: 'codex', cwd, messages: [], createdAt: 0, updatedAt: 0 })
  const turnAdapter = live.adapter = { ...adapter, accountUsage: undefined }
  const done = Promise.withResolvers<unknown>()
  const turns = createSessionTurns({
    attachments: {
      stageAttachments: () => ({ attachments: [], references: [], media: [], discard() {} }),
      stageQueueItem: () => { throw Error('Unexpected queue staging') },
      discardQueueFiles() {}, queuedAttachments: () => [],
    },
    open: async () => turnAdapter, release() {}, releaseUnconfirmed() {}, requireWritable() {}, canDrain: () => false,
    resolvePrompt() {}, reviewArtifacts: () => [], refreshEngine: async () => {}, refreshAfterTurn() {}, scheduleRelease() {},
    prepareHistory() {}, shareSettledHistory() {}, save() {}, taskState() {}, broadcastGlobalStatus() {}, snapshot: () => ({}),
    emit() {}, finishActivity() {}, settlePendingQuestions: () => false,
    broadcast(_, type, data) {
      if (type === 'done' || type === 'error') done.resolve(data)
    },
  })
  await turns.startPrompt(live, 'steering with worker', [])
  await output.ready
  const item = { id: 'queued-steering', text: 'hold steering acknowledgement' }
  live.record.queue.push(item)
  return { adapter, done: done.promise, item, live, output, turns }
}

test('Codex accepts a late matching turn/start acknowledgement during settlement', { timeout: 7000 }, async t => {
  const output = steeringOutput()
  const session = await startCodex({ cwd, emit: output.emit, signal: t.signal })
  t.after(() => session.close())
  const turn = session.prompt('hold start acknowledgement')
  await output.ready
  await session.rename('fixture finish parent')
  assert.ok(session.steer)
  await assert.rejects(session.steer('completed turn'), { status: 409 })
  await session.rename('fixture release acknowledgement')
  assert.deepEqual(await turn, finished)
  assert.deepEqual(await session.prompt('next turn'), finished)
})

test('Codex retires a missing start reply after matching completion, ignoring it during the next turn', {timeout:4000}, async t => {
  const output = steeringOutput()
  const session = await startCodex({ cwd, emit:output.emit, signal:t.signal })
  t.after(()=>session.close())
  const first = session.prompt('hold start acknowledgement')
  await output.ready
  await session.rename('fixture finish parent')
  assert.deepEqual(await first, finished)
  const second = session.prompt('steering fixture')
  await session.rename('fixture release acknowledgement')
  await session.steer!('Follow-up', [{type:'image',name:'fixture.png',mimeType:'image/png',data:'aW1hZ2U='}])
  assert.deepEqual(await second, finished)
})

test('Codex cancellation settles an interrupted turn even without a start reply', {timeout:4000}, async t => {
  const output = steeringOutput()
  const session = await startCodex({ cwd, emit:output.emit, signal:t.signal })
  t.after(()=>session.close())
  const first = session.prompt('hold start acknowledgement')
  await output.ready
  await session.cancel()
  assert.deepEqual(await first, {stopReason:'cancelled'})
  assert.deepEqual(await session.prompt('next turn'), finished)
})

test('Codex can implement a completed plan whose turn/start reply never arrived', {timeout:4000}, async t => {
  const directory = join(cwd, 'codex-plan-ack')
  mkdirSync(directory)
  const output = collect()
  const session = await startCodex({cwd:directory, emit:output.emit, signal:t.signal})
  t.after(()=>session.close())
  await session.configure('mode','plan')
  const request = output.nextElicitation()
  const pending = session.prompt('plan-hold-start')
  const plan = await request
  session.elicit(plan.id,{action:'accept',content:{decision:'implement'}})
  assert.deepEqual(await pending,finished)
  assert.match(output.text(),/Implemented plan\./)
  await session.rename('fixture release acknowledgement')
  assert.deepEqual(await session.prompt('next turn'),finished)
})

for (const outcome of ['late acknowledgement', 'cancel before acknowledgement', 'missing acknowledgement'] as const) {
  test(`Codex steering settlement: ${outcome}`, { timeout: 16_000 }, async t => {
    const { adapter, done, item, live, output, turns } = await codexSteeringTurn(t)
    const attempt = turns.runSteer(live, [{ text: item.text, item }], true)
    const cancelled = outcome === 'cancel before acknowledgement'
    const rejected = outcome === 'late acknowledgement' ? undefined : assert.rejects(attempt, { code: 'steering_unconfirmed' })
    // Wait for dispatch before delivering parent completion or interrupt on the same wire.
    assert.ok(live.steering)
    await live.steering.dispatched
    if (cancelled) await turns.cancelTurn(live)
    else {
      await adapter.rename('fixture finish parent')
      while (!live.turn?.settling) await delay(5, undefined, { signal: t.signal })
      assert.equal(live.busy, true)
      assert.deepEqual(live.record.queue, [item])
      assert.deepEqual(live.record.messages.map(row => row.text), ['steering with worker'])
    }
    if (rejected) await rejected
    else {
      await adapter.rename('fixture release acknowledgement')
      await attempt
    }
    assert.deepEqual(await done, { stopReason: cancelled ? 'cancelled' : 'end_turn' })
    assert.equal(live.busy, false)
    assert.equal(live.steering, null)
    if (rejected) await adapter.rename('fixture release acknowledgement')
    assert.deepEqual(live.record.queue, rejected ? [item] : [])
    assert.equal(live.queuePaused, Boolean(rejected))
    assert.deepEqual(live.record.messages.map(row => row.text), rejected
      ? ['steering with worker'] : ['steering with worker', item.text])
    await adapter.rename('fixture finish worker')
    assert.deepEqual(output.agentStates(), [['steer-worker', 'running'], ['steer-worker', 'completed']])
    assert.deepEqual(await adapter.prompt('next turn'), finished)
  })
}

test('Claude writes steering locally without an echo and cancels queued input without settling the worker', { timeout: 7000 }, async t => {
  const output = collect()
  const workerDone = Promise.withResolvers<void>()
  const session = await startClaude({ cwd, signal: t.signal, emit(...event) {
    output.emit(...event)
    if (event[0] === 'agent' && event[1].status === 'completed') workerDone.resolve()
  } })
  t.after(() => session.close())
  assert.ok(session.steer)
  await assert.rejects(session.steer('no active turn'), { status: 409 })
  const turn = session.prompt('steering with worker')
  await session.steer('local steering without echo')
  await session.cancel()
  assert.deepEqual(await turn, { stopReason: 'cancelled' })
  await workerDone.promise
  assert.deepEqual(output.agentStates(), [['steer-worker', 'running'], ['steer-worker', 'completed']])
  assert.equal(output.text(), '')
  await assert.rejects(session.steer('cancelled turn'), { status: 409 })
  assert.deepEqual(await session.prompt('next turn'), finished)
})

test('Codex dispatches read-only MCP status and gated paused goals without model turns or secret fields', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startCodex({ cwd, emit: output.emit })
  t.after(() => session.close())
  assert.equal(session.capabilities.goal, true)
  await session.prompt('/mcp')
  const status=output.text()
  assert.match(status,/first · connected · bearerToken · 1 tools/)
  assert.match(status,/second · disabled/)
  assert.doesNotMatch(status,/fixture-.*-secret/)
  await session.prompt('/goal')
  assert.match(output.text(),/No goal is set/)
  await session.prompt('/goal set Temporary fixture objective')
  assert.match(output.text(),/Goal \(paused\).*Temporary fixture objective/s)
  await session.prompt('/goal pause')
  assert.match(output.text(),/Goal \(paused\)/)
  await session.prompt('/goal clear')
  assert.match(output.text(),/Goal cleared/)
  await assert.rejects(session.prompt('/goal resume'), /Automatic execution is not available/)
  await session.close()

  const disabledCwd=mkdtempSync(join(cwd,'disabled-'))
  writeFileSync(join(disabledCwd,'codex-goals-disabled'),'')
  const disabled=await startCodex({ cwd: disabledCwd, emit: output.emit })
  t.after(() => disabled.close())
  assert.equal(disabled.capabilities.goal, undefined)
  const commands=defined(output.updates().findLast(isAvailableCommands)).availableCommands
  assert.ok(!commands.some(command=>command.name==='goal'))
  await assert.rejects(disabled.prompt('/goal'), /goals are disabled/)
})

test('Codex maps native rate-limit fields and sends rename without opening a model thread', async () => {
  await codexEngine.rename({ remoteId: randomUUID(), title: 'Native fixture name' })
  await assert.rejects(codexEngine.rename({ remoteId: 'title', title: 'Native fixture name' }), /native Codex session ID/)
  const usage=await codexEngine.accountUsage({})
  assert.deepEqual(JSON.parse(JSON.stringify(usage)), { status:'available', limits:[
    {label:'Codex 5h',poolId:'codex',poolLabel:'Codex',windowLabel:'5h',usedPercent:21,resetsAt:1_800_000_000_000},
    {label:'Codex 7d',poolId:'codex',poolLabel:'Codex',windowLabel:'7d',usedPercent:30},
    {label:'Codex 30d',poolId:'partner',poolLabel:'Codex',windowLabel:'30d',usedPercent:87},
  ] })
})

test('Codex inspects composer options without resume and reports native writer conflicts safely', { timeout: 7000 }, async () => {
  const remoteId = randomUUID()
  const configuration = await codexEngine.inspect({remoteId,cwd,savedOptions:[
    {id:'model',currentValue:'smart'}, {id:'reasoning_effort',currentValue:'high'},
  ]})
  assert.deepEqual(configuration.options.map(({id,currentValue})=>[id,currentValue]),[['model','smart'],['reasoning_effort','high'],['mode','cli-default']])
  const configured = await codexEngine.inspect({ remoteId, cwd, savedOptions: [{ id: 'mode', currentValue: 'auto-review' }] })
  assert.equal(defined(configured.options.find(option => option.id === 'mode')).currentValue, 'auto-review')
  const fullAccess = await codexEngine.inspect({ remoteId, cwd, savedOptions: [{ id: 'mode', currentValue: 'full-access' }] })
  assert.equal(defined(fullAccess.options.find(option => option.id === 'mode')).currentValue, 'full-access')
  assert.equal(configuration.capabilities.image,undefined)
  assert.ok(configuration.commands.some(command=>command.name==='verify'))
  await assert.rejects(codexEngine.start({resumeId:remoteId,cwd,emit(){}}), error => {
    assert.ok(error instanceof Error)
    assert.equal(field(error, 'status'),409)
    assert.equal(field(error, 'code'),'codex_session_in_use')
    assert.match(error.message,/open in another process/)
    assert.doesNotMatch(error.message,/fixture-secret/)
    return true
  })
  await assert.rejects(codexEngine.start({resumeId:remoteId,cwd:join(cwd,'missing'),emit(){}}), {code:'codex_workspace_missing'})
})

test('Codex resume and inspection use the selected account catalog when the recorded model is unavailable', { timeout: 7000 }, async t => {
  writeFileSync(join(cwd, 'codex-history'), 'fixture previous turn')
  const env = { DSH_TEST_CODEX_PROFILE: 'limited' }
  const session = await startCodex({ cwd, env, resumeId: 'native-codex-thread', switchingAccount: true, emit() {} })
  t.after(() => session.close())
  const choices = (option: string) => defined(session.options.find(item => item.id === option))
  assert.deepEqual(choices('model').options.map(option => option.value), ['limited'])
  assert.equal(choices('model').currentValue, 'limited')
  assert.equal(choices('reasoning_effort').currentValue, 'medium')
  await assert.rejects(session.configure('model', 'fast'), /Invalid chat configuration/)
  const inspected = await inspectCodexThread({ cwd, env, remoteId: randomUUID(), model: 'fast', effort: 'low' })
  assert.deepEqual(inspected.options[0].options.map(option => option.value), ['limited'])
  assert.equal(inspected.options[0].currentValue, 'limited')
})

test('Claude Code exposes the resumed account native model choices', { timeout: 7000 }, async t => {
  writeFileSync(join(cwd, 'claude-history'), 'fixture previous turn')
  const options = { cwd, env: { DSH_TEST_CLAUDE_PROFILE: 'limited' },
    resumeId: randomUUID(), emit() {} }
  const session = await startClaude(options)
  t.after(() => session.close())
  assert.deepEqual(session.options[0].options.map(option => option.value), ['default', 'light'])
  await assert.rejects(session.configure('model', 'smart'), /Invalid chat configuration/)
})

test('Claude exposes CLI errors per turn without emitting synthetic assistant text', async t => {
  const output = collect()
  const session = await startClaude({ cwd, emit: output.emit })
  t.after(() => session.close())
  await assert.rejects(session.prompt('missing model'), /404.*model_not_found.*fixture-model/)
  await assert.rejects(session.prompt('execution failure'), { message: 'Login expired' })
  await assert.rejects(session.prompt('empty failure'), { message: 'Claude Code turn failed' })
  assert.equal(output.text(), '')
  await assert.rejects(session.prompt('api retry failure'), /401 OpenCode Go requires an API key/)
  assert.match(output.updates().filter(isTextUpdate).filter(update => update.sessionUpdate === 'agent_thought_chunk').map(update => update.content.text).join(''),
    /\[API retry 1\/3\] 401 OpenCode Go requires an API key/)
  assert.ok(output.events.some(([type, d]) => type === 'retry' && d.attempt === 1 && d.maxAttempts === 3))
  assert.equal(output.updates().filter(update => update.sessionUpdate === 'agent_message_chunk').length, 0)
  await assert.rejects(session.prompt('api retry sensitive'), error => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /\[redacted\]/)
    assert.doesNotMatch(error.message, /fixture-bearer|fixture-key/)
    return true
  })
  assert.doesNotMatch(JSON.stringify(output.events), /fixture-bearer|fixture-key/)
})

test('Claude tails live api_error retries from the native session transcript when stdout stays silent', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'claude-retry-tail')
  const configDir = join(directory, 'claude-cfg')
  const logDir = join(configDir, 'projects', directory.replace(/[^A-Za-z0-9-]/g, '-'))
  mkdirSync(logDir, { recursive: true })
  const output = collect()
  const session = await startClaude({
    cwd: directory, emit: output.emit, signal: t.signal,
    env: { CLAUDE_CONFIG_DIR: configDir, DSH_TEST_CLAUDE_LOG_DIR: logDir },
  })
  t.after(() => session.close())
  await assert.rejects(session.prompt('api retry transcript'), /401 OpenCode Go requires an API key/)
  assert.ok(output.events.some(([type, d]) => type === 'retry' && d.attempt === 2 && d.maxAttempts === 10 && /OpenCode Go/.test(d.detail)))
})

test('Claude can prompt when the native transcript location cannot be scanned', async t => {
  const directory = join(cwd, 'claude-retry-unavailable')
  mkdirSync(directory)
  writeFileSync(join(directory, 'projects'), '')
  const output = collect()
  const session = await startClaude({ cwd: directory, emit: output.emit, signal: t.signal,
    env: { CLAUDE_CONFIG_DIR: directory } })
  t.after(() => session.close())
  assert.deepEqual(await session.prompt('hello'), finished)
  assert.match(output.text(), /hello/)
})

test('Claude sends supported images with and without a caption', { timeout: 7000 }, async t => {
  const session = await startClaude({ cwd, emit() {} })
  t.after(() => session.close())
  assert.ok(defined(session.capabilities).image)
  assert.equal(session.capabilities.steer, true)
  assert.equal(typeof session.steer, 'function')
  const image: EngineMedia = { type:'image', name:'fixture.png', mimeType:'image/png', data:'AQID' }
  for(const caption of ['', 'caption']) {
    assert.equal((await session.prompt(caption,[image])).stopReason,'end_turn')
  }
  await assert.rejects(session.prompt('caption',[{...image,mimeType:'image/svg+xml'}]))
})

test('Claude advertises native commands, reports agent results and reads the result usage for each turn', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startClaude({ cwd, emit: output.emit })
  t.after(() => session.close())
  assert.deepEqual((await session.prompt('/team-onboarding once')).stopReason, 'end_turn')
  assert.equal(output.text(), '/team-onboarding once')
  const commands = defined(output.updates().findLast(isAvailableCommands)).availableCommands
  assert.deepEqual(commands, [{ name: 'team-onboarding', description: 'Onboard a team', input: { hint: '[task]' } }])
  assert.deepEqual(output.events.filter(([type]) => type === 'agent').map(([, data]) => data), [
    { id: 'native-a', name: 'Alpha', status: 'running' },
    { id: 'native-b', name: 'Beta', status: 'running' },
    { id: 'native-b', name: 'Beta', status: 'running', detail: 'Reviewing' },
    { id: 'native-b', name: 'Beta', status: 'failed', detail: 'Beta failed' },
    { id: 'native-a', name: 'Alpha', status: 'completed', detail: 'Alpha found the answer' },
  ])
  assert.deepEqual((await session.prompt('/team-onboarding twice')).stopReason, 'end_turn')
  assert.deepEqual(output.events.filter(([type]) => type === 'usage').map(([, data]) => data), [
    { outputTokens: 8, cacheReadTokens: 20, cacheWriteTokens: 0, inputTokens: 50 },
    { outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 3, inputTokens: 33 },
  ])
  assert.deepEqual(output.events.filter(([type]) => type === 'turn_usage').map(([, data]) => data), [
    { totalTokens: 58, uncachedInputTokens: 30, outputTokens: 8, cacheReadTokens: 20, cacheWriteTokens: 0 },
    { totalTokens: 38, uncachedInputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 3 },
  ])
})

test('Claude distinguishes the latest context request from turn totals and treats summary as optional', { timeout: 7000 }, async t => {
  const output = collect()
  const summary = Promise.withResolvers<Extract<EngineUpdate, { sessionUpdate: 'usage_update' }>>()
  const session = await startClaude({ cwd, emit(...event) {
    output.emit(...event)
    const [type, data] = event
    if (type === 'update' && data.update.sessionUpdate === 'usage_update' && data.update.size === 200000) summary.resolve(data.update)
  } })
  t.after(() => session.close())
  const usages = () => output.events.filter(([type]) => type === 'usage').map(([, data]) => data)
  const contexts = () => output.updates().filter(update => update.sessionUpdate === 'usage_update')

  await session.prompt('context reported')
  assert.deepEqual(usages().at(-1), { inputTokens: 120, outputTokens: 50, contextUsed: 65, contextSize: 100000 })
  await session.prompt('context summary')
  assert.deepEqual(usages().at(-1), { inputTokens: 120, outputTokens: 50, contextUsed: 65 })
  assert.deepEqual(await summary.promise, { sessionUpdate: 'usage_update', used: 65, size: 200000 })

  // A model switch fences off a pending summary from the previous model.
  await session.prompt('context summary')
  await session.configure('model', 'smart')
  await session.prompt('context legacy')
  assert.deepEqual(await session.context(), {
    source: 'lastRequest', model: 'claude-actual', used: 65, size: undefined,
    requestTokens: { input: 55, output: 10, cacheRead: 20, cacheWrite: 5 },
  })
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(contexts().filter(update => update.size === 200000).length, 1)

  // An unresponsive optional request expires without closing the conversation.
  await session.prompt('context silence')
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal((await session.prompt('context reported')).stopReason, 'end_turn')
})

test('Codex offers one-time approval for its own subagent and declines another thread', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startCodex({ cwd, emit: output.emit })
  t.after(() => session.close())
  const request = output.nextPermission()
  const turn = session.prompt('owned-worker')
  const { toolCall, options } = await request
  assert.equal(toolCall.title, 'echo worker')
  assert.deepEqual(options.map(option => option.kind), ['allow_once', 'reject_once'])
  session.approve(toolCall.toolCallId, options[0].optionId)
  assert.deepEqual(await turn, { stopReason: 'end_turn' })
  assert.equal(output.text(), 'accept')
  const unexpected = output.nextPermission().then(() => assert.fail('Approval was offered for another thread'))
  assert.deepEqual(await Promise.race([session.prompt('outside-worker'), unexpected]), { stopReason: 'end_turn' })
  assert.equal(output.text(), 'decline')
})

const finished = { stopReason: 'end_turn' }

test('Codex streams native commentary before the five commands and the final answer after them', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startCodex({ cwd, emit: output.emit })
  t.after(() => session.close())
  assert.deepEqual(await session.prompt('ordered progress'), finished)
  const updates = output.updates().filter(update =>
    ['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate))
  assert.deepEqual(updates.map(update => {
    if (isToolUpdate(update) && update.toolCallId) return [update.toolCallId, update.status]
    assert.ok(isTextUpdate(update))
    return [update.messageId, update.phase, update.content.text]
  }), [
    ['progress', 'commentary', 'Checking.'],
    ...Array.from({ length: 5 }, (_, i) => [['read-' + i, 'in_progress'], ['read-' + i, 'completed']]).flat(),
    ['answer', 'final_answer', 'Done.'],
  ])
})

test('Claude publishes streamed tool starts before later text and fills in input details', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startClaude({ cwd, emit: output.emit })
  t.after(() => session.close())
  assert.deepEqual(await session.prompt('ordered progress'), finished)
  const updates = output.updates().filter(update =>
    ['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate))
  assert.deepEqual(updates.map(update => isTextUpdate(update) ? update.content.text
    : [update.sessionUpdate, field(update, 'toolCallId'), field(update, 'status'), field(update, 'locations')]), [
    'Checking.',
    ['tool_call', 'read', 'in_progress', undefined],
    'Done.',
    ['tool_call_update', 'read', undefined, [{ path: 'notes.md' }]],
    ['tool_call_update', 'read', 'completed', undefined],
  ])
})

test('Codex streams only tracked tool output and finishes with the native exit code', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startCodex({ cwd, emit: output.emit, signal: t.signal })
  t.after(() => session.close())
  await session.prompt('command output')
  const tools = output.updates().filter(isToolUpdate).filter(update => update.toolCallId === 'shell')
  assert.deepEqual(tools.map(tool => field(tool, 'execution')), [
    { command: 'echo fixture' },
    { command: 'echo fixture', output: 'first\n' },
    { command: 'echo fixture', output: 'first\n', input: 'test input\n' },
    { command: 'echo fixture', input: 'test input\n', output: 'first\nsecond\n' },
    { command: 'echo fixture', input: 'test input\n', output: 'first\nsecond\n', exitCode: 7 },
  ])
  assert.equal(defined(tools.at(-1)).status, 'failed')
  assert.equal(JSON.stringify(output.events).includes('do not pass through'), false)
  assert.equal(JSON.stringify(output.events).includes('unrelated output'), false)
  assert.equal(JSON.stringify(output.events).includes('app server process output'), false)
})

test('Claude keeps a linked background shell active across turns until its own notification', { timeout:7000 }, async t => {
  const output = collect()
  const session = await startClaude({ cwd, emit:output.emit, signal:t.signal })
  t.after(() => session.close())
  const tools = () => output.updates().filter(isToolUpdate).filter(update => update.toolCallId === 'job-call')
  await session.prompt('shell launch')
  assert.equal(defined(tools().at(-1)).status, 'in_progress')
  await session.prompt('shell finish')
  assert.deepEqual(tools().map(tool => tool.status), ['in_progress','in_progress','completed'])
  assert.equal(output.events.some(([type]) => type === 'agent'), false)
})

test('Claude turns Bash results into separate streams without inferring an exit code', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startClaude({ cwd, emit: output.emit, signal: t.signal })
  t.after(() => session.close())
  await session.prompt('command output')
  const tools = output.updates().filter(isToolUpdate).filter(update => update.toolCallId === 'shell')
  assert.deepEqual(tools.map(tool => field(tool, 'execution')), [
    { command: 'echo fixture' },
    { command: 'echo fixture', stdout: 'first\n', stderr: 'second\n' },
  ])
  assert.equal(defined(tools.at(-1)).status, 'completed')
  assert.equal(JSON.stringify(output.events).includes('do not pass through'), false)
})

const engines: [string, typeof startCodex | typeof startClaude][] = [['codex', startCodex], ['claude', startClaude]]
for (const [engine, start] of engines) {
  test(`${engine} publishes native file tool locations`, { timeout: 7000 }, async t => {
    const output = collect()
    const session = await start({ cwd, emit: output.emit })
    t.after(() => session.close())
    assert.deepEqual(await session.prompt('file activity'), finished)
    const updates = output.updates().filter(isToolUpdate)
    const started = updates[0]
    assert.equal(started?.kind, engine === 'codex' ? 'write' : 'read')
    assert.deepEqual(field(started, 'locations'), [engine === 'codex' ? { path: 'notes.md' } : { path: 'notes.md', line: 5 }])
    if (engine === 'codex') {
      const read = defined(updates.findLast(update => update.toolCallId === 'read'))
      assert.equal(read.kind, 'read')
      assert.deepEqual(field(read, 'locations'), [{ path: join(cwd, 'docs/notes.md') }])
      assert.equal(read.status, 'completed')
    }
  })

  test(`${engine} selects model and effort, streams once, cancels, and resumes`, { timeout: 7000 }, async t => {
    const output = collect()
    const opts = { cwd, emit: output.emit }
    const session = await start(opts)
    t.after(() => session.close())
    await session.configure('model', 'smart')
    await session.configure('reasoning_effort', 'high')
    const prompt = '--first line\nquotes :)'
    assert.deepEqual(await session.prompt(prompt), finished)
    assert.equal(output.text(), 'thinkingsmart/high: ' + prompt)
    const pending = session.prompt('cancel')
    await session.cancel()
    assert.deepEqual(await pending, { stopReason: 'cancelled' })
    if (engine === 'claude') await session.configure('reasoning_effort', 'default')
    assert.deepEqual(await session.prompt('after cancel'), finished)
    assert.equal(output.text(), 'thinkingsmart/' + (engine === 'claude' ? 'default' : 'high') + ': after cancel')
    await session.close()
    const resumed = await start({ ...opts, resumeId: session.id })
    t.after(() => resumed.close())
    assert.equal(resumed.id, session.id)
    assert.deepEqual(await resumed.prompt('next turn'), finished)
    assert.ok(output.text().endsWith(': next turn'))
  })

  test(`${engine} supports explicit approval and rejection without persistent grants`, { timeout: 7000 }, async t => {
    const output = collect()
    const session = await start({ cwd, emit: output.emit })
    t.after(() => session.close())
    for (const approve of [true, false]) {
      const request = output.nextPermission()
      const turn = session.prompt('permission')
      const { toolCall, options } = await request
      assert.equal(toolCall.title, 'echo safe')
      assert.deepEqual(options.map(option => option.kind), ['allow_once', 'reject_once'])
      assert.throws(() => session.approve(toolCall.toolCallId, 'always'), /Invalid permission decision/)
      session.approve(toolCall.toolCallId, options[approve ? 0 : 1].optionId)
      assert.deepEqual(await turn, finished)
      assert.equal(output.text(), engine === 'codex' ? (approve ? 'accept' : 'decline') : (approve ? 'allow' : 'deny'))
      assert.throws(() => session.approve(toolCall.toolCallId, 'allow-once'), /expired/)
    }
    if (engine === 'codex') {
      assert.deepEqual(await session.prompt('persistent-only'), finished)
      assert.equal(output.text(), 'decline')
    }
  })
}

test('Codex handles requestUserInput, MCP elicitation, and serverRequest/resolved', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startCodex({ cwd, emit: output.emit, signal: t.signal })
  t.after(() => session.close())

  const req1 = output.nextElicitation()
  const turn1 = session.prompt('user-input')
  const el1 = await req1
  assert.equal(el1.mode, 'form')
  assert.equal(field(schemaProperty(el1, 'scope'), 'header'), 'Scope')
  assert.equal(field(schemaProperty(el1, 'scope_other'), 'type'), 'string')
  session.elicit(el1.id, { action: 'accept', content: { scope_other: 'Custom area', note: 'Keep fast' } })
  assert.deepEqual(await turn1, finished)
  assert.deepEqual(JSON.parse(output.text()), {
    answers: { scope: { answers: ['Custom area'] }, note: { answers: ['Keep fast'] } },
  })
  assert.throws(() => session.elicit(el1.id, { action: 'accept', content: {} }), /expired/)

  const req2 = output.nextElicitation()
  const turn2 = session.prompt('mcp-elicit')
  const el2 = await req2
  assert.equal(el2.serverName, 'github')
  session.elicit(el2.id, { action: 'accept', content: { label: 'ci-bot' } })
  assert.deepEqual(await turn2, finished)
  assert.deepEqual(JSON.parse(output.text()), { action: 'accept', content: { label: 'ci-bot' }, _meta: null })

  const req3 = output.nextElicitation()
  const turn3 = session.prompt('resolved-elicit')
  const el3 = await req3
  assert.deepEqual(await turn3, finished)
  assert.equal(output.text(), 'resolved-by-server')
  assert.ok(output.events.some(([type, data]) => type === 'elicitation_resolved' && data.id === el3.id))
  assert.throws(() => session.elicit(el3.id, { action: 'decline' }), /expired/)
})

test('Claude handles AskUserQuestion, control elicitation, and control_cancel_request', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startClaude({ cwd, emit: output.emit, signal: t.signal })
  t.after(() => session.close())

  const req1 = output.nextElicitation()
  const turn1 = session.prompt('ask-user')
  const el1 = await req1
  assert.equal(el1.mode, 'form')
  const mode = schemaProperty(el1, 'q1')
  assert.equal(field(mode, 'header'), 'Mode')
  assert.equal(field(field(field(mode, 'oneOf'), 1), 'preview'), 'mode=safe')
  assert.equal(field(schemaProperty(el1, 'q2'), 'type'), 'array')
  session.elicit(el1.id, { action: 'accept', content: { q1: 'Safe', q2: ['Lint', 'Tests'], q2_other: 'Docs' } })
  assert.deepEqual(await turn1, finished)
  const decision: unknown = JSON.parse(output.text())
  assert.equal(field(decision, 'behavior'), 'allow')
  assert.equal(field(decision, 'toolUseID'), 'tool-ask')
  const updatedInput = field(decision, 'updatedInput')
  assert.deepEqual(field(updatedInput, 'answers'), {
    'Choose mode?': 'Safe',
    'Features?': 'Lint, Tests, Docs',
  })
  assert.deepEqual(field(updatedInput, 'annotations'), {
    'Choose mode?': { preview: 'mode=safe' },
    'Features?': { notes: 'Docs' },
  })

  const req2 = output.nextElicitation()
  const turn2 = session.prompt('mcp-elicit')
  const el2 = await req2
  assert.equal(el2.mode, 'url')
  assert.equal(el2.url, 'https://example.test/auth')
  assert.equal(el2.serverName, 'oauth')
  session.elicit(el2.id, { action: 'accept', content: {} })
  assert.deepEqual(await turn2, finished)
  assert.deepEqual(JSON.parse(output.text()), { action: 'accept', content: {} })

  const req3 = output.nextElicitation()
  const turn3 = session.prompt('cancel-elicit')
  const el3 = await req3
  assert.deepEqual(await turn3, finished)
  assert.equal(output.text(), 'cancelled-by-claude')
  assert.ok(output.events.some(([type, data]) => type === 'elicitation_resolved' && data.id === el3.id))
  assert.throws(() => session.elicit(el3.id, { action: 'decline' }), /expired/)
})

test('Claude ExitPlanMode surfaces plan text and supports approve and revise feedback', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'claude-exit-plan')
  mkdirSync(join(directory, '.claude', 'plans'), { recursive: true })
  writeFileSync(join(directory, '.claude', 'plans', 'demo.md'), '# Demo Plan\n1. Build module\n')
  const output = collect()
  const session = await startClaude({ cwd: directory, emit: output.emit, signal: t.signal })
  t.after(() => session.close())

  const reqApprove = output.nextElicitation()
  const turnApprove = session.prompt('exit-plan')
  const elApprove = await reqApprove
  assert.equal(field(schemaProperty(elApprove, 'decision'), 'description'), '# Demo Plan\n1. Build module')
  session.elicit(elApprove.id, { action: 'accept', content: { decision: 'approve' } })
  assert.deepEqual(await turnApprove, finished)
  const allowDecision: unknown = JSON.parse(output.text())
  assert.equal(field(allowDecision, 'behavior'), 'allow')
  assert.equal(field(allowDecision, 'toolUseID'), 'tool-exit-plan')

  const reqRevise = output.nextElicitation()
  const turnRevise = session.prompt('exit-plan-revise')
  const elRevise = await reqRevise
  session.elicit(elRevise.id, { action: 'accept', content: { decision: 'revise', decision_other: 'Use SQLite' } })
  assert.deepEqual(await turnRevise, finished)
  const denyDecision: unknown = JSON.parse(output.text())
  assert.equal(field(denyDecision, 'behavior'), 'deny')
  const message = field(denyDecision, 'message')
  assert.ok(typeof message === 'string')
  assert.match(message, /Use SQLite/)

  const reqNoWrite = output.nextElicitation()
  const turnNoWrite = session.prompt('exit-plan-without-write')
  const elNoWrite = await reqNoWrite
  assert.equal(field(schemaProperty(elNoWrite, 'decision'), 'description'), undefined)
  session.elicit(elNoWrite.id, { action: 'decline' })
  await turnNoWrite
})

test('Claude plan review honors the isolated config directory and rejects symlink escapes', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'claude-isolated-plan')
  const configDir = join(directory, 'account')
  const planDir = join(configDir, 'plans')
  const planFile = join(planDir, 'demo.md')
  const outside = join(directory, 'outside.md')
  mkdirSync(planDir, { recursive: true })
  writeFileSync(planFile, '# Isolated plan')
  writeFileSync(outside, '# Outside plan directory')
  const output = collect()
  const session = await startClaude({ cwd: directory, emit: output.emit, signal: t.signal,
    env: { CLAUDE_CONFIG_DIR: configDir, DSH_TEST_CLAUDE_PLAN_FILE: planFile } })
  t.after(() => session.close())

  async function review() {
    const question = output.nextElicitation()
    const turn = session.prompt('exit-plan')
    const elicitation = await question
    session.elicit(elicitation.id, { action: 'decline' })
    await turn
    return field(schemaProperty(elicitation, 'decision'), 'description')
  }

  assert.equal(await review(), '# Isolated plan')
  rmSync(planFile)
  symlinkSync(outside, planFile)
  assert.equal(await review(), undefined)
})

test('Codex Plan mode outputs unstreamed plan and confirms implementation switch', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'codex-plan-confirm')
  mkdirSync(directory)
  writeFileSync(join(directory, 'codex-auto-review'), '')
  const output = collect()
  const session = await startCodex({ cwd: directory, emit: output.emit, signal: t.signal })
  t.after(() => session.close())

  await session.configure('mode', 'plan')
  assert.equal(defined(session.options.find(option => option.id === 'mode')).currentValue, 'plan')

  const reqStay = output.nextElicitation()
  const turnStay = session.prompt('plan-stay')
  const elStay = await reqStay
  assert.equal(elStay.planText, '# Plan\n1. Build feature')
  assert.equal(field(field(field(schemaProperty(elStay, 'decision'), 'oneOf'), 0), 'const'), 'implement')
  session.elicit(elStay.id, { action: 'accept', content: { decision: 'stay' } })
  assert.deepEqual(await turnStay, finished)
  assert.match(output.text(), /# Plan\n1\. Build feature/)
  assert.equal(defined(session.options.find(option => option.id === 'mode')).currentValue, 'plan')

  const reqImplement = output.nextElicitation()
  const turnImplement = session.prompt('plan-only')
  const elImplement = await reqImplement
  const reqRevised = output.nextElicitation()
  session.elicit(elImplement.id, { action: 'accept', content: { decision: 'stay', decision_other: 'Revise the plan.' } })
  const elRevised = await reqRevised
  assert.notEqual(elRevised.id, elImplement.id)
  assert.equal(elRevised.planText, '# Revised plan')
  session.elicit(elRevised.id, { action: 'accept', content: { decision: 'implement' } })
  assert.deepEqual(await turnImplement, finished)
  assert.equal(defined(session.options.find(option => option.id === 'mode')).currentValue, 'auto-review')
  assert.match(output.text(), /Implemented plan\./)
})


test('Codex Stop during the plan mode update prevents the implementation turn', { timeout: 7000 }, async t => {
  const directory = join(cwd, 'codex-plan-cancel')
  mkdirSync(directory)
  writeFileSync(join(directory, 'codex-plan-delay'), '')
  const output = collect()
  const session = await startCodex({ cwd: directory, emit: output.emit, signal: t.signal })
  t.after(() => session.close())
  await session.configure('mode', 'plan')
  const request = output.nextElicitation()
  const turn = session.prompt('plan-only')
  const plan = await request
  session.elicit(plan.id, { action: 'accept', content: { decision: 'implement' } })
  while (!existsSync(join(directory, 'codex-plan-switching')) && !t.signal.aborted) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await session.cancel()
  writeFileSync(join(directory, 'codex-plan-release'), '')
  assert.deepEqual(await turn, { stopReason: 'cancelled' })
  assert.equal(existsSync(join(directory, 'codex-plan-implemented')), false)
})

test('Claude streams structured Read/Edit/error updates and attaches diffs on file edit permissions', { timeout: 7000 }, async t => {
  const output = collect()
  const session = await startClaude({ cwd, emit: output.emit, signal: t.signal })
  t.after(() => session.close())

  assert.deepEqual(await session.prompt('file-tools-rich'), finished)
  const updates = output.updates()
  assert.equal(updates.filter(isTextUpdate).filter(u => u.sessionUpdate === 'agent_thought_chunk').map(u => u.content.text).join(''), 'Plan read.')
  const tools = updates.filter(isToolUpdate)
  const readUpdates = tools.filter(u => u.toolCallId === 'r1')
  assert.deepEqual(field(readUpdates[1], 'locations'), [{ path: 'notes.md', line: 2 }])
  const readDone = readUpdates.at(-1)
  assert.deepEqual(field(readDone, 'read'), {
    label: 'notes.md',
    lines: [{ number: 2, text: 'hello' }, { number: 3, text: 'world' }],
    totalLines: 3,
  })
  const editStart = tools.find(u => u.toolCallId === 'e1')
  assert.deepEqual(field(editStart, 'diffs'), [{ path: 'notes.md', oldText: 'old', newText: 'new' }])
  const readFail = tools.findLast(u => u.toolCallId === 'r-fail')
  assert.equal(readFail?.status, 'failed')
  assert.equal(field(readFail, 'error'), 'ENOENT')

  const nextPerm = output.nextPermission()
  const permTurn = session.prompt('edit-permission')
  const perm = await nextPerm
  assert.equal(perm.toolCall.kind, 'edit')
  assert.deepEqual(perm.toolCall.locations, [{ path: 'notes.md' }])
  assert.deepEqual(perm.toolCall.diffs, [{ path: 'notes.md', oldText: 'before', newText: 'after' }])
  session.approve(perm.toolCall.toolCallId, 'allow-once')
  assert.deepEqual(await permTurn, finished)
})
