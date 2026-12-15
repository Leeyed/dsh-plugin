import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { AGY_SUMMARY_TABLES, migrateAgySharedHistory } from '../server/agy-session-history.mjs'
import { ensureSharedDirLink } from '../server/profile-files.mjs'
import { ensureSharedJsonlLink } from '../server/profile-jsonl.mjs'
import { ensureSharedSqliteLink } from '../server/profile-sqlite.mjs'
import { prepareCodexLaunch } from '../server/cli-launch.mjs'
import { codexPaths } from '../engines/codex-environment.mjs'
import {
  linkPortableEngineAssets,
  migrateClaudeSharedHistory,
  migrateCodexSharedHistory,
} from '../server/profile-migration.mjs'

type AgyRow = { id: string; title: string; steps: number; modified: string }
type CodexRow = { id: string; title: string; updatedAt: number }
type CodexEdge = { parent: string; child: string; status: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function makeTempDir(prefix = 'dsh-mig-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function createAgyDb(filePath: string, rows: AgyRow[] = [], { createTable = true } = {}) {
  const db = new DatabaseSync(filePath)
  try {
    if (createTable) {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          step_count INTEGER,
          last_modified_time TEXT
        );
      `)
      const stmt = db.prepare('INSERT INTO conversation_summaries (conversation_id, title, step_count, last_modified_time) VALUES (?, ?, ?, ?)')
      for (const r of rows) stmt.run(r.id, r.title, r.steps, r.modified)
    } else {
      db.exec('CREATE TABLE unrelated (id TEXT PRIMARY KEY);')
    }
  } finally {
    db.close()
  }
}

function createCodexDb(filePath: string, rows: CodexRow[] = [], edges: CodexEdge[] = []) {
  const db = new DatabaseSync(filePath)
  try {
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        title TEXT,
        updated_at_ms INTEGER
      );
      CREATE TABLE thread_spawn_edges (
        parent_thread_id TEXT,
        child_thread_id TEXT,
        status TEXT,
        UNIQUE(parent_thread_id, child_thread_id)
      );
    `)
    const stmt = db.prepare('INSERT INTO threads (id, title, updated_at_ms) VALUES (?, ?, ?)')
    for (const r of rows) stmt.run(r.id, r.title, r.updatedAt)
    const edgeStmt = db.prepare('INSERT INTO thread_spawn_edges (parent_thread_id, child_thread_id, status) VALUES (?, ?, ?)')
    for (const e of edges) edgeStmt.run(e.parent, e.child, e.status)
  } finally {
    db.close()
  }
}

test('fault injection: copy failure aborts directory merge and preserves source directory intact', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, () => {
  const root = makeTempDir()
  const nativeConv = join(root, 'native', 'conversations')
  const isoConv = join(root, 'isolated', 'conversations')
  mkdirSync(nativeConv, { recursive: true })
  mkdirSync(isoConv, { recursive: true })
  writeFileSync(join(isoConv, 'sess-1.db'), 'precious-data')

  // Make native destination read-only to force EACCES during copy
  chmodSync(nativeConv, 0o500)
  try {
    const logs: string[] = []
    const res = migrateAgySharedHistory(join(root, 'native'), join(root, 'isolated'), {
      conflictDir: join(root, 'conflicts'),
      logger: (msg: string) => logs.push(msg),
    })
    assert.equal(res.dirs.conversations?.status, 'failed')
    assert.ok(logs.some(l => l.includes('conversations')))
    // Source directory and its file must STILL exist and NOT be deleted or replaced with a symlink
    assert.equal(lstatSync(isoConv).isSymbolicLink(), false)
    assert.equal(readFileSync(join(isoConv, 'sess-1.db'), 'utf8'), 'precious-data')
  } finally {
    chmodSync(nativeConv, 0o700)
    rmSync(root, { recursive: true, force: true })
  }
})

