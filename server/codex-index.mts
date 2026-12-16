import { existsSync, lstatSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { codexPaths } from '../engines/codex-environment.mjs'
import { codexDirectory } from './cli-directory.mjs'
import { cleanHandoffTitle } from './handoff.mjs'
import { lastModified, latestTimestamp, nativeUuid, openNativeDatabase, transcriptFiles, transcriptLines } from './native-history.mjs'

type NativeTime = string | number

interface MetadataRow {
  id?: string | null
  rollout_path?: string | null
  cwd?: string | null
  title?: string | null
  name?: string | null
  preview?: string | null
  history_mode?: string | null
  source?: unknown
  agent_nickname?: string | null
  archived?: number | boolean | null
  model?: string | null
  model_provider?: string | null
  created_at?: NativeTime | null
  created_at_ms?: number | null
  updated_at?: NativeTime | null
  updated_at_ms?: number | null
  attached_thread_parent_id?: string | null
  timestamp?: NativeTime | null
}

type SpawnEdge = {
  child_thread_id: string | null
  parent_thread_id: string | null
  status: string | null
}

interface ThreadSpawn {
  parent_thread_id?: string | null
  agent_nickname?: string | null
}

interface SourceDetails {
  subagent?: { thread_spawn?: ThreadSpawn | null } | null
  subAgent?: { thread_spawn?: ThreadSpawn | null } | null
}

interface SessionIndexRow {
  id?: string | null
  thread_name?: string | null
}

interface PersistedOptions {
  model?: string | null
  effort?: string | null
}

interface IndexEntry {
  remoteId: string
  cwd: string | null | undefined
  file: string
  nativeParent: string | undefined
  model: string | null | undefined
  modelProvider: string | null | undefined
  title: string | null | undefined
  createdAt: NativeTime | null | undefined
  updatedAt: NativeTime | undefined
  status: 'idle' | undefined
  archived: boolean
}

const rootSources = new Set<unknown>(['cli', 'vscode', 'exec', 'appServer', 'app_server'])
const metadataColumns = [
  'id', 'cwd', 'title', 'name', 'preview', 'history_mode', 'source', 'agent_nickname', 'archived', 'model', 'model_provider',
  'created_at', 'created_at_ms', 'updated_at', 'updated_at_ms', 'attached_thread_parent_id',
] satisfies (keyof MetadataRow)[]

export function persistedOptions(remoteId: string, env?: NodeJS.ProcessEnv | null): PersistedOptions {
  let db: ReturnType<typeof openNativeDatabase>
  try {
    db = openNativeDatabase(join(codexPaths(env).metadataDirectory, 'state_5.sqlite'))
    const row = db?.prepare('SELECT model, reasoning_effort AS effort FROM threads WHERE id=?').get(remoteId) as PersistedOptions | undefined
    return row ?? {}
  } catch {
    return {}
  } finally { db?.close() }
}

export function workspaceExists(cwd: unknown): boolean {
  return typeof cwd === 'string' && statSync(cwd, { throwIfNoEntry: false })?.isDirectory() === true
}

function storedMetadata(directory: string, onlyId?: string) {
  const metadata = new Map<MetadataRow['id'], MetadataRow>()
  const parents = new Map<SpawnEdge['child_thread_id'], SpawnEdge>()
  const db = openNativeDatabase(join(directory, 'state_5.sqlite'))
  if (!db) return { metadata, parents }
  try {
    const fields = new Set(db.prepare('PRAGMA table_info(threads)').all().map(column => column.name))
    const names: (keyof MetadataRow)[] = metadataColumns.filter(name => fields.has(name))
    const single = onlyId && fields.has('id')
    if (single && fields.has('rollout_path')) names.push('rollout_path')
    const rows = names.length ? db.prepare('SELECT ' + names.join(', ') + ' FROM threads' + (single ? ' WHERE id=?' : ''))
      .all(...(single ? [onlyId] : [])) as MetadataRow[] : []
    for (const row of rows) metadata.set(row.id, row)
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='thread_spawn_edges'").get()) {
      const edges = db.prepare('SELECT parent_thread_id, child_thread_id, status FROM thread_spawn_edges' + (onlyId ? ' WHERE child_thread_id=?' : ''))
        .all(...(onlyId ? [onlyId] : [])) as SpawnEdge[]
      for (const edge of edges) parents.set(edge.child_thread_id, edge)
    }
    return { metadata, parents }
  } finally { db.close() }
}

function indexedTranscript(directory: string, id: string, file: MetadataRow['rollout_path']) {
  if (typeof file !== 'string' || !isAbsolute(file) || file.includes('\0') || !nativeUuid.test(id)) return
  const [root, ...parts] = relative(directory, file).split(sep)
  const archived = root === 'archived_sessions'
  if (archived ? parts.length !== 1 : root !== 'sessions' || parts.length > 4) return
  const name = parts.pop()
  if (!name?.endsWith(`${id}.jsonl`) && !name?.endsWith(`${id}.jsonl.zst`)) return
  // Match transcriptFiles: the history root can be shared, but never follow
  // nested links or a stale path into a different account's tree.
  let parent = join(directory, root)
  for (const part of parts) {
    parent = join(parent, part)
    if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) return
  }
  if (join(parent, name) === file && lstatSync(file, { throwIfNoEntry: false })?.isFile()) return { file, archived }
}

