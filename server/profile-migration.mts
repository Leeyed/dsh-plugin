import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { ensureSharedDirLink, ensureSharedPlainFileLink, migrateHistoryDirectories, migrateItem, type MigrationOptions } from './profile-files.mjs'
import { ensureSharedJsonlLink } from './profile-jsonl.mjs'
import { ensureSharedSqliteLink } from './profile-sqlite.mjs'

export const CODEX_STATE_TABLES = [
  // Migration receipts and backfill cursors describe the database, not a conversation.
  { name: '_sqlx_migrations', localOnly: true },
  { name: 'backfill_state', localOnly: true },
  { name: 'thread_sections', primaryKey: 'id' },
  { name: 'threads', primaryKey: 'id', updatedAtCols: ['updated_at_ms', 'updated_at'], required: true },
  { name: 'thread_read_receipts', primaryKey: 'thread_id' },
  { name: 'thread_spawn_edges', primaryKey: null, required: false },
]

/**
 * Typed history migration for Codex isolated profiles (session-recovery data only).
 */
export function migrateCodexSharedHistory(nativeCodex: string, isolatedCodex: string, options: MigrationOptions = {}) {
  const dirs = migrateHistoryDirectories('Codex', ['sessions', 'archived_sessions'], nativeCodex, isolatedCodex, options)
  const index = migrateItem('Codex session_index.jsonl', options, () => ensureSharedJsonlLink(
      join(nativeCodex, 'session_index.jsonl'),
      join(isolatedCodex, 'session_index.jsonl'),
      {
        keyFn: rec => rec?.id,
        timestampFn: rec => rec?.updated_at ?? rec?.updatedAt ?? rec?.timestamp,
        ...options,
      },
    ))
  const db = ensureSharedSqliteLink(
    join(nativeCodex, 'state_5.sqlite'),
    join(isolatedCodex, 'state_5.sqlite'),
    { ...options, tables: CODEX_STATE_TABLES },
  )
  return {dirs, jsonl: {'session_index.jsonl': index}, db}
}

/**
 * Typed history migration for Claude Code isolated profiles (session-recovery data only).
 */
export function migrateClaudeSharedHistory(nativeClaude: string, isolatedClaude: string, options: MigrationOptions = {}) {
  const dirs = migrateHistoryDirectories('Claude', ['projects', 'plans', 'teams', 'tasks', 'session-env'], nativeClaude, isolatedClaude, options)
  const history = migrateItem('Claude history.jsonl', options, () => ensureSharedJsonlLink(
      join(nativeClaude, 'history.jsonl'),
      join(isolatedClaude, 'history.jsonl'),
      {
        keyFn: rec => (rec?.sessionId ? `${rec.sessionId}|${rec.timestamp ?? ''}|${rec.display ?? ''}` : undefined),
        timestampFn: rec => rec?.timestamp,
        ...options,
      },
    ))
  return {dirs, jsonl: {'history.jsonl': history}}
}

export function portableLayout(engine: string, native: string, isolated: string) {
  if (engine === 'agy') return { config: join(native, 'config'), local: join(isolated, 'config'), rules: 'GEMINI.md' }
  if (engine === 'codex' || engine === 'claude') {
    return { config: native, local: isolated, rules: engine === 'codex' ? 'AGENTS.md' : 'CLAUDE.md' }
  }
}

// Only skills and universal instructions are portable. Never link MCP, auth or permissions.
export function linkPortableEngineAssets(engineId: string, nativeRoot: string, isolatedRoot: string, { conflictDir, logger }: MigrationOptions = {}) {
  const results: Record<string, ReturnType<typeof ensureSharedDirLink | typeof ensureSharedPlainFileLink>> = {}
  const layout = portableLayout(engineId, nativeRoot, isolatedRoot)
  if (!layout) return results
  const { config, local, rules } = layout
  if (engineId === 'agy') mkdirSync(local, { recursive: true, mode: 0o700 })
  if (existsSync(join(config, 'skills'))) {
    results.skills = ensureSharedDirLink(join(config, 'skills'), join(local, 'skills'), {
      conflictDir: conflictDir ? join(conflictDir, `${engineId}-skills`) : undefined, logger,
    })
  }
  if (existsSync(join(config, rules))) {
    results[rules] = ensureSharedPlainFileLink(join(config, rules), join(local, rules), { conflictDir, logger })
  }
  return results
}
