import { fixturePlugin } from './fixture-runtime.mts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { claudeCliAdmin, codexCliAdmin, resolveCliCommand } from '../engines/cli-admin.mjs'
import { writeCli } from './fixtures/node-cli.mts'

const windows = process.platform === 'win32'

async function fixture(t: TestContext, { isolatedAccounts = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'direct-chat-cli-auth-'))
  const home = join(directory, 'home')
  const env = {
    HOME: home,
    DSH_HOME: directory,
    PATH: directory,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    PROGRAMDATA: join(directory, 'ProgramData'),
    CODEX_HOME: undefined,
    CLAUDE_CONFIG_DIR: undefined,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: isolatedAccounts ? join(home, '.claude') : undefined,
    CLAUDE_CODE_USE_MANTLE: isolatedAccounts ? '1' : undefined,
    OPENAI_FEDERATION_RULE_ID: isolatedAccounts ? 'fixture' : undefined,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined,
    OPENAI_API_KEY: undefined,
  }
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(home)
  const previous = process.env
  // Keep native homedir() and the child process environment inside the fixture.
  const hostHome = { HOME: previous.HOME, USERPROFILE: previous.USERPROFILE }
  previous.HOME = previous.USERPROFILE = home
  t.after(() => {
    process.env = previous
    for (const [key, value] of Object.entries(hostHome)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env = {
    ...env, TMP: directory, TEMP: directory, TMPDIR: directory,
    ...(windows ? { SystemRoot: previous.SystemRoot, ComSpec: previous.ComSpec } : {}),
  }
  return { directory, env }
}

type RouteRequest = Readable & { method: string; url: string; headers: Record<string, string> }
type RouteResponse = {
  status?: number
  data?: unknown
  writeHead(status: number): void
  end(body: string): void
}
type RouteHandler = (req: RouteRequest, res: RouteResponse) => Promise<void>
type Dispose = () => void | Promise<void>
type CheckResponse = { status: { installed: boolean; version?: string } }
type ProfilesResponse = {
  profiles: { id: string; account?: string; authenticated?: boolean; loginCommand: string }[]
}

test('Codex status recognizes a configured API key without returning its masked value', async t => {
  const { directory, env } = await fixture(t)
  await writeCli(directory, 'codex', `
console.error('WARNING: test diagnostic')
console.error('API key configured - fixture-***value')
console.error('Authentication is checked when you send a request.')
`)
  assert.deepEqual(await codexCliAdmin.authStatus({ env }), {
    authenticated: true, account: 'API Key', label: 'API key configured',
  })
})

test('Codex version discovery prefers the selected cache unless a remote check is requested', async t => {
  const { directory, env } = await fixture(t)
  const codexHome = join(env.HOME, '.codex')
  await mkdir(codexHome)
  await writeFile(join(codexHome, 'version.json'), JSON.stringify({ latest_version: '2.0.0' }))
  await writeCli(directory, 'codex', 'console.log("codex 1.0.0")')
  let online = true
  const remote = t.mock.method(globalThis, 'fetch', async () => {
    if (!online) throw new Error('fixture offline')
    return Response.json({ version: '3.0.0' })
  })
  assert.deepEqual(await codexCliAdmin.checkUpdate({ env }), { version: '1.0.0', latestVersion: '2.0.0' })
  assert.equal(remote.mock.callCount(), 0)
  assert.equal((await codexCliAdmin.checkUpdate({ env, remote: true })).latestVersion, '3.0.0')
  online = false
  assert.equal((await codexCliAdmin.checkUpdate({ env, remote: true })).latestVersion, '2.0.0')
  await rm(join(codexHome, 'version.json'))
  online = true
  assert.equal((await codexCliAdmin.checkUpdate({ env })).latestVersion, '3.0.0')
  assert.equal(remote.mock.callCount(), 3)
})

test('Codex status exposes the ChatGPT email as the verified account identity', async t => {
  const { directory, env } = await fixture(t)
  const codexHome = join(env.HOME, '.codex')
  await mkdir(codexHome)
  const idClaims = Buffer.from(JSON.stringify({ email: 'codex@example.test' })).toString('base64url')
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: `fixture.${idClaims}.fixture` } }))
  await writeCli(directory, 'codex', 'console.log("Logged in using ChatGPT")')
  assert.deepEqual(await codexCliAdmin.authStatus({ env }), {
    authenticated: true, account: 'codex@example.test (chatgpt)', label: 'Logged in using ChatGPT', identity: 'codex@example.test',
  })
})