function nativeSource(value: unknown): unknown {
  if (typeof value === 'string') {
    try { return JSON.parse(value) } catch {}
  }
  return value
}

async function readMetadata(file: string): Promise<MetadataRow | undefined> {
  for await (const entry of transcriptLines(file)) {
    if (entry.type === 'session_meta' && entry.payload) {
      const payload = entry.payload as MetadataRow
      return { ...payload, timestamp: payload.timestamp || entry.timestamp as MetadataRow['timestamp'] }
    }
  }
}

// Paginated rollouts can have real response items even with has_user_event=0.
// Only hide a positively identified initialization log; never scan large histories here.
async function initializationOnly(file: string, remoteId: string) {
  if (!file.endsWith('.jsonl')) return false
  try {
    const handle = await open(file, 'r')
    try {
      const { size } = await handle.stat()
      if (!size || size > 128 * 1024) return false
      const { buffer, bytesRead } = await handle.read(Buffer.alloc(size + 1))
      if (bytesRead !== size || buffer[size - 1] !== 10) return false
      const lines = buffer.toString('utf8', 0, size).trimEnd().split('\n')
      return lines.every((line, index) => {
        const row = JSON.parse(line) as { type?: string; payload?: { type?: string; id?: string } }
        return index === 0 ? row.type === 'session_meta' && row.payload?.id === remoteId
          : row.type === 'event_msg' && row.payload?.type === 'thread_settings_applied'
      })
    } finally { await handle.close() }
  } catch { return false }
}

export async function list({ home, directory = codexDirectory(home === undefined ? undefined : { HOME: home }),
  metadataDirectory = codexPaths(undefined, directory).metadataDirectory, remoteId: onlyId }: {
  home?: string
  directory?: string
  metadataDirectory?: string
  remoteId?: string
}): Promise<IndexEntry[]> {
  const { metadata, parents } = storedMetadata(metadataDirectory, onlyId)
  const titles = new Map<string, string>()
  const index = join(directory, 'session_index.jsonl')
  if (existsSync(index)) {
    for await (const entry of transcriptLines(index)) {
      const row = entry as SessionIndexRow
      if (row.id && row.thread_name && (!onlyId || row.id === onlyId)) titles.set(row.id, row.thread_name)
    }
  }
  const indexed = onlyId && indexedTranscript(directory, onlyId, metadata.get(onlyId)?.rollout_path)
  const files = indexed ? [indexed] : [
    ...transcriptFiles(join(directory, 'sessions'), 3).map(file => ({ file, archived: false })),
    ...transcriptFiles(join(directory, 'archived_sessions')).map(file => ({ file, archived: true })),
  ]
  const matched = files.flatMap(({ file, archived }) => {
    const remoteId = basename(file).replace(/\.jsonl(?:\.zst)?$/, '').slice(-36)
    if (onlyId ? remoteId !== onlyId : !nativeUuid.test(remoteId)) return []
    return [{ file, archived, remoteId }]
  })
  const results = new Array<IndexEntry | undefined>(matched.length)
  let next = 0
  const workers = Array.from({ length: Math.min(8, matched.length) }, async () => {
    while (next < matched.length) {
      const idx = next++
      const { file, archived, remoteId } = matched[idx]
      const row = metadata.get(remoteId) ?? await readMetadata(file)
      if (!row) continue
      const source = nativeSource(row.source)
      const details = source as SourceDetails | null | undefined
      const spawn = details?.subagent?.thread_spawn ?? details?.subAgent?.thread_spawn
      const edge = parents.get(remoteId)
      const nativeParent = [edge?.parent_thread_id, spawn?.parent_thread_id, row.attached_thread_parent_id]
        .find(candidate => nativeUuid.test(String(candidate))) ?? undefined
      if (!rootSources.has(source) && !nativeParent) continue
      const indexTitle = titles.get(remoteId)
      const fallbackTitle: IndexEntry['title'] = cleanHandoffTitle(row.title) || cleanHandoffTitle(row.preview)
      const rootTitle = (row.history_mode === 'paginated' && row.name) || indexTitle || row.name || fallbackTitle
      if (!onlyId && !nativeParent && !rootTitle && await initializationOnly(file, remoteId)) continue
      results[idx] = {
        remoteId, cwd: row.cwd, file, nativeParent, model: row.model, modelProvider: row.model_provider,
        title: nativeParent ? indexTitle || row.name || row.agent_nickname || spawn?.agent_nickname || cleanHandoffTitle(row.title) : rootTitle,
        createdAt: row.created_at_ms ?? row.created_at ?? row.timestamp,
        updatedAt: row.updated_at_ms ?? row.updated_at ?? (await latestTimestamp(file)) ?? lastModified(file),
        status: edge?.status === 'closed' ? 'idle' : undefined,
        archived: Boolean(row.archived ?? archived),
      }
    }
  })
  await Promise.all(workers)
  return results.filter(row => row !== undefined)
}
