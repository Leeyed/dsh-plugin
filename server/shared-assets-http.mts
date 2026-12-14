import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { body, json, reject } from './http.mjs'
import {
  ALL_SKILL_ENGINES, cleanCacheOnlyOrphans, deleteSkill, linkGlobalInstructions,
  migrateProfileHistories, readGlobalInstructions, readSkillContent, saveEngineInstruction,
  saveSharedInstruction, saveSkill, scanSharedAssets, syncSharedSkills,
} from './shared-assets.mjs'
import type { StoredProfile } from './profile-store.mjs'
import { HISTORY_ENGINES, type HistoryEngine as Engine } from './history-layout.mjs'

type Services = {
  store: string
  allEngineProfileLists(): Record<Engine, StoredProfile[]>
  closeIdleAdapters(engine: Engine): Promise<unknown>[]
  requireIdle(engines: readonly Engine[], afterClose: boolean): void
  reconcileAgyHistory(): void
  refreshEngine(engine: Engine): Promise<unknown>
  broadcastEngineAccountSnapshots(engine: Engine): void
}

function selected<T extends string>(value: unknown, allowed: readonly T[]): readonly T[] {
  if (value === undefined) return allowed
  const valid = (id: unknown): id is T => allowed.some(engine => engine === id)
  if (!Array.isArray(value) || !value.length || !value.every(valid)) throw reject(400, 'Invalid engine selection')
  return [...new Set(value)]
}

function selectedProfiles(value: unknown): string[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value) || !value.length || !value.every(id => typeof id === 'string' && id.trim())) {
    throw reject(400, 'Invalid profile selection')
  }
  return value
}

function cleanupTargets(value: unknown) {
  if (value === undefined) return
  if (!Array.isArray(value)) throw reject(400, 'Invalid cleanup selection')
  return value.map((target: unknown) => {
    if (!target || typeof target !== 'object' || !('engineId' in target) || !('profileId' in target) ||
      typeof target.engineId !== 'string' || typeof target.profileId !== 'string' || !target.profileId ||
      !HISTORY_ENGINES.some(id => id === target.engineId)) throw reject(400, 'Invalid cleanup selection')
    return { engineId: target.engineId, profileId: target.profileId }
  })
}

export async function handleSharedAssets(req: IncomingMessage, res: ServerResponse, url: URL, services: Services) {
  const { store, allEngineProfileLists } = services
  const home = homedir()
  const homes = { home, dshHome: process.env.DSH_HOME || join(home, '.dsh') }
  const options = () => ({ ...homes, store, profilesByEngine: allEngineProfileLists() })
  const scan = () => scanSharedAssets(options())
  const reply = (result: object) => json(res, 200, { ...result, scan: scan() })
  const log = (operation: string) => (msg: string) => console.warn(`[direct-chat:${operation}]`, msg)
  const path = url.pathname.slice('/api/direct-chat/shared-assets/'.length)
  if (req.method === 'GET') {
    if (path === 'scan') return json(res, 200, scan())
    if (path === 'instructions') return json(res, 200, readGlobalInstructions(homes))
    if (path === 'skill') return json(res, 200, readSkillContent({
      ...homes, name: url.searchParams.get('name') || '', sourceEngine: url.searchParams.get('source') || undefined,
    }))
  }
  if (req.method === 'DELETE' && path === 'skill') {
    const { name } = await body(req)
    return reply(deleteSkill({ ...options(), name }))
  }
  if (req.method !== 'POST') throw reject(404, 'Unknown endpoint')
  const data = await body(req)
  const mode = data.mode === 'copy' ? 'copy' : 'link'
  switch (path) {
    case 'migrate-history': {
      const engineIds = selected(data.engineIds, HISTORY_ENGINES)
      const profileIds = selectedProfiles(data.profileIds)
      services.requireIdle(engineIds, false)
      const closed = await Promise.allSettled(engineIds.flatMap(engine => services.closeIdleAdapters(engine)))
      if (closed.some(result => result.status === 'rejected')) throw reject(409, 'Could not close an engine before migration')
      // A prompt can race shutdown. Do not yield again before the synchronous migration.
      services.requireIdle(engineIds, true)
      const result = migrateProfileHistories({ ...options(), engineIds, profileIds,
        includeOrphans: data.includeOrphans !== false, logger: log('migrate') })
      if (engineIds.includes('agy')) services.reconcileAgyHistory()
      await Promise.allSettled(engineIds.map(engine => services.refreshEngine(engine)))
      for (const engine of engineIds) services.broadcastEngineAccountSnapshots(engine)
      return reply(result)
    }
    case 'sync-skills':
      return reply(syncSharedSkills({ ...options(), engines: selected(data.engines, ALL_SKILL_ENGINES), mode, logger: log('skills') }))
    case 'skill':
      return reply(saveSkill({ ...options(), name: data.name, content: data.content, engines: data.engines,
        isNew: Boolean(data.isNew), sourceEngine: typeof data.sourceEngine === 'string' ? data.sourceEngine : undefined,
        mode, logger: log('skills') }))
    case 'instructions/shared':
    case 'instructions/engine': {
      const shared = { ...options(), logger: log('instructions') }
      const result = path === 'instructions/shared'
        ? saveSharedInstruction({ ...shared, content: data.content })
        : saveEngineInstruction({ ...shared, engine: data.engine, includeShared: Boolean(data.includeShared),
          specificContent: typeof data.specificContent === 'string' ? data.specificContent : '' })
      return reply({ ...result, instructions: readGlobalInstructions(homes) })
    }
    case 'clean-orphans':
      return reply(cleanCacheOnlyOrphans({ ...options(), targets: cleanupTargets(data.targets) }))
    case 'link-instructions':
      return reply(linkGlobalInstructions({ ...options(), engines: selected(data.engines, ALL_SKILL_ENGINES), logger: log('instructions') }))
    default: throw reject(404, 'Unknown endpoint')
  }
}
