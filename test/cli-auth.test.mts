import { fixturePlugin } from './fixture-runtime.mts'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { claudeCliAdmin, codexCliAdmin, resolveCliCommand } from '../engines/cli-admin.mjs'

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
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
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
  await writeFile(join(directory, 'codex'), `#!/bin/sh
echo 'WARNING: test diagnostic' >&2
echo 'API key configured - fixture-***value' >&2
echo 'Authentication is checked when you send a request.' >&2
`, { mode: 0o700 })
  assert.deepEqual(await codexCliAdmin.authStatus({ env }), {
    authenticated: true, account: 'API Key', label: 'API key configured',
  })
})

test('Codex version discovery prefers the selected cache unless a remote check is requested', { skip: process.platform === 'win32' }, async t => {
  const { directory, env } = await fixture(t)
  const codexHome = join(env.HOME, '.codex')
  await mkdir(codexHome)
  await writeFile(join(codexHome, 'version.json'), JSON.stringify({ latest_version: '2.0.0' }))
  await writeFile(join(directory, 'codex'), '#!/bin/sh\necho "codex 1.0.0"\n', { mode: 0o700 })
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
  await writeFile(join(directory, 'codex'), '#!/bin/sh\necho "Logged in using ChatGPT"\n', { mode: 0o700 })
  assert.deepEqual(await codexCliAdmin.authStatus({ env }), {
    authenticated: true, account: 'codex@example.test (chatgpt)', label: 'Logged in using ChatGPT', identity: 'codex@example.test',
  })
})

test('Claude status reads JSON through a pipe and disregards diagnostics and stale OAuth metadata', async t => {
  const { directory, env } = await fixture(t)
  await writeFile(join(env.HOME, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'stale@example.test' } }))
  await writeFile(join(directory, 'claude'), `#!/bin/sh
${process.platform === 'linux' ? '[ -p /dev/stdout ] || exit 0' : ''}
echo 'WARNING: test diagnostic' >&2
echo '{"loggedIn":true,"authMethod":"api_key","apiProvider":"firstParty"}'
`, { mode: 0o700 })
  assert.deepEqual(await claudeCliAdmin.authStatus({ env }), {
    authenticated: true, account: 'API Key', label: 'api_key',
  })
  await writeFile(join(directory, 'claude'), '#!/bin/sh\necho \'{"loggedIn":true,"authMethod":"claude.ai","email":"active@example.test"}\'\n')
  assert.deepEqual(await claudeCliAdmin.authStatus({ env }), {
    authenticated: true, account: 'active@example.test', label: 'active@example.test', identity: 'active@example.test',
  })
  await writeFile(join(directory, 'claude'), '#!/bin/sh\necho "WARNING: test diagnostic" >&2\n')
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
  await writeFile(join(directory, 'claude'), `#!/bin/sh
credentials="$CLAUDE_SECURESTORAGE_CONFIG_DIR/auth"
[ -n "$CLAUDE_SECURESTORAGE_CONFIG_DIR" ] || credentials="$CLAUDE_CONFIG_DIR/auth"
case "$1 $2" in
  '--version ') echo '2.1.330' ;;
  'auth status')
    if [ -n "$CLAUDE_CODE_USE_MANTLE" ]; then echo '{"loggedIn":true,"authMethod":"third_party","apiProvider":"mantle"}'
    elif [ -f "$credentials" ]; then printf '{"loggedIn":true,"email":"%s"}\\n' "$(/bin/cat "$credentials")"
    else echo '{"loggedIn":false}'; exit 1; fi ;;
  'auth logout') /bin/rm "$credentials" ;;
esac
`, { mode: 0o700 })
  await writeFile(join(directory, 'codex'), `#!/bin/sh
case "$1 $2" in
  '--version ') echo '0.171.0' ;;
  'login status')
    if [ -n "$OPENAI_FEDERATION_RULE_ID" ]; then echo 'Logged in using workload identity'
    else echo 'Not logged in'; exit 1; fi ;;
esac
`, { mode: 0o700 })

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
  await rm(join(directory, 'codex'))
  const missing = (await call<CheckResponse>('POST', 'codex/check')).status
  assert.equal(missing.installed, false)
  assert.equal(missing.version, undefined)
  await writeFile(join(directory, 'codex'), '#!/bin/sh\n[ "$1" = "--version" ] && echo 0.171.1\n', { mode: 0o700 })
  const restored = (await call<CheckResponse>('POST', 'codex/check')).status
  assert.equal(restored.version, '0.171.1')
  assert.equal(restored.installed, true)
  const claude = (await call<ProfilesResponse>('GET', 'claude/profiles')).profiles.find(item => item.id === 'other')
  assert.ok(claude)
  assert.equal(claude.account, 'isolated@example.test')
  assert.match(claude.loginCommand, /-u CLAUDE_CODE_USE_MANTLE\b/)
  assert.match(claude.loginCommand, /CLAUDE_SECURESTORAGE_CONFIG_DIR=/)
  const codex = (await call<ProfilesResponse>('GET', 'codex/profiles')).profiles.find(item => item.id === 'other')
  assert.ok(codex)
  assert.equal(codex.authenticated, false)
  assert.match(codex.loginCommand, /-u OPENAI_FEDERATION_RULE_ID\b/)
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
