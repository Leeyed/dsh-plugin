import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { EngineUpdate } from '../engines/types.mjs'
import { claudeAdapter } from '../server/claude-driver.mjs'
import { approvalPrompt, elicitationPrompt } from '../server/cli-prompts.mjs'
import { CANCELLED, cliTurnSession, type CliTurn } from '../server/cli-turn-session.mjs'

const id = 'claude-fixture'

function fixture(t: TestContext, overrides: Pick<Parameters<typeof claudeAdapter>[1], 'claudeDsh' | 'claudeModel'> = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'direct-chat-claude-driver-'))
  const requests: [string, Record<string, unknown> | undefined, number | undefined][] = []
  const frames: unknown[] = []
  const responses = new Map<string, unknown>()
  const updates: EngineUpdate[] = []
  const chunks: [string, string][] = []
  let getTurn: () => CliTurn | undefined = () => undefined
  const approvals = approvalPrompt(() => {})
  const elicitations = elicitationPrompt(() => {})
  const driver = claudeAdapter({
    async request(method, params, timeout) {
      requests.push([method, params, timeout])
      return responses.get(method)
    },
    send: frame => frames.push(frame),
  }, {
    ...overrides, id, cwd, env: { HOME: cwd, CLAUDE_CONFIG_DIR: cwd },
    approvals, elicitations, getTurn: () => getTurn(), beginContinuation: () => session.beginContinuation(), emit() {},
    publish: update => updates.push(update),
    update(type, text) { if (typeof text === 'string' && text) chunks.push([type, text]) },
  })
  const session = cliTurnSession(driver, async () => {}, () => {
    approvals.clear()
    elicitations.clear()
  })
  getTurn = session.getTurn
  t.after(async () => {
    await session.commands.close()
    rmdirSync(cwd)
  })
  return { driver, ...session, requests, frames, responses, updates, chunks }
}

test('Claude keeps a shell receipt without task_started until a matching late notification', async t => {
  const { driver, commands, updates } = fixture(t)
  await driver.start()
  const pending = commands.prompt('launch')
  driver.onMessage({ type:'assistant', message:{content:[{type:'tool_use',name:'Bash',id:'call',input:{command:'fixture'}}]} })
  driver.onMessage({ type:'user', message:{content:[{type:'tool_result',tool_use_id:'call'}]}, tool_use_result:{backgroundTaskId:'job'} })
  driver.onMessage({ type:'result', subtype:'success' })
  await pending
  const notice = {type:'system',subtype:'task_notification',task_id:'job',status:'completed'}
  driver.onMessage({...notice,tool_use_id:'other'})
  driver.onMessage({...notice,session_id:'other'})
  const statuses = () => updates.flatMap(u => u.sessionUpdate === 'tool_call_update' ? [u.status] : [])
  assert.deepEqual(statuses(),['in_progress'])
  driver.onMessage(notice)
  driver.onMessage(notice)
  assert.deepEqual(statuses(),['in_progress','completed'])
})

test('Claude accepts a native continuation only for its own completed job and never resends the prompt', async t => {
  const {driver,commands,getTurn,chunks,frames} = fixture(t)
  const results:Promise<{stopReason:string}>[]=[]
  commands.onContinuation(result=>{results.push(result);return true})
  await driver.start()
  const init = {type:'system',subtype:'init',session_id:id}
  const done = {type:'result',session_id:id,subtype:'success'}
  const task = {type:'system',session_id:id,task_id:'job',run_id:'run'}
  const pending = commands.prompt('launch')
  driver.onMessage({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id:'call',input:{command:'fixture'}}]}})
  driver.onMessage({...task,subtype:'task_started',task_type:'local_bash',tool_use_id:'call'})
  driver.onMessage({...done,result:'waiting'})
  await pending
  driver.onMessage({...task,subtype:'task_notification',run_id:'other',status:'completed'})
  driver.onMessage(init)
  assert.equal(getTurn(),undefined)
  driver.onMessage({...task,subtype:'task_updated',patch:{status:'completed'}})
  driver.onMessage({...task,subtype:'task_notification',status:'completed'})
  driver.onMessage({...init,session_id:'foreign'})
  driver.onMessage({...init,parent_tool_use_id:'nested'})
  assert.equal(getTurn(),undefined)
  driver.onMessage(init)
  assert.ok(getTurn())
  driver.onMessage({...done,result:'woke up'})
  assert.deepEqual(await results[0],{stopReason:'end_turn'})
  driver.onMessage(init)
  assert.equal(getTurn(),undefined)
  assert.equal(results.length,1)
  assert.equal(frames.length,1)
  assert.deepEqual(chunks.map(row=>row[1]),['waiting','woke up'])
})

