import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionInputHistory, stepInputHistory } from './input-history.mjs'

test('sessionInputHistory extracts user prompts, skips Codex protocol replies, and deduplicates consecutive repeats', () => {
  const codexReply = '<send_user_message_question_reply>\n[{"question":"Pick","answer":"A"}]\n</send_user_message_question_reply>'
  const messages = [
    { role: 'user', text: 'first prompt' },
    { role: 'assistant', text: 'reply 1' },
    { role: 'user', text: '   \n  ' },
    { role: 'user', text: codexReply },
    { role: 'user', text: 'first prompt' },
    { role: 'user', text: 'line 1\nline 2' },
    { role: 'user', text: 'latest prompt' },
  ]
  assert.deepEqual(sessionInputHistory(messages), ['first prompt', 'line 1\nline 2', 'latest prompt'])
  assert.deepEqual(sessionInputHistory([]), [])
})

test('enters history from an empty input on ArrowUp or ArrowDown and cycles cleanly', () => {
  const history = ['first', 'line 1\nline 2', 'latest']

  // ArrowUp from empty enters at the latest entry, then walks backward and clamps at oldest.
  let step = stepInputHistory({ history, index: null, draft: '', key: 'ArrowUp' })
  assert.deepEqual(step, { handled: true, nextIndex: 2, nextText: 'latest' })

  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowUp' })
  assert.deepEqual(step, { handled: true, nextIndex: 1, nextText: 'line 1\nline 2' })

  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowUp' })
  assert.deepEqual(step, { handled: true, nextIndex: 0, nextText: 'first' })

  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowUp' })
  assert.deepEqual(step, { handled: true, nextIndex: 0, nextText: 'first' })

  // ArrowDown walks forward, clears back to empty past the latest entry, and stays empty if pressed again.
  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowDown' })
  assert.deepEqual(step, { handled: true, nextIndex: 1, nextText: 'line 1\nline 2' })

  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowDown' })
  assert.deepEqual(step, { handled: true, nextIndex: 2, nextText: 'latest' })

  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowDown' })
  assert.deepEqual(step, { handled: true, nextIndex: 'bottom', nextText: '' })

  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowDown' })
  assert.deepEqual(step, { handled: true, nextIndex: 'bottom', nextText: '' })

  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowUp' })
  assert.deepEqual(step, { handled: true, nextIndex: 2, nextText: 'latest' })

  // ArrowDown from a fresh empty input enters at the oldest entry.
  step = stepInputHistory({ history, index: null, draft: '', key: 'ArrowDown' })
  assert.deepEqual(step, { handled: true, nextIndex: 0, nextText: 'first' })
})

test('any non-ArrowUp/ArrowDown key exits history browsing mode, and clearing restores entry on arrows', () => {
  const history = ['line 1\nline 2', 'latest']

  let step = stepInputHistory({ history, index: null, draft: '', key: 'ArrowUp' })
  assert.equal(step.nextIndex, 1)

  // Non-arrow key (e.g. typing, ArrowLeft, Backspace, Enter) exits browsing mode.
  step = stepInputHistory({ history, index: step.nextIndex, draft: step.nextText, key: 'ArrowLeft' })
  assert.deepEqual(step, { handled: false, nextIndex: null })

  // Once exited with non-empty draft, ArrowUp/ArrowDown moves cursor normally instead of cycling history.
  step = stepInputHistory({ history, index: step.nextIndex, draft: 'latest', key: 'ArrowUp' })
  assert.deepEqual(step, { handled: false, nextIndex: null })

  // Typing then clearing the box allows re-entering history on ArrowUp/ArrowDown.
  step = stepInputHistory({ history, index: null, draft: '', key: 'ArrowUp' })
  assert.deepEqual(step, { handled: true, nextIndex: 1, nextText: 'latest' })

  // Modifier + Arrow exits browsing mode too.
  step = stepInputHistory({ history, index: 1, draft: 'latest', key: 'ArrowUp', shiftKey: true })
  assert.deepEqual(step, { handled: false, nextIndex: null })
})
