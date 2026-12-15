import { randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildHandoffDisplayContext, handoffDisplayTurns, verifyLegacyTranscript,
  type Action, type HandoffSource, type HandoffStats, type Transcript, type Turn } from './handoff.mjs'

const PENDING_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
type Link = HandoffSource & { id?: string; mode?: string; summaryUsed?: boolean; summaryModel?: string; createdAt?: number }
type Pending = { id: string; source: Link; prompt: string; createdAt: number; mode?: string; stats?: HandoffStats }
type StoredPending = Pending & { targetSessionId: string }
const validId = (id: string) => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)

// Windows refuses to rename over a read-only destination. Only change the
// attribute of the original, unshared transcript and restore it on failure.
function replaceReadOnlyTranscript(tmp: string, file: string, error: unknown) {
  const original = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!original?.isFile() || original.nlink !== 1n || (original.mode & 0o222n)) throw error
  function setMode(mode: number) {
    const fd = openSync(file, 'r')
    try {
      const current = fstatSync(fd, { bigint: true })
      if (current.dev !== original?.dev || current.ino !== original.ino || current.nlink !== 1n) throw error
      fchmodSync(fd, mode)
    } finally { closeSync(fd) }
  }
  setMode(0o600)
  try { renameSync(tmp, file) }
  catch (cause) {
    setMode(0o400)
    throw cause
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isLink(value: unknown): value is Link {
  return isRecord(value) && typeof value.engine === 'string' && typeof value.sessionId === 'string'
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string')
}

function isAction(value: unknown): value is Action {
  return isRecord(value) && typeof value.kind === 'string' && typeof value.label === 'string' &&
    (value.paths === undefined || strings(value.paths)) && (value.failed === undefined || typeof value.failed === 'boolean')
}

function isTurn(value: unknown): value is Turn {
  if (!isRecord(value)) return false
  const { user, assistant } = value
  return (user != null || assistant != null) &&
    (user == null || (isRecord(user) && typeof user.text === 'string' &&
      (user.attachments === undefined || strings(user.attachments)))) &&
    (assistant == null || (isRecord(assistant) && typeof assistant.text === 'string' &&
      (assistant.actions === undefined || (Array.isArray(assistant.actions) && assistant.actions.every(isAction))) &&
      (assistant.omittedActions === undefined || (typeof assistant.omittedActions === 'number' &&
        Number.isSafeInteger(assistant.omittedActions) && assistant.omittedActions > 0 &&
        Array.isArray(assistant.actions) && assistant.actions.length === 12))))
}

function storedTurn({ user, assistant }: Turn): Turn {
  return {
    ...(user ? { user: { text: user.text ?? '', attachments: user.attachments } } : {}),
    ...(assistant ? { assistant: { text: assistant.text ?? '', omittedActions: assistant.omittedActions, actions: assistant.actions?.map(
      ({ kind, label, paths, failed }) => ({ kind, label, paths, failed })) } } : {}),
  }
}

function legacyWorkspace(workspace: unknown, source: HandoffSource) {
  return isRecord(workspace) && workspace.isGit === true ? {
    isGit: true, cwd: source.cwd ?? '',
    branch: typeof workspace.branch === 'string' ? workspace.branch : undefined,
    head: typeof workspace.head === 'string' ? workspace.head : undefined,
    dirtyCount: typeof workspace.dirtyCount === 'number' ? workspace.dirtyCount : undefined,
  } : undefined
}

function isPending(value: unknown): value is StoredPending {
  return isRecord(value) && typeof value.id === 'string' && typeof value.prompt === 'string' &&
    typeof value.targetSessionId === 'string' && typeof value.createdAt === 'number' && isLink(value.source)
}

function readMap<T>(file: string, accepts: (value: unknown) => value is T): Record<string, T> {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (isRecord(raw)) return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, T] => accepts(entry[1])))
  } catch {}
  return {}
}

/**
 * Persistence store for handoff transcripts, pending native DSH handoffs, and native handoff links.
 */
