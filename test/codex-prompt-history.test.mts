import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, rename, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { transcriptVersion } from '../server/transcript-activity.mjs'
import { fixture } from './session-account-fixture.mts'

for (const name of ['codex', 'claude', 'agy']) {
  test(`${name}: the native file changes during the send check, so no web input is committed`, async t => {
    const { store, dir, engine, call, mount, unload } = await fixture(t, { [name]: {} })
    await unload()
    const id = randomUUID(), remoteId = randomUUID(), path = `/sessions/${id}`
    const messages = [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'reply' }]
    const file = join(dir, 'native.jsonl')
    const log = name === 'agy' ? join(dir, 'brain', remoteId, '.system_generated', 'logs', 'transcript_full.jsonl') : file
    await mkdir(dirname(log), { recursive: true })
    await writeFile(log, 'prior')
    await writeFile(join(store, `${id}.json`), JSON.stringify({ id, remoteId, cwd: dir, engine: name,
      messages, hasWebTurns: true, updatedAt: 1000, transcriptVersion: transcriptVersion(name) }))
    const row = { remoteId, cwd: dir, createdAt: 1000, updatedAt: 2000, file, messages }
    engine.imports.push(row)
    let writes = 0
    engine.engine.history.messages = async () => {
      if (writes++ === 0) await appendFile(log, ' changed during read')
      return messages
    }
    await mount()
    assert.equal((await call('POST', `${path}/prompt`, { text: 'next' })).status, 409)
    assert.equal(engine.prompts.length, 0)
    messages.push({role: 'user', text: 'terminal'})
    assert.deepEqual((await call('GET', path)).data.messages, messages)
  })
}

for (const append of [false, true]) {
  test(`Codex checks settled turns before the next send and rechecks concurrent writes: append=${append}`, async t => {
    const { dir, engine, call } = await fixture(t, { codex: {} })
    const created = await call('POST', '/sessions', { engine: 'codex', cwd: dir })
    const path = `/sessions/${created.data.id}`
    const viewer = await call('GET', `${path}/events`)
    t.after(() => viewer.close())
    assert.equal((await call('POST', `${path}/prompt`, { text: 'first' })).status, 202)
    const remoteId = engine.starts[0].id
    const file = join(dir, `rollout-${remoteId}.jsonl`)
    await writeFile(file, 'first')
    const messages = [{ role: 'user', text: 'first' }, { role: 'assistant', text: 'default first' }]
    const row = { remoteId, cwd: dir, createdAt: 1000, updatedAt: 2000, file, messages }
    engine.imports.push(row)
    const pending = Promise.withResolvers<object[]>()
    let reads = 0
    engine.engine.history.messages = () => ++reads === 1 ? pending.promise : [...messages]
    engine.turns[0].resolve({ stopReason: 'end_turn' })
    for (let i = 0; i < 100 && !reads; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(reads, 1, 'active viewer should not wait for the next 5s poll')
    const prior = [...messages]
    if (append) {
      await appendFile(file, ' from terminal')
      messages.push({ role: 'user', text: 'from terminal' })
    }
    const sending = call('POST', `${path}/prompt`, { text: 'next' })
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(engine.prompts.length, 1)
    pending.resolve(prior)
    assert.equal((await sending).status, 202)
    assert.equal(reads, append ? 2 : 1)
    assert.deepEqual((await call('GET', path)).data.messages.filter(m => m.role === 'user').map(m => m.text),
      append ? ['first', 'from terminal', 'next'] : ['first', 'next'])
    viewer.close()
    engine.turns[1].resolve({ stopReason: 'end_turn' })
  })
}

for (const change of ['unchanged', 'index clock only', 'append', 'rewrite', 'replace', 'no file'] as const) {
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
    const changed = change !== 'unchanged' && change !== 'index clock only'
    if (change === 'index clock only') row.updatedAt += 1000
    if (change === 'append') await appendFile(file, ' appended')
    if (change === 'rewrite') {
      await writeFile(file, 'after!')
      await utimes(file, 1000, 1000)
    }
    if (change === 'replace') {
      await writeFile(file + '.new', 'after!')
      await utimes(file + '.new', 1000, 1000)
      await rename(file + '.new', file)
    }
    if (changed) messages.push({ role: 'user', text: 'from terminal' })
    const sent = await call('POST', `${path}/prompt`, { text: 'next' })
    assert.equal(sent.status, 202, sent.data.error)
    assert.equal(reads, changed ? 3 : 2)
    assert.equal(engine.prompts.length, 1)
    engine.turns[0].resolve({ stopReason: 'end_turn' })
    await new Promise<void>(resolve => setImmediate(resolve))
    const view = await call('GET', path)
    assert.deepEqual(view.data.messages.filter(m => m.role === 'user').map(m => m.text),
      changed ? ['first', 'from terminal', 'next'] : ['first', 'next'])
  })
}
