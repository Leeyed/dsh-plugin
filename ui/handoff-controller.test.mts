import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDirectStatusStore } from './direct-status-store.mts'
import { cachedContext, createInstantHandoffController, loadContext } from './handoff-controller.mts'
import { createSidebarHistory } from './sidebar-history.mts'

const source = { engine: 'cli', sessionId: 'from', id: 'handoff', mode: 'summary' }
const payload = { sourceEngine: 'cli', sourceSessionId: 'from', targetEngine: 'native', summarize: true }
function fixture() {
  const statusStore = createDirectStatusStore()
  const opened: string[] = []
  const controller = createInstantHandoffController({
    navigation: { selectNative() {} }, statusStore, history: createSidebarHistory(),
    async openNativeBlank(_, __, beforeOpen) { beforeOpen('target'); return 'target' },
    openHandoff(_, engine, id) { opened.push(`${engine}:${id}`) },
  })
  return { statusStore, controller, opened }
}

for (const replace of [false, true]) {
  test(`failed native attach removes only its own provisional handoff (replaced: ${replace})`, async t => {
    const { statusStore, controller, opened } = fixture()
    const attach = Promise.withResolvers<Response>()
    const started = Promise.withResolvers<void>()
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      if (url.endsWith('/create')) return Response.json({ targetEngine: 'native', handoffId: source.id, source })
      if (url.endsWith('/attach')) { started.resolve(); return attach.promise }
      return Response.json({}, { status: 404 })
    })
    const run = controller.run(payload)
    await started.promise
    assert.equal(await controller.run(payload), false)
    const pending = () => statusStore.getSnapshot().nativeHandoffs.pending.target
    assert.equal(pending()?.id, source.id)
    if (replace) statusStore.setNativePending('target', { id: 'later', source, createdAt: 2 })
    attach.resolve(Response.json({ error: 'attach failed' }, { status: 409 }))
    assert.equal(await run, false)
    assert.equal(controller.getSnapshot().error?.summarizeFailed, false)
    assert.equal(pending()?.id, replace ? 'later' : undefined)
    assert.deepEqual(opened, [])
  })
}

test('a direct handoff completes with no sidebar subscribers, including after a rejected summary', async t => {
  const { controller, opened } = fixture()
  const attempts: boolean[] = []
  t.mock.method(globalThis, 'fetch', async (_: string, options: RequestInit) => {
    const body: unknown = JSON.parse(String(options.body))
    assert.ok(body && typeof body === 'object' && 'summarize' in body && typeof body.summarize === 'boolean')
    attempts.push(body.summarize)
    if (body.summarize) return Response.json({ error: 'summary unavailable' }, { status: 409 })
    return Response.json({ handoffId: 'direct', session: { engine: 'other', id: 'to' } })
  })
  const request = { ...payload, targetEngine: 'other' }
  assert.equal(await controller.run(request), false)
  assert.equal(controller.getSnapshot().error?.summarizeFailed, true)
  assert.equal(await controller.run(request, { forceDirect: true }), true)
  assert.deepEqual(attempts, [true, false])
  assert.deepEqual(opened, ['other:to'])
})

test('context from another handoff or an aborted read cannot populate the current selection', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'old', turns: [] }))
  const previous = await loadContext('old')
  assert.equal(cachedContext('new', previous), undefined)
  await assert.rejects(loadContext('new'), /Unexpected handoff context/)
  assert.equal(cachedContext('new'), undefined)
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'new', turns: [] }))
  await loadContext('new', AbortSignal.abort())
  assert.equal(cachedContext('new'), undefined)
})
