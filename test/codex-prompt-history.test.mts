import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, rename, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { transcriptVersion } from '../server/transcript-activity.mjs'
import { fixture } from './session-account-fixture.mts'

for (const change of ['unchanged', 'append', 'replace', 'no file'] as const) {
  test(`Codex prompt checks the original transcript: ${change}`, async t => {
    const { store, dir, engine, call, mount, unload } = await fixture(t, { codex: {} })
    await unload()
    const id = randomUUID(), remoteId = randomUUID()
    const file = join(dir, `rollout-${remoteId}.jsonl`)
    const path = `/sessions/${id}`
    const messages = [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'reply' }]
    await writeFile(join(store, `${id}.json`), JSON.stringify({ id, remoteId, cwd: dir, engine: 'codex',
      messages, hasWebTurns: true, updatedAt: 1000, transcriptVersion: transcriptVersion('codex') }))
    const row = { remoteId, cwd: dir, createdAt: 1000, updatedAt: 2000, messages,
      ...(change === 'no file' ? {} : { file }) }
    if (row.file) {
      await writeFile(file, 'before')
      await utimes(file, 1000, 1000)
    }
    engine.imports.push(row)
    let reads = 0
    engine.engine.history.messages = entry => { reads++; return entry.messages }
    await mount()
    assert.equal((await call('GET', path)).status, 200)
    assert.equal(reads, 1)
    assert.equal((await call('POST', `${path}/sync-native`)).status, 200)
    assert.equal(reads, 2, 'manual sync must always read')
    if (change === 'append') await appendFile(file, ' appended')
    if (change === 'replace') {
      await writeFile(file + '.new', 'after!')
      await utimes(file + '.new', 1000, 1000)
      await rename(file + '.new', file)
    }
    if (change !== 'unchanged') messages.push({ role: 'user', text: 'from terminal' })
    const sent = await call('POST', `${path}/prompt`, { text: 'next' })
    assert.equal(sent.status, 202, sent.data.error)
    assert.equal(reads, change === 'unchanged' ? 2 : 3)
    assert.equal(engine.prompts.length, 1)
    engine.turns[0].resolve({ stopReason: 'end_turn' })
    await new Promise<void>(resolve => setImmediate(resolve))
    const view = await call('GET', path)
    assert.deepEqual(view.data.messages.filter(m => m.role === 'user').map(m => m.text),
      change === 'unchanged' ? ['first', 'next'] : ['first', 'from terminal', 'next'])
  })
}