test('Claude status reads JSON through a pipe and disregards diagnostics and stale OAuth metadata', async t => {
  const { directory, env } = await fixture(t)
  await writeFile(join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'stale@example.test' } }))
  await writeCli(directory, 'claude', `
if (process.platform === 'linux' && !require('node:fs').fstatSync(1).isFIFO() && !require('node:fs').fstatSync(1).isSocket()) process.exit(0)
console.error('WARNING: test diagnostic')
console.log('{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}')
`)
  assert.deepEqual(await claudeCliAdmin.authStatus({ env }), {
    authenticated: true, account: 'API Key', label: 'api_key',
  })
  await writeCli(directory, 'claude', `console.log('{"loggedIn":true,"authMethod":"claude.ai","email":"active@example.test"}')`)
  assert.deepEqual(await claudeCliAdmin.authStatus({ env }), {
    authenticated: true, account: 'active@example.test', label: 'active@example.test', identity: 'active@example.test',
  })
  await writeCli(directory, 'claude', 'console.error("WARNING: test diagnostic")')
  assert.deepEqual(await claudeCliAdmin.authStatus({ env }), { authenticated: false })
})

test('isolated OAuth accounts use their own credential directories for status and logout', async t => {
  const originalFetch = globalThis.fetch
  let dispose: Dispose | undefined
  t.after(async () => {
    try { await dispose?.() } finally { globalThis.fetch = originalFetch }
  })
  const { directory, env } = await fixture(t, { isolatedAccounts: true })
  const store = join(directory, 'direct-chat')
  const claudeDefault = join(env.HOME, '.claude')
  const claudeProfile = join(store, 'profiles', 'claude', 'other')
  const codexProfile = join(store, 'profiles', 'codex', 'other')
  globalThis.fetch = async () => new Response(null, { status: 503 })
  await Promise.all([claudeDefault, claudeProfile, codexProfile].map(path => mkdir(path, { recursive: true })))
  await writeFile(join(claudeDefault, 'auth'), 'default@example.test')
  await writeFile(join(claudeProfile, 'auth'), 'isolated@example.test')
  await writeFile(join(store, 'profiles.json'), JSON.stringify({
    claude: { list: [{ id: 'other', kind: 'isolated', name: 'Claude other' }] },
    codex: { list: [{ id: 'other', kind: 'isolated', name: 'Codex other' }] },
  }))
  await writeCli(directory, 'claude', `
const { existsSync, readFileSync, unlinkSync } = require('node:fs')
const { join } = require('node:path')
const profile = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR
const command = process.argv.slice(2).join(' ')
if (command === '--version') console.log('2.1.330')
else {
  if (!${JSON.stringify([claudeDefault, claudeProfile])}.includes(profile)) process.exit(2)
  const credentials = join(profile, 'auth')
  if (command === 'auth logout') unlinkSync(credentials)
  else if (command !== 'auth status') process.exit(2)
  else if (process.env.CLAUDE_CODE_USE_MANTLE) console.log('{"loggedIn":true,"authMethod":"third_party","apiProvider":"mantle"}')
  else if (existsSync(credentials)) console.log(JSON.stringify({ loggedIn: true, email: readFileSync(credentials, 'utf8') }))
  else { console.log('{"loggedIn":false}'); process.exitCode = 1 }
}
`)
  const installCodex = (version: string) => writeCli(directory, 'codex', `
const command = process.argv.slice(2).join(' ')
if (command === '--version') console.log(${JSON.stringify(version)})
else if (command !== 'login status') process.exit(2)
else if (process.env.OPENAI_FEDERATION_RULE_ID) console.log('Logged in using workload identity')
else { console.log('Not logged in'); process.exitCode = 1 }
`)
  const codexExecutable = await installCodex('0.171.0')

  const { apply } = await fixturePlugin<RouteHandler>(new URL(`../index.mjs?${directory}`, import.meta.url).href)
  let handler: RouteHandler | undefined
  apply({ effect(fn: () => Dispose) { dispose = fn() }, connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register(route: { handler: RouteHandler }) { handler = route.handler; return () => {} } } }, { engines: ['claude', 'codex'] })
  async function call<T = unknown>(method: string, path: string, input?: Record<string, unknown>): Promise<T> {
    const req = Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []), {
      method, url: `/api/direct-chat/engines/${path}`, headers: { 'content-type': 'application/json' },
    })
    const res: RouteResponse = { writeHead(status) { this.status = status }, end(body) { this.data = JSON.parse(body) } }
    assert.ok(handler)
    await handler(req, res)
    assert.equal(res.status, 200, JSON.stringify(res.data))
    return res.data as T
  }
  assert.equal((await call<CheckResponse>('POST', 'codex/check')).status.installed, true)
  await rm(codexExecutable)
  const missing = (await call<CheckResponse>('POST', 'codex/check')).status
  assert.equal(missing.installed, false)
  assert.equal(missing.version, undefined)
  await installCodex('0.171.1')
  const restored = (await call<CheckResponse>('POST', 'codex/check')).status
  assert.equal(restored.version, '0.171.1')
  assert.equal(restored.installed, true)
  const claude = (await call<ProfilesResponse>('GET', 'claude/profiles')).profiles.find(item => item.id === 'other')
  assert.ok(claude)
  assert.equal(claude.account, 'isolated@example.test')
  if (windows) assert.match(claude.loginCommand, /^powershell\.exe -NoProfile -Command '.*\$env:CLAUDE_CODE_USE_MANTLE=\$null;/)
  else assert.match(claude.loginCommand, /-u CLAUDE_CODE_USE_MANTLE\b/)
  assert.match(claude.loginCommand, /CLAUDE_SECURESTORAGE_CONFIG_DIR=/)
  const codex = (await call<ProfilesResponse>('GET', 'codex/profiles')).profiles.find(item => item.id === 'other')
  assert.ok(codex)
  assert.equal(codex.authenticated, false)
  if (windows) assert.match(codex.loginCommand, /^powershell\.exe -NoProfile -Command '.*\$env:OPENAI_FEDERATION_RULE_ID=\$null;/)
  else assert.match(codex.loginCommand, /-u OPENAI_FEDERATION_RULE_ID\b/)
  await call('POST', 'claude/logout', { profileId: 'other' })
  await assert.rejects(readFile(join(claudeProfile, 'auth')), { code: 'ENOENT' })
  assert.equal(await readFile(join(claudeDefault, 'auth'), 'utf8'), 'default@example.test')
})

