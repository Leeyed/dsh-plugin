import assert from 'node:assert/strict'
import {test} from 'node:test'
import {claudeCliAdmin} from '../engines/claude-cli-admin.mjs'
import {createEngineRegistry} from '../registry.mjs'
import {createAccountUsageCache} from '../server/account-usage-cache.mjs'
import {excludesSubscriptionQuota} from '../server/subscription-quota.mjs'
import {queryDeepSeekBalance} from '../server/deepseek-balance.mjs'

const report = (usedPercent: number, observedAt?: number, resetsAt?: number) => ({limits:[{label:'5h',usedPercent,resetsAt}],observedAt})
test('shares one in-flight refresh, preserves observation time on failure, and can manually retry', async () => {
  let time = 100_000, calls = 0
  let finish: (value?: ReturnType<typeof report>) => void = () => assert.fail('refresh not started')
  const read = createAccountUsageCache(() => time)
  const query = () => { calls++; return new Promise<ReturnType<typeof report> | undefined>(resolve => { finish=resolve }) }
  const options = {query}
  assert.equal((await read('engine',{...options,cachedOnly:true})).status,'unavailable')
  assert.equal(calls,0)
  const first=read('engine',options), second=read('engine',{...options,force:true})
  await Promise.resolve()
  assert.equal(calls,1)
  finish(report(25))
  const result=await first
  assert.deepEqual(result,await second)
  assert.equal(result.observedAt,time)
  time+=30_001
  const stale=await read('engine',options)
  assert.equal(stale.limits[0].usedPercent,25)
  assert.equal(stale.refreshing,true)
  const forced=read('engine',{...options,force:true})
  finish(undefined)
  const failed=await forced
  assert.equal(failed.observedAt,result.observedAt)
  assert.ok(failed.refreshFailed && failed.stale && !failed.refreshing)
  assert.deepEqual(await read('engine',options),failed)
  const retry=read('engine',{...options,force:true})
  await Promise.resolve()
  finish(report(28))
  assert.equal((await retry).limits[0].usedPercent,28)
  assert.equal(calls,3)
})
test('cached-only can read a timestamped native snapshot and marks it stale across a window reset',async () => {
  let time=10_000, queries=0, local=0
  const read=createAccountUsageCache(()=>time)
  const options={cachedOnly:true,readLocal:()=>{local++;return report(50,9500,10_001)},query:()=>{queries++}}
  const [a,b]=await Promise.all([read('codex',options),read('codex',options)])
  assert.equal(a.observedAt,9500);assert.equal(b.stale,false)
  time+=2
  assert.equal((await read('codex',options)).stale,true)
  assert.equal(local,1);assert.equal(queries,0)
  assert.equal((await read('other',{...options,readLocal:()=>report(90)})).status,'unavailable')
})
test('adopts a newer local reading without a CLI call after a cached account value ages',async () => {
  let time=1_000_000, version=1
  const read=createAccountUsageCache(()=>time)
  const options={cachedOnly:true,readLocal:()=>report(version,time-1000),query:()=>assert.fail('unexpected CLI query')}
  assert.equal((await read('claude',options)).limits[0].usedPercent,1)
  time+=60_000;version=2
  const fresh=await read('claude',options)
  assert.equal(fresh.limits[0].usedPercent,2)
  assert.equal(fresh.stale,false)
})

test('Claude API tokens are not subscription credentials', async () => {
  const env = {ANTHROPIC_AUTH_TOKEN:'fixture'}
  const auth = await claudeCliAdmin.authStatus({env})
  assert.ok('account' in auth)
  assert.equal(auth.account, 'API Key')
  assert.equal(excludesSubscriptionQuota(claudeCliAdmin, undefined, env, {}), true)
  assert.equal(excludesSubscriptionQuota(claudeCliAdmin, undefined, {ANTHROPIC_AUTH_TOKEN:undefined}, env), false)
})

test('subscription quota depends on the active auth configuration', () => {
  const engines = createEngineRegistry()
  const codex = engines.get('codex'), claude = engines.get('claude'), agy = engines.get('agy')
  assert.ok(codex && claude && agy)
  assert.equal(excludesSubscriptionQuota(codex, 'api-provider', {}, {}), true)
  assert.equal(excludesSubscriptionQuota(codex, 'openai', {}, {}), false)
  assert.equal(excludesSubscriptionQuota(claude, undefined, {ANTHROPIC_API_KEY:'fixture'}, {}), true)
  assert.equal(excludesSubscriptionQuota(claude, undefined, {CLAUDE_CODE_USE_VERTEX:'0', CLAUDE_CODE_OAUTH_TOKEN:'fixture'}, {}), false)
  assert.equal(excludesSubscriptionQuota(claude, undefined, {}, {CLAUDE_CODE_USE_VERTEX:'TRUE'}), true)
  assert.equal(excludesSubscriptionQuota(agy, undefined, {ANTHROPIC_API_KEY:'fixture'}, {}), false)
})

test('DeepSeek balance preserves the exact currency amounts and API availability', async ({ mock }) => {
  let reply = { is_available: true, balance_infos: [
    { currency: 'USD', total_balance: '1234.000001', granted_balance: '0.00', topped_up_balance: '1234.000001' },
    { currency: 'CNY', total_balance: '-0.01' },
  ] }
  mock.method(globalThis, 'fetch', async () => Response.json(reply))
  assert.deepEqual((await queryDeepSeekBalance('test')).balance, { available: true, currencies: [
    { currency: 'USD', total: '1234.000001', granted: '0.00', toppedUp: '1234.000001' }, { currency: 'CNY', total: '-0.01' },
  ] })
  reply = { is_available: false, balance_infos: [] }
  assert.deepEqual((await queryDeepSeekBalance('test')).balance, { available: false, currencies: [] })
  reply = { is_available: true, balance_infos: [{ currency: 'USD', total_balance: 'not a balance' }] }
  await assert.rejects(queryDeepSeekBalance('test'), /invalid balance/)
})