test('Claude tracks a native wake while a permission change awaits acknowledgement', async t => {
  const {driver,commands,getTurn,responses,chunks,frames} = fixture(t)
  const results: Promise<{stopReason:string}>[] = []
  commands.onContinuation(result=>{ results.push(result); return true })
  await driver.start()
  const pending = commands.prompt('launch')
  const task = {type:'system',session_id:id,task_id:'job',run_id:'run'}
  driver.onMessage({type:'assistant',message:{content:[{type:'tool_use',name:'Bash',id:'call',input:{command:'fixture'}}]}})
  driver.onMessage({...task,subtype:'task_started',task_type:'local_bash',tool_use_id:'call'})
  driver.onMessage({type:'result',session_id:id,subtype:'success',result:'waiting'})
  await pending
  const control = Promise.withResolvers<{mode:string}>()
  responses.set('set_permission_mode',control.promise)
  const configuring = commands.configure('mode','plan')
  driver.onMessage({...task,subtype:'task_notification',status:'completed'})
  driver.onMessage({type:'system',subtype:'init',session_id:id})
  control.resolve({mode:'plan'})
  await configuring
  assert.ok(getTurn())
  await assert.rejects(commands.prompt('race'), /busy/)
  driver.onMessage({type:'result',session_id:id,subtype:'success',result:'resumed'})
  assert.deepEqual(await Promise.all(results),[{stopReason:'end_turn'}])
  assert.deepEqual(chunks.map(row=>row[1]),['waiting','resumed'])
  assert.equal(frames.length,1)
})

test('Claude driver publishes native commands and permissions and resets incompatible effort before changing models', async t => {
  const { driver, commands, requests, responses, updates } = fixture(t)
  responses.set('initialize', {
    current_permission_mode: 'plan',
    commands: [{ name: 'compact' }, { name: 'model', argumentHint: 'alias' }, { name: 7 }],
    models: [{ value: 'default', supportsEffort: true }, { value: 'fast', displayName: 'Fast' }],
  })
  assert.equal(await driver.start(), id)
  assert.equal(driver.options().find(option => option.id === 'mode')?.currentValue, 'plan')
  assert.deepEqual(driver.options().find(option => option.id === 'reasoning_effort')?.options.map(choice => choice.value),
    ['default', 'low', 'medium', 'high'])
  assert.deepEqual(updates[0], { sessionUpdate: 'available_commands_update', availableCommands: [
    { name: 'compact', description: '' }, { name: 'model', description: '', input: { hint: 'alias' } },
  ] })

  driver.onMessage({ type: 'system', subtype: 'init', session_id: 'other', permissionMode: 'auto' })
  driver.onMessage({ type: 'system', subtype: 'init', session_id: id, permissionMode: 'default',
    mcp_servers: [{ name: 'fixture' }], terminal_slash_commands: ['model'] })
  assert.deepEqual(updates.slice(1).map(update => update.sessionUpdate), ['config_option_update', 'available_commands_update'])
  assert.equal(driver.options().find(option => option.id === 'mode')?.currentValue, 'manual')
  assert.deepEqual(updates.at(-1), { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: '' }] })
  assert.equal(driver.mcpStatus(), '- **fixture**: unknown')

  await commands.configure('reasoning_effort', 'high')
  await commands.configure('model', 'fast')
  responses.set('set_permission_mode', { mode: 'plan' })
  await commands.configure('mode', 'plan')
  responses.set('set_permission_mode', { mode: 'default' })
  await commands.configure('mode', 'manual')
  assert.deepEqual(requests, [
    ['initialize', undefined, undefined],
    ['apply_flag_settings', { settings: { effortLevel: 'high' } }, undefined],
    ['apply_flag_settings', { settings: { effortLevel: null } }, undefined],
    ['set_model', { model: 'fast' }, undefined],
    ['set_permission_mode', { mode: 'plan' }, undefined],
    ['set_permission_mode', { mode: 'default' }, undefined],
  ])
  assert.equal(driver.options().some(option => option.id === 'reasoning_effort'), false)
})

