import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareCodexTerminalResume } from '../server/codex-terminal-resume.mjs'
import { terminalResumeCommand } from '../server/terminal-resume.mjs'

test('Codex selects the native standalone TUI only for a supported CLI; probing is shared across rows', async () => {
  const remoteId = '01234567-1234-1234-1234-123456789abc'
  for (const [help, expected] of [['Options:\n    --no-daemon\n', ' --no-daemon'], ['  --no-daemon-x\n', '']] as const) {
    let calls = 0
    const prepare = prepareCodexTerminalResume(async () => { calls++; return help })
    const [a, b] = await Promise.all([prepare(), prepare()])
    assert.equal(calls, 1); assert.equal(a, b)
    assert.equal(terminalResumeCommand(a, { remoteId }, 'default'), `codex resume${expected} ${remoteId}`)
    assert.equal(terminalResumeCommand(a, { remoteId }, 'provider:local'), `codex resume${expected} -c "model_provider='local'" ${remoteId}`)
    assert.equal(terminalResumeCommand(a, { remoteId }, 'provider:local', { 'provider:local':{env:{KEY:'fixture'}} }), undefined)
  }
})

test('an unavailable Codex help response cannot publish a potentially daemon-backed command', async () => {
  for (const help of [async () => '', async () => { throw Error('timeout') }]) {
    assert.equal((await prepareCodexTerminalResume(help)()).terminalResumeArgs, undefined)
  }
})
