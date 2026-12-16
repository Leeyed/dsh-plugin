import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { claudeDirectory } from './cli-directory.mjs'
import { basename, dirname, join } from 'node:path'
import { cleanHandoffTitle } from './handoff.mjs'
import { titlePrefix } from './preview-text.mjs'
import { asMillis, lastModified, latestTimestamp, messageText, nativeUuid, transcriptFiles, transcriptLines } from './native-history.mjs'

type TranscriptRow = Record<string, unknown>

interface UserMetadata {
  cwd: string
  timestamp?: string | number
  teamName?: string
  agentName?: string
}

interface ConversationMetadata {
  record: UserMetadata
  title?: string
  updatedAt: number
}

interface CacheEntry {
  version: string
  metadata?: ConversationMetadata
}

interface IndexEntry {
  remoteId: string
  file: string
  cwd: string
  nativeParent?: string
  agentId?: string
  title?: string
  createdAt?: string | number
  updatedAt?: number
  status?: 'cancelled' | 'idle'
  resumable?: false
}

interface TeamConfig {
  name?: string
  leadSessionId: string
}

interface AgentDetails {
  parentAgentId?: string
  name?: string
  description?: string
  agentType?: string
  stoppedByUser?: boolean
  finished?: boolean
}

const agentIdPattern = /^[A-Za-z0-9_-]+$/
const titleFields = new Map<unknown, string>([['custom-title', 'customTitle'], ['ai-title', 'aiTitle'], ['summary', 'summary']])
export const localCommand = /^<(?:command-name|local-command-(?:caveat|stdout|stderr))>|^\/recap(?:\s|$)/i
const conversationCache = new Map<string, CacheEntry>()
let diskCacheLoaded = false
let diskCacheDirty = false
let diskCacheTimer: ReturnType<typeof setTimeout> | null = null

function claudeCacheFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'direct-chat', 'workspace-state', 'claude-index-cache.json')
}

function listTitle(value: string): string {
  return titlePrefix(value.replace(/\s+/g, ' ').trim(), 256)
}

function loadDiskCache() {
  if (diskCacheLoaded) return
  diskCacheLoaded = true
  try {
    const file = claudeCacheFile()
    if (!existsSync(file)) return
    const parsed = readJson(file)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = value as CacheEntry | undefined
      if (typeof entry?.version !== 'string') continue
      const metadata = entry.metadata
      if (metadata && typeof metadata.title === 'string') {
        const shortTitle = listTitle(metadata.title)
        if (shortTitle !== metadata.title) {
          entry.metadata = { ...metadata, title: shortTitle || undefined }
          scheduleDiskCacheSave()
        }
      }
      conversationCache.set(key, entry)
    }
  } catch {}
}

function scheduleDiskCacheSave() {
  diskCacheDirty = true
  if (diskCacheTimer) return
  diskCacheTimer = setTimeout(() => {
    diskCacheTimer = null
    if (!diskCacheDirty) return
    diskCacheDirty = false
    try {
      const file = claudeCacheFile()
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const entries = [...conversationCache.entries()].slice(-5000)
      const tmp = file + '.tmp'
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 })
      renameSync(tmp, file)
    } catch {}
  }, 500)
  diskCacheTimer.unref?.()
}

export function forgetClaudeTranscript(file: string): void {
  conversationCache.delete(file)
  scheduleDiskCacheSave()
}

function readJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
}

function teamLeaders(directory: string) {
  const root = join(directory, 'teams')
  const leaders = new Map<string | undefined, string>()
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const team = readJson(join(root, entry.name, 'config.json')) as TeamConfig | undefined
      if (team && nativeUuid.test(team.leadSessionId)) leaders.set(team.name || entry.name, team.leadSessionId)
    }
  }
  return leaders
}

async function userRecord(file: string, matches: (row: TranscriptRow) => boolean) {
  for await (const entry of transcriptLines(file)) {
    if (entry.type === 'user' && !entry.isMeta && matches(entry)) return entry
  }
}

function messageContent(row: TranscriptRow): unknown {
  return (row.message as { content?: unknown } | undefined)?.content
}

function fileVersion(file: string) {
  const stats = statSync(file, { throwIfNoEntry: false })
  if (stats) return { version: [stats.size, stats.mtimeMs, stats.ctimeMs].join(':'), mtime: stats.mtimeMs }
}