test('Claude driver routes media and steering to the active turn, ignoring unrelated results', async t => {
  const { driver, commands, frames, requests, chunks, getTurn } = fixture(t)
  await driver.start()
  const first = commands.prompt('first', [{ type: 'image', name: 'fixture.png', mimeType: 'image/png', data: 'dGVzdA==' }])
  await commands.steer!('follow up')
  assert.deepEqual(frames.map(frame => {
    assert.ok(frame && typeof frame === 'object' && 'uuid' in frame && typeof frame.uuid === 'string')
    const { uuid, ...rest } = frame
    return rest
  }), [
    { type: 'user', session_id: id, parent_tool_use_id: null, message: { role: 'user', content: [
      { type: 'text', text: 'first' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'dGVzdA==' } },
    ] } },
    { type: 'user', session_id: id, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'follow up' }] } },
  ])
  driver.onMessage({ type: 'result', subtype: 'success', session_id: 'other', result: 'foreign' })
  driver.onMessage({ type: 'result', subtype: 'success', session_id: id, parent_tool_use_id: 'child', result: 'child' })
  assert.equal(getTurn()?.finished, undefined)
  driver.onMessage({ type: 'result', subtype: 'success', session_id: id, result: 'final' })
  assert.deepEqual(await first, { stopReason: 'end_turn' })
  assert.deepEqual(chunks, [['agent_message_chunk', 'final']])

  const second = commands.prompt('second')
  await commands.cancel()
  await commands.cancel()
  await assert.rejects(commands.steer!('too late'), { status: 409 })
  driver.onMessage({ type: 'result', subtype: 'success', session_id: id, result: 'after cancel' })
  assert.deepEqual(await second, CANCELLED)
  assert.deepEqual(requests.filter(([method]) => method === 'interrupt'), [['interrupt', { cancel_queued: true }, undefined]])
  assert.deepEqual(chunks, [['agent_message_chunk', 'final']])
})

test('Claude driver delegates DSH model and effort to the bridge and blocks their slash commands', async t => {
  const selected: string[] = []
  const bridge = {
    model: 'routed',
    models: [{ id: 'routed', name: 'Routed', routeMode: 'converted' }, { id: 'next', name: 'Next' }],
    effort: { currentValue: 'low', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
    imageMimeTypes: ['image/jpeg'],
    async setModel(value: string) { selected.push(value); this.model = value },
    setEffort(value: string) { selected.push(value); this.effort.currentValue = value },
  }
  const { driver, commands, responses, requests, frames, updates } = fixture(t, { claudeModel: bridge.model, claudeDsh: bridge })
  responses.set('initialize', { models: [{ value: 'native' }], commands: [{ name: 'model' }, { name: 'effort' }, { name: 'compact' }] })
  await driver.start()
  assert.deepEqual(driver.options()[0].options, [{ value: 'routed', name: 'Routed', routeMode: 'converted' }, { value: 'next', name: 'Next' }])
  assert.deepEqual(driver.capabilities, { steer: true, image: true, imageMimeTypes: ['image/jpeg'] })
  assert.deepEqual(updates[0], { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: '' }] })
  await commands.configure('model', 'next')
  await commands.configure('reasoning_effort', 'high')
  assert.deepEqual(selected, ['next', 'high'])
  assert.deepEqual(driver.options().slice(0, 2).map(option => option.currentValue), ['next', 'high'])
  await assert.rejects(commands.prompt('/Model native'), /session model menu/)
  await assert.rejects(commands.steer!('/effort low'), /session model menu/)
  assert.deepEqual(requests, [['initialize', undefined, undefined]])
  assert.deepEqual(frames, [])
})
