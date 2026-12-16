import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { createZstdDecompress } from 'node:zlib'
import { titlePrefix } from './preview-text.mjs'
import type { EngineDefinition, EngineHistoryEntry } from '../engines/types.mjs'
import type { SessionMessage, SessionRecord } from './session-storage.mjs'

// Built-in indexes can return nullable SQLite columns and textual dates.
// Only descriptor() turns these rows into usable, absolute-path entries.
type IndexRow = Omit<EngineHistoryEntry, 'cwd' | 'title' | 'createdAt' | 'updatedAt'> & {
  agentId?: string
  modelProvider?: string
  file?: string
  cwd?: string | null; title?: string | null; createdAt?: number | string | null; updatedAt?: number | string | null
}
type PublicHistory = NonNullable<EngineDefinition['history']>
type History = Omit<PublicHistory, 'list'> & {
  list(query: Parameters<PublicHistory['list']>[0] & { metadataDirectory?: string }): readonly IndexRow[] | Promise<readonly IndexRow[]>
  context?(entry: EngineHistoryEntry): unknown
}
type Source = Pick<EngineDefinition,'id'|'label'> & { history?: History }
type Registry = { ready: Promise<unknown>; get(id: string): Source | undefined; list(): readonly Source[] }
type Descriptor = NonNullable<ReturnType<typeof descriptor>>
type TranscriptLocation = EngineHistoryEntry & { engine: string; file?: string }
type State = { definition: Source; entries: Descriptor[]; expires: number; seeded: boolean; pending?: Promise<Descriptor[]> }
type Row = Record<string,unknown>

export const nativeUuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

export function asMillis(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? value * 1000 : value
  }
  if (typeof value !== 'string') return undefined
  const time = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T').replace(/(\.\d{3})\d+/, '$1')
  const withoutZone = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(time)
  const milliseconds = Date.parse(withoutZone ? time + 'Z' : time)
  return Number.isFinite(milliseconds) && milliseconds > 0 ? milliseconds : undefined
}

export function messageClock(value: unknown) {
  const timestamp = asMillis(value)
  return timestamp !== undefined && Number.isFinite(timestamp) && timestamp <= 8.64e15 ? { timestamp: Math.trunc(timestamp) } : {}
}

export function openNativeDatabase(file: string) {
  return existsSync(file) ? new DatabaseSync(file, { readOnly: true }) : undefined
}

export async function* transcriptLines(path: string, start = 0, observe?: (chunk: Buffer) => void): AsyncGenerator<Row> {
  const source = createReadStream(path, { start, highWaterMark: 128 * 1024 })
  if (observe) source.on('data', chunk => observe(typeof chunk === 'string' ? Buffer.from(chunk) : chunk))
  const input = path.endsWith('.zst') ? source.pipe(createZstdDecompress()) : source
  if (input !== source) source.on('error', error => input.destroy(error))
  const reader = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of reader) {
      let value: unknown
      try { value = JSON.parse(line) } catch { continue }
      if (value && typeof value === 'object') yield value as Row
    }
  } finally {
    reader.close()
    input.destroy()
    source.destroy()
  }
}

export function transcriptFiles(dir: string, depth = 0): string[] {
  if (!existsSync(dir)) return []
  const paths = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory() && depth > 0) paths.push(...transcriptFiles(path, depth - 1))
    if (entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name)) paths.push(path)
  }
  return paths
}

export function lastModified(file: string) {
  return statSync(file, { throwIfNoEntry: false })?.mtimeMs
}

export async function latestTimestamp(file: string, matches: (entry: Row)=>boolean = () => true) {
  if (file.endsWith('.zst')) {
    let latest
    for await (const entry of transcriptLines(file)) {
      if (matches(entry)) latest = asMillis(entry.timestamp) ?? latest
    }
    return latest
  }
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, 128 * 1024)
    const start = size - length
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, start)
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
    if (start > 0) lines.shift()
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry: Row
      try { entry = JSON.parse(lines[i]) } catch { continue }
      if (entry && matches(entry)) {
        const timestamp = asMillis(entry.timestamp)
        if (timestamp) return timestamp
      }
    }
  } finally { await handle.close() }
}

export function messageText(content: unknown) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => ['text', 'input_text', 'output_text'].includes(block?.type))
    .map(block => block.text).filter(Boolean).join('\n')
}

export function nativeId(engine: string, remoteId: string) {
  return 'local-' + createHash('sha256').update(engine + '/' + remoteId).digest('hex').slice(0, 32)
}

const realpathCache = new Map<string,{value: string; expires: number}>()
const REALPATH_TTL_MS = 60_000
const REALPATH_MAX = 500

function resolveCachedCwd(cwd: string) {
  const now = Date.now()
  const cached = realpathCache.get(cwd)
  if (cached && now < cached.expires) return cached.value
  let directory = cwd
  try { directory = realpathSync(cwd) } catch {}
  if (realpathCache.size >= REALPATH_MAX) realpathCache.clear()
  realpathCache.set(cwd, { value: directory, expires: now + REALPATH_TTL_MS })
  return directory
}

