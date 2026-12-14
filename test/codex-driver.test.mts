import assert from 'node:assert/strict'
import test from 'node:test'
import { codexAdapter } from '../server/codex-driver.mjs'
import { approvalPrompt, elicitationPrompt } from '../server/cli-prompts.mjs'
import { cliTurnSession, type CliTurn } from '../server/cli-turn-session.mjs'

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

test('Codex refuses a start acknowledgement for a different turn than the stream', async () => {
  const started = Promise.withResolvers<unknown>()
  let getTurn: () => CliTurn | undefined = () => undefined
  let closes = 0
  const wire = {
    async request(method: string) {
      if (method === 'thread/start') return { thread: { id: 'thread' }, model: 'native' }
      if (method === 'turn/start') return started.promise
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
  driver.onMessage({ method: 'turn/started', params: { threadId: 'thread', turn: { id: 'event-id' } } })
  started.resolve({ turn: { id: 'different-id' } })
  await assert.rejects(pending, /Codex returned an invalid turn/)
  assert.equal(closes, 1)
  assert.equal(getTurn(), undefined)
})
