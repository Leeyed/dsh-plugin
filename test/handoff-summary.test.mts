import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { generateSourceModelSummary } from '../server/handoff-summary.mjs'

const input = {source:{engine:'native', sessionId:'fixture'}, turns:[], targetEngine:'claude'}

test('unresponsive discovery respects the summary deadline', {timeout:2000}, async () => {
  const held = Promise.withResolvers<{id:string}[]>()
  const llm = {
    listProviders: () => [{id:'local'}],
    listModels: () => held.promise,
    async *stream() { assert.fail('late discovery must never start a request') },
  }
  const keepAlive = setTimeout(() => held.resolve([]), 1000)
  try {
    await assert.rejects(generateSourceModelSummary({...input,llm,timeoutMs:10}), /Summary generation timed out/)
  } finally {
    clearTimeout(keepAlive)
    held.resolve([])
  }
})

test('a cancelled request never starts discovery, and a missing selected provider never falls back', async () => {
  const calls: string[] = []
  const llm = {
    listProviders() { calls.push('providers'); return [{id:'unrelated'}] },
    async listModels(provider: string) { calls.push(provider); return [{id:'default'}] },
    async *stream() { calls.push('request') },
  }
  await assert.rejects(generateSourceModelSummary({...input,llm,signal:AbortSignal.abort()}), {name:'AbortError'})
  assert.deepEqual(calls, [])
  await assert.rejects(generateSourceModelSummary({...input,llm,dshBinding:{provider:'missing'}}), /No configured DSH model/)
  assert.deepEqual(calls, ['providers'])
})

for (const phase of ['discovery', 'stream']) {
  test(`cancelling a handoff stops waiting for unresponsive ${phase}`, {timeout:2000}, async () => {
    const started = Promise.withResolvers<void>()
    const held = Promise.withResolvers<void>()
    let requests = 0
    const controller = new AbortController()
    const llm = {
      listProviders: () => [{id:'local'}],
      async listModels() {
        if (phase === 'discovery') {
          started.resolve()
          await held.promise
        }
        return [{id:'model'}]
      },
      async *stream() {
        requests++
        started.resolve()
        await held.promise
        yield {type:'text-delta',index:0,text:'late'} as const
      },
    }
    const task = generateSourceModelSummary({...input, llm, signal:controller.signal})
    const result = task.then(() => 'completed', (err: unknown) => err)
    await started.promise
    const reason = new Error('cancelled by requester')
    controller.abort(reason)
    try {
      assert.equal(await Promise.race([result, setImmediate('still waiting')]), reason)
    } finally {
      held.resolve()
      await result
    }
    await setImmediate()
    assert.equal(requests, phase === 'discovery' ? 0 : 1)
  })
}

test('Codex summary uses the source launch configuration and stays ephemeral', {skip:process.platform==='win32'}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dc-summary-'))
  t.after(() => rm(root, {recursive:true,force:true}))
  await writeFile(join(root, 'codex'), `#!/usr/bin/env node
process.stdin.resume()
console.log(JSON.stringify(process.argv.slice(2)))
`, {mode:0o700})
  const cliLaunch = {extraArgs:['-c','profile=local','-c','model_providers.local.base_url="http://127.0.0.1:1"'], modelProvider:'local'}
  const {summary} = await generateSourceModelSummary({ ...input, source:{engine:'codex',sessionId:'test',cwd:root},
    cliModel:'selected', cliLaunch:{...cliLaunch,env:{PATH:root+':'+dirname(process.execPath),HOME:root}},
  })
  const args: string[] = JSON.parse(summary)
  assert.deepEqual(args.slice(0,cliLaunch.extraArgs.length),cliLaunch.extraArgs)
  assert.ok(args.includes('model_provider="local"'))
  assert.ok(args.includes('--ephemeral') && args.includes('read-only'))
  assert.ok(args.includes('selected'))
})
