import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startAgy } from '../server/agy.mts'
import { prepareClaudeLaunch, prepareCodexLaunch } from '../server/cli-launch.mts'

const chatTool = { url: 'http://127.0.0.1:19876/mcp', token: 'fixture-chat-tool-token' }
const tokenKey = 'DSH_DIRECT_CHAT_MCP_TOKEN'

test('Codex adds an HTTP server via a scoped override and passes its token in the child environment', () => {
  const customEnv = { [tokenKey]: 'stale-value' }
  const extraArgs = ['-c', 'mcp_servers.other={command="fixture"}']
  const { args, env } = prepareCodexLaunch({ customEnv, extraArgs, chatTool })
  assert.deepEqual(args.slice(0, extraArgs.length), extraArgs)
  assert.deepEqual(args.slice(-8), ['-c', 'features.shell_snapshot=false', '-c', 'features.shell_snapshot_v2=false', '-c',
    `mcp_servers.dsh_direct_chat={url="${chatTool.url}",bearer_token_env_var="${tokenKey}"}`, 'app-server', '--stdio'])
  assert.ok(!args.join(' ').includes(chatTool.token))
  assert.equal(env[tokenKey] === chatTool.token, true)
  assert.equal(customEnv[tokenKey], 'stale-value')
})

test('Claude adds mergeable inline MCP configuration with a token placeholder, not a token or a file', () => {
  const { args, env } = prepareClaudeLaunch({ chatTool, resumeId: 'fixture-session' })
  const at = args.indexOf('--mcp-config')
  assert.ok(at > 0)
  assert.deepEqual(JSON.parse(args[at + 1]), { mcpServers: { dsh_direct_chat: {
    type: 'http', url: chatTool.url, headers: { Authorization: `Bearer \${${tokenKey}}` },
  } } })
  assert.ok(!args.includes('--strict-mcp-config'))
  assert.ok(!args.join(' ').includes(chatTool.token))
  assert.equal(env[tokenKey] === chatTool.token, true)
  assert.equal(args.at(-1), '--resume=fixture-session')
})

test('private chat-tool config rejects remote endpoints and unsafe credentials without echoing input', () => {
  for (const destination of [
    { ...chatTool, url: 'http://example.invalid:19876/mcp' },
    { ...chatTool, url: 'http://127.0.0.1:19876/mcp?key=fixture-chat-tool-token' },
    { ...chatTool, url: `http://127.0.0.1:19876/${chatTool.token}` },
    { ...chatTool, token: 'fixture-chat-tool-token\r\nX-Other: value' },
  ]) {
    for (const launch of [prepareCodexLaunch, prepareClaudeLaunch]) {
      assert.throws(() => launch({ chatTool: destination }), /^Error: Invalid Direct Chat MCP configuration$/)
    }
  }
})

test('AGY sends only a stdio executable to ACP, never the endpoint or capability', { skip: process.platform === 'win32' }, async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dc-mcp-acp-'))
  const other: NonNullable<Parameters<typeof startAgy>[0]['agyMcpServers']>[number] =
    { name: 'existing', command: 'fixture', args: [], env: [] }
  const server = { name:'dsh_direct_chat',command:process.execPath,
    args:[fileURLToPath(new URL('../server/chat-tool-stdio.mjs',import.meta.url))], env:[] }
  try {
    await writeFile(join(cwd, 'agy'), `#!/usr/bin/env node
const { createInterface } = require('node:readline')
let seen = false
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  let result = {}
  if (method === 'initialize') {
    result = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} },
      ...(process.env.CAP === 'unset' ? {} : { mcpCapabilities: { http: JSON.parse(process.env.CAP) } }) } }
  } else if (method === process.env.OPEN) {
    if (JSON.stringify(params.mcpServers) !== process.env.EXPECTED) process.exit(2)
    if (process.env.REJECT) {
      const auth = 'Bearer ' + process.env.DSH_DIRECT_CHAT_MCP_TOKEN
      const error = { code: -32602, message: 'Rejected header ' + auth }
      return console.log(JSON.stringify({ jsonrpc: '2.0', id, error }))
    }
    seen = true
    const model = 'gemini-3.8-flash'
    result = { sessionId: method === 'session/fork' ? 'forked' : params.sessionId ?? 'new',
      configOptions: [{ id: 'model', type: 'select', currentValue: model, options: [{ value: model }] }] }
  } else if (!seen || method !== 'session/close') process.exit(3)
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
})
`, { mode: 0o700 })
    const path = [cwd, dirname(process.execPath), process.env.PATH].join(delimiter)
    for (const [cap, method] of [['true', 'new'], ['true', 'resume'], ['true', 'load'], ['true', 'fork'],
      ['false', 'new'], ['unset', 'new'], ['"true"', 'new']]) {
      const env = { PATH: path, CAP: cap, OPEN: `session/${method}`,
        EXPECTED: JSON.stringify([other, server]) }
      const agyMcpServers = [other]
      const session = await startAgy({ cwd, env, chatTool, agyMcpServers, emit() {},
        ...(method === 'fork' ? { forkFrom: 'source' } : method === 'new' ? {} : { resumeId: 'source' }),
        replayHistory: method === 'load' })
      try {
        assert.equal(session.id, method === 'fork' ? 'forked' : method === 'new' ? 'new' : 'source')
        assert.deepEqual(agyMcpServers, [other])
      } finally { await session.close() }
    }

    const reserved = { ...other, name: 'dsh_direct_chat' }
    const env = { PATH: path, CAP: 'true', OPEN: 'session/new', EXPECTED: JSON.stringify([reserved]) }
    await (await startAgy({ cwd, env, chatTool, agyMcpServers: [reserved], emit() {} })).close()
    await assert.rejects(startAgy({ cwd, env: { ...env, EXPECTED: JSON.stringify([server]), REJECT: 'yes' }, chatTool, emit() {} }),
      /Rejected header Bearer \[redacted\]/)
  } finally { await rm(cwd, { recursive: true, force: true }) }
})
