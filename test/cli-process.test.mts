import assert from 'node:assert/strict'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { test } from 'node:test'
import { execCliFile, hasCliSearchOverride, spawnCli } from '../engines/cli-process.mjs'

const script = 'process.stdin.pipe(process.stdout); process.stderr.write("diagnostic")'

test('CLI search overrides follow the execution platform', () => {
  assert.equal(hasCliSearchOverride({ Path: 'tools' }, 'win32'), true)
  assert.equal(hasCliSearchOverride({ PathExt: '.CMD' }, 'win32'), true)
  assert.equal(hasCliSearchOverride({ Path: 'tools', PATHEXT: '.CMD' }, 'linux'), false)
  assert.equal(hasCliSearchOverride({ PATH: 'tools' }, 'darwin'), true)
})

test('spawnCli pipes stdin, stdout, and stderr when requested', async () => {
  const child = spawnCli(process.execPath, ['-e', script], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] })
  const result = Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
  child.stdin.end('input')
  assert.deepEqual(await result, [[0, null], 'input', 'diagnostic'])
})

test('spawnCli keeps stdin and stdout piped when stderr is ignored', async () => {
  const child = spawnCli(process.execPath, ['-e', script], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
  const stderr: null = child.stderr
  assert.equal(stderr, null)
  const result = Promise.all([once(child, 'close'), text(child.stdout)])
  child.stdin.end('input')
  assert.deepEqual(await result, [[0, null], 'input'])
})

test('execCliFile preserves arguments, output encoding, and the child handle', async () => {
  const args = ['-e', 'process.stdout.write(process.argv[1]); process.stderr.write("diagnostic")', 'two words']
  const result = execCliFile(process.execPath, args, { env: {} })
  assert.ok(result.child.pid)
  assert.deepEqual(await result, { stdout: 'two words', stderr: 'diagnostic' })
  assert.deepEqual(await execCliFile(process.execPath, args, { env: {}, encoding: 'buffer' }), {
    stdout: Buffer.from('two words'), stderr: Buffer.from('diagnostic'),
  })
})
