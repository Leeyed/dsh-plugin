import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgyReplay } from '../server/agy-acp-replay.mjs'

test('only substantive thought splits an assistant reply; spaces between thought chunks survive', () => {
  const replay = createAgyReplay()
  for (const [kind, text] of [['message', 'first '], ['thought', '\n'], ['message', 'part'],
    ['thought', 'two'], ['thought', ' '], ['thought', 'words'], ['message', 'final']]) {
    replay.receive({ sessionUpdate: `agent_${kind}_chunk`, content: { type: 'text', text } })
  }
  assert.deepEqual(replay.finish(), [
    { role: 'assistant', text: 'first part', phase: 'commentary' },
    { role: 'assistant', text: 'final', thought: 'two words', steps: [{ kind: 'thought', text: 'two words' }] },
  ])
})
