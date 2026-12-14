import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { reject } from './http.mjs'

export type StoredProfile = {
  id: string; kind: string; name?: string; autoNamed?: boolean; env?: Record<string, string>
}
export type ProfileOverride = {
  disabled?: boolean; env?: Record<string, string>; baseUrl?: string
  routePolicy?: 'auto' | 'direct' | 'converted'; authStyle?: 'bearer' | 'x-api-key'
}
type DshDefaults = { model?: string; titleModel?: string | null; efforts?: Record<string, string | null> }
export type ProfileSettings = {
  defaultProfileId?: string
  list?: StoredProfile[]
  overrides?: Record<string, ProfileOverride>
  defaultOptions?: Record<string, string>
  defaultDshModels?: Record<string, DshDefaults>
}
type ProfileFile = Record<string, ProfileSettings>
type ModelSelection = { engine: string; profileId: string; dshModel?: string; dshReasoningEffort?: string; options?: readonly Option[] }
type Option = { id: string; currentValue?: string }

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function stringMap(value: unknown, nullable = false) {
  return value === undefined || (object(value) && Object.values(value).every(v => typeof v === 'string' || (nullable && v === null)))
}

function validProfile(item: unknown) {
  return object(item) && typeof item.id === 'string' && !!item.id && !/[\\/\0]/.test(item.id) &&
    item.id !== '.' && item.id !== '..' && typeof item.kind === 'string' &&
    (item.name === undefined || typeof item.name === 'string') &&
    (item.autoNamed === undefined || typeof item.autoNamed === 'boolean') &&
    stringMap(item.env)
}

function validOverride(value: unknown) {
  return object(value) && stringMap(value.env) &&
    (value.disabled === undefined || typeof value.disabled === 'boolean') &&
    (value.baseUrl === undefined || typeof value.baseUrl === 'string') &&
    (value.routePolicy === undefined || value.routePolicy === 'auto' || value.routePolicy === 'direct' || value.routePolicy === 'converted') &&
    (value.authStyle === undefined || value.authStyle === 'bearer' || value.authStyle === 'x-api-key')
}

function validDefaults(value: unknown) {
  return object(value) && (value.model === undefined || typeof value.model === 'string') &&
    (value.titleModel == null || typeof value.titleModel === 'string') && stringMap(value.efforts, true)
}

function validSettings(value: unknown): value is ProfileFile {
  return object(value) && Object.values(value).every(entry => object(entry) &&
    (entry.defaultProfileId === undefined || typeof entry.defaultProfileId === 'string') &&
    (entry.list === undefined || (Array.isArray(entry.list) && entry.list.every(validProfile))) &&
    (entry.overrides === undefined || (object(entry.overrides) && Object.values(entry.overrides).every(validOverride))) &&
    stringMap(entry.defaultOptions) &&
    (entry.defaultDshModels === undefined || (object(entry.defaultDshModels) && Object.values(entry.defaultDshModels).every(validDefaults))))
}

export function savedTitleModel(options?: readonly Option[]) {
  const selected = options?.find(option => option.id === 'dsh_title_model')?.currentValue
  return selected?.startsWith('model:') ? selected.slice(6) : undefined
}

export function dshDefaults(profile: { defaults?: DshDefaults; models: readonly { id: string }[] }, modelId?: string) {
  const preferred = profile.defaults
  const dshModel = modelId ?? profile.models.find(item => item.id === preferred?.model)?.id ?? profile.models[0].id
  const dshTitleModel = profile.models.find(item => item.id === preferred?.titleModel)?.id
  const effort = preferred?.efforts?.[dshModel]
  return { dshModel, dshReasoningEffort: typeof effort === 'string' ? effort : undefined, dshTitleModel }
}

export function createProfileStore(store: string, invalidateUsage: () => void) {
  const file = join(store, 'profiles.json')

  function readProfiles(): ProfileFile {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (validSettings(parsed)) return parsed
    } catch (error) {
      if (object(error) && error.code === 'ENOENT') return {}
    }
    // A failed read must never become the empty base for the next write.
    throw reject(409, 'Cannot read account settings. Check profiles.json before retrying.')
  }

  function writeProfiles(data: ProfileFile, { invalidateAccountUsage = true } = {}) {
    writeFileSync(file + '.tmp', JSON.stringify(data), { mode: 0o600 })
    renameSync(file + '.tmp', file)
    if (invalidateAccountUsage) invalidateUsage()
  }

  function engineProfiles(engineId: string): Required<ProfileSettings> {
    const { defaultProfileId = 'default', list = [], overrides = {}, defaultOptions = {}, defaultDshModels = {} } = readProfiles()[engineId] ?? {}
    return { defaultProfileId, list, overrides, defaultOptions, defaultDshModels }
  }

  function rememberDshOption(record: ModelSelection, id: string, value: string) {
    const all = readProfiles()
    const entry = all[record.engine] ??= {}
    const accounts = entry.defaultDshModels ??= {}
    const previous = accounts[record.profileId]
    const defaults = { ...previous }
    if (id === 'model') defaults.model = value
    if (id === 'reasoning_effort' && record.dshModel) {
      defaults.efforts = { ...defaults.efforts, [record.dshModel]: record.dshReasoningEffort ?? null }
    }
    if (id === 'dsh_title_model') defaults.titleModel = savedTitleModel(record.options) ?? null
    if (isDeepStrictEqual(previous, defaults)) return
    accounts[record.profileId] = defaults
    writeProfiles(all, { invalidateAccountUsage: false })
  }

  return { readProfiles, writeProfiles, engineProfiles, rememberDshOption }
}
