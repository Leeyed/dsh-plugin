import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexControlRequests } from '../server/codex-control-requests.mts'

type Options = Parameters<typeof codexControlRequests>[0]

function fixture(ownsSubagent: Options['ownsSubagent'] = async () => false) {
  const turn = { id: 'turn', cancelled: false, finished: false, items: new Map<string, unknown>() }
  let current = turn
  const sent: Record<string, unknown>[] = []
  const approvals: Parameters<Options['approvals']['ask']>[] = []
  const elicitations: Parameters<Options['elicitations']['ask']>[] = []
  const lookups: unknown[] = []
  const subagentItems = new Map<string, unknown>()
  const handle = codexControlRequests({
    send: frame => { sent.push(frame) },
    getTurn: () => current,
    getThreadId: () => 'root',
    ownsSubagent(id) { lookups.push(id); return ownsSubagent(id) },
    getSubagentItems: () => subagentItems,
    approvals: { ask: (...prompt) => { approvals.push(prompt) } },
    elicitations: { ask: (...prompt) => { elicitations.push(prompt) } },
  })
  return { turn, handle, sent, approvals, elicitations, lookups, subagentItems, replaceTurn: () => { current = { ...turn } } }
}

const commandApproval = 'item/commandExecution/requestApproval'
const fileApproval = 'item/fileChange/requestApproval'
const userInput = 'item/tool/requestUserInput'
const mcpElicitation = 'mcpServer/elicitation/request'

test('Codex prompts for an owned subagent using its item and declines a foreign thread', async () => {
  const f = fixture(async id => id === 'child')
  const params = { threadId: 'child', turnId: 'child-turn', itemId: 'file', availableDecisions: ['accept', 'cancel'] }
  f.subagentItems.set('file', { changes: [{ path: 'a.txt' }, { path: 'b.txt' }] })

  await f.handle({ id: 1, method: fileApproval, params }, f.turn)
  assert.deepEqual(f.sent, [])
  assert.equal(f.approvals.length, 1)
  const [id, prompt, answer] = f.approvals[0]
  assert.equal(id, 1)
  assert.deepEqual(prompt, {
    title: 'Apply file changes to a.txt, b.txt',
    rawInput: { command: undefined, paths: ['a.txt', 'b.txt'], cwd: undefined, reason: undefined,
      grantRoot: undefined, network: undefined, permissions: undefined },
  })
  answer(false)

  await f.handle({ id: 2, method: fileApproval, params: { ...params, threadId: 'foreign' } }, f.turn)
  assert.deepEqual(f.lookups, ['child', 'foreign'])
  assert.equal(f.approvals.length, 1)
  assert.deepEqual(f.sent, [{ id: 1, result: { decision: 'cancel' } }, { id: 2, result: { decision: 'cancel' } }])
})

for (const state of ['cancelled', 'finished', 'replaced'] as const) {
  test(`Codex declines approval when the turn is ${state} during the ownership lookup`, async () => {
    const ownership = Promise.withResolvers<boolean>()
    const f = fixture(() => ownership.promise)
    const handled = f.handle({ id: 0, method: commandApproval, params: { threadId: 'child', command: 'test' } }, f.turn)
    assert.deepEqual(f.lookups, ['child'])
    assert.deepEqual(f.sent, [])
    assert.deepEqual(f.approvals, [])

    if (state === 'replaced') f.replaceTurn()
    else f.turn[state] = true
    ownership.resolve(true)
    await handled

    assert.deepEqual(f.approvals, [])
    assert.deepEqual(f.sent, [{ id: 0, result: { decision: 'decline' } }])
  })
}

test('Codex preserves unsupported, stale, and permissions request responses without prompting', async () => {
  const f = fixture()
  const params = { threadId: 'root', turnId: 'stale', command: 'test', questions: [{ id: 'q' }] }
  await f.handle({ id: 1, method: 'unsupported' }, f.turn)
  await f.handle({ id: 2, method: commandApproval, params }, f.turn)
  await f.handle({ id: 3, method: userInput, params }, f.turn)
  await f.handle({ id: 4, method: mcpElicitation, params }, f.turn)
  await f.handle({ id: 5, method: 'item/permissions/requestApproval' })
  await f.handle({ id: 6, method: commandApproval, params: { ...params, threadId: 'child', availableDecisions: ['cancel'] } }, f.turn)

  assert.deepEqual(f.sent, [
    { id: 1, error: { code: -32601, message: 'Unsupported app-server request' } },
    { id: 2, result: { decision: 'decline' } },
    { id: 3, result: { answers: {} } },
    { id: 4, result: { action: 'decline', content: null, _meta: null } },
    { id: 5, result: { permissions: {}, scope: 'turn' } },
    { id: 6, result: { decision: 'cancel' } },
  ])
  assert.deepEqual(f.approvals, [])
  assert.deepEqual(f.elicitations, [])
  assert.deepEqual(f.lookups, [])
})

test('Codex routes current root elicitations and permits MCP requests with no turn ID', async () => {
  const f = fixture()
  await f.handle({ id: 1, method: userInput, params: {
    threadId: 'root', turnId: 'turn', questions: [{ id: 'q', question: 'Which one?' }],
  } }, f.turn)
  await f.handle({ id: 2, method: mcpElicitation, params: { threadId: 'root', message: 'Continue?' } }, f.turn)
  assert.equal(f.elicitations.length, 2)
  assert.equal(f.elicitations[0][1].message, 'Which one?')
  assert.equal(f.elicitations[1][1].message, 'Continue?')
  f.elicitations[0][2]({ action: 'accept', content: { q: 'one' } })
  f.elicitations[1][2]({ action: 'accept' })
  assert.deepEqual(f.sent, [
    { id: 1, result: { answers: { q: { answers: ['one'] } } } },
    { id: 2, result: { action: 'accept', content: {}, _meta: null } },
  ])
})
