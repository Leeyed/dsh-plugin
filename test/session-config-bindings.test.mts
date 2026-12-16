import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { requireSessionConfig, sessionConfigCatalog, supportsSessionConfig } from '../server/session-config.mjs'

const inactive = () => false
const stdio = (command: string, extra: Record<string, unknown> = {}) => ({ command, ...extra })
const form = (name: string, mcpServers: string[], extra: Record<string, unknown> = {}) => ({ action: 'save', name, skills: [], mcpServers, ...extra })
const unavailable = { status: 409, code: 'config_resources_unavailable' }
const inventoryError = { status: 409, code: 'config_agy_mcp_unavailable' }
const unsupported = { status: 409, code: 'session_config_unsupported' }
const conflict = (mcpName: string, origin: 'claude' | 'agy') => ({ status: 409, code: 'config_mcp_binding_conflict', mcpName, origin })

function fixture(t: TestContext, presets: Parameters<typeof sessionConfigCatalog>[0]['presets'] = []) {
  const home = mkdtempSync(join(tmpdir(), 'direct-chat-config-bindings-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const nativeRoot = join(home, '.claude')
  const file = join(home, 'configs.json')
  const paths = {
    claude: join(home, '.claude.json'),
    agy: join(home, '.gemini', 'config', 'mcp_config.json'),
    account: join(home, 'account', 'config', 'mcp_config.json'),
  }
  function write(path: string, value: unknown) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const open = () => sessionConfigCatalog({ home, nativeRoot, nativeMcpFile: paths.claude, file, presets })
  const catalog = open()
  return {
    catalog, open, paths, file, nativeRoot,
    write,
    native: (engine: keyof typeof paths, mcpServers: Record<string, unknown>, extra: Record<string, unknown> = {}) => write(paths[engine], { mcpServers, ...extra }),
    save(input: ReturnType<typeof form>) { return catalog.change(input, inactive).configs.find(c => c.name === input.name)! },
  }
}

test('zero-byte MCP files contribute no servers and are never rewritten', t => {
  const f = fixture(t)
  for (const [empty, other] of [['agy', 'claude'], ['claude', 'agy']] as const) {
    f.write(f.paths[empty], '')
    f.native(other, { working: stdio('fixture') })
    assert.deepEqual(f.catalog.snapshot().mcpOrigins, { working: [other] })
    assert.equal(readFileSync(f.paths[empty]).length, 0)
  }
  f.write(f.paths.agy, '')
  assert.deepEqual(f.catalog.snapshot().mcpServers, [])
})

test('nonempty invalid MCP files and damaged saved configurations identify the failing source', t => {
  const f = fixture(t)
  for (const engine of ['claude', 'agy'] as const) {
    for (const content of [' ', '{', 'null', '{"mcpServers":[]}']) {
      f.write(f.paths[engine], content)
      assert.throws(() => f.catalog.snapshot(), { status: 409, code: `config_${engine}_mcp_unavailable` })
    }
    f.native(engine, {})
  }
  for (const content of ['', '{', '{}']) {
    f.write(f.file, content)
    assert.throws(() => f.open().snapshot(), { status: 409, code: 'config_saved_unavailable' })
    assert.equal(readFileSync(f.file, 'utf8'), content)
  }
})

test('catalog lists valid global origins and redacts native and saved definitions', t => {
  const f = fixture(t)
  const skillPath = join(f.nativeRoot, 'skills', 'review')
  f.write(join(skillPath, 'SKILL.md'), 'fixture')
  f.native('claude', { both: stdio('private-command', { env: { TOKEN: 'private-token' } }), 'claude.only': stdio('other'), bad: {} },
    { projects: { '/work': { mcpServers: { project: stdio('project-command') } } } })
  f.native('agy', { both: stdio('other'), 'agy.only': stdio('other'), bad: { command: [] } })
  f.native('account', { accountOnly: stdio('account-command') })
  const snapshot = f.catalog.change(form('Review', ['both', 'both', 'agy.only'], {
    skills: ['review'], mcpBindings: { 'agy.only': 'agy' }, ignored: 'private-input',
  }), inactive)
  assert.deepEqual(snapshot.skills, ['review'])
  assert.deepEqual(snapshot.mcpServers, ['agy.only', 'both', 'claude.only'])
  assert.deepEqual(snapshot.mcpOrigins, { 'agy.only': ['agy'], both: ['claude', 'agy'], 'claude.only': ['claude'] })
  assert.deepEqual(snapshot.configs[0].mcpServers, ['both', 'agy.only'])
  assert.deepEqual(snapshot.configs[0].mcpBindings, { both: 'claude', 'agy.only': 'agy' })
  for (const output of [JSON.stringify(snapshot), readFileSync(f.file, 'utf8')]) {
    for (const secret of ['private-command', 'private-token', 'private-input', 'account-command', skillPath]) assert.ok(!output.includes(secret))
  }
  snapshot.configs[0].mcpBindings.both = 'agy'
  assert.equal(f.catalog.list()[0].mcpBindings.both, 'claude')
  assert.deepEqual(f.open().list(), f.catalog.list())
})

test('legacy rows default to Claude; legacy saves preserve retained bindings', t => {
  const f = fixture(t)
  f.native('claude', { old: stdio('claude'), new: stdio('claude') })
  f.native('agy', { old: stdio('agy'), agyOnly: stdio('agy') })
  f.write(f.file, [['legacy', { id: 'legacy', name: 'Legacy', skills: [], mcpServers: ['old'], extra: 'private-legacy-field' }]])
  const catalog = f.open()
  assert.deepEqual(catalog.list(), [{ id: 'legacy', name: 'Legacy', skills: [], mcpServers: ['old'], mcpBindings: { old: 'claude' }, readOnly: false }])
  assert.deepEqual(catalog.resolve('legacy').mcpServers, { old: stdio('claude') })
  assert.throws(() => catalog.resolve('legacy', 'agy'), conflict('old', 'claude'))
  assert.throws(() => catalog.change(form('New', ['agyOnly']), inactive), unavailable)
  const retained = catalog.change(form('Legacy', ['old', 'agyOnly'], {
    id: 'legacy', mcpBindings: { old: 'engine', agyOnly: 'agy' },
  }), inactive)
  assert.deepEqual(retained.configs[0].mcpBindings, { old: 'engine', agyOnly: 'agy' })
  const renamed = catalog.change(form('Renamed', ['agyOnly', 'new'], { id: 'legacy' }), inactive)
  assert.deepEqual(renamed.configs[0].mcpBindings, { agyOnly: 'agy', new: 'claude' })
  assert.ok(!readFileSync(f.file, 'utf8').includes('private-legacy-field'))
})

test('fixed bindings resolve matching target-owned stdio and HTTP definitions in both directions', t => {
  const f = fixture(t)
  const claude = {
    simple: { type: 'stdio', command: 'fixture-defaults', args: [], env: {} },
    cli: stdio('fixture', { type: 'stdio', args: ['a', 'b'], env: { Z: 'z', A: 'a' } }),
    remote: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'claude-token', 'X-Tenant': 'team' } },
  }
  const agy = {
    simple: { command: 'fixture-defaults', disabled: false },
    cli: stdio('fixture', { disabled: false, env: { A: 'a', Z: 'z' }, args: ['a', 'b'] }),
    remote: { disabled: false, serverUrl: 'https://example.test/mcp', headers: { authorization: 'agy-token', 'x-tenant': 'team' } },
  }
  f.native('claude', claude)
  f.native('agy', agy)
  const { id } = f.save(form('Fixed', ['simple', 'cli', 'remote'], { mcpBindings: { simple: 'claude', cli: 'claude', remote: 'agy' } }))
  assert.deepEqual(f.catalog.resolve(id).mcpServers, claude)
  assert.deepEqual(f.catalog.resolve(id, 'agy').mcpServers, agy)
  f.native('agy', { ...agy, remote: { ...agy.remote, headers: { Authorization: 'agy-token', 'x-tenant': 'other' } } })
  assert.throws(() => f.catalog.resolve(id), unavailable)
  f.native('agy', { ...agy, cli: { ...agy.cli, args: ['b', 'a'] } })
  assert.throws(() => f.catalog.resolve(id, 'agy'), unavailable)
  f.native('agy', { ...agy, cli: { ...agy.cli, env: { A: 'different-credential', Z: 'z' } } })
  assert.throws(() => f.catalog.resolve(id, 'agy'), unavailable)
})

