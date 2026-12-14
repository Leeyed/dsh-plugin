import assert from 'node:assert/strict'
import { test } from 'node:test'
import { prepareClaudeLaunch, prepareCodexLaunch } from '../server/cli-launch.mts'

if (false) {
  // @ts-expect-error: forkFrom is not a Claude launch option.
  prepareClaudeLaunch({ customEnv: {}, forkFrom: 'source' })
  // @ts-expect-error: claudeFork is not a Codex launch option.
  prepareCodexLaunch({ customEnv: {}, claudeFork: { sessionId: 'destination', sourceId: 'source', messageId: 'message' } })
}

test('Codex bridge uses a loopback URL and passes its credential only through the environment', () => {
  const customEnv = { OPENAI_BASE_URL: 'http://127.0.0.1:8080/v1', DSH_CODEX_API_KEY: 'fixture-only-value' }
  const options = { extraArgs: ['--no-daemon'], codexDsh: true, customEnv }
  const launch = prepareCodexLaunch(options)
  assert.deepEqual(Object.keys(launch).sort(), ['args', 'env'])
  const { args, env } = launch
  assert.equal(args[0], '--no-daemon')
  assert.deepEqual(args.slice(-2), ['app-server', '--stdio'])
  assert.ok(args.some(arg => arg.includes('env_key="DSH_CODEX_API_KEY"')))
  assert.ok(!args.join(' ').includes(customEnv.DSH_CODEX_API_KEY))
  assert.equal(env.DSH_CODEX_API_KEY, customEnv.DSH_CODEX_API_KEY)
  for (const OPENAI_BASE_URL of ['https://example.invalid', 'http://127.0.0.1', 'http://127.0.0.1:8080/?key=x']) {
    assert.throws(() => prepareCodexLaunch({ ...options, customEnv: { ...customEnv, OPENAI_BASE_URL } }), /bridge configuration/)
  }
  assert.throws(() => prepareCodexLaunch({ ...options, customEnv: { OPENAI_BASE_URL: customEnv.OPENAI_BASE_URL } }), /bridge configuration/)
})

test('Claude fork pins the destination ID and message without modifying the caller environment', () => {
  const customEnv = { CLAUDECODE: 'parent' }
  const claudeFork = { sessionId: 'destination', sourceId: 'source', messageId: 'message' }
  const launch = prepareClaudeLaunch({ claudeFork, customEnv })
  assert.deepEqual(Object.keys(launch).sort(), ['args', 'claudeId', 'env'])
  const { args, env, claudeId } = launch
  assert.equal(claudeId, claudeFork.sessionId)
  assert.deepEqual(args.slice(-4), ['--resume=source', '--fork-session', '--session-id=destination', '--resume-session-at=message'])
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  assert.equal(env.CLAUDECODE, undefined)
  assert.equal(customEnv.CLAUDECODE, 'parent')
  assert.throws(() => prepareClaudeLaunch({ claudeFork, resumeId: 'other' }), /Invalid Claude fork/)
})

test('Claude model and resume options are preserved', () => {
  const { args, claudeId } = prepareClaudeLaunch({ claudeModel: 'fixture-model', resumeId: 'existing-session' })
  assert.equal(claudeId, 'existing-session')
  assert.deepEqual(args.slice(-2), ['--model=fixture-model', '--resume=existing-session'])
})

test('Codex validates fork options without adding them to the CLI arguments', () => {
  const { args, env } = prepareCodexLaunch({ forkFrom: 'source' })
  assert.deepEqual(args, ['app-server', '--stdio'])
  assert.ok(env === process.env)
  assert.throws(() => prepareCodexLaunch({ forkFrom: '' }), /Invalid Codex fork/)
  assert.throws(() => prepareCodexLaunch({ forkFrom: 'source', resumeId: 'other' }), /Invalid Codex fork/)
})

test('a fresh Claude launch generates a session ID and passes it to the CLI', () => {
  const { args, claudeId } = prepareClaudeLaunch({})
  assert.match(claudeId, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/)
  assert.equal(args.at(-1), `--session-id=${claudeId}`)
})

test('an aborted launch never attempts to prepare the bridge', () => {
  const reason = new Error('cancelled by caller')
  const signal = AbortSignal.abort(reason)
  assert.throws(() => prepareCodexLaunch({ codexDsh: true, signal }), error => error === reason)
  assert.throws(() => prepareClaudeLaunch({ signal }), error => error === reason)
  assert.throws(() => prepareCodexLaunch({ forkFrom: '', signal }), /Invalid Codex fork/)
})