// Refresh an already indexed file during transcript playback. Only publish
// metadata after reaching EOF on the same revision, never after invalidation.
export function collectClaudeMetadata(file: string, remoteId: string, discover = false) {
  const prior = conversationCache.get(file)
  if (!prior && !discover) return
  const stats = fileVersion(file)
  if (!stats || stats.version === prior?.version) return
  const { version, mtime } = stats
  const titles = new Map<string, string>()
  let record: UserMetadata | undefined
  let prompt: string | undefined
  let updatedAt: number | undefined
  let substantive = false
  function add(row: TranscriptRow) {
    if (row.isSidechain || (row.sessionId && row.sessionId !== remoteId)) return
    const field = titleFields.get(row.type)
    if (field) {
      const value = row[field]
      if (typeof value === 'string') titles.set(field, listTitle(value))
    }
    updatedAt = asMillis(row.timestamp) ?? updatedAt
    if (row.isMeta || row.isSynthetic) return
    if (row.type === 'user') {
      if (!record && row.cwd) {
        const { cwd, timestamp, teamName, agentName } = row as TranscriptRow & UserMetadata
        record = { cwd, timestamp, teamName, agentName }
      }
      if (!prompt) {
        const content = messageContent(row)
        const text = listTitle(cleanHandoffTitle(messageText(content).trim()))
        if (text && !localCommand.test(text)) prompt = text
        substantive ||= Array.isArray(content) && content.some((block: { type?: unknown } | null) =>
          block?.type === 'image' || block?.type === 'document')
      }
    } else if (row.type === 'assistant' && !prompt && !substantive) {
      substantive = Boolean(messageText(messageContent(row)).trim())
    }
  }
  function finish() {
    const title = titles.get('customTitle') || titles.get('aiTitle') || titles.get('summary') || prompt
    const metadata = record && (title || substantive) ? { record, title, updatedAt: updatedAt ?? mtime } : undefined
    if (conversationCache.get(file) === prior && fileVersion(file)?.version === version) {
      conversationCache.set(file, { version, metadata })
      scheduleDiskCacheSave()
    }
    return metadata
  }
  return { add, finish }
}

async function conversationMetadata(file: string, remoteId: string) {
  const collector = collectClaudeMetadata(file, remoteId, true)
  if (!collector) return existsSync(file) ? conversationCache.get(file)?.metadata : undefined
  for await (const row of transcriptLines(file)) collector.add(row)
  return collector.finish()
}

async function listAgents(parent: IndexEntry): Promise<IndexEntry[]> {
  const root = join(dirname(parent.file), parent.remoteId, 'subagents')
  const entries: IndexEntry[] = []
  for (const file of transcriptFiles(root, 3)) {
    const name = basename(file, '.jsonl')
    if (!name.startsWith('agent-')) continue
    const agentId = name.slice('agent-'.length)
    if (!agentIdPattern.test(agentId)) continue
    const matches = (row: TranscriptRow) => Boolean(row.isSidechain && row.agentId === agentId && row.sessionId === parent.remoteId)
    const record = await userRecord(file, matches) as (TranscriptRow & Partial<UserMetadata>) | undefined
    if (!record) continue
    const details = readJson(file.slice(0, -'.jsonl'.length) + '.meta.json') as AgentDetails | undefined
    const parentAgent = details?.parentAgentId
    const nativeParent = agentIdPattern.test(parentAgent ?? '') && parentAgent !== agentId
      ? parent.remoteId + '/' + parentAgent
      : parent.remoteId
    entries.push({
      remoteId: parent.remoteId + '/' + agentId,
      nativeParent, agentId, file,
      cwd: record.cwd || parent.cwd,
      title: details?.name || details?.description || details?.agentType || messageText(messageContent(record)),
      createdAt: record.timestamp,
      updatedAt: (await latestTimestamp(file, matches)) ?? lastModified(file),
      status: details?.stoppedByUser ? 'cancelled' : details?.finished ? 'idle' : undefined,
      resumable: false,
    })
  }
  return entries
}

async function mapConcurrent<Item, Result>(items: Item[], limit: number, worker: (item: Item, index: number) => Promise<Result>) {
  const results = new Array<Result>(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

export async function list({ home, directory = claudeDirectory({ HOME: home }), remoteId: requested }: {
  home: string
  directory?: string
  remoteId?: string
}): Promise<IndexEntry[]> {
  loadDiskCache()
  const leaders = teamLeaders(directory)
  const root = requested?.split('/')[0]
  const candidates = transcriptFiles(join(directory, 'projects'), 1)
    .map(file => ({ file, remoteId: basename(file, '.jsonl') }))
    .filter(item => (!requested || item.remoteId === root) && nativeUuid.test(item.remoteId))
  const groups = await mapConcurrent(candidates, 8, async ({ file, remoteId }) => {
    const metadata = await conversationMetadata(file, remoteId)
    if (!metadata) return []
    const { record, title, updatedAt } = metadata
    const parent = leaders.get(record.teamName)
    const nativeParent = parent !== remoteId ? parent : undefined
    const entry = {
      remoteId, file, cwd: record.cwd,
      nativeParent,
      title: nativeParent ? record.agentName || title : title || record.agentName,
      createdAt: record.timestamp,
      updatedAt,
    }
    if (requested === remoteId) return [entry]
    const children = await listAgents(entry)
    return requested ? children.filter(child => child.remoteId === requested) : [entry, ...children]
  })
  return groups.flat()
}
