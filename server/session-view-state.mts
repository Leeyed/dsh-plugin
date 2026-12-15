import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { nativeId } from './native-history.mjs'
import type { NativeSendLink } from './session-identity.mjs'
import type { SessionRecord } from './session-storage.mjs'

type Preferences = { title?: string; archived?: boolean; pinnedAt?: number }
type Reservation = NativeSendLink & { digest: string }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPreference(value: unknown): value is Preferences {
  return object(value) && (value.title === undefined || typeof value.title === 'string') &&
    (value.archived === undefined || typeof value.archived === 'boolean') &&
    (value.pinnedAt === undefined || typeof value.pinnedAt === 'number')
}

function isReservation(value: unknown): value is Reservation {
  if (!object(value) || typeof value.digest !== 'string' || typeof value.sourceId !== 'string' || typeof value.targetId !== 'string') return false
  const result = value.result
  return result === undefined || (object(result) && result.engine === 'native' && result.sessionId === value.targetId && typeof result.deliveryId === 'string')
}

export function persistedMap<T>(directory: string, name: string, accepts: (value: unknown) => value is T) {
  const path = join(directory, name)
  let data: unknown
  try { data = JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) {
    if (!object(error) || error.code !== 'ENOENT') throw new Error('Cannot read ' + name)
    data = []
  }
  const entries = new Map<string, T>()
  if (!Array.isArray(data)) throw new Error('Invalid ' + name)
  for (const row of data) {
    if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' || !accepts(row[1])) throw new Error('Invalid ' + name)
    entries.set(row[0], row[1])
  }

  // Keep a stable read-only view. A failed write must not publish a preference or a delivery receipt.
  function update(ids: Iterable<string>, change: (value: T | undefined) => T | undefined) {
    const pending = new Map<string, T | undefined>()
    for (const id of ids) {
      const previous = entries.get(id)
      const value = change(previous)
      if (previous !== value) pending.set(id, value)
    }
    if (!pending.size) return
    const apply = (map: Map<string, T>) => {
      for (const [id, value] of pending) {
        if (value === undefined) map.delete(id)
        else map.set(id, value)
      }
      return map
    }
    writeFileSync(path + '.tmp', JSON.stringify([...apply(new Map(entries))]), { mode: 0o600 })
    renameSync(path + '.tmp', path)
    apply(entries)
  }
  const view: ReadonlyMap<string, T> = entries
  return { view, update, set: (id: string, value: T) => update([id], () => value) }
}

export function createSessionViewState(directory: string) {
  const archive = persistedMap(directory, 'archive.json', (value): value is boolean => typeof value === 'boolean')
  const prefs = persistedMap(directory, 'preferences.json', isPreference)
  const sends = persistedMap(directory, 'native-message-sends.json', isReservation)

  function legacyArchived(record: Pick<SessionRecord, 'id' | 'engine' | 'remoteId'>) {
    const direct = prefs.view.get(record.id)?.archived
    if (direct !== undefined) return direct
    if (record.remoteId) {
      const native = prefs.view.get(nativeId(record.engine, record.remoteId))?.archived
      if (native !== undefined) return native
    }
    return Boolean(archive.view.get(record.id))
  }

  function forgetTitles(ids: Iterable<string>) {
    prefs.update(ids, previous => {
      if (!previous || !Object.hasOwn(previous, 'title')) return previous
      const { title: _, ...remaining } = previous
      return Object.keys(remaining).length ? remaining : undefined
    })
  }

  function forgetPreferences(ids: readonly string[]) {
    prefs.update(ids, () => undefined)
    archive.update(ids, () => undefined)
  }

  return { archives: archive.view, preferences: prefs.view, nativeSends: sends.view,
    storePreferences: prefs.set, rememberNativeSend: sends.set, legacyArchived, forgetPreferences, forgetTitles }
}