test('HTTP accounts keep their Authorization and must match every other routing field', t => {
  const f = fixture(t)
  const url = 'https://example.test/mcp'
  const remote = { serverUrl: url, headers: { Authorization: 'global-secret', 'X-Workspace': 'team' }, timeout: 15 }
  const account = { url, headers: { AUTHORIZATION: 'account-secret', 'x-workspace': 'team' }, timeout: 15 }
  f.native('agy', { remote })
  f.native('account', { remote: account })
  const fixed = f.save(form('Native HTTP', ['remote'], { mcpBindings: { remote: 'agy' } })).id
  const follow = f.save(form('Follow HTTP', ['remote'], { mcpBindings: { remote: 'engine' } })).id
  const options = { agyMcpFile: f.paths.account }
  for (const id of [fixed, follow]) assert.deepEqual(f.catalog.resolve(id, 'agy', options).mcpServers, { remote: account })
  for (const drift of [
    { ...account, headers: { ...account.headers, 'x-workspace': 'different' } },
    { ...account, headers: { ...account.headers, 'X-Workspace': 'team' } },
    { ...account, headers: { ...account.headers, Authorization: 'duplicate' } },
    { ...account, headers: { ...account.headers, 'Proxy-Authorization': 'not-ignored' } },
    { ...account, timeout: 16 },
  ]) {
    f.native('account', { remote: drift })
    assert.throws(() => f.catalog.resolve(fixed, 'agy', options), unavailable)
  }
  const simple = { serverUrl: url, headers: remote.headers }
  const claude = { type: 'http', url, headers: { 'x-workspace': 'team' } }
  f.native('agy', { remote: simple })
  f.native('claude', { remote: claude })
  f.native('account', { remote: { url, headers: account.headers } })
  assert.deepEqual(f.catalog.resolve(fixed).mcpServers, { remote: claude })
  const fixedClaude = f.save(form('Fixed Claude HTTP', ['remote'])).id
  assert.deepEqual(f.catalog.resolve(fixedClaude, 'agy', options).mcpServers, { remote: { url, headers: account.headers } })
  f.native('agy', { remote: { ...simple, serverUrl: 'https://example.test/different' } })
  assert.throws(() => f.catalog.resolve(fixed), conflict('remote', 'agy'))
  assert.throws(() => f.catalog.resolve(fixedClaude, 'agy', options), unavailable)
  f.native('agy', { remote: { serverUrl: 'https://example.test/different', headers: { ...remote.headers, authorization: 'duplicate' } } })
  assert.throws(() => f.catalog.resolve(fixed), unavailable)
})

