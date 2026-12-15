import assert from 'node:assert/strict'
import test from 'node:test'
import { createLiveSession } from '../server/live-session.mjs'
import { createModelRefresh } from '../server/session-model-refresh.mjs'

const session = () => createLiveSession({ id:'one',engine:'fourth',cwd:'/',createdAt:1,updatedAt:1,messages:[],
  options:[{id:'model',category:'model',currentValue:'saved',options:[{value:'saved',name:'Saved'}]}] })
const next = [{value:'new',name:'New'}]

test('automatic model refresh expires at 60 seconds, manual bypasses the interval, failures back off', async t => {
  let clock = 0, reads = 0
  const cache = createModelRefresh(t.signal, () => clock)
  const s = session()
  const load = async () => { reads++; return next }
  const refresh = (force = false) => cache.refresh(s, force, load, () => {})
  cache.prime(s)
  clock = 59_999
  await refresh()
  assert.equal(reads, 0)
  clock++
  await refresh()
  assert.equal(reads, 1)
  await refresh(true)
  assert.equal(reads, 2)
  assert.deepEqual(cache.visible(s)?.[0].options, [...next,{value:'saved',name:'Saved'}])
  clock += 60_000
  await assert.rejects(cache.refresh(s,false,async () => [],() => assert.fail('empty catalog')))
  await refresh()
  assert.equal(reads, 2)
  assert.equal(cache.visible(s)?.[0].options?.length, 2)
  await refresh(true)
  assert.equal(reads, 3)
})

test('late model results cannot overwrite a replacement view or survive the last viewer', async t => {
  const cache = createModelRefresh(t.signal)
  const s = session()
  for (const replace of [true,false]) {
    const gate = Promise.withResolvers<typeof next>()
    let aborted = false, published = false
    const refresh = cache.refresh(s, true, signal => {
      signal.addEventListener('abort', () => { aborted = true })
      return gate.promise
    }, () => { published = true })
    if (replace) s.view = {options:s.record.options}
    else cache.forget(s)
    gate.resolve(next)
    await assert.rejects(refresh)
    assert.equal(aborted,!replace)
    assert.equal(published,false)
    assert.equal(cache.visible(s),s.record.options)
  }
})
