import { fixturePlugin } from './fixture-runtime.mts'
import { writeCli } from './fixtures/node-cli.mts'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

type Dispose = () => void | Promise<void>
type RouteRequest = Readable & { method: string; url: string; headers: Record<string, string> }
type RouteResponse = EventEmitter & { writeHead(status: number): void; end(body: string): void }
type RouteHandler = (req: RouteRequest, res: RouteResponse) => Promise<void>
type Login = {
  loginId: string; profileId: string; status: string; authUrl?: string; account?: string; error?: string; errorCode?: string
  terminal?: boolean; terminalKey?: string; needsCode?: boolean
}
type Profile = {
  id: string; kind: string; name: string; account?: string; authenticated?: boolean; loginCommand?: string; isDefault?: boolean
}
type Profiles = { profiles: Profile[] }
type Active = { login: Login | null }

test('browser OAuth and private login terminals keep only successful isolated accounts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-oauth-'))
  // Exercise file credentials without consulting the system credential store.
  await writeCli(dir, process.platform === 'win32' ? 'cmdkey' : 'busctl', 'process.exit(1)')
  const oldPath = process.env.PATH
  const oldDsh = process.env.DSH_HOME
  const oldXdgConfig = process.env.XDG_CONFIG_HOME
  const oldHome = process.env.HOME
  const oldUserProfile = process.env.USERPROFILE
  const oldDisplay = process.env.DISPLAY
  const oldWaylandDisplay = process.env.WAYLAND_DISPLAY
  const oldAgyAppData = process.env.ANTIGRAVITY_APP_DATA_DIR
  const oldAgyGemini = process.env.ANTIGRAVITY_GEMINI_DIR
  process.env.PATH = dir + delimiter + oldPath
  process.env.DSH_HOME = dir
  process.env.XDG_CONFIG_HOME = join(dir, 'default-config')
  process.env.HOME = join(dir, 'default-home')
  process.env.USERPROFILE = process.env.HOME
  process.env.DISPLAY = ':0'
  process.env.WAYLAND_DISPLAY = 'wayland-0'
  delete process.env.ANTIGRAVITY_APP_DATA_DIR
  delete process.env.ANTIGRAVITY_GEMINI_DIR
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 503 })
  let dispose: Dispose | undefined
  t.after(async () => {
    await dispose?.()
    globalThis.fetch = originalFetch
    process.env.PATH = oldPath
    if (oldDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldDsh
    if (oldXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = oldXdgConfig
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldUserProfile
    if (oldDisplay === undefined) delete process.env.DISPLAY
    else process.env.DISPLAY = oldDisplay
    if (oldWaylandDisplay === undefined) delete process.env.WAYLAND_DISPLAY
    else process.env.WAYLAND_DISPLAY = oldWaylandDisplay
    if (oldAgyAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR
    else process.env.ANTIGRAVITY_APP_DATA_DIR = oldAgyAppData
    if (oldAgyGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR
    else process.env.ANTIGRAVITY_GEMINI_DIR = oldAgyGemini
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(join(dir, 'default-config', 'antigravity'), { recursive: true })
  const defaultScope = join(dir, 'default-config', 'antigravity', 'credential-user-scope')
  await writeFile(defaultScope, 'default fixture')
  const defaultCredentials = join(process.env.HOME, '.gemini', 'antigravity-cli')
  await mkdir(defaultCredentials, { recursive: true })
  const defaultToken = join(defaultCredentials, 'antigravity-oauth-token')
  const defaultSignIn = JSON.stringify({
    token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' },
    id_token_email: 'primary@example.test',
  })
  await writeFile(defaultToken, defaultSignIn)
  const loginCli = String.raw`
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const env = process.env
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('1.0.0')
  process.exit(0)
}
async function readCode() {
  const lines = createInterface({ input: process.stdin, terminal: false })
  for await (const line of lines) {
    process.stdin.destroy()
    return line
  }
}
`
  await writeCli(dir, 'agy', loginCli + String.raw`
if (args.join(' ') === '--print /logout') {
  console.error('/logout is not available in print mode')
  process.exit(2)
}
if (args.join(' ') !== 'acp --login') process.exit(3)
if (env.DISPLAY || env.WAYLAND_DISPLAY) process.exit(9)
if (process.platform === 'linux' && env.DBUS_SESSION_BUS_ADDRESS !== 'unix:path=/dev/null/dsh-agy-private-bus') process.exit(8)
if (process.platform === 'win32' && (!env.SSH_CONNECTION || env.USERPROFILE !== env.HOME)) process.exit(8)
appendFileSync(join(env.DSH_HOME, 'attempts'), env.HOME + '\n')
if (env.HOME === env.DSH_HOME || env.XDG_CONFIG_HOME !== join(env.HOME, '.config')) process.exit(4)
await delay(300)
console.log('Documentation at https://example.test/help')
console.log('Open this URL in your local browser to sign in:')
console.log('https://accounts.google.com/o/oauth2/auth?state=fixture')
const code = await readCode()
if (code === 'no-credentials') process.exit(0)
if (code === 'rejected-code') {
  console.error('Failed to exchange: invalid_grant')
  process.exit(1)
}
if (code !== 'fixture-code') process.exit(5)
const credentials = join(env.HOME, '.gemini', 'antigravity-cli')
mkdirSync(credentials, { recursive: true })
writeFileSync(join(credentials, 'antigravity-oauth-token'), JSON.stringify({
  token: { access_token: 'fixture-access', refresh_token: 'fixture-refresh' },
  id_token_email: 'isolated@example.test',
}))
`, 'mjs')
  await writeCli(dir, 'codex', loginCli + `
if (args.join(' ') === 'login status') {
  if (!env.CODEX_HOME || !existsSync(join(env.CODEX_HOME, 'fixture-credentials'))) process.exit(1)
  console.log('Logged in using ChatGPT')
} else if (args.join(' ') === 'login') {
  if (!statSync(env.CODEX_HOME).isDirectory()) process.exit(2)
  console.log('https://auth.openai.com/oauth/authorize?state=fixture')
  await delay(200)
  writeFileSync(join(env.CODEX_HOME, 'fixture-credentials'), '')
}
`, 'mjs')
  await writeCli(dir, 'claude', loginCli + `
const directory = env.CLAUDE_CONFIG_DIR
if (args.join(' ') === 'auth status') {
  const loggedIn = Boolean(directory && existsSync(join(directory, 'fixture-credentials')))
  console.log(JSON.stringify(loggedIn ? { loggedIn, email: 'test@example.test' } : { loggedIn }))
} else if (args.join(' ') === 'auth login') {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !statSync(directory).isDirectory()) process.exit(2)
  if (env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== directory) process.exit(3)
  if (env.ANTHROPIC_API_KEY) process.exit(4)
  process.stdin.setRawMode(true)
  console.log('https://claude.ai/oauth/authorize?state=fixture')
  if (await readCode() === 'fixture-code') writeFileSync(join(directory, 'fixture-credentials'), '')
}
`, 'mjs')

  const { apply } = await fixturePlugin<RouteHandler>()
  let handler: RouteHandler | undefined
  apply({
    effect(fn: () => Dispose) { dispose = fn() },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register(route: { handler: RouteHandler }) { handler = route.handler; return () => {} } },
  }, { engines: ['agy', 'codex', 'claude'] })

  async function call<T = unknown>(method: string, suffix: string, data?: object, expected = 200): Promise<T> {
    const req = Object.assign(Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []), {
      url: `/api/direct-chat/engines${suffix ? `/${suffix}` : ''}`, method, headers: { 'content-type': 'application/json' },
    })
    let status: number | undefined
    let result: T | undefined
    const res = Object.assign(new EventEmitter(), {
      writeHead(code: number) { status = code },
      end(body: string) { result = JSON.parse(body) },
    })
    assert(handler)
    await handler(req, res)
    assert.equal(status, expected, JSON.stringify(result))
    assert(result !== undefined)
    return result
  }

  async function waitFor(id: string, status: string, engine = 'agy') {
    let login: Login | undefined
    for (let i = 0; i < 100; i++) {
      login = await call<Login>('GET', `${engine}/login/${id}`)
      if (login.status === status) return login
      if (login.status === 'error') break
      await delay(20)
    }
    assert.equal(login?.status, status, login?.error ?? `Expected ${engine} login to reach ${status}`)
    return login
  }

  const start = () => call<Login>('POST', 'agy/login/start', { createProfile: true })
  const [login, duplicate] = await Promise.all([start(), start()])
  assert.equal(login.status, 'waiting_url')
  assert.equal(duplicate.loginId, login.loginId)
  const active = await call<Active>('GET', 'all/login/active')
  assert(active.login)
  assert.equal(active.login.loginId, login.loginId)
  const profiles = () => call<Profiles>('GET', 'agy/profiles').then(result => result.profiles)
  assert.deepEqual((await profiles()).map(profile => profile.id), ['default'])
  assert.equal((await profiles())[0].account, 'primary@example.test')
  const authorized = await waitFor(login.loginId, 'waiting_auth')
  assert.equal(authorized.authUrl, 'https://accounts.google.com/o/oauth2/auth?state=fixture')
  assert.equal((await start()).loginId, login.loginId)
  const invalid = await call<{ code: string }>('POST', `agy/login/${login.loginId}/code`, { code: 'https://antigravity.google/oauth-callback?code=fixture&state=old' }, 400)
  assert.equal(invalid.code, 'oauth_callback_invalid')
  await call('POST', `agy/login/${login.loginId}/code`, { code: 'fixture-code' })
  assert.equal((await waitFor(login.loginId, 'done')).account, 'isolated@example.test')
  assert.equal((await call<Active>('GET', 'all/login/active')).login, null)
  const list = await profiles()
  assert.equal(list.length, 2)
  assert.equal(list[1].id, login.profileId)
  assert.equal(list[1].kind, 'isolated')
  assert.equal(list[1].authenticated, true)
  if (process.platform === 'linux') {
    assert(list[1].loginCommand)
    assert.match(list[1].loginCommand, /DBUS_SESSION_BUS_ADDRESS='unix:path=\/dev\/null\/dsh-agy-private-bus'/)
  }
  assert.equal(list[1].account, 'isolated@example.test')
  assert.equal(list[1].name, 'isolated@example.test')
  const renamed = await call<Profiles>('POST', 'agy/profiles', { action: 'update', profileId: login.profileId, name: 'Work Google account' })
  assert.equal(renamed.profiles[1].name, 'Work Google account')
  const { engines } = await call<{ engines: (Profiles & { id: string })[] }>('GET', '')
  const agy = engines.find(engine => engine.id === 'agy')
  assert(agy)
  assert.deepEqual(agy.profiles.find(profile => profile.id === login.profileId), {
    id: login.profileId, kind: 'isolated', name: 'Work Google account', account: 'isolated@example.test',
  })

  const cancelled = await start()
  await waitFor(cancelled.loginId, 'waiting_auth')
  await call('POST', `agy/login/${cancelled.loginId}/cancel`, {})
  await waitFor(cancelled.loginId, 'cancelled')
  assert.equal((await call<Active>('GET', 'all/login/active')).login, null)
  assert.equal((await profiles()).length, 2)
  const attempts = (await readFile(join(dir, 'attempts'), 'utf8')).trim().split('\n')
  assert.deepEqual(attempts, [login, cancelled].map(job => join(dir, 'direct-chat', 'profiles', 'agy', job.profileId)))
  assert.equal(await readFile(defaultScope, 'utf8'), 'default fixture')

  const missingCredentials = await start()
  await waitFor(missingCredentials.loginId, 'waiting_auth')
  await call('POST', `agy/login/${missingCredentials.loginId}/code`, { code: 'no-credentials' })
  const failedAgy = await waitFor(missingCredentials.loginId, 'error')
  assert(failedAgy.error)
  assert.match(failedAgy.error, /without saving OAuth credentials for this account/)
  assert.equal(failedAgy.account, undefined)
  assert.equal(failedAgy.errorCode, 'engineSettings.oauthMissing')
  const rejected = await start()
  await waitFor(rejected.loginId, 'waiting_auth')
  await call('POST', `agy/login/${rejected.loginId}/code`, {code:'rejected-code'})
  assert.equal((await waitFor(rejected.loginId, 'error')).errorCode, 'engineSettings.oauthRejected')
  assert.equal((await profiles()).length, 2)

  const isolatedDir = join(attempts[0], '.gemini', 'antigravity-cli')
  await mkdir(join(isolatedDir, 'cache'), { recursive: true })
  const marker = join(isolatedDir, 'cache', 'acp-auth-state.json')
  const settings = join(isolatedDir, 'settings.json')
  await writeFile(marker, '{"methodId":"oauth-personal"}')
  await writeFile(settings, '{"keep":"settings"}')
  await call('POST', 'agy/profiles', { action: 'setDefault', profileId: login.profileId })
  await call('POST', 'agy/logout', { profileId: login.profileId })
  const signedOut = await profiles()
  assert.equal(signedOut[0].authenticated, true)
  assert.equal(signedOut[1].authenticated, false)
  assert.equal(signedOut[1].account, undefined)
  assert.equal(signedOut[1].name, 'Work Google account')
  assert.equal(signedOut[1].isDefault, true)
  assert.equal(await readFile(defaultToken, 'utf8'), defaultSignIn)
  assert.equal(await readFile(defaultScope, 'utf8'), 'default fixture')
  assert.equal(await readFile(settings, 'utf8'), '{"keep":"settings"}')
  await assert.rejects(readFile(join(isolatedDir, 'antigravity-oauth-token')), { code: 'ENOENT' })
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  await call('POST', 'agy/logout', { profileId: login.profileId })
  const movedDirectory = isolatedDir + '.saved'
  const originalHistory = join(defaultCredentials, 'conversations', 'preserved.db')
  await mkdir(join(defaultCredentials, 'conversations'), { recursive: true })
  await writeFile(originalHistory, 'original history')
  await rename(isolatedDir, movedDirectory)
  await symlink(defaultCredentials, isolatedDir, process.platform === 'win32' ? 'junction' : 'dir')
  const unsafeLogout = await call<{ code: string }>('POST', 'agy/logout', { profileId: login.profileId }, 409)
  assert.equal(unsafeLogout.code, 'agy_logout_storage')
  assert.equal(await readFile(defaultToken, 'utf8'), defaultSignIn)
  assert.equal(await readFile(originalHistory, 'utf8'), 'original history')
  await rm(isolatedDir)
  await rename(movedDirectory, isolatedDir)

  const attach = async (login: Login) => {
    assert.equal(login.terminal,true)
    assert.ok(login.terminalKey)
    assert.ok(!login.needsCode && !login.authUrl)
    const url = `/api/direct-chat/engines/claude/login/${login.loginId}/terminal`
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({terminalKey:login.terminalKey,cols:90,rows:24}))]), {
      url, method:'POST', headers:{'content-type':'application/json'},
    })
    const ready = Promise.withResolvers<void>()
    let output = ''
    const res = Object.assign(new EventEmitter(), {
      writableLength:0,
      writeHead(code:number, headers:Record<string,string> = {}) {
        assert.equal(code,200)
        assert.match(headers['Cache-Control'],/no-store/)
      },
      flushHeaders() {},
      write(chunk:string) { output += chunk; if (output.includes('state=fixture')) ready.resolve(); return true },
      end() { res.emit('close') },
    })
    assert.ok(handler)
    await handler(req,res)
    await Promise.race([ready.promise,delay(3000,undefined,{ref:false}).then(()=>assert.fail('no terminal output'))])
    return res
  }
  for (const engine of ['codex', 'claude']) {
    const list = () => call<Profiles>('GET', `${engine}/profiles`).then(result => result.profiles.filter(profile => profile.kind === 'isolated'))
    await call('POST', `${engine}/login/start`, { profileId: 'missing' }, 409)
    const login = await call<Login>('POST', `${engine}/login/start`, { createProfile: true })
    assert.equal((await list()).length, 0)
    await waitFor(login.loginId, 'waiting_auth', engine)
    if (engine === 'claude') {
      const path=`claude/login/${login.loginId}`
      assert.equal((await call<Active>('GET','all/login/active')).login,null)
      await call('POST','claude/login/start',{createProfile:true},409)
      await call('POST',path+'/code',{code:'fixture-code'},404)
      await call('POST',path+'/terminal',{terminalKey:'wrong',cols:80,rows:24},403)
      await attach(login)
      const snapshot=await call<Login>('GET',path)
      assert.ok(!snapshot.authUrl && !snapshot.terminalKey)
      await call('POST',path+'/terminal',{terminalKey:login.terminalKey,cols:80,rows:24},409)
      await call('POST',path+'/input',{action:'write',terminalKey:'wrong',data:'fixture-code\r'},403)
      await call('POST',path+'/input',{action:'resize',terminalKey:login.terminalKey,cols:40,rows:18})
      await call('POST',path+'/input',{action:'write',terminalKey:login.terminalKey,data:'fixture-code\r'})
    }
    await waitFor(login.loginId, 'done', engine)
    assert.equal((await list())[0].id, login.profileId)
  }

  const failed = await call<Login>('POST', 'claude/login/start', { createProfile: true })
  await attach(failed)
  await call('POST', `claude/login/${failed.loginId}/input`, {terminalKey:failed.terminalKey,action:'write',data:'wrong-code\r'})
  const failedClaude = await waitFor(failed.loginId, 'error', 'claude')
  assert(failedClaude.error)
  assert.match(failedClaude.error, /without storing OAuth credentials/)
  for (const connected of [false,true]) {
    const pending = await call<Login>('POST', 'claude/login/start', { createProfile: true })
    if (connected) (await attach(pending)).emit('close')
    else await call('POST',`claude/login/${pending.loginId}/cancel`,{})
    await waitFor(pending.loginId,'cancelled','claude')
    await call('POST',`claude/login/${pending.loginId}/input`,{terminalKey:pending.terminalKey,action:'write',data:'ignored'},409)
  }
  const claude = await call<Profiles>('GET', 'claude/profiles')
  assert.equal(claude.profiles.filter(profile => profile.kind === 'isolated').length, 1)
  const pending = await call<Login>('POST','claude/login/start',{createProfile:true})
  const stream = await attach(pending)
  const pendingDir = join(dir,'direct-chat','profiles','claude',pending.profileId)
  assert.ok((await stat(pendingDir)).isDirectory())
  let closed = false
  stream.once('close',()=>{ closed=true })
  assert.ok(dispose)
  await dispose()
  dispose = undefined
  assert.ok(closed)
  await assert.rejects(stat(pendingDir),{code:'ENOENT'})
})