test('URL credentials and queries are opaque to cross-engine and AGY account comparison', t => {
  const f = fixture(t)
  const options = { agyMcpFile: f.paths.account }
  for (const [name, url] of Object.entries({ query: 'https://example.test/mcp?token=secret', userinfo: 'https://user:secret@example.test/mcp' })) {
    f.native('claude', { remote: { type: 'http', url } })
    f.native('agy', { remote: { serverUrl: url } })
    f.native('account', { remote: { serverUrl: url } })
    const { id } = f.save(form(name, ['remote']))
    assert.deepEqual(f.catalog.resolve(id).mcpServers, { remote: { type: 'http', url } })
    assert.throws(() => f.catalog.resolve(id, 'agy'), unavailable)
    const follow = f.save(form(`${name} follow`, ['remote'], { mcpBindings: { remote: 'engine' } })).id
    assert.throws(() => f.catalog.resolve(follow, 'agy', options), unavailable)
  }
  const sse = { type: 'sse', url: 'https://example.test/sse', headers: { Authorization: 'private' } }
  f.native('claude', { remote: sse })
  const { id } = f.save(form('Native SSE', ['remote']))
  assert.deepEqual(f.catalog.resolve(id).mcpServers, { remote: sse })
})

test('fixed uses an equivalent native alias, but prefers a matching same-name registration', t => {
  const f = fixture(t)
  const target = stdio('shared-service', { args: ['docs'] })
  const source = { type: 'stdio', ...target }
  const local = stdio('agy-local')
  f.native('claude', { docs: source })
  f.native('agy', { docs: local, 'team-docs': target })
  f.native('account', { docs: local, 'team-docs': target })
  const { id } = f.save(form('Fixed', ['docs']))
  const follow = f.save(form('Follow', ['docs'], { mcpBindings: { docs: 'engine' } })).id
  const options = { agyMcpFile: f.paths.account }
  assert.deepEqual(f.catalog.resolve(id, 'agy', options).mcpServers, { 'team-docs': target })
  assert.deepEqual(f.catalog.resolve(follow, 'agy', options).mcpServers, { docs: local })
  f.native('agy', { 'team-docs': target })
  assert.deepEqual(f.catalog.resolve(id, 'agy', options).mcpServers, { 'team-docs': target })
  assert.throws(() => f.catalog.resolve(follow, 'agy', options), unavailable)
  f.native('agy', { docs: target, 'team-docs': target, duplicate: target })
  f.native('account', { docs: target })
  assert.deepEqual(f.catalog.resolve(id, 'agy', options).mcpServers, { docs: target })
  f.native('account', { docs: local, 'team-docs': target })
  assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  f.native('claude', { 'target-docs': source })
  const reverse = f.save(form('Reverse', ['docs'], { mcpBindings: { docs: 'agy' } })).id
  assert.deepEqual(f.catalog.resolve(reverse, 'claude', options).mcpServers, { 'target-docs': source })
})

