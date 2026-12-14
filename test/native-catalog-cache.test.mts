import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { nativeCatalog, nativeId } from '../server/native-history.mjs'

const home = tmpdir()
const id = nativeId('fixture', 'one')
const rows = (title: string) => [{ remoteId: 'one', cwd: home, title }]
type List = (query: {home: string; directory?: string}) => Promise<ReturnType<typeof rows>>
const source = (list: List) => ({ id: 'fixture', label: 'Fixture', history: { list, messages: () => [] } })

test('concurrent readers share a refresh; a replaced engine cannot publish into the new cache', async () => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<ReturnType<typeof rows>>()
  let calls = 0
  let engine = source(async ({directory}) => {
    calls++
    assert.equal(directory, home)
    started.resolve()
    return release.promise
  })
  const registry = { ready: Promise.resolve(), get: () => engine, list: () => [engine] }
  const catalog = nativeCatalog({registry, home, fixture: home})
  const first = catalog.list(), second = catalog.list(true)
  await started.promise
  engine = source(async () => rows('replacement'))
  try { assert.equal((await catalog.list()).get(id)?.title, 'replacement') }
  finally { release.resolve(rows('original')) }
  assert.equal(calls, 1)
  for (const read of [first,second]) assert.equal((await read).get(id)?.title, 'original')
  assert.equal((await catalog.list()).get(id)?.title, 'replacement')
})

test('a temporarily unreadable index retains its last readable metadata until it recovers', async () => {
  let title: string | undefined = 'original'
  const engine = source(async () => {
    if (!title) throw Error('unreadable fixture')
    return rows(title)
  })
  const registry = { ready: Promise.resolve(), get: () => engine, list: () => [engine] }
  const catalog = nativeCatalog({registry, home})
  assert.equal((await catalog.list()).get(id)?.title, 'original')
  title = undefined
  await catalog.refreshEngine('fixture')
  assert.equal((await catalog.list()).get(id)?.title, 'original')
  title = 'recovered'
  assert.equal((await catalog.list(true)).get(id)?.title, 'recovered')
})