function descriptor(definition: Source, row: IndexRow) {
  const { remoteId, cwd, nativeParent } = row ?? {}
  if (typeof remoteId !== 'string' || !remoteId || typeof cwd !== 'string' || !isAbsolute(cwd)) return
  const directory = resolveCachedCwd(cwd)
  const engine = definition.id
  const nativeTitle = typeof row.title === 'string' ? titlePrefix(row.title.replace(/\s+/g, ' ').trim(), 256) || undefined : undefined
  const title = nativeTitle ?? definition.label
  const createdAt = asMillis(row.createdAt)
  const updatedAt = asMillis(row.updatedAt) ?? createdAt ?? 0
  const parent = typeof nativeParent === 'string' && nativeParent && nativeParent !== remoteId ? nativeParent : undefined
  return {
    ...row, id: nativeId(engine, remoteId), engine, remoteId, title, nativeTitle, cwd: directory, createdAt, updatedAt,
    nativeParent: parent, parentId: parent ? nativeId(engine, parent) : undefined,
  }
}

// Only metadata is cached. The engine reads transcript content when a conversation opens.
export function nativeCatalog<K extends string>(options: { registry: Registry; home?: string } & {
  [P in K]: P extends 'registry' ? Registry : string | undefined
}): ReturnType<typeof catalogForDirectories>
export function nativeCatalog({registry, home=homedir(), ...directories}: {registry: Registry; home?: string; [key: string]: unknown}) {
  // The legacy call shape mixes two named settings with per-engine directory overrides.
  return catalogForDirectories(registry, home, directories as Record<string,string | undefined>)
}

function catalogForDirectories(registry: Registry, home: string, directories: Record<string,string | undefined>) {
  const cache = new Map<string,State>()

  function entries(definition: Source | undefined, refresh: boolean): Promise<Descriptor[]> {
    if (!definition?.history) return Promise.resolve([])
    const {id,history} = definition
    const cached = cache.get(id)
    const state: State = cached?.definition === definition ? cached : { definition, entries: [], expires: 0, seeded: false }
    if (state !== cached) cache.set(id, state)
    const now = Date.now()
    if (!refresh && now < state.expires) return Promise.resolve(state.entries)
    const startRefresh = () => {
      state.pending ??= Promise.resolve().then(async () => {
        try {
          const rows = await history.list({ home, directory: directories[id] })
          state.entries = rows.map(row => descriptor(definition, row)).filter(row=>row!==undefined)
          state.seeded = true
        } catch {
          // An unavailable local CLI index leaves its last readable metadata intact.
        }
        state.expires = Date.now() + 15_000
        return state.entries
      }).finally(() => { state.pending = undefined })
      return state.pending
    }
    if (!refresh && state.seeded) {
      void startRefresh()
      return Promise.resolve(state.entries)
    }
    return startRefresh()
  }

  return {
    async find(engine: string, remoteId: string) {
      await registry.ready
      const values = await entries(registry.get(engine), false)
      return values.findLast(entry => entry.remoteId === remoteId)
    },
    async findInDirectory(engine: string, remoteId: string, directory?: string, metadataDirectory?: string) {
      const definition = registry.get(engine)
      if (!definition?.history) return
      const rows = await definition.history.list({ home, directory, remoteId, ...(metadataDirectory && { metadataDirectory }) })
      const row = rows.find(value => value.remoteId === remoteId)
      if (row) return descriptor(definition, row)
    },
    async refreshEngine(id: string) {
      await registry.ready
      await cache.get(id)?.pending
      await entries(registry.get(id), true)
    },
    async list(refresh = false) {
      await registry.ready
      const sources = await Promise.all(registry.list().map(definition => entries(definition, refresh)))
      return new Map(sources.flat().map(entry => [entry.id, entry]))
    },
    async children(engine: string, remoteId: string, refresh = false, childId?: string) {
      await registry.ready
      // A scan already in flight can predate the worker creation event.
      if (refresh) await cache.get(engine)?.pending
      const definition = registry.get(engine)
      const values = await entries(definition, refresh)
      const children = values.filter(entry => entry.nativeParent === remoteId && (!childId || entry.remoteId === childId))
      const childActivity = definition?.history?.childActivity
      if (!childActivity) return children
      return Promise.all(children.map(async child => {
        const { status, startedAt } = await childActivity(child)
        return { ...child, status, startedAt }
      }))
    },
    async messages(entry: TranscriptLocation): Promise<readonly SessionMessage[]> {
      await registry.ready
      const definition = registry.get(entry.engine)
      return definition?.history ? definition.history.messages(entry) : []
    },
    async metrics(entry: Descriptor): Promise<SessionRecord['metrics']> {
      await registry.ready
      try { return await registry.get(entry.engine)?.history?.metrics?.(entry) }
      catch { return undefined }
    },
    async context(entry?: TranscriptLocation) {
      if (!entry) return
      await registry.ready
      try { return await registry.get(entry.engine)?.history?.context?.(entry) }
      catch { return undefined }
    },
  }
}
