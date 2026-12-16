// From direct-chat, with Node 26:
// unshare -Urn -- bash -ec 'ip link set lo up; exec node --expose-gc --permission --allow-net --allow-fs-read="*" --allow-fs-write="*" test/smoke/native-continuation-benchmark.mts codex 1 timing'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import type { PluginHost } from '../../server/plugin-host.mjs'
import type { SessionRecord } from '../../server/session-storage.mjs'

const [engine, size = '1', mode = 'timing', ...extraArgs] = process.argv.slice(2)
assert.ok((engine === 'codex' || engine === 'claude' || engine === 'agy') &&
  ['timing', 'stream', 'gap', 'branch'].includes(mode) && extraArgs.length === 0,
'Usage: native-continuation-benchmark.mts <codex|claude|agy> [MiB] [timing|stream|gap|branch]')
const sizeMiB = Number(size)
assert.ok(Number.isFinite(sizeMiB) && sizeMiB > 0 && sizeMiB <= 1024, 'MiB must be in (0, 1024]')
assert.equal(process.platform, 'linux', 'Requires Linux /proc I/O counters and network isolation')
const links = [...readFileSync('/proc/net/dev', 'utf8').matchAll(/^\s*([^\s:]+):/gm)].map(match => match[1])
assert.deepEqual(links, ['lo'], 'Use a loopback-only network namespace (unshare -Urn)')
assert.ok(networkInterfaces().lo?.some(address => address.address === '127.0.0.1'), 'Bring loopback up first')
assert.ok(process.permission && !process.permission.has('child'), 'Run with --permission and without --allow-child-process')
assert.ok(global.gc, 'Run with --expose-gc')
const gc = global.gc

const padding = 'x'.repeat(64 * 1024)
const turns = Math.max(mode === 'timing' ? 1 : 6, Math.ceil(sizeMiB * 16))
const omitted = mode === 'gap' ? Math.floor(turns / 2) : -1
const expectConflict = mode === 'branch'
const start = Date.UTC(2026, 0, 1)
const iso = (time: number) => new Date(time).toISOString()
const line = (value: object) => JSON.stringify(value) + '\n'
type Message = SessionRecord['messages'][number]
function turn(index: number): [Message & { timestamp: number }, Message & { timestamp: number }] {
  const timestamp = start + index * 60_000
  return [{ role: 'user', text: `request ${index}`, timestamp },
    { role: 'assistant', text: `answer ${index}`, timestamp: timestamp + 1_000 }]
}

