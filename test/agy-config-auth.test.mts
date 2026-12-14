import assert from 'node:assert/strict'
import { chmodSync, chownSync, linkSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { assertAgyFixedOAuthAvailable } from '../server/agy-config-auth.mjs'

const linux = { skip: process.platform !== 'linux' }
const sentinel = 'fixture-secret-do-not-report'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'agy-fixed-auth-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const accountHome = join(root, 'account')
  const geminiDirectory = join(accountHome, '.gemini')
  const appDataDirectory = join(geminiDirectory, 'antigravity-cli')
  const cache = join(appDataDirectory, 'cache')
  const token = join(appDataDirectory, 'antigravity-oauth-token')
  const state = join(cache, 'acp-auth-state.json')
  const settings = join(appDataDirectory, 'settings.json')
  mkdirSync(cache, { recursive: true, mode: 0o700 })
  writeFileSync(token, 'opaque bytes, not a JSON token', { mode: 0o600 })
  writeFileSync(state, '{"methodId":"oauth-personal"}', { mode: 0o600 })
  const env = { HOME: accountHome, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null/dsh-agy-private-bus' }
  return { root, token, state, settings, cache, input: { accountHome, geminiDirectory, appDataDirectory, env, hostEnv: {}, sourceEnv: {} } }
}

function rejects(input: NonNullable<Parameters<typeof assertAgyFixedOAuthAvailable>[0]>, reason: RegExp) {
  assert.throws(() => assertAgyFixedOAuthAvailable(input), (error: Error & { code?: unknown; status?: unknown }) => {
    assert.equal(error.code, 'agy_config_auth_unavailable')
    assert.equal(error.status, 409)
    assert.match(error.message, reason)
    assert.ok(!error.message.includes(sentinel))
    if (input.accountHome) assert.ok(!error.message.includes(input.accountHome))
    assert.equal(error.cause, undefined)
    return true
  })
}

test('accepts native fixed OAuth synchronously without reading or changing the token', linux, t => {
  const { input, token, settings } = fixture(t)
  utimesSync(token, 1, new Date())
  const before = lstatSync(token)
  assert.equal(assertAgyFixedOAuthAvailable(input), undefined)
  writeFileSync(settings, '\uFEFF{"agentMode":"plan","model":"fixture-model","permissions":{"deny":["command(*)"]}}')
  assert.equal(assertAgyFixedOAuthAvailable(input), undefined)
  const after = lstatSync(token)
  for (const attr of ['atimeMs', 'mtimeMs', 'ctimeMs', 'mode', 'size', 'ino'] as const) assert.equal(after[attr], before[attr], attr)
})

test('requires matching isolated HOME and native data paths plus disabled Linux keyring', linux, t => {
  const { input, root } = fixture(t)
  rejects({ ...input, hostEnv: undefined }, /explicit launch/)
  rejects({ ...input, sourceEnv: undefined }, /explicit launch/)
  rejects({ ...input, env: { ...input.env, HOME: root } }, /isolated account HOME/)
  rejects({ ...input, geminiDirectory: join(root, 'lease') }, /native data directories/)
  rejects({ ...input, appDataDirectory: join(root, 'foreign-data') }, /native data directories/)
  rejects({ ...input, env: { HOME: input.accountHome } }, /keyring/)
  rejects({ ...input, env: { ...input.env, DBUS_SESSION_BUS_ADDRESS: sentinel } }, /keyring/)
  assert.equal(assertAgyFixedOAuthAvailable({ ...input, hostEnv: { HOME: root, DBUS_SESSION_BUS_ADDRESS: 'fixture-bus' } }), undefined)
})

test('rejects known auth routes independently in launch, host and raw source environments', linux, t => {
  const { input } = fixture(t)
  for (const layer of ['env', 'hostEnv', 'sourceEnv'] as const) {
    for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'AGY_ACCOUNT', 'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_VERTEX_BASE_URL',
      'CODE_ASSIST_ENDPOINT', 'ANTIGRAVITY_APP_DATA_DIR', 'ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_CREDENTIAL_SCOPE']) {
      rejects({ ...input, [layer]: { ...input[layer], [key]: sentinel } }, /routing override/)
    }
  }
  rejects({ ...input, env: { ...input.env, AGY_ADC_AUTH: undefined }, sourceEnv: { AGY_ADC_AUTH: 'false' } }, /routing override/)
  assert.equal(assertAgyFixedOAuthAvailable({ ...input, env: { ...input.env, AGY_ADC_AUTH: undefined } }), undefined)
})

test('rejects linked or writable account directories', linux, t => {
  const { input, root, cache } = fixture(t)
  chmodSync(cache, 0o770)
  rejects(input, /owner-controlled account directories/)
  chmodSync(cache, 0o700)
  const moved = join(root, 'moved-account-data')
  renameSync(input.appDataDirectory, moved)
  symlinkSync(moved, input.appDataDirectory)
  rejects(input, /owner-controlled account directories/)
})

test('requires a single-link owner-only regular token file; does not repair it', linux, t => {
  const { input, token, root } = fixture(t)
  for (const mode of [0o400, 0o640, 0o660, 0o4600]) {
    chmodSync(token, mode)
    rejects(input, /0600 regular token/)
    assert.equal(lstatSync(token).mode & 0o7777, mode)
  }
  chmodSync(token, 0o600)
  if (process.geteuid!() === 0) {
    chownSync(token, 65534, process.getegid!())
    rejects(input, /0600 regular token/)
    chownSync(token, process.geteuid!(), process.getegid!())
  }
  const alias = join(root, 'alias')
  linkSync(token, alias)
  rejects(input, /0600 regular token/)
  rmSync(token)
  rejects(input, /0600 regular token/)
  symlinkSync(alias, token)
  rejects(input, /0600 regular token/)
  rmSync(token)
  mkdirSync(token, { mode: 0o600 })
  rejects(input, /0600 regular token/)
})

test('requires explicit ACP oauth-personal state and never follows its links', linux, t => {
  const { input, state, token } = fixture(t)
  for (const text of ['{"methodId":"gemini-api-key"}', '{}', 'null', '{' + sentinel, ' '.repeat(4097)]) {
    writeFileSync(state, text)
    rejects(input, /requires native ACP oauth-personal state/)
  }
  rmSync(state)
  rejects(input, /requires native ACP oauth-personal state/)
  symlinkSync(token, state)
  rejects(input, /requires native ACP oauth-personal state/)
})

test('fails closed on conflicting or unsafe account settings without disclosing content', linux, t => {
  const { input, settings, token } = fixture(t)
  for (const value of [{ modelProvider: 'gemini' }, { providers: {} }, { endpoint: sentinel },
    { modelConfig: { custom_endpoint: sentinel } }, { baseURL: sentinel }, { security: { auth: { apiKey: sentinel } } },
    { customModelsConfig: { models: [] } }, { modelProvider: null }, [], null, sentinel]) {
    writeFileSync(settings, JSON.stringify(value))
    rejects(input, /without authentication or routing overrides/)
  }
  for (const malformed of ['{' + sentinel, ' '.repeat(1024 * 1024 + 1)]) {
    writeFileSync(settings, malformed)
    rejects(input, /without authentication or routing overrides/)
  }
  rmSync(settings)
  symlinkSync(token, settings)
  rejects(input, /without authentication or routing overrides/)
})