test('fixed alias must be unambiguous, collision-free and present unchanged in the AGY account', t => {
  const f = fixture(t)
  const clean = stdio('same')
  const credentialed = stdio('secret-service', { env: { TOKEN: 'secret' } })
  const http = { type: 'http', url: 'https://example.test/mcp' }
  f.native('claude', { docs: clean, secret: credentialed, http })
  f.native('agy', { docs: stdio('local'), alias: clean, clone: clean, secretAlias: credentialed, httpAlias: { serverUrl: http.url } })
  f.native('account', { docs: stdio('local'), alias: clean })
  const options = { agyMcpFile: f.paths.account }
  const { id } = f.save(form('Ambiguous', ['docs']))
  assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  assert.throws(() => f.catalog.resolve(f.save(form('Secret', ['secret'])).id, 'agy'), unavailable)
  assert.throws(() => f.catalog.resolve(f.save(form('HTTP alias', ['http'])).id, 'agy'), unavailable)
  f.native('agy', { docs: stdio('local'), alias: clean })
  const collision = f.save(form('Collision', ['docs', 'alias'], { mcpBindings: { alias: 'engine' } })).id
  assert.throws(() => f.catalog.resolve(collision, 'agy', options), unavailable)
  f.native('account', { docs: stdio('local'), alias: stdio('different') })
  assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  f.native('account', { docs: stdio('local') })
  assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
})

test('unknown cross-engine semantics and substitutions do not prove equivalence', t => {
  const f = fixture(t)
  const entries = {
    policy: stdio('fixture', { cwd: '/native', trust: true }),
    template: stdio('fixture', { env: { TOKEN: '${TOKEN}' } }),
  }
  f.native('claude', entries)
  f.native('agy', entries)
  for (const name of Object.keys(entries) as (keyof typeof entries)[]) {
    const { id } = f.save(form(name, [name]))
    assert.deepEqual(f.catalog.resolve(id).mcpServers[name], entries[name])
    assert.throws(() => f.catalog.resolve(id, 'agy'), error => (error as {code?: unknown}).code === unavailable.code && !Object.hasOwn(error as object, 'mcpName'))
  }
})

