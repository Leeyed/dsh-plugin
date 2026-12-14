import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import type { SessionRecord } from '../server/session-storage.mjs'

const worker = fileURLToPath(new URL('./fixtures/session-migration-child.mts', import.meta.url))
const phases = ['before-commit', 'after-commit'] as const

for (const phase of phases) test(`recovers a process killed ${phase} during JSON migration`,
  { skip: process.platform === 'win32', timeout: 25_000 }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'direct-chat-migration-crash-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const dshHome = join(home, 'dsh'), store = join(dshHome, 'sessions')
    await mkdir(store, { recursive: true, mode: 0o700 })
    const record: SessionRecord = {
      id: '11111111-2222-4333-8444-555555555555', engine: 'external', cwd: home,
      title: 'synthetic conversation', createdAt: 1, updatedAt: 2,
      messages: Array.from({ length: 34 }, (_, pos) => ({
        role: pos % 2 === 0 ? 'user' : 'assistant', text: `synthetic message ${pos}`,
      })),
      queue: [{ id: 'synthetic-queue-item', text: 'queued input', clientRequestId: 'synthetic-request' }],
    }
    const legacy = join(store, `${record.id}.json`), original = JSON.stringify(record)
    const hash = createHash('sha256').update(original).digest('hex')
    const positions = record.messages.map((_, pos) => ({ id: record.id, pos }))
    await writeFile(legacy, original, { mode: 0o600 })

    function snapshot() {
      const db = new DatabaseSync(join(store, 'sessions.sqlite'), { readOnly: true })
      try {
        const rows = db.prepare('SELECT id, revision, source, count FROM sessions').all().map(row => ({ ...row }))
        const messages = db.prepare('SELECT id, pos FROM messages ORDER BY id, pos').all().map(row => ({ ...row }))
        return { rows, messages }
      } finally { db.close() }
    }
    function run(point: typeof phase | 'restore', paused?: () => void) {
      return new Promise<string>((resolve, reject) => {
        let output = '', killed = false, check: { error: unknown } | undefined
        const child = execFile(process.execPath, [worker, store, point], {
          cwd: home, env: { HOME: home, DSH_HOME: dshHome }, timeout: 5_000, killSignal: 'SIGKILL',
        }, (error, stdout, stderr) => {
          if (check) reject(check.error)
          else if (paused && killed && error?.signal === 'SIGKILL') resolve(stdout)
          else if (error || paused) reject(new Error(`Migration child (${point}) failed: ${stderr || error || 'no pause'}`))
          else resolve(stdout)
        })
        child.stdout?.on('data', (chunk: string) => {
          if (!paused || killed) return
          output += chunk
          if (output !== `${point}\n`) return
          try { paused() } catch (error) { check = { error } }
          killed = child.kill('SIGKILL')
        })
      })
    }

    let committedRevision: unknown
    await run(phase, () => {
      assert.equal(readFileSync(legacy, 'utf8'), original)
      assert.equal(existsSync(`${legacy}.retiring`), false)
      // Read before killing so the restart is the first connection opened after the crash.
      const { rows, messages } = snapshot()
      if (phase === 'before-commit') {
        assert.deepEqual(rows, [])
        assert.deepEqual(messages, [])
      } else {
        committedRevision = rows[0]?.revision
        assert.equal(typeof committedRevision, 'string')
        assert.deepEqual(rows, [{ id: record.id, revision: committedRevision, source: hash, count: positions.length }])
        assert.deepEqual(messages, positions)
      }
    })
    assert.equal(readFileSync(legacy, 'utf8'), original)

    for (let restart = 0; restart < 2; restart++) {
      assert.deepEqual(JSON.parse(await run('restore')), { warnings: [], records: [record] })
      assert.equal(existsSync(legacy), false)
      assert.equal(existsSync(`${legacy}.retiring`), false)
      const { rows, messages } = snapshot()
      committedRevision ??= rows[0]?.revision
      assert.equal(typeof committedRevision, 'string')
      assert.deepEqual(rows, [{ id: record.id, revision: committedRevision, source: null, count: positions.length }])
      assert.deepEqual(messages, positions)
    }
  })
