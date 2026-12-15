import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { agyCliAdmin } from '../engines/agy-cli-admin.mjs'
import { resolveCliCommand } from '../engines/cli-process.mjs'
import { agyPrivateEnv } from '../server/profile-directories.mjs'

test('Windows AGY keeps private file credentials separate and binds the default receipt to the OAuth marker',
  { skip: process.platform !== 'win32' }, async t => {
    const root = mkdtempSync(join(tmpdir(), 'agy-win-'))
    const overrides = {
      HOME: root, USERPROFILE: root, DSH_HOME: root, PATH: root, SSH_CONNECTION: undefined,
      ANTIGRAVITY_GEMINI_DIR: undefined, ANTIGRAVITY_APP_DATA_DIR: undefined,
      ANTIGRAVITY_CREDENTIAL_SCOPE: undefined, AGY_ACCOUNT: undefined, AGY_ADC_AUTH: undefined,
    }
    const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]))
    function setEnv(values: NodeJS.ProcessEnv) {
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
    t.after(() => {
      setEnv(previous)
      rmSync(root, { recursive: true, force: true })
    })
    setEnv(overrides)
    const fake = join(root, 'cmdkey.cmd')
    const probe = join(root, 'probed')
    writeFileSync(fake, [
      '@echo off', 'echo probe>>"%DSH_HOME%\\probed"', 'echo %1',
      'if not exist "%DSH_HOME%\\missing" echo target=gemini:antigravity',
    ].join('\r\n'))
    assert.equal(resolveCliCommand('cmdkey').resolvedPath, fake)
    const env = agyPrivateEnv(join(root, 'isolated'))
    const isolated = join(env.HOME, '.gemini', 'antigravity-cli')
    mkdirSync(isolated, { recursive: true })
    assert.deepEqual(await agyCliAdmin.authStatus({ env }), { authenticated: false })
    writeFileSync(join(isolated, 'oauth_creds.json'), '{"refresh_token":"fixture","id_token_email":"private@example.test"}')
    assert.deepEqual(await agyCliAdmin.authStatus({ env }), { authenticated: true, account: 'private@example.test' })
    assert.deepEqual(await agyCliAdmin.logoutCli({ env }), { authenticated: false })
    assert.equal(existsSync(probe), false)

    mkdirSync(join(root, 'direct-chat'))
    const cache = join(root, '.gemini', 'antigravity-cli', 'cache')
    mkdirSync(cache, { recursive: true })
    const marker = join(cache, 'acp-auth-state.json')
    const output = 'Logged in as native@example.test.'
    const expected = { authenticated: true, account: 'native@example.test' }
    const unknown = { authenticated: true, account: 'Google OAuth' }
    for (const text of ['', 'Waiting for login…', 'Login cancelled.']) {
      assert.deepEqual(await agyCliAdmin.finishDefaultOAuth({ output: text }), { authenticated: false })
    }
    assert.deepEqual(await agyCliAdmin.finishDefaultOAuth({ output: 'Logged in.' }), unknown)
    assert.deepEqual(await agyCliAdmin.finishDefaultOAuth({ output }), expected)
    assert.equal(existsSync(probe), true)
    assert.deepEqual(await agyCliAdmin.authStatus(), expected)
    writeFileSync(marker, '{"methodId":"oauth-personal"}')
    assert.deepEqual(await agyCliAdmin.authStatus(), unknown)
    assert.deepEqual(await agyCliAdmin.finishDefaultOAuth({ output }), expected)
    assert.deepEqual(await agyCliAdmin.authStatus(), expected)
    const previousMarker = agyCliAdmin.nativeOAuthMarker()
    assert.ok(previousMarker)
    assert.deepEqual(await agyCliAdmin.finishDefaultOAuth({ output, previousMarker }), { authenticated: false })
    rmSync(marker)
    assert.deepEqual(await agyCliAdmin.authStatus(), unknown)
    writeFileSync(join(root, 'missing'), '')
    assert.deepEqual(await agyCliAdmin.authStatus(), { authenticated: false })
  })
