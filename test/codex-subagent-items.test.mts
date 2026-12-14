import assert from 'node:assert/strict'
import test from 'node:test'
import { codexSubagentItems } from '../server/codex-subagent-items.mjs'

test('Codex remembers only matching child threads and reuses verified ancestry', async () => {
  const reads: string[] = []
  const children = codexSubagentItems(() => 'root', async id => {
    reads.push(id)
    if (id === 'gone') throw new Error('not available')
    if (id === 'mismatch') return { thread: { id: 'wrong', parentThreadId: 'root' } }
    if (id === 'grandchild') return { thread: { id, source: { subAgent: { thread_spawn: { parent_thread_id: 'child' } } } } }
    return { thread: { id, parentThreadId: id === 'child' ? 'root' : 'unknown' } }
  })
  children.remember('root')
  assert.equal(children.get('root'), undefined)
  for (const id of ['gone', 'unrelated', 'mismatch', 'grandchild']) assert.equal(await children.owns(id), false)
  assert.equal(await children.owns('child'), true)
  assert.equal(await children.owns('grandchild'), true)
  assert.equal(await children.owns('grandchild'), true)
  assert.deepEqual(reads, ['gone', 'unrelated', 'mismatch', 'grandchild', 'child', 'grandchild'])
})

test('Codex tracks pending file and command approvals separately for each known child', () => {
  const children = codexSubagentItems(() => 'root', async () => ({}))
  const cmd = { type: 'commandExecution', id: 'i', command: 'pwd' }
  const file = { type: 'fileChange', id: 'i', changes: [{ path: 'a' }] }
  children.observe('unknown', 'item/started', cmd)
  assert.equal(children.get('unknown'), undefined)
  children.remember('one'); children.remember('two')
  children.observe('one', 'item/started', cmd)
  children.observe('two', 'item/started', file)
  children.observe('one', 'item/started', { id: 'j', type: 'agentMessage' })
  children.remember('one')
  assert.equal(children.get('one')?.get('i'), cmd)
  assert.equal(children.get('one')?.size, 1)
  children.observe('one', 'item/completed', cmd)
  assert.equal(children.get('one')?.size, 0)
  assert.equal(children.get('two')?.get('i'), file)
})
