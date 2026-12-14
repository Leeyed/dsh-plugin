import assert from 'node:assert/strict'
import { test } from 'node:test'
import { terminalResumeCommand as commandFor } from '../server/terminal-resume.mjs'
import type { TerminalResumeArgs } from '../engines/types.mjs'
import { createEngineRegistry } from '../registry.mjs'

const registry = createEngineRegistry()
type RecordView = Parameters<typeof commandFor>[1] & {engine: string}
type Overrides = Parameters<typeof commandFor>[3]
const terminalResumeCommand = (r: RecordView, profile: string, overrides?: Overrides) => commandFor(registry.get(r.engine), r, profile, overrides)

const record = { engine: 'codex', id: 'web-id', remoteId: '01234567-1234-1234-1234-123456789abc', previousRemoteIds: ['old-id'] }

test('terminal command addresses the current native thread and its provider', () => {
  assert.equal(terminalResumeCommand(record, 'default'), `codex resume ${record.remoteId}`)
  assert.equal(terminalResumeCommand({...record, modelProvider:'native-alt'}, 'provider:native-alt'),
    `codex resume -c "model_provider='native-alt'" ${record.remoteId}`)
})

test('only reproducible native routes can be copied, without shell expressions or credentials', () => {
  const cases: [Partial<RecordView>, string, Overrides?][] = [
    [{engine:'other'}, 'default'], [{remoteId:'bad'}, 'default'], [{resumable:false}, 'default'],
    [{}, 'isolated-id'], [{}, 'dsh:any'], [{}, 'config:custom'], [{modelProvider:'x$(cmd)'}, 'default'],
    [{modelProvider:'dsh-direct-chat'}, 'default'], [{}, 'default', {default:{env:{KEY:'fixture'}}}],
    [{}, 'provider:test', {'provider:test':{baseUrl:'http://localhost'}}],
  ]
  for (const [change, profile, overrides] of cases) assert.equal(terminalResumeCommand({...record,...change},profile,overrides),undefined)
})

test('Claude and AGY expose native resume only for the default source and native history', () => {
  for (const [engine, flag] of [['claude','--resume'], ['agy','--conversation']]) {
    const r = {...record, engine}
    assert.equal(terminalResumeCommand(r, 'default'), `${engine} ${flag} ${record.remoteId}`)
    assert.equal(terminalResumeCommand(r, 'isolated-id'), undefined)
    assert.equal(terminalResumeCommand({...r,dshModel:'fixture'}, 'default'), undefined)
    assert.equal(terminalResumeCommand({...r,agyHistoryProfileId:'isolated'}, 'default'), undefined)
  }
})

test('optional hooks receive no credentials and unsupported or broken adapters do not break listing', () => {
  const data = {...record, remoteId:'thread:abc', messages:['not exposed']}
  const overrides = {other:{env:{KEY:'fixture'}}}
  const engine: {terminalResumeArgs: TerminalResumeArgs} = {terminalResumeArgs(context) {
    assert.deepEqual(Object.keys(context).sort(), ['hasLaunchOverrides','historyProfileId','modelProvider','profileId','remoteId'])
    assert.equal(context.hasLaunchOverrides('other'), true)
    return ['ext','--resume',context.remoteId,'two words']
  }}
  assert.equal(commandFor(engine,data,'default',overrides), 'ext --resume thread:abc "two words"')
  for (const result of [null, 'raw shell', [], ['ext','bad\nvalue'], ['ext','`echo bad`'], ['ext','$(cmd)'], ['ext',7], ['bad executable','id']]) {
    // The JS plugin boundary can supply values that a typed adapter cannot return.
    assert.equal(Reflect.apply(commandFor, undefined, [{terminalResumeArgs:()=>result},data,'default']), undefined)
  }
  assert.equal(commandFor({},data,'default'),undefined)
  assert.equal(commandFor({terminalResumeArgs(){throw Error('adapter error')}},data,'default'),undefined)
  assert.throws(()=>Reflect.apply(registry.register,registry,[{id:'invalid',label:'invalid',start(){},terminalResumeArgs:true}]), /terminalResumeArgs/)
})