test('resolveCliCommand resolves Windows .cmd and .exe binaries from PATH', async t => {
  const { directory } = await fixture(t)
  const npmDir = join(directory, 'npm')
  const binDir = join(directory, 'bin')
  await mkdir(npmDir)
  await mkdir(binDir)
  await writeFile(join(npmDir, 'agy.cmd'), '@echo off\r\n')
  await writeFile(join(npmDir, 'codex.cmd'), '@echo off\r\n')
  await writeFile(join(binDir, 'claude.exe'), 'exe')
  await writeFile(join(binDir, 'claude.cmd'), '@echo off\r\n')

  const env = { PATH: `${npmDir};${binDir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  const agy = resolveCliCommand('agy', env, 'win32')
  assert.equal(agy.isBatch, true)
  assert.equal(agy.resolvedPath, join(npmDir, 'agy.cmd'))
  assert.deepEqual(agy.argsPrefix, ['/d', '/c', join(npmDir, 'agy.cmd')])

  const codex = resolveCliCommand('codex', env, 'win32')
  assert.equal(codex.isBatch, true)
  assert.equal(codex.resolvedPath, join(npmDir, 'codex.cmd'))

  const claude = resolveCliCommand('claude', env, 'win32')
  assert.equal(claude.isBatch, false)
  assert.equal(claude.resolvedPath, join(binDir, 'claude.exe'))
  assert.equal(claude.command, join(binDir, 'claude.exe'))

  const linux = resolveCliCommand('agy', env, 'linux')
  assert.equal(linux.command, 'agy')
  assert.deepEqual(linux.argsPrefix, [])

  await writeFile(join(binDir, 'agy.exe'), 'exe')
  assert.equal(resolveCliCommand('agy', { PATH: npmDir, Path: binDir }, 'win32').resolvedPath, join(binDir, 'agy.exe'))
  assert.equal(resolveCliCommand('agy', { Path: binDir, PATH: npmDir }, 'win32').resolvedPath, join(npmDir, 'agy.cmd'))

  const fallbackRoot = join(directory, 'win-profile')
  const agyFallbackDir = join(fallbackRoot, 'AppData', 'Local', 'agy', 'bin')
  const codexOldExtDir = join(fallbackRoot, '.vscode', 'extensions', 'openai.chatgpt-26.1117.0-win32-x64', 'bin', process.arch === 'arm64' ? 'windows-arm64' : 'windows-x86_64')
  const codexNewExtDir = join(fallbackRoot, '.vscode', 'extensions', 'openai.chatgpt-26.1120.0-win32-x64', 'bin', process.arch === 'arm64' ? 'windows-arm64' : 'windows-x86_64')
  await Promise.all([agyFallbackDir, codexOldExtDir, codexNewExtDir].map(dir => mkdir(dir, { recursive: true })))
  await writeFile(join(agyFallbackDir, 'agy.exe'), 'exe')
  await writeFile(join(codexOldExtDir, 'codex.exe'), 'exe')
  await writeFile(join(codexNewExtDir, 'codex.exe'), 'exe')
  process.env.USERPROFILE = fallbackRoot
  process.env.LOCALAPPDATA = join(fallbackRoot, 'AppData', 'Local')
  const minimalEnv = { PATH: directory, Path: directory, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  assert.equal(resolveCliCommand('agy', minimalEnv, 'win32').resolvedPath, join(agyFallbackDir, 'agy.exe'))
  assert.equal(resolveCliCommand('codex', minimalEnv, 'win32').resolvedPath, join(codexNewExtDir, 'codex.exe'))
})
