import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { agyDataDirectory } from './agy-session-history.mjs'
import { claudeDirectory, codexDirectory } from './cli-directory.mjs'
import { codexPaths } from '../engines/codex-environment.mjs'
import type { NativeSessionEntry } from './session-identity.mjs'
import type { nativeCatalog } from './native-history.mjs'
import { compactMessages } from './transcript-activity.mjs'

type HistorySource = { engine: string; profileId?: string; agyHistoryProfileId?: string }

export function createImportReader(catalog: Pick<ReturnType<typeof nativeCatalog>, 'messages' | 'metrics'>) {
  const read = async (entry: NativeSessionEntry) => {
    const messages = compactMessages(await catalog.messages(entry))
    const metrics = await catalog.metrics(entry)
    return {messages,metrics}
  }
  // Index refresh replaces the descriptor. Never share results across sources
  // or retain the transcript in the catalog after the in-flight read finishes.
  const pending = new WeakMap<NativeSessionEntry,{revision?: string; result: ReturnType<typeof read>}>()
  return (entry: NativeSessionEntry, revision: string | undefined, preview: boolean) => {
    if (!preview) return read(entry)
    const current = pending.get(entry)
    if (current && current.revision === revision) return current.result
    const result = read(entry).finally(() => {
      if (pending.get(entry)?.result === result) pending.delete(entry)
    })
    pending.set(entry,{revision,result})
    return result
  }
}

// Attached records carry their saved profile. Unopened native index rows
// belong to the CLI, regardless of the default selected for new web chats.
export function historyProfile(record: HistorySource) {
  return record.engine === 'agy' ? record.agyHistoryProfileId ?? record.profileId : record.profileId
}

export function historyDirectory(engine: string, env: NodeJS.ProcessEnv, privateHome?: string) {
  if (engine === 'codex' || engine === 'claude') {
    if (privateHome) return privateHome
    const resolve = engine === 'codex' ? codexDirectory : claudeDirectory
    const directory = resolve(env)
    // The shared directory is already served by the native catalog cache.
    return directory === resolve() ? undefined : directory
  }
  const home = env.HOME || env.USERPROFILE
  if (engine === 'agy' && (privateHome || home)) return agyDataDirectory(privateHome || home)
}

// A profile can share transcripts with the native catalog but use its own index.
// Pass only the paths to the history reader, never the profile's credentials.
export function historyLocation(engine: string, env: NodeJS.ProcessEnv, privateHome?: string) {
  const directory = historyDirectory(engine, env, privateHome)
  if (engine !== 'codex') return { directory, metadataDirectory: undefined }
  const paths = codexPaths(env, directory)
  if (directory || paths.metadataDirectory !== codexPaths().metadataDirectory) return paths
  return { directory: undefined, metadataDirectory: undefined }
}

type RevisionSource = { file?: string; engine: string; remoteId: string; updatedAt?: number }

export function importRevision(entry: RevisionSource, preview: boolean) {
  if (entry.engine === 'agy') return nativeRevision(entry).key
  if (!preview || !entry.file || (entry.engine !== 'codex' && entry.engine !== 'claude')) return
  // A disappearing log isn't a new version. Fall back to the catalog clock
  // until a readable source returns; don't invalidate the current preview.
  try {
    const revision = nativeRevision(entry)
    if (revision.hasFile) return revision.key
  } catch { return }
}

export function nativeRevision(entry: RevisionSource) {
  // AGY may fall back to the short log even when the full log exists but is unreadable.
  const {file} = entry
  const sources = file && entry.engine === 'agy'
    ? ['transcript_full.jsonl', 'transcript.jsonl'].map(name => join(dirname(file), 'brain', entry.remoteId, '.system_generated', 'logs', name))
    : [file]
  const stats = sources.map(source => {
    try { return source ? statSync(source, { bigint:true, throwIfNoEntry:false }) : undefined }
    catch (error) {
      if (entry.engine !== 'agy') throw error
      return undefined
    }
  })
  // The SQLite clock can lag a CLI append. Include file identity for replacement
  // and ctime for in-place rewrites that preserve both size and mtime.
  const [stat] = stats
  const hasFile = stat !== undefined && stat.isFile()
  const fileOnly = entry.engine === 'codex' || entry.engine === 'claude'
  const reusableForPrompt = stats.some(info => info?.isFile() && info.ino !== 0n)
  // AGY may read SQLite instead of either file. Keep the index clock in its key.
  const key = JSON.stringify([entry.engine, entry.remoteId, fileOnly && reusableForPrompt ? null : entry.updatedAt, sources,
    stats.map(stat => stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String))])
  return { key, hasFile, reusableForPrompt }
}
