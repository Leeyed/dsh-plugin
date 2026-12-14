// Run under unshare -Ucnpf --mount-proc --keep-caps; bring lo up, then use
// setpriv (all capabilities dropped, no-new-privs) and env -i with a temporary HOME.
// Pass the absolute path to the installed Claude executable as the only argument.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { claudeProvider, type ClaudeFixtureRequest } from './fixtures/claude-provider.mts'

type Event = { type: string; subtype?: string; tools?: string[]; result?: string }

const exec = promisify(execFile)
const claude = process.argv[2]
assert(process.platform === 'linux' && claude && isAbsolute(claude) && process.argv.length === 3)
const status = await readFile('/proc/self/status', 'utf8')
for (const field of ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb']) {
  assert.match(status, new RegExp(`^${field}:\\s+0+$`, 'm'), `drop ${field} before running this probe`)
}
assert.match(status, /^NoNewPrivs:\s+1$/m)
const path = '/usr/bin:/bin'
const {stdout: links} = await exec('/usr/bin/ip', ['-j', 'link', 'show'], {env: {PATH: path}})
const interfaces: {ifname: string; flags: string[]}[] = JSON.parse(links)
assert.deepEqual(interfaces.map(link => link.ifname), ['lo'], 'refusing to run outside loopback-only isolation')
assert(interfaces[0].flags.includes('UP') && interfaces[0].flags.includes('LOOPBACK'))

const root = await mkdtemp('/tmp/dc-claude-mcp-overlay-')
const requests: ClaudeFixtureRequest<'overlay'>[] = []
const api = claudeProvider('overlay', requests)
const fixture = fileURLToPath(new URL('./fixtures/config-mcp.mts', import.meta.url))
const json = (file: string, value: unknown) => writeFile(file, JSON.stringify(value), {mode: 0o600})

try {
  await new Promise<void>((resolve, reject) => api.once('error', reject).listen(0, '127.0.0.1', resolve))
  const address = api.address()
  assert(address && typeof address !== 'string' && address.address === '127.0.0.1')
  const variants = [
    ['native', false, false], ['overlay', true, false],
    ['native-disabled', false, true], ['overlay-disabled', true, true],
  ] as const
  for (const [label, overlay, disabled] of variants) {
    const base = join(root, label), cwd = join(base, 'work'), home = join(base, 'home')
    const config = join(base, 'account'), ready = join(base, 'ready')
    const env = {
      PATH: path, HOME: home, LANG: 'C.UTF-8',
      XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local', 'state'),
      XDG_RUNTIME_DIR: join(home, 'run'), DBUS_SESSION_BUS_ADDRESS: `unix:path=${home}/no-dbus`,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      CLAUDE_CONFIG_DIR: config, CLAUDE_SECURESTORAGE_CONFIG_DIR: config,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`, ANTHROPIC_API_KEY: 'fixture-overlay',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    }
    await Promise.all([home, config, ready, join(cwd, '.claude'), env.XDG_RUNTIME_DIR]
      .map(dir => mkdir(dir, {recursive: true, mode: 0o700})))
    await exec('/usr/bin/git', ['init', '-q'], {cwd, env})
    const mcp = (source: string, name: string) => ({
      command: process.execPath, args: [fixture, `${source}-${name}`, join(ready, `${source}-${name}`)],
    })
    const servers = (source: string, ...names: string[]) => Object.fromEntries(names.map(name => [name, mcp(source, name)]))
    await json(join(home, '.claude.json'), {mcpServers: servers('home', 'home-only')})
    await json(join(config, '.claude.json'), {
      mcpServers: servers('user', 'user-clash', 'user-only', 'user-switch', 'user-project-switch'),
      ...(disabled ? {disabledMcpServers: ['user-switch']} : {}),
      projects: {[cwd]: {
        mcpServers: servers('local', 'local-clash', 'local-switch'),
        ...(disabled ? {disabledMcpServers: ['local-switch', 'user-project-switch']} : {}),
      }},
    })
    await json(join(cwd, '.mcp.json'), {mcpServers: servers('project', 'project-clash', 'project-switch')})
    await json(join(config, 'settings.json'), {permissions: {deny: ['WebFetch']}})
    await json(join(cwd, '.claude', 'settings.json'), {permissions: {deny: ['Edit']}})
    await json(join(cwd, '.claude', 'settings.local.json'), {
      permissions: {deny: ['Write']},
      enabledMcpjsonServers: ['project-clash', 'project-switch'],
      disabledMcpjsonServers: disabled ? ['project-switch'] : [],
    })
    const overlayFile = join(base, 'overlay.json')
    await json(overlayFile, {mcpServers: servers('overlay', 'user-clash', 'local-clash', 'project-clash',
      'user-switch', 'user-project-switch', 'local-switch', 'project-switch', 'overlay-only')})

    if (label === 'native') {
      const {stdout: version} = await exec(claude, ['--version'], {cwd, env, timeout: 15000})
      console.log(`${version.trim()} | Node ${process.version} | ${process.platform}/${process.arch}`)
    }
    const before = requests.length
    const args = ['-p', '--verbose', '--output-format', 'stream-json',
      ...(overlay ? ['--mcp-config', overlayFile] : []), '--', `Fixture turn: ${label}`]
    const pending = exec(claude, args, {cwd, env, timeout: 45000, maxBuffer: 4_000_000})
    pending.child.stdin?.end()
    const {stdout} = await pending
    const events: Event[] = stdout.trim().split('\n').map(line => JSON.parse(line))
    assert.equal(events.find(event => event.type === 'result')?.result, 'fixture-reply-overlay', label)
    assert(requests.slice(before).some(request => JSON.stringify(request.messages).includes(`Fixture turn: ${label}`)), label)
    const tools = events.find(event => event.type === 'system' && event.subtype === 'init')?.tools
    assert(tools && tools.includes('Read'), `${label}: missing initialization inventory or Read`)
    for (const tool of ['WebFetch', 'Edit', 'Write']) assert(!tools.includes(tool), `${label}: lost ${tool} denial`)
    const markers = (await readdir(ready)).sort()
    for (const marker of markers) assert.equal(await readFile(join(ready, marker), 'utf8'), 'ready')
    console.log(`${label}: ready=${markers.join(', ')}; denied=WebFetch,Edit,Write`)
    const names = markers.map(marker => marker.slice(marker.indexOf('-') + 1))
    assert.deepEqual(tools.filter(tool => /^mcp__(home-|user-|local-|project-|overlay-)/.test(tool)).sort(),
      names.map(name => `mcp__${name}__marker`).sort(), `${label}: advertised tools disagree with readiness`)

    // Top-level disabledMcpServers is ineffective even without the overlay on this CLI.
    const expected = ['user-user-only', `${overlay ? 'overlay' : 'user'}-user-switch`,
      ...['user', 'local', 'project'].map(source => `${overlay ? 'overlay' : source}-${source}-clash`)]
    if (overlay) expected.push('overlay-overlay-only')
    if (!disabled) expected.push(`${overlay ? 'overlay' : 'user'}-user-project-switch`,
      `${overlay ? 'overlay' : 'local'}-local-switch`, `${overlay ? 'overlay' : 'project'}-project-switch`)
    // Characterize the CLI, not a plugin guarantee: a same-name override is a
    // different scope and starts even when the project registration is disabled.
    if (overlay && disabled) expected.push('overlay-project-switch')
    assert.deepEqual(markers, expected.sort(), `${label}: re-evaluate MCP overlay precedence`)
  }
} finally {
  api.closeAllConnections()
  api.close()
  await rm(root, {recursive: true, force: true})
}