async function nativeFixture(home: string, cwd: string, remoteId: string) {
  const directory = engine === 'agy' ? join(home, '.gemini', 'antigravity-cli') : join(home, '.' + engine)
  const file = engine === 'codex' ? join(directory, 'sessions', '2026', '01', '01', `rollout-${remoteId}.jsonl`)
    : engine === 'claude' ? join(directory, 'projects', 'benchmark', `${remoteId}.jsonl`)
    : join(directory, 'brain', remoteId, '.system_generated', 'logs', 'transcript_full.jsonl')
  await mkdir(dirname(file), { recursive: true })
  const prefix = engine === 'codex' ? line({ type: 'session_meta', timestamp: iso(start), payload: { id: remoteId, source: 'cli', cwd } }) : ''
  await writeFile(file, prefix)

  function records(index: number) {
    const rows = turn(index)
    if (engine === 'codex') {
      const [user, assistant] = rows
      const event = (type: string, timestamp: number, fields = {}, extra = {}) =>
        line({ ...extra, type: 'event_msg', timestamp: iso(timestamp), payload: { type, turn_id: String(index), ...fields } })
      return event('task_started', user.timestamp) + event('user_message', user.timestamp, { message: user.text }) +
        event('agent_message', assistant.timestamp, { message: assistant.text, phase: 'final_answer' }, { extra: padding }) +
        event('task_complete', assistant.timestamp)
    }
    return rows.map(({ role, text, timestamp }, slot) => {
      const user = slot === 0
      const extra = user ? {} : { extra: padding }
      if (engine === 'claude') {
        const pos = index * 2 + slot
        return line({ ...extra, type: role, uuid: `row-${pos}`, parentUuid: pos ? `row-${pos - 1}` : null,
          entrypoint: index === omitted || index >= turns ? 'cli' : 'sdk-ts', sessionId: remoteId, cwd,
          timestamp: iso(timestamp), message: { role, content: [{ type: 'text', text }] } })
      }
      return line({ ...extra, type: user ? 'USER_INPUT' : 'PLANNER_RESPONSE', step_index: index * 2 + slot,
        content: text, created_at: iso(timestamp) })
    }).join('')
  }
  for (let index = 0; index < turns; index += 16) {
    await appendFile(file, Array.from({ length: Math.min(16, turns - index) }, (_, offset) => records(index + offset)).join(''))
  }

  const updatedAt = turn(turns - 1)[1].timestamp
  if (engine !== 'claude') {
    const db = new DatabaseSync(join(directory, engine === 'codex' ? 'state_5.sqlite' : 'conversation_summaries.db'))
    try {
      if (engine === 'codex') {
        db.exec('CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, source TEXT, rollout_path TEXT, created_at_ms INTEGER, updated_at_ms INTEGER)')
        db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)').run(remoteId, cwd, 'Benchmark', 'cli', file, start, updatedAt)
      } else {
        db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, created_at TEXT,
          last_modified_time TEXT, workspace_uris TEXT, step_count INTEGER)`)
        db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
          .run(remoteId, 'Benchmark', iso(start), iso(updatedAt), JSON.stringify([pathToFileURL(cwd).href]), turns * 2)
      }
    } finally { db.close() }
  }
  // Leave the synthetic index timestamp unchanged: this is an external file append.
  return { updatedAt, bytes: (await stat(file)).size, append: () => appendFile(file, records(turns)) }
}

function logicalReads() {
  const sample = readFileSync('/proc/self/io', 'utf8')
  const bytes = Number(/^rchar:\s+(\d+)$/m.exec(sample)?.[1])
  assert.ok(Number.isSafeInteger(bytes), 'Missing /proc/self/io rchar')
  return { bytes, sampleBytes: Buffer.byteLength(sample) }
}

const measurements: { phase: string; ms: number; maxGapMs: number; logicalReadBytes: number; heapDeltaBytes: number }[] = []
async function measure<T>(phase: string, run: () => Promise<T>) {
  gc()
  const heap = process.memoryUsage().heapUsed
  const reads = logicalReads()
  const began = performance.now()
  let last = began, maxGapMs = 0
  const tick = () => {
    const now = performance.now()
    maxGapMs = Math.max(maxGapMs, now - last)
    last = now
  }
  const timer = setInterval(tick, 1)
  try {
    const value = await run()
    tick()
    const heapDeltaBytes = process.memoryUsage().heapUsed - heap
    measurements.push({ phase, ms: last - began, maxGapMs, heapDeltaBytes,
      logicalReadBytes: logicalReads().bytes - reads.bytes - reads.sampleBytes })
    return value
  } finally { clearInterval(timer) }
}

type Snapshot = { id: string; engine: string; nativeConflict: boolean; engineReady: boolean; messages: Message[] }
const root = await mkdtemp('/tmp/dc-native-continuation-')
const originalCwd = process.cwd()
const home = join(root, 'home'), cwd = join(root, 'workspace'), dshHome = join(home, '.dsh')
let handler: Parameters<PluginHost['webServer']['register']>[0]['handler'] | undefined
let dispose: (() => Promise<void>) | undefined
const server = createServer((req, res) => {
  if (handler) void handler(req, res)
  else res.writeHead(503).end()
})

try {
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, { HOME: home, USERPROFILE: home, DSH_HOME: dshHome, TMPDIR: root, LANG: 'C.UTF-8' })
  const store = join(dshHome, 'direct-chat')
  await Promise.all([mkdir(store, { recursive: true }), mkdir(cwd)])
  process.chdir(cwd)
  const { apply } = await import('../../index.mjs')
  const { createSessionStorage } = await import('../../server/session-storage.mjs')
  const { transcriptVersion } = await import('../../server/transcript-activity.mjs')
  const id = randomUUID(), remoteId = randomUUID()
  const native = await nativeFixture(home, cwd, remoteId)
  const branchReply = 'unrelated web answer'
  const seed = createSessionStorage(store, message => { throw Error(message) })
  try {
    await seed.restore(new AbortController().signal, () => true)
    const messages = Array.from({ length: turns }, (_, index) => index === omitted ? [] : turn(index)).flat()
    if (mode === 'branch') messages[messages.length - 1].text = branchReply
    seed.write({ id, remoteId, engine, cwd, title: 'Benchmark', createdAt: start, updatedAt: native.updatedAt,
      hasWebTurns: true,
      transcriptVersion: transcriptVersion(engine), messages, queue: [] })
  } finally { await seed.close() }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/api/direct-chat/sessions/${id}`
  apply({
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    effect(start) { dispose = start() },
    webServer: { register(route) { handler = route.handler; return () => { handler = undefined } } },
  }, { engines: [engine] })

  async function request<T>(method: 'GET' | 'POST', suffix: string): Promise<T> {
    const response = await fetch(url + suffix, { method, signal: AbortSignal.timeout(120_000) })
    const result: unknown = await response.json()
    assert.ok(response.ok, `${method} ${suffix}: ${response.status} ${JSON.stringify(result)}`)
    return result as T
  }
  async function opened(phase: string) {
    const view = await measure(phase, () => request<Snapshot>('GET', ''))
    assert.equal(view.id, id)
    assert.equal(view.engine, engine)
    assert.equal(view.engineReady, false, 'Benchmark must not start an engine')
    assert.equal(view.nativeConflict, expectConflict)
    return view.messages
  }
  const sync = (phase: string) => measure(phase, () => request<{ status: string }>('POST', '/sync-native'))
  function check(rows: Message[], count: number, last = turn(count - 1)[1].text) {
    assert.equal(rows.length, count * 2)
    assert.equal(rows[0]?.text, 'request 0')
    assert.equal(rows.at(-1)?.text, last)
  }

  async function streamView() {
    await native.append()
    const signal = AbortSignal.timeout(120_000)
    const stream = async function* () {
      const response = await fetch(url + '/events?activity=deferred', { signal })
      assert.ok(response.ok && response.body)
      const input = Readable.from(response.body)
      const lines = createInterface({ input, crlfDelay: Infinity })
      try {
        for await (const line of lines) {
          if (!line.startsWith('data: ')) continue
          const event = JSON.parse(line.slice(6)) as { type: string; data: Snapshot }
          if (event.type !== 'snapshot') continue
          assert.equal(event.data.id, id)
          assert.equal(event.data.engineReady, false)
          assert.equal(event.data.nativeConflict, false)
          yield event.data.messages
        }
      } finally { lines.close(); input.destroy() }
    }()
    try {
      const first = await measure('first-snapshot', () => stream.next())
      assert.ok(!first.done)
      check(first.value, turns)
      await measure('background-merge', async () => {
        for await (const rows of stream) {
          if (rows.length === turns * 2) continue
          check(rows, turns + 1)
          return
        }
        assert.fail('event stream ended before reconciliation')
      })
      return first.value
    } finally { await stream.return() }
  }
  const first = mode === 'stream' ? await streamView() : await opened('cold-open')
  check(first, turns, mode === 'branch' ? branchReply : undefined)
  if (mode === 'gap') assert.equal(first[omitted * 2]?.text, turn(omitted)[0].text)
  let immediateSawAppend: boolean | undefined
  if (mode === 'timing') {
    check(await opened('warm-open'), turns)
    assert.equal((await sync('force-sync')).status, 'current')
    await native.append()
    const immediate = await opened('cli-append-immediate-get')
    immediateSawAppend = immediate.length === (turns + 1) * 2
    check(immediate, turns + 1)
    assert.equal((await sync('manual-sync')).status, 'current')
    check(await opened('readback'), turns + 1)
  } else if (mode !== 'stream') {
    assert.equal((await sync('manual-sync')).status, expectConflict ? 'conflict' : 'current')
    const rows = await opened('readback')
    assert.deepEqual(rows, first)
  }
  console.log(JSON.stringify({ engine, mode, sizeMiB, turns, transcriptBytes: native.bytes, immediateSawAppend, measurements }, null, 2))
} finally {
  try {
    server.closeAllConnections()
    if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  } finally {
    try { await dispose?.() }
    finally {
      process.chdir(originalCwd)
      await rm(root, { recursive: true, force: true })
    }
  }
}
