#!/usr/bin/node
// Linux: ./test/smoke/codex-pty-sandbox.mts [standalone-release-directory]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

assert.equal(process.platform, 'linux')
assert.ok(process.argv.length <= 3, 'Pass at most one standalone release directory')
const repo = fileURLToPath(new URL('../../', import.meta.url))
const release = process.argv[2] ? await realpath(process.argv[2]) :
  dirname(dirname(await realpath(join(homedir(), '.local/bin/codex'))))
for (const path of ['codex-package.json', 'bin/codex', 'bin/codex-exec-server']) await access(join(release, path))

const home = '/home/fixture'
const fixture = 'test/smoke/codex-roundtrip.mts'
const sources = ['package.json', 'engines', 'server', fixture, 'test/smoke/fixtures/responses-event.mts']
const child = spawn('/usr/bin/unshare', ['-Urn', '/usr/bin/bash', '-ec',
  '/usr/bin/ip link set lo up && exec /usr/bin/bwrap "$@"', 'codex-pty',
  '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
  '--cap-drop', 'ALL', '--die-with-parent', '--new-session',
  '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
  '--symlink', 'usr/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
  '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home', '--dir', home,
  '--ro-bind', release, '/opt/codex',
  ...sources.flatMap(path => ['--ro-bind', join(repo, path), `/fixture/${path}`]),
  '--clearenv', '--setenv', 'PATH', '/opt/codex/bin:/usr/bin', '--setenv', 'HOME', home,
  '--setenv', 'TMPDIR', home, '--setenv', 'DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/no-session-bus',
  '--chdir', home, '/usr/bin/node', `/fixture/${fixture}`, '--pty',
], { env: { PATH: '/usr/bin' }, stdio: ['ignore', 'inherit', 'inherit'] })
const [code, signal] = await once(child, 'close')
if (code === null) console.error(`Codex PTY sandbox ended by ${signal}`)
process.exitCode = code ?? 1