test('fault injection: SQLite missing required table refuses merge and preserves isolated DB + WAL/SHM', () => {
  const root = makeTempDir()
  try {
    const nativeDb = join(root, 'native.db')
    const isoDb = join(root, 'isolated.db')
    createAgyDb(nativeDb, [{ id: 'a', title: 'native', steps: 2, modified: '2026-12-07T10:00:00Z' }])
    // Create a genuine WAL-mode DB with a row in an unrelated table (missing conversation_summaries)
    const rawIso = new DatabaseSync(isoDb)
    rawIso.exec('PRAGMA journal_mode = WAL; CREATE TABLE unrelated (id TEXT PRIMARY KEY); INSERT INTO unrelated VALUES (\'keep-me\');')
    rawIso.close()
    // Keep a sidecar marker check too
    writeFileSync(isoDb + '-wal', readFileSync(existsSync(isoDb + '-wal') ? isoDb + '-wal' : isoDb))

    const logs: string[] = []
    const res = ensureSharedSqliteLink(nativeDb, isoDb, {
      tables: AGY_SUMMARY_TABLES,
      backupDir: join(root, 'backups'),
      conflictDir: join(root, 'conflicts'),
      logger: (msg: string) => logs.push(msg),
    })
    assert.partialDeepStrictEqual(res, { status: 'failed', reason: 'missing_required_table' })
    assert.equal(lstatSync(isoDb).isSymbolicLink(), false)
    assert.equal(existsSync(isoDb), true)
    assert.equal(existsSync(isoDb + '-wal'), true)
    assert.ok(logs.length > 0)
    // Verify original data in the isolated DB is completely intact
    const verify = new DatabaseSync(isoDb, { readOnly: true })
    try {
      assert.equal(verify.prepare('SELECT id FROM unrelated').get()?.id, 'keep-me')
    } finally {
      verify.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('fault injection: same filename with different content preserves both winner and archived conflict copy', () => {
  const root = makeTempDir()
  try {
    const nativeDir = join(root, 'native', 'conversations')
    const isoDir = join(root, 'isolated', 'conversations')
    const conflictDir = join(root, 'conflicts')
    mkdirSync(nativeDir, { recursive: true })
    mkdirSync(isoDir, { recursive: true })

    const nativeFile = join(nativeDir, 'same-id.db')
    const isoFile = join(isoDir, 'same-id.db')
    writeFileSync(nativeFile, 'older-native-version')
    writeFileSync(isoFile, 'newer-isolated-version')
    utimesSync(nativeFile, new Date('2026-12-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'))
    utimesSync(isoFile, new Date('2026-12-07T00:00:00Z'), new Date('2026-12-07T00:00:00Z'))

    const res = ensureSharedDirLink(nativeDir, isoDir, { conflictDir })
    assert.equal(res.status, 'migrated')
    assert('conflicts' in res)
    assert.equal(res.conflicts.length, 1)
    const conflict: unknown = res.conflicts[0]
    assert(isRecord(conflict) && typeof conflict.archived === 'string')
    assert.equal(conflict.winner, 'native')
    assert.equal(readFileSync(nativeFile, 'utf8'), 'older-native-version')
    assert.equal(readFileSync(conflict.archived, 'utf8'), 'newer-isolated-version')
    assert.equal(lstatSync(isoDir).isSymbolicLink(), true)
    assert.equal(realpathSync(isoDir), realpathSync(nativeDir))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing SQLite and JSONL files defer linking without creating directories or empty files', () => {
  const root = makeTempDir()
  try {
    const nativeSqlite = join(root, 'native', 'state_5.sqlite')
    const isoSqlite = join(root, 'iso', 'state_5.sqlite')
    const nativeJsonl = join(root, 'native', 'session_index.jsonl')
    const isoJsonl = join(root, 'iso', 'session_index.jsonl')

    assert.equal(ensureSharedSqliteLink(nativeSqlite, isoSqlite, { tables: [] }).status, 'deferred')
    assert.equal(ensureSharedJsonlLink(nativeJsonl, isoJsonl).status, 'deferred')
    assert.equal(existsSync(nativeSqlite), false)
    assert.equal(existsSync(isoSqlite), false)
    assert.equal(existsSync(nativeJsonl), false)
    assert.equal(existsSync(isoJsonl), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('SQLite merge keeps newer row on primary-key conflict, logs conflict, and heals after atomic rename', () => {
  const root = makeTempDir()
  try {
    const nativeDb = join(root, 'native', 'state_5.sqlite')
    const isoDb = join(root, 'iso', 'state_5.sqlite')
    const backupDir = join(root, 'backups')
    const conflictDir = join(root, 'conflicts')
    mkdirSync(join(root, 'native'), { recursive: true })
    mkdirSync(join(root, 'iso'), { recursive: true })

    createCodexDb(nativeDb, [
      { id: 't-shared', title: 'older-native', updatedAt: 1000 },
      { id: 't-native-only', title: 'native-only', updatedAt: 1500 },
    ], [{ parent: 'p1', child: 'c1', status: 'closed' }])

    createCodexDb(isoDb, [
      { id: 't-shared', title: 'newer-isolated', updatedAt: 2000 },
      { id: 't-iso-only', title: 'iso-only', updatedAt: 1800 },
    ], [{ parent: 'p2', child: 'c2', status: 'closed' }])

    const codexTables = [
      { name: 'threads', primaryKey: 'id', updatedAtCols: ['updated_at_ms'], required: true },
      { name: 'thread_spawn_edges', primaryKey: null, required: false },
    ]

    const first = ensureSharedSqliteLink(nativeDb, isoDb, { tables: codexTables, backupDir, conflictDir })
    assert.equal(first.status, 'migrated')
    assert('conflicts' in first && first.conflicts)
    assert.equal(first.inserted, 2) // t-iso-only + p2->c2 edge
    assert.equal(first.updated, 1)  // t-shared updated to newer-isolated
    assert.equal(first.conflicts.length, 1)
    assert.equal(lstatSync(isoDb).isSymbolicLink(), true)
    assert.equal(existsSync(join(backupDir, 'native-state_5.sqlite')), true)
    assert.equal(existsSync(join(backupDir, 'isolated-state_5.sqlite')), true)
    assert.equal(existsSync(join(conflictDir, 'state_5.sqlite.conflicts.jsonl')), true)

    // Verify idempotent re-run
    assert.equal(ensureSharedSqliteLink(nativeDb, isoDb, { tables: codexTables }).status, 'linked')

    // Simulate CLI breaking the symlink via atomic rename during runtime
    rmSync(isoDb)
    createCodexDb(isoDb, [
      { id: 't-after-rename', title: 'post-rename-thread', updatedAt: 3000 },
    ])
    const healed = ensureSharedSqliteLink(nativeDb, isoDb, { tables: codexTables, conflictDir })
    assert.equal(healed.status, 'migrated')
    assert.equal(lstatSync(isoDb).isSymbolicLink(), true)

    const verify = new DatabaseSync(nativeDb, { readOnly: true })
    try {
      const rows = verify.prepare('SELECT id, title, updated_at_ms FROM threads ORDER BY id').all()
      assert.deepEqual(rows.map(r => [r.id, r.title]), [
        ['t-after-rename', 'post-rename-thread'],
        ['t-iso-only', 'iso-only'],
        ['t-native-only', 'native-only'],
        ['t-shared', 'newer-isolated'],
      ])
    } finally {
      verify.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('JSONL merge preserves unique entries, logs same-key conflicts, and heals after atomic rename', () => {
  const root = makeTempDir()
  try {
    const nativeFile = join(root, 'native', 'session_index.jsonl')
    const isoFile = join(root, 'iso', 'session_index.jsonl')
    const conflictDir = join(root, 'conflicts')
    mkdirSync(join(root, 'native'), { recursive: true })
    mkdirSync(join(root, 'iso'), { recursive: true })

    writeFileSync(nativeFile, [
      JSON.stringify({ id: 's1', thread_name: 'Old Name', updated_at: 100 }),
      JSON.stringify({ id: 's2', thread_name: 'Native Only', updated_at: 150 }),
    ].join('\n') + '\n')

    writeFileSync(isoFile, [
      JSON.stringify({ id: 's1', thread_name: 'New Name', updated_at: 200 }),
      JSON.stringify({ id: 's3', thread_name: 'Iso Only', updated_at: 180 }),
    ].join('\n') + '\n')

    const opts = {
      keyFn: (r: Record<string, unknown>) => r.id,
      timestampFn: (r: Record<string, unknown>) => r.updated_at,
      conflictDir,
    }
    const res = ensureSharedJsonlLink(nativeFile, isoFile, opts)
    assert.equal(res.status, 'migrated')
    assert('conflicts' in res)
    assert.equal(res.conflicts.length, 1)
    assert.equal(lstatSync(isoFile).isSymbolicLink(), true)

    const parsed = readFileSync(nativeFile, 'utf8').trim().split('\n').map(line => {
      const row: unknown = JSON.parse(line)
      assert(isRecord(row))
      return row
    })
    const byId = new Map(parsed.map(r => [r.id, r.thread_name]))
    assert.equal(byId.get('s1'), 'New Name')
    assert.equal(byId.get('s2'), 'Native Only')
    assert.equal(byId.get('s3'), 'Iso Only')
    assert.equal(existsSync(join(conflictDir, 'session_index.jsonl.conflicts.jsonl')), true)

    // Simulate runtime atomic rename replacing symlink with real file
    rmSync(isoFile)
    writeFileSync(isoFile, JSON.stringify({ id: 's4', thread_name: 'Post Rename', updated_at: 300 }) + '\n')
    const healed = ensureSharedJsonlLink(nativeFile, isoFile, opts)
    assert.equal(healed.status, 'migrated')
    assert.equal(lstatSync(isoFile).isSymbolicLink(), true)
    assert.ok(readFileSync(nativeFile, 'utf8').includes('Post Rename'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Codex concurrent native and isolated writes survive restart and remain visible from both sides', t => {
  const root = makeTempDir()
  try {
    const nativeCodex = join(root, 'native-codex')
    const isoCodex = join(root, 'iso-codex')
    const previous = process.env
    process.env = { CODEX_HOME: nativeCodex }
    t.after(() => { process.env = previous })
    mkdirSync(join(nativeCodex, 'sessions', '2026', '12', '07'), { recursive: true })
    mkdirSync(join(isoCodex, 'sessions', '2026', '12', '07'), { recursive: true })
    writeFileSync(join(nativeCodex, 'config.toml'), '[mcp_servers.secret]\ntoken = "do-not-leak"\n')
    writeFileSync(join(nativeCodex, 'sessions', '2026', '12', '07', 'rollout-native.jsonl'), '{"type":"session_meta"}\n')
    writeFileSync(join(isoCodex, 'sessions', '2026', '12', '07', 'rollout-iso.jsonl'), '{"type":"session_meta"}\n')
    writeFileSync(join(nativeCodex, 'session_index.jsonl'), JSON.stringify({ id: 'n1', thread_name: 'Native', updated_at: 100 }) + '\n')
    writeFileSync(join(isoCodex, 'session_index.jsonl'), JSON.stringify({ id: 'i1', thread_name: 'Isolated', updated_at: 200 }) + '\n')
    createCodexDb(join(nativeCodex, 'state_5.sqlite'), [{ id: 'n1', title: 'Native', updatedAt: 100 }])
    createCodexDb(join(isoCodex, 'state_5.sqlite'), [{ id: 'i1', title: 'Isolated', updatedAt: 200 }])

    const customEnv = { CODEX_HOME: isoCodex }
    assert.equal(prepareCodexLaunch({ customEnv }).env.CODEX_SQLITE_HOME, undefined)
    const res = migrateCodexSharedHistory(nativeCodex, isoCodex, {
      backupDir: join(root, 'backups'),
      conflictDir: join(root, 'conflicts'),
    })
    assert.partialDeepStrictEqual(res, {
      dirs: { sessions: { status: 'migrated' } },
      db: { status: 'migrated' },
    })
    // Sensitive config.toml must NOT be linked by history migration
    assert.equal(existsSync(join(isoCodex, 'config.toml')), false)

    // Simulate concurrent writes from both native and isolated handles (including WAL)
    const dbNative = new DatabaseSync(join(nativeCodex, 'state_5.sqlite'))
    const { env } = prepareCodexLaunch({ customEnv })
    assert.equal(env.CODEX_HOME, isoCodex)
    if (process.platform === 'win32') assert.equal(env.CODEX_SQLITE_HOME, nativeCodex)
    const dbIso = new DatabaseSync(join(env.CODEX_SQLITE_HOME || isoCodex, 'state_5.sqlite'))
    dbNative.exec('PRAGMA journal_mode = WAL;')
    dbNative.prepare('INSERT INTO threads (id, title, updated_at_ms) VALUES (?, ?, ?)').run('n2', 'Concurrent Native', 300)
    dbIso.prepare('INSERT INTO threads (id, title, updated_at_ms) VALUES (?, ?, ?)').run('i2', 'Concurrent Isolated', 400)
    const reader = new DatabaseSync(join(codexPaths(customEnv).metadataDirectory, 'state_5.sqlite'), {readOnly:true})
    try { assert.equal(reader.prepare('SELECT COUNT(*) AS total FROM threads').get()?.total, 4) }
    finally { reader.close() }
    dbNative.close()
    dbIso.close()

    // Simulate restart + re-reconcile and verify both sides see all 4 threads
    migrateCodexSharedHistory(nativeCodex, isoCodex)
    for (const side of [nativeCodex, isoCodex]) {
      assert.equal(existsSync(join(side, 'sessions', '2026', '12', '07', 'rollout-native.jsonl')), true)
      assert.equal(existsSync(join(side, 'sessions', '2026', '12', '07', 'rollout-iso.jsonl')), true)
      const checkDb = new DatabaseSync(join(side, 'state_5.sqlite'), { readOnly: true })
      try {
        const ids = checkDb.prepare('SELECT id FROM threads ORDER BY id').all().map(r => r.id)
        assert.deepEqual(ids, ['i1', 'i2', 'n1', 'n2'])
      } finally {
        checkDb.close()
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude history migration merges projects and history.jsonl without copying .claude.json credentials or MCP', () => {
  const root = makeTempDir()
  try {
    const nativeClaude = join(root, 'native-claude')
    const isoClaude = join(root, 'iso-claude')
    mkdirSync(join(nativeClaude, 'projects', 'p1'), { recursive: true })
    mkdirSync(join(isoClaude, 'projects', 'p2'), { recursive: true })
    writeFileSync(join(nativeClaude, 'projects', 'p1', 'a.jsonl'), '{"type":"user"}\n')
    writeFileSync(join(isoClaude, 'projects', 'p2', 'b.jsonl'), '{"type":"user"}\n')
    writeFileSync(join(nativeClaude, 'history.jsonl'), JSON.stringify({ sessionId: 'a', timestamp: 1, display: 'hi' }) + '\n')
    writeFileSync(join(isoClaude, 'history.jsonl'), JSON.stringify({ sessionId: 'b', timestamp: 2, display: 'yo' }) + '\n')
    writeFileSync(join(nativeClaude, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'native@test' }, mcpServers: { secret: { command: 'x' } } }))

    const res = migrateClaudeSharedHistory(nativeClaude, isoClaude, {
      backupDir: join(root, 'backups'),
      conflictDir: join(root, 'conflicts'),
    })
    assert.partialDeepStrictEqual(res, {
      dirs: { projects: { status: 'migrated' } },
      jsonl: { 'history.jsonl': { status: 'migrated' } },
    })
    assert.equal(existsSync(join(nativeClaude, 'projects', 'p2', 'b.jsonl')), true)
    assert.equal(lstatSync(join(isoClaude, 'history.jsonl')).isSymbolicLink(), true)
    assert.equal(existsSync(join(isoClaude, '.claude.json')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('portable assets link skills and global prompt only, leaving MCP and account data alone', () => {
  const root = makeTempDir()
  try {
    const nativeGemini = join(root, 'native-gemini')
    const isoGemini = join(root, 'iso-gemini')
    mkdirSync(join(nativeGemini, 'config', 'skills', 'my-skill'), { recursive: true })
    writeFileSync(join(nativeGemini, 'config', 'skills', 'my-skill', 'SKILL.md'), '# Skill')
    writeFileSync(join(nativeGemini, 'config', 'GEMINI.md'), '# Global rules')
    writeFileSync(join(nativeGemini, 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: {
        gitee: { command: 'npx', args: ['-y', '@gitee/mcp-gitee'] },
        private_corp: { command: 'secret', env: { TOKEN: 'top-secret' } },
      },
    }))

    const assets = linkPortableEngineAssets('agy', nativeGemini, isoGemini, { conflictDir: join(root, 'conflicts') })
    assert.partialDeepStrictEqual(assets, { skills: { status: 'created' }, 'GEMINI.md': { status: 'created' } })
    // MCP must NOT be copied automatically by linkPortableEngineAssets
    assert.equal(existsSync(join(isoGemini, 'config', 'mcp_config.json')), false)
    assert.equal(realpathSync(join(isoGemini, 'config', 'skills')), realpathSync(join(nativeGemini, 'config', 'skills')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
