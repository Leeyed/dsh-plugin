import assert from 'node:assert/strict'
import test from 'node:test'
import { codexAdapter } from '../server/codex-driver.mjs'
import { approvalPrompt, elicitationPrompt } from '../server/cli-prompts.mjs'
import { cliTurnSession, type CliTurn } from '../server/cli-turn-session.mjs'

test('Codex refreshes the active provider without changing selections or losing the last complete catalog', async () => {
  let phase = 'initial'
  const delayed = Promise.withResolvers<unknown>()
  const driver = codexAdapter({
    async request(method, params, timeout) {
      if (method === 'thread/start') return {thread:{id:'thread'}, model:'original', modelProvider:'fixture', reasoningEffort:'low'}
      if (method !== 'model/list') return {data:[]}
      assert.equal(params?.modelProvider, 'fixture')
      if (phase !== 'initial') assert.equal(timeout, 5000)
      if (phase === 'empty') return {data:[]}
      if (phase === 'delayed') return delayed.promise
      if (phase === 'failed') {
        if (params?.cursor) throw Error('timeout')
        return {data:[{model:'partial'}],nextCursor:'next'}
      }
      if (phase === 'updated') return {data:[{model:'new',inputModalities:['text']}]}
      return {data:[{model:'old'}, {model:'original', inputModalities:['image'], supportedReasoningEfforts:[{reasoningEffort:'low'}]}]}
    }, send() {}, async close() {},
  }, {
    cwd:'/fixture', update(){}, publish(){}, getTurn:()=>undefined, emit(){},
    approvals:approvalPrompt(()=>{}), elicitations:elicitationPrompt(()=>{}),
  })
  await driver.start()
  const before = driver.options()
  assert.ok(driver.refreshModels)
  for (phase of ['failed','empty']) {
    await assert.rejects(driver.refreshModels())
    assert.deepEqual(driver.options(),before)
  }
  phase = 'updated'
  await driver.refreshModels()
  assert.deepEqual(driver.options()[0].options.map(choice=>choice.value),['new','original'])
  assert.deepEqual(driver.options().map(o=>o.currentValue),before.map(o=>o.currentValue))
  assert.equal(driver.capabilities.image,true)
  phase = 'delayed'
  const refreshing = driver.refreshModels()
  await driver.configure('model','new')
  delayed.resolve({data:[{model:'newer'}]})
  await refreshing
  assert.equal(driver.options()[0].currentValue,'new')
  assert.deepEqual(driver.options()[0].options.map(choice=>choice.value),['newer','new'])
})

test('Codex settles only the matching turn of a known child after the parent stops', async () => {
  const events: string[] = []
  const driver = codexAdapter({
    async request(method: string) {
      if (method === 'thread/start') return {thread:{id:'parent'},model:'native'}
      return {data:[]}
    },
    send() {}, async close() {},
  }, {
    cwd:'/fixture', update(){}, publish(){}, getTurn:()=>undefined,
    emit(...args){ if (args[0]==='agent') events.push(`${args[1].id}:${args[1].status}`) },
    approvals:approvalPrompt(()=>{}), elicitations:elicitationPrompt(()=>{}),
  })
  await driver.start()
  driver.onMessage({method:'item/completed',params:{threadId:'parent',item:{type:'collabAgentToolCall',
    agentsStates:{child:{status:'pendingInit'}}}}})
  const turn = (threadId:string,id:string,status:string) => driver.onMessage({
    method:status==='inProgress'?'turn/started':'turn/completed', params:{threadId,turn:{id,status}},
  })
  turn('other','x','inProgress')
  turn('other','x','completed')
  turn('child','one','inProgress')
  turn('child','one','completed')
  turn('child','two','inProgress')
  turn('child','one','completed')
  turn('child','two','failed')
  turn('child','three','inProgress')
  turn('child','three','interrupted')
  assert.deepEqual(events,['child:queued','child:running','child:completed','child:running','child:failed','child:running','child:interrupted'])
})

for (const scenario of ['started', 'completed', 'unrelated completions'] as const) {
test(`Codex validates the start acknowledgement against the stream: ${scenario}`, async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const started = Promise.withResolvers<unknown>()
  let getTurn: () => CliTurn | undefined = () => undefined
  let closes = 0
  let wait: AbortSignal | undefined
  const wire = {
    async request(method: string, _params?: unknown, _timeout?: number, signal?: AbortSignal) {
      if (method === 'thread/start') return { thread: { id: 'thread' }, model: 'native' }
      if (method === 'turn/start') {
        wait = signal
        return started.promise
      }
      if (method === 'initialize') return {}
      return { data: [] }
    },
    send() {}, async close() { closes++ },
  }
  const driver = codexAdapter(wire, {
    cwd: '/fixture', update() {}, publish() {}, emit() {}, getTurn: () => getTurn(),
    approvals: approvalPrompt(() => {}), elicitations: elicitationPrompt(() => {}),
  })
  const session = cliTurnSession(driver, wire.close, () => {})
  getTurn = session.getTurn
  assert.equal(await driver.start(), 'thread')
  const pending = session.commands.prompt('hello')
  const complete = (threadId: string, id: string, status = 'completed', turnId = id) => driver.onMessage({
    method: 'turn/completed', params: { threadId, turnId, turn: { id, status } },
  })
  complete('thread','event-id')
  driver.onMessage({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'event-id' } } })
  if (scenario === 'unrelated completions') {
    complete('other','event-id')
    complete('thread','old')
    complete('thread','old','completed','event-id')
    complete('thread','event-id','inProgress')
    t.mock.timers.tick(1000)
    assert.equal(wait?.aborted, false)
    assert.ok(!getTurn()?.finished)
  }
  if (scenario === 'completed') complete('thread','event-id')
  started.resolve({ turn: { id: 'different-id' } })
  await assert.rejects(pending, /Codex returned an invalid turn/)
  assert.equal(closes, 1)
  assert.equal(getTurn(), undefined)
})
}
