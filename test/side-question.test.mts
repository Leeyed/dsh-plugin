import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexSideQuestion } from '../server/codex-side-question.mjs'
import { sideQuestionText } from '../shared/side-question.mjs'

const settings = () => ({threadId:'main', cwd:'/work', model:'fixture', modelProvider:'local', chatTool:true})
const fork = {thread:{id:'side', ephemeral:true}, sandbox:{type:'readOnly'}, modelProvider:'local'}

test('only a leading standalone /btw is a side question, including an unfinished question', () => {
  assert.equal(sideQuestionText(' \n/bTw\n question '),'question')
  assert.equal(sideQuestionText('/btw'),'')
  for (const text of ['explain /btw','/btw/file','/btw2']) assert.equal(sideQuestionText(text),undefined)
})

test('Codex never starts a side turn on the parent or an unconfirmed fork', async () => {
  for (const variant of [{thread:{...fork.thread,id:'main'}}, {thread:{...fork.thread,ephemeral:false}},
    {sandbox:{type:'workspaceWrite'}}, {modelProvider:'other'}]) {
    const calls:string[]=[]
    const side=codexSideQuestion({async request(method,params) {
      calls.push(method)
      if (method==='thread/fork') return {...fork,...variant}
      assert.equal(params?.threadId,'side')
    }},settings)
    await assert.rejects(side.ask('question',AbortSignal.timeout(1000)),/side thread/)
    assert.deepEqual(calls,variant.thread?.id==='main' ? ['thread/fork'] : ['thread/fork','thread/unsubscribe'])
  }
})

test('only the side turn final answer is returned even when events precede turn/start acknowledgement', async () => {
  const side=codexSideQuestion({async request(method,params) {
    if (method==='thread/fork') {
      assert.equal(params?.threadId,'main')
      assert.equal(params?.ephemeral,true)
      assert.equal(params?.approvalPolicy,'never')
      return fork
    }
    assert.equal(params?.threadId,'side')
    if (method==='thread/unsubscribe') return
    assert.equal(method,'turn/start')
    const frame={threadId:'side',turnId:'s',item:{type:'agentMessage',text:'correct'}}
    assert.equal(side.observe('item/completed',frame),true)
    assert.equal(side.observe('item/completed',{...frame,threadId:'main',item:{...frame.item,text:'parent'}}),false)
    side.observe('item/completed',{...frame,turnId:'other',item:{...frame.item,text:'stale'}})
    side.observe('item/completed',{...frame,item:{...frame.item,text:'intermediate',phase:'commentary'}})
    side.observe('turn/completed',{threadId:'side',turn:{id:'s',status:'completed'}})
    return {turn:{id:'s'}}
  }},settings)
  assert.equal(await side.ask('question',AbortSignal.timeout(1000)),'correct')
})

test('cancelling a side question interrupts only its own turn and releases its subscription', async () => {
  const controller = new AbortController()
  const cleanup:unknown[]=[]
  const side=codexSideQuestion({async request(method,params) {
    if (method==='thread/fork') return fork
    if (method==='turn/start') {
      controller.abort()
      return {turn:{id:'s'}}
    }
    cleanup.push([method,params])
  }},settings)
  await assert.rejects(side.ask('question',controller.signal),{name:'AbortError'})
  assert.deepEqual(cleanup,[['turn/interrupt',{threadId:'side',turnId:'s'}],['thread/unsubscribe',{threadId:'side'}]])
  assert.equal(side.observe('turn/completed',{threadId:'side',turn:{id:'s'}}),false)
})
