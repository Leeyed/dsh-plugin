import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('official DSH balance follows the active credential and never falls back to another account', async t => {
  const home = await mkdtemp(join(tmpdir(), 'direct-chat-balance-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  let dispose
  t.after(async () => {
    await dispose?.()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  })
  const store = join(home, 'direct-chat')
  await mkdir(store)
  const official = 'dsh:deepseek-official'
  const first = randomUUID(), second = randomUUID(), other = randomUUID()
  for (const [id, engine, profileId] of [[first, 'claude', official], [second, 'codex', official], [other, 'claude', 'dsh:deepseek-account']]) {
    await writeFile(join(store, id + '.json'), JSON.stringify({ id, engine, profileId, cwd: home, messages: [] }))
  }
  let key = 'fixture-key-one'
  let baseURL = 'https://api.deepseek.com/anthropic'
  let upstreamFailed = false
  let hold
  const response = total => Response.json({ is_available: true, balance_infos: [{
    currency: 'CNY', total_balance: total, granted_balance: '0.50', topped_up_balance: '4.50',
  }] })
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/user/balance')
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'error')
    if (hold) {
      hold.started.resolve()
      return hold.reply.promise
    }
    if (upstreamFailed) return new Response(null, { status: 401 })
    return response(options.headers.authorization === 'Bearer fixture-key-one' ? '5.00' : '200.00')
  })
  const { apply } = await import(`../index.mjs?balance-test=${encodeURIComponent(home)}`)
  let handler
  apply({
    effect(fn) { dispose = fn() },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register(route) { handler = route.handler; return () => {} } },
    llm: {
      listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
      listConfigurableProviders: () => [{ provider: 'deepseek-official', settingsNs: 'llm-deepseek-api-key', settingsPath: [] }],
    },
    configEditor: { entries: () => [{
      options: { id: 'llm-deepseek-api-key', name: '@deepseek-ai/dsh-llm-deepseek-api-key' },
      fiber: { config: { baseURL: { get: () => baseURL }, apiKeyEnv: 'FIXTURE_DEEPSEEK_KEY' } },
    }] },
    credentials: { resolve: async ref => ref === 'FIXTURE_DEEPSEEK_KEY' ? { value: key } : undefined },
  }, { engines: ['claude', 'codex'] })
  async function usage(id, query = '') {
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true },
      end(value) { this.data = JSON.parse(value) },
    }
    await handler({ method: 'GET', url: `/api/direct-chat/sessions/${id}/usage${query}`, headers: {} }, res)
    return res
  }

  const empty = await usage(first, '?cached=1')
  assert.equal(empty.status, 200)
  assert.equal(empty.data.kind, 'balance')
  assert.equal(empty.data.balance, undefined)
  assert.equal(fetch.mock.callCount(), 0)
  const loaded = await usage(first, '?refresh=1')
  assert.equal(loaded.headers['Cache-Control'], 'no-store')
  assert.deepEqual(loaded.data.balance, { available: true, currencies: [{ currency: 'CNY', total: '5.00', granted: '0.50', toppedUp: '4.50' }] })
  assert.equal((await usage(second, '?cached=1')).data.balance.currencies[0].total, '5.00')
  assert.equal((await usage(other)).data.reason, 'noSubscriptionQuota')
  assert.equal(fetch.mock.callCount(), 1)

  upstreamFailed = true
  const stale = await usage(first, '?refresh=1')
  assert.equal(stale.data.observedAt, loaded.data.observedAt)
  assert.equal(stale.data.refreshFailed, true)
  assert.deepEqual(stale.data.balance, loaded.data.balance)
  upstreamFailed = false

  hold = { started: Promise.withResolvers(), reply: Promise.withResolvers() }
  const pending = usage(first, '?refresh=1')
  await hold.started.promise
  key = 'fixture-key-two'
  assert.equal((await usage(second, '?cached=1')).data.balance, undefined)
  hold.reply.resolve(response('99.00'))
  assert.equal((await pending).status, 409)
  hold = undefined
  const rotated = await usage(second, '?refresh=1')
  assert.equal(rotated.data.balance.currencies[0].total, '200.00')

  for (const foreign of ['https://third-party.invalid/anthropic', 'https://api.deepseek.com.third-party.invalid/anthropic']) {
    baseURL = foreign
    assert.equal((await usage(first, '?refresh=1')).data.reason, 'noSubscriptionQuota')
  }
  assert.equal(fetch.mock.callCount(), 4)
  assert.doesNotMatch(JSON.stringify(rotated.data), /fixture-key/)
})