test('follow always selects the target and does not read unrelated inventories', t => {
  const f = fixture(t)
  f.native('claude', { same: stdio('claude', { env: { TOKEN: 'claude-secret' } }), fixed: stdio('claude') })
  f.native('agy', { same: stdio('agy', { env: { TOKEN: 'agy-secret' } }) })
  const { id } = f.save(form('Follow', ['same'], { mcpBindings: { same: 'engine' } }))
  const fixed = f.save(form('Claude only', ['fixed'])).id
  const empty = f.save(form('Empty', [])).id
  f.write(f.paths.claude, '{broken-claude')
  assert.deepEqual(f.catalog.resolve(id, 'agy').mcpServers, { same: stdio('agy', { env: { TOKEN: 'agy-secret' } }) })
  f.native('claude', { same: stdio('claude', { env: { TOKEN: 'claude-secret' } }), fixed: stdio('claude') })
  f.write(f.paths.agy, '{broken-agy')
  assert.deepEqual(f.catalog.resolve(id, 'claude', { agyMcpFile: f.paths.account }).mcpServers, { same: stdio('claude', { env: { TOKEN: 'claude-secret' } }) })
  assert.deepEqual(f.catalog.resolve(fixed).mcpServers, { fixed: stdio('claude') })
  assert.deepEqual(f.catalog.resolve(empty, 'agy', { agyMcpFile: f.paths.account }), { skills: [], mcpServers: {} })
  assert.throws(() => f.catalog.resolve(id, 'agy'), inventoryError)
  assert.throws(() => f.catalog.snapshot(), inventoryError)
  const before = readFileSync(f.file, 'utf8')
  assert.throws(() => f.catalog.change({ action: 'delete', id }, inactive), inventoryError)
  assert.equal(readFileSync(f.file, 'utf8'), before)
  assert.ok(f.catalog.has(id))
})

test('AGY can use a selected standalone executable without a second account registration', {skip:process.platform!=='linux'}, t => {
  const f = fixture(t)
  const options = { agyMcpFile: f.paths.account }
  const command = join(dirname(f.file),'standalone')
  writeFileSync(command,'#!/bin/sh\nexit 0\n',{mode:0o700})
  const local = stdio(command, { disabled: false, env: {}, args: [] })
  mkdirSync(dirname(f.paths.account), {recursive:true,mode:0o700})
  f.native('agy', { local })
  f.native('claude', { local: stdio(command) })
  for (const origin of ['agy', 'claude', 'engine']) {
    const { id } = f.save(form(origin, ['local'], { mcpBindings: { local: origin } }))
    assert.deepEqual(f.catalog.resolve(id, 'agy', options).mcpServers, { local })
    assert.equal(existsSync(f.paths.account), false)
  }
  const { id } = f.save(form('Explicit', ['local'], { mcpBindings: { local: 'agy' } }))
  for (const definition of [stdio('relative'), stdio('/bin/${NAME}'), stdio(f.paths.agy), stdio(f.paths.account), stdio(command, { args: ['private'] }),
    stdio(command, { env: { TOKEN: 'private' } }), stdio(command, { trust: true }), { serverUrl: 'https://example.test/mcp' }]) {
    f.native('agy', { local: definition })
    assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  }
  f.native('agy', { local })
  for (const definition of [null, {}, { ...local, disabled: true }, stdio('/other')]) {
    f.native('account', { local: definition })
    assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  }
  f.native('account', { unrelated: stdio('other') })
  assert.deepEqual(f.catalog.resolve(id, 'agy', options).mcpServers, { local })
  for (const file of [f.paths.agy,f.paths.account]) {
    chmodSync(file,0o666)
    assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
    chmodSync(file,0o600)
  }
  f.native('account', { LOCAL: { ...local,disabled:true } })
  assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  f.native('account', {})
  f.native('agy', { local, LOCAL: { ...local,disabled:true } })
  assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  f.native('agy', { local })
  rmSync(f.paths.account)
  symlinkSync(join(dirname(f.paths.account), 'missing'), f.paths.account)
  assert.throws(() => f.catalog.resolve(id, 'agy', options), inventoryError)
})

