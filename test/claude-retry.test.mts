import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { claudeRetryWatch, redactClaudeError } from '../server/claude-retry.mts'

type RetryOptions = Parameters<typeof claudeRetryWatch>[0]
type RetryTurn = Parameters<ReturnType<typeof claudeRetryWatch>['poll']>[0]

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-retry-test-'))
  const file = join(dir, 'transcript.jsonl')
  const updates: Parameters<RetryOptions['update']>[] = []
  const events: Parameters<RetryOptions['emit']>[] = []
  const watch = claudeRetryWatch({
    id: 'current',
    locateTranscript: () => file,
    update: (...args) => updates.push(args),
    emit: (...args) => events.push(args),
  })
  t.after(() => {
    watch.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  const turn: RetryTurn = {}
  return { file, watch, turn, events, updates }
}

function line(error: string, fields: Record<string, unknown> = {}) {
  return JSON.stringify({ type: 'system', subtype: 'api_error', sessionId: 'current', error, ...fields }) + '\n'
}

test('starts at the existing byte offset and stops reading when stopped', t => {
  const { file, watch, turn, events } = fixture(t)
  writeFileSync(file, line('old \u00e9rror'))
  watch.start(turn)
  watch.poll(turn)
  assert.deepEqual(events, [])
  appendFileSync(file, line('new error'))
  watch.poll(turn)
  watch.stop()
  appendFileSync(file, line('while stopped'))
  watch.poll(turn)
  watch.start(turn)
  watch.poll(turn)
  assert.deepEqual(events, [['retry', { detail: 'new error' }]])
})

test('decodes a UTF-8 character split across reads and waits for a newline', t => {
  const { file, watch, turn, events } = fixture(t)
  const detail = 'retry \u{1f642}'
  const bytes = Buffer.from(line(detail))
  const split = bytes.indexOf(Buffer.from('\u{1f642}')) + 2
  watch.start(turn)
  writeFileSync(file, bytes.subarray(0, split))
  watch.poll(turn)
  appendFileSync(file, bytes.subarray(split, -1))
  watch.poll(turn)
  assert.deepEqual(events, [])
  appendFileSync(file, '\n')
  watch.poll(turn)
  assert.deepEqual(events, [['retry', { detail }]])
})

test('resets the incomplete line and UTF-8 decoder after truncation', t => {
  const { file, watch, turn, events } = fixture(t)
  watch.start(turn)
  const unfinished = Buffer.from(line('x'.repeat(512) + '\u{1f642}'))
  writeFileSync(file, unfinished.subarray(0, unfinished.indexOf(Buffer.from('\u{1f642}')) + 2))
  watch.poll(turn)
  assert.deepEqual(events, [])
  writeFileSync(file, line('after truncation'))
  watch.poll(turn)
  assert.deepEqual(events, [['retry', { detail: 'after truncation' }]])
})

test('discards an oversized continued line and resumes at the next line', t => {
  const { file, watch, turn, events } = fixture(t)
  watch.start(turn)
  const chunk = ' '.repeat(65536)
  writeFileSync(file, chunk.repeat(6) + line('oversized') + line('after oversized'))
  for (let i = 0; i < 6; i++) watch.poll(turn)
  assert.deepEqual(events, [])
  watch.poll(turn)
  assert.deepEqual(events, [['retry', { detail: 'after oversized' }]])
})

test('deduplicates wire and transcript retries and filters unrelated rows', t => {
  const { file, watch, turn, events, updates } = fixture(t)
  watch.start(turn)
  watch.record({ uuid: 'same', error: { formatted: '  retry one  ', message: 'fallback' }, retryAttempt: 1, maxRetries: 3 }, turn)
  watch.record({ error: { formatted: ' ', message: 'fallback retry' }, retryAttempt: 2, maxRetries: 3 }, turn)
  writeFileSync(file, [
    'not JSON\n', 'null\n',
    line('different text, same UUID', { uuid: 'same' }),
    line('fallback retry', { retryAttempt: 2, maxRetries: 3 }),
    line('another session', { sessionId: 'other' }),
    line('sidechain', { isSidechain: true }),
    line('wrong type', { type: 'assistant' }),
    line('wrong subtype', { subtype: 'status' }),
    line('no session ID', { sessionId: undefined, retryAttempt: '3', maxRetries: 3.5 }),
  ].join(''))
  watch.poll(turn)
  assert.equal(turn.claudeError, 'no session ID')
  assert.deepEqual(updates, [
    ['agent_thought_chunk', '\n[API retry 1/3] retry one\n'],
    ['agent_thought_chunk', '\n[API retry 2/3] fallback retry\n'],
    ['agent_thought_chunk', '\n[API retry] no session ID\n'],
  ])
  assert.deepEqual(events, [
    ['retry', { detail: 'retry one', attempt: 1, maxAttempts: 3 }],
    ['retry', { detail: 'fallback retry', attempt: 2, maxAttempts: 3 }],
    ['retry', { detail: 'no session ID' }],
  ])
})

test('ignores absent, cancelled and finished turns', t => {
  const { file, watch, turn, events, updates } = fixture(t)
  watch.start(turn)
  writeFileSync(file, line('active only'))
  watch.record({ error: 'no turn' }, undefined)
  for (const flags of [{ cancelled: true }, { finished: true }]) {
    const inactive: RetryTurn = { ...flags }
    watch.record({ error: 'inactive' }, inactive)
    watch.poll(inactive)
    assert.deepEqual(inactive, flags)
  }
  assert.deepEqual(events, [])
  assert.deepEqual(updates, [])
  watch.poll(turn)
  assert.deepEqual(events, [['retry', { detail: 'active only' }]])
})

test('redacts retry details before sharing them and caps their length', t => {
  const { watch, turn, events, updates } = fixture(t)
  const raw = 'Bearer demo-value; x-api-key="mock" api_key=demo access_token:demo sk-example'
  const redacted = 'Bearer [redacted] x-api-key="[redacted]" api_key=[redacted] access_token:[redacted] [redacted]'
  watch.record({ error: raw }, turn)
  assert.equal(turn.claudeError, redacted)
  assert.deepEqual(updates, [['agent_thought_chunk', `\n[API retry] ${redacted}\n`]])
  assert.deepEqual(events, [['retry', { detail: redacted }]])
  assert.equal(redactClaudeError('x'.repeat(1600)), 'x'.repeat(1500))
})