export function createHandoffStore(storeDir: string) {
  const root = join(storeDir, 'handoffs')
  const pendingFile = join(root, 'pending-native.json')
  const linksFile = join(root, 'native-links.json')

  function readContext(id: string) {
    if (!validId(id)) return null
    try {
      const raw: unknown = JSON.parse(readFileSync(join(root, `${id}.context.json`), 'utf8'))
      if (!isRecord(raw) || (raw.version !== undefined && raw.version !== 2)) return null
      const legacy = raw.version === undefined
      const metadata = legacy ? raw : raw.metadata
      const turns: unknown = raw.turns
      if (!isRecord(metadata) || metadata.id !== id || !isLink(metadata.source) ||
          (metadata.source.title !== undefined && typeof metadata.source.title !== 'string') ||
          (metadata.source.cwd !== undefined && typeof metadata.source.cwd !== 'string') ||
          !Array.isArray(turns) || !turns.length || !turns.every(isTurn) ||
          (!legacy && metadata.totalTurns !== turns.length)) return null
      return { metadata, source: metadata.source, turns, legacy }
    } catch {
      return null
    }
  }

  const write = (file: string, content: string, mode = 0o600) => {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, content, { mode, flag: 'wx' })
      try { renameSync(tmp, file) }
      catch (error) {
        if (process.platform !== 'win32' || mode !== 0o400 || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error
        replaceReadOnlyTranscript(tmp, file, error)
      }
    } catch (error) {
      try { rmSync(tmp, {force: true}) } catch {}
      throw error
    }
  }

  let pendingCache = readMap(pendingFile, isPending)
  let linksCache = readMap(linksFile, isLink)
  const savePending = (next: Record<string, StoredPending>) => {
    write(pendingFile, JSON.stringify(next, null, 2))
    pendingCache = next
  }

  return {
    root,
    async withExport<T>(publish: (id: string, retain: () => void) => Promise<T>) {
      const id = randomUUID()
      let retained = false
      try {
        return await publish(id, () => { retained = true })
      } finally {
        if (!retained) {
          rmSync(join(root, `${id}.md`), { force:true })
          rmSync(join(root, `${id}.context.json`), { force:true })
        }
      }
    },
    writeTranscript(handoffId: string, markdown: string) {
      if (!validId(handoffId)) throw new Error('Invalid handoff ID')
      const filePath = join(root, `${handoffId}.md`)
      write(filePath, markdown, 0o400)
      return filePath
    },
    writeContext(input: Parameters<typeof buildHandoffDisplayContext>[0]) {
      if (!validId(input.id)) throw new Error('Invalid handoff ID')
      const display = buildHandoffDisplayContext(input)
      const { turns: _preview, ...metadata } = display
      const saved = { version: 2, metadata, turns: input.turns.map(storedTurn) }
      write(join(root, `${input.id}.context.json`), JSON.stringify(saved))
      return display
    },
    readDisplayContext(id: string) {
      const saved = readContext(id)
      if (!saved) return null
      return saved.legacy ? saved.metadata : { ...saved.metadata, ...handoffDisplayTurns(saved.turns) }
    },
    readTranscript(id: string): Transcript | null {
      const saved = readContext(id)
      if (!saved) return null
      if (saved.legacy) {
        if (saved.metadata.totalTurns !== saved.turns.length) return null
        try {
          const markdown = readFileSync(join(root, `${id}.md`), 'utf8')
          const workspace = legacyWorkspace(saved.metadata.workspace, saved.source)
          return verifyLegacyTranscript({ source: saved.source, turns: saved.turns, workspace }, markdown)
        } catch { return null }
      }
      return { source: saved.source, turns: saved.turns }
    },
    getPendingNative(sessionId: string) {
      return Object.hasOwn(pendingCache, sessionId) ? pendingCache[sessionId] : null
    },
    listPendingNative() {
      return Object.values(pendingCache)
    },
    setPendingNative(sessionId: string, entry: Pending) {
      if (!sessionId) return null
      savePending({ ...pendingCache, [sessionId]: { ...entry, targetSessionId: sessionId } })
      return pendingCache[sessionId]
    },
    clearPendingNative(sessionId: string, expectedId?: string) {
      if (!sessionId || !Object.hasOwn(pendingCache, sessionId)) return false
      if (expectedId !== undefined && pendingCache[sessionId].id !== expectedId) return false
      const next = { ...pendingCache }
      delete next[sessionId]
      savePending(next)
      return true
    },
    getNativeLink(sessionId: string) {
      return Object.hasOwn(linksCache, sessionId) ? linksCache[sessionId] : null
    },
    setNativeLink(sessionId: string, link: Link) {
      if (!sessionId || !link) return
      const next = { ...linksCache, [sessionId]: link }
      write(linksFile, JSON.stringify(next, null, 2))
      linksCache = next
    },
    listNativeLinks() {
      return { ...linksCache }
    },
    cleanupOldEntries(now = Date.now()) {
      let changed = false
      const nextPending = { ...pendingCache }
      for (const [id, entry] of Object.entries(nextPending)) {
        if (entry?.createdAt && now - entry.createdAt > PENDING_MAX_AGE_MS) {
          delete nextPending[id]
          changed = true
        }
      }
      if (changed) savePending(nextPending)
    },
  }
}