test('AGY account definition must match global even for follow, and never serves as a canonical origin', t => {
  const f = fixture(t)
  const agy = stdio('fixture', { env: { TOKEN: 'account-secret' }, trust: true })
  const options = { agyMcpFile: f.paths.account }
  f.native('claude', { same: stdio('claude') })
  f.native('agy', { same: agy })
  const { id } = f.save(form('Follow', ['same'], { mcpBindings: { same: 'engine' } }))
  const fixed = f.save(form('Fixed AGY', ['same'], { mcpBindings: { same: 'agy' } })).id
  assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  for (const invalid of [{}, { same: [] }, { same: { ...agy, trust: false } }, { same: stdio('fixture', { env: { TOKEN: 'different' }, trust: true }) }]) {
    f.native('account', invalid)
    assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
    assert.throws(() => f.catalog.resolve(fixed, 'agy', options), unavailable)
  }
  f.write(f.paths.account, '{private-parse-error')
  assert.throws(() => f.catalog.resolve(id, 'agy', options), inventoryError)
  f.native('account', { same: { trust: true, env: { TOKEN: 'account-secret' }, command: 'fixture' } })
  assert.deepEqual(f.catalog.resolve(id, 'agy', options).mcpServers, { same: agy })
  assert.deepEqual(f.catalog.resolve(fixed, 'agy', options).mcpServers, { same: agy })
  f.native('account', { same: stdio('claude') })
  assert.throws(() => f.catalog.resolve(fixed, 'claude', options), conflict('same', 'agy'))
  f.native('agy', {})
  assert.throws(() => f.catalog.resolve(id, 'agy', options), unavailable)
  assert.throws(() => f.catalog.resolve(fixed, 'claude', options), unavailable)
})

test('missing, malformed and project-only definitions cannot stand in for native globals', t => {
  const f = fixture(t)
  f.native('claude', { same: stdio('global') })
  f.native('agy', { same: stdio('global') })
  const { id } = f.save(form('Fixed', ['same']))
  for (const same of [undefined, null, [], {}, { command: '' }, { command: 'global', args: [1] },
    { command: 'global', env: [] }, { command: 'global', serverUrl: 'https://example.test' }, { serverUrl: 'ftp://example.test' }]) {
    f.native('agy', { same }, { projects: { '/work': { mcpServers: { same: stdio('global') } } } })
    assert.throws(() => f.catalog.resolve(id, 'agy'), unavailable)
  }
  for (const data of [null, [], { mcpServers: null }, { mcpServers: [] }]) {
    f.write(f.paths.agy, data)
    assert.throws(() => f.catalog.resolve(id, 'agy'), inventoryError)
  }
  f.native('agy', { same: stdio('global') })
  f.native('claude', {}, { projects: { '/work': { mcpServers: { same: stdio('global') } } } })
  assert.throws(() => f.catalog.resolve(id, 'agy'), unavailable)
  assert.throws(() => f.catalog.resolve(id), unavailable)
})

test('malformed bindings fail closed, including on reload; own prototype-like keys remain safe', t => {
  const f = fixture(t)
  const claude = Object.fromEntries(['__proto__', 'constructor', 'toString'].map(name => [name, stdio('claude')]))
  f.native('claude', claude)
  f.native('agy', { constructor: stdio('agy') })
  for (const mcpBindings of [null, ['agy'], 'agy', { constructor: null }, { constructor: 'codex' }, { extra: 'agy' }, Object.create({ constructor: 'agy' })]) {
    assert.throws(() => f.save(form('Bad', ['constructor'], { mcpBindings })), { status: 400, code: 'config_bindings_invalid' })
  }
  const special = f.save(form('Special', Object.keys(claude), { mcpBindings: JSON.parse('{"__proto__":"claude","constructor":"engine"}') }))
  assert.deepEqual(f.catalog.resolve(special.id).mcpServers, claude)
  assert.deepEqual(f.catalog.snapshot().mcpOrigins.__proto__, ['claude'])
  assert.equal(Object.getPrototypeOf(f.catalog.snapshot().mcpOrigins), Object.prototype)
  assert.throws(() => f.save(form('Inherited', ['valueOf'])), unavailable)
  f.write(f.file, [['bad', { id: 'bad', name: 'Bad', skills: [], mcpServers: ['constructor'], mcpBindings: { constructor: 'invalid' } }]])
  const reopened = f.open()
  assert.throws(() => reopened.list(), { status: 409, code: 'config_bindings_invalid' })
  assert.throws(() => reopened.resolve('bad'), { status: 409, code: 'config_bindings_invalid' })
})

