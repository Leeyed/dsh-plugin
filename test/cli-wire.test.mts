import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { openCliWire } from '../server/cli-wire.mjs'

async function fixture(t: TestContext, script: string, onWarning?: () => void) {
  const cwd = await mkdtemp(join(tmpdir(), 'dc-cli-wire-'))
  const failures: Error[] = [], messages: unknown[] = []
  const env = { HOME: cwd, ...(process.platform === 'win32' ? {SystemRoot: process.env.SystemRoot} : {}) }
  const wire = openCliWire('codex', process.execPath, ['-e',script], {cwd,env,onAuthWarning:onWarning},
    message => messages.push(message), error => failures.push(error))
  t.after(async () => { await wire.close(); await rm(cwd,{recursive:true,force:true}) })
  return {wire,cwd,failures,messages}
}

const lines = `const lines = require('node:readline').createInterface({input: process.stdin});
const send = msg => console.log(JSON.stringify(msg));`

test('a timed-out probe and late response do not consume notifications or close the next turn', async t => {
  const {wire,messages,failures} = await fixture(t, `${lines}
    let held;
    lines.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'hold') { held = msg.id; return; }
      if (held) { send({id:held,result:'stale'}); send({method:'event'}); }
      send({id:msg.id,result:msg.method});
    });`)
  assert.equal(await wire.request('ready'), 'ready')
  await assert.rejects(wire.request('hold', {}, 20), /timed out during hold/)
  assert.equal(await wire.request('next'), 'next')
  assert.deepEqual(messages, [{method:'event'}])
  assert.deepEqual(failures, [])
})

test('close rejects all outstanding requests once and resolves only after child cleanup', async t => {
  const {wire,cwd,failures} = await fixture(t, `${lines}
    lines.on('line', line => { const msg = JSON.parse(line); if (msg.method === 'ready') send({id:msg.id,result:true}); });
    lines.on('close', () => setTimeout(() => require('node:fs').writeFileSync('ended','yes'), 30));`)
  await wire.request('ready')
  const requests = Promise.allSettled([wire.request('a'),wire.request('b')])
  const closed = wire.close()
  assert.equal(wire.close(), closed)
  for (const reply of await requests) {
    assert.equal(reply.status,'rejected')
    assert.equal(reply.reason,failures[0])
  }
  await closed
  assert.equal(failures.length,1)
  assert.equal(await readFile(join(cwd,'ended'),'utf8'),'yes')
})

test('invalid stdout closes the connection without including its contents in errors', async t => {
  const {wire,failures} = await fixture(t, `${lines} lines.on('line', () => console.log('invalid-test-marker'));`)
  await assert.rejects(wire.request('read'), {message:'Codex sent an invalid protocol message'})
  await wire.close()
  assert.equal(failures.length,1)
})

test('a refresh failure split across stderr chunks warns once without interrupting requests', async t => {
  let warnings = 0
  const {wire,failures} = await fixture(t, `${lines}
    lines.on('line', line => {
      const msg = JSON.parse(line);
      process.stderr.write('codex_login::auth::manager: Failed to re');
      setTimeout(() => { process.stderr.write('fresh token: 401\\n'); send({id:msg.id,result:true}); }, 10);
    });`, () => { warnings++ })
  assert.equal(await wire.request('one'),true)
  assert.equal(await wire.request('two'),true)
  await wire.close()
  assert.equal(warnings,1)
  assert.deepEqual(failures.map(e=>e.message), ['Codex session closed'])
})