test('recoverable conflicts redact definitions and follow-mcp updates only the expected binding', t => {
  const f = fixture(t)
  const claude = { same: stdio('private-claude'), untouched: stdio('shared') }
  const agy = { same: stdio('private-agy'), untouched: stdio('shared') }
  f.native('claude', claude)
  f.native('agy', agy)
  f.native('account', agy)
  const before = f.save(form('Recover', Object.keys(claude), { mcpBindings: { untouched: 'agy' } }))
  const { id } = before
  const action = { action: 'follow-mcp', id, mcpName: 'same', origin: 'claude' }
  const options = { agyMcpFile: f.paths.account }
  assert.throws(() => f.catalog.resolve(id, 'agy', options), error => {
    assert.deepEqual({ ...error as Error }, conflict('same', 'claude'))
    assert.doesNotMatch((error as Error).message + JSON.stringify(error), /private-/)
    return true
  })
  assert.throws(() => f.catalog.change(action, (editing, removing) => {
    assert.equal(editing, id)
    assert.equal(removing, false)
    return true
  }), { status: 409, code: 'config_active' })
  assert.throws(() => f.catalog.change({ ...action, origin: 'agy' }, inactive), { status: 409, code: 'config_mcp_binding_changed' })
  assert.throws(() => f.catalog.change({ ...action, mcpName: 'constructor' }, inactive), { status: 409, code: 'config_mcp_binding_changed' })
  assert.throws(() => f.catalog.change({ ...action, origin: 'engine' }, inactive), { status: 400, code: 'config_bindings_invalid' })
  f.native('agy', { untouched: agy.untouched })
  assert.throws(() => f.catalog.change(action, inactive), unavailable)
  f.native('agy', agy)
  assert.deepEqual(f.catalog.list(), [before])
  const snapshot = f.catalog.change({ ...action, name: 'Ignored', skills: ['ignored'], mcpServers: [] }, inactive)
  assert.deepEqual(snapshot.configs, [{ ...before, mcpBindings: { same: 'engine', untouched: 'agy' } }])
  assert.deepEqual(f.catalog.resolve(id, 'agy', options).mcpServers, agy)
  assert.deepEqual(f.catalog.resolve(id, 'claude').mcpServers, claude)
  assert.throws(() => f.catalog.change(action, inactive), { status: 409, code: 'config_mcp_binding_changed' })
  assert.deepEqual(f.open().list(), snapshot.configs)
})

test('no follow repair is offered for account drift or when another selected resource blocks launch', t => {
  const f = fixture(t)
  f.native('claude', { first: stdio('a'), second: stdio('b') })
  f.native('agy', { first: stdio('c'), second: stdio('d') })
  const { id } = f.save(form('Two', ['first', 'second']))
  assert.throws(() => f.catalog.resolve(id, 'agy'), unavailable)
  f.native('agy', { first: stdio('c') })
  assert.throws(() => f.catalog.resolve(id, 'agy'), unavailable)
  f.native('agy', { first: stdio('c'), second: stdio('b') })
  f.native('account', { first: stdio('a'), second: stdio('b') })
  assert.throws(() => f.catalog.resolve(id, 'agy', { agyMcpFile: f.paths.account }), unavailable)
  f.native('account', { first: stdio('c'), second: stdio('b') })
  assert.throws(() => f.catalog.resolve(id, 'agy', { agyMcpFile: f.paths.account }), conflict('first', 'claude'))
})

test('named support admits known AGY IDs but presets resolve only on Claude and stay read-only', t => {
  const preset = { id: 'preset', skills: [{ name: 'tool', path: '/private-path' }], mcpServers: { tool: stdio('private-command') } }
  const { catalog } = fixture(t, [preset])
  assert.deepEqual(catalog.list(), [{ id: 'preset', name: 'preset', skills: ['tool'], mcpServers: ['tool'], mcpBindings: { tool: 'claude' }, readOnly: true }])
  assert.deepEqual(catalog.resolve('preset'), { skills: preset.skills, mcpServers: preset.mcpServers })
  assert.equal(requireSessionConfig({ engine: 'agy', configId: 'preset' }, catalog), 'preset')
  assert.equal(supportsSessionConfig({ engine: 'agy', configId: 'missing' }, catalog), false)
  assert.equal(supportsSessionConfig({ engine: 'codex', configId: 'preset' }, catalog), false)
  assert.equal(requireSessionConfig({ engine: 'codex' }, catalog), 'default')
  assert.throws(() => catalog.resolve('preset', 'agy'), unsupported)
  assert.throws(() => catalog.change({ action: 'follow-mcp', id: 'preset', mcpName: 'tool', origin: 'claude' }, inactive), { status: 409 })
})
