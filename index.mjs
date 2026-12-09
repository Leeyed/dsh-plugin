import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, copyFileSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { stripVTControlCharacters } from 'node:util'

let dshRequire
function getDshRequire() {
  if (!dshRequire) {
    const roots = [process.argv[1], import.meta.url, '/usr/lib/node_modules/@deepseek-ai/dsh/package.json']
    for (const root of roots) {
      if (!root) continue
      try {
        const candidate = createRequire(root)
        candidate.resolve('@xterm/headless')
        candidate.resolve('@xterm/addon-serialize')
        dshRequire = candidate
        break
      } catch {}
    }
    if (!dshRequire) throw new Error('DSH terminal runtime is unavailable')
  }
  return dshRequire
}

import { spawnTerminalProcess, TerminalRetention } from './server/terminal-retention.mjs'
import { createAccountUsageCache, deepSeekBalanceCacheKey, excludesSubscriptionQuota, queryDeepSeekBalance } from './server/account-usage-cache.mjs'
import { agyDataDirectory, agyIdeDataDirectory, migrateAgySharedHistory } from './server/agy-session-history.mjs'
import { claudeExternalAuthEnvKeys, spawnCli } from './engines/cli-admin.mjs'
import { createEngineRegistry } from './registry.mjs'
import { createDshGateway, legacyClaudeDshBinding } from './server/dsh-gateway.mjs'
import { nativeDshEndpoint, resolveOfficialDeepSeekBalanceKey } from './server/dsh-native-route.mjs'

function compareSemver(a, b) {
  const parse = v => /(\d+\.\d+\.\d+)/.exec(String(v || ''))?.[1]?.split('.').map(Number)
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1
  }
  return 0
}
import { workspaceDiff, workspaceDiffText } from './server/workspace-diff.mjs'
import { createWorkspaceWorktree, gitBranchInfo } from './server/workspace-worktree.mjs'
import { imageType, listWorkspaceDirectory, openMediaFile, sendDocument, sendDownload, sendMedia, previewFile } from './server/workspace-file.mjs'
import { compareNativeHistory, compareNativeTail, formatFilePrompt } from './server/native-merge.mjs'
import { nativeCatalog, nativeId, nativeUuid } from './server/native-history.mjs'
import { commandExecution, completeExecution, toolDiffs, toolErrorText, toolLocations, toolRead, toolSearch } from './server/tool-activity.mjs'
import {
  buildHandoffDisplayContext, buildHandoffPackage, collectWorkspaceSnapshot, composeHandoffPrompt, createHandoffStore,
  engineDisplayName, extractDirectMessages, formatTranscriptMarkdown, groupIntoTurns,
  mergeInheritedTurns, readNativeSessionForHandoff,
} from './server/handoff.mjs'
import { generateSourceModelSummary } from './server/handoff-summary.mjs'

export const name = 'direct-chat'
export const inject = { webServer: true, connection: true, subprocess: false, llm: false, attachments: false, settings: false, credentials: false, deepseekAccount: false, configEditor: false, launchEnvironment: false, sessionQuery: false, sessions: false, agents: false, agentDefaultModel: false, workspaceRegistry: false }
const base = '/api/direct-chat/sessions'
const store = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'direct-chat')
const reject = (status, message) => Object.assign(new Error(message), { status })
const validSessionId = id => nativeUuid.test(id) || /^local-[\da-f]{32}$/.test(id)
const supportsDsh = engine => ['claude','codex','agy'].includes(engine)
const isDshProfile = (engine, profileId) => supportsDsh(engine) && typeof profileId === 'string' && profileId.startsWith('dsh:')
const textField = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) throw reject(400, label + ' is required')
  return value
}
const attachmentLimit = 8 * 1024 * 1024
const attachmentMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i
const attachmentExtension = name => /\.[a-z0-9]{1,20}$/i.exec(name)?.[0] ?? ''
function attachmentName(name) {
  const filename = typeof name === 'string'
    ? basename(name.replaceAll('\\','/')).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu,'_').trim() : ''
  if (!filename || filename === '.' || filename === '..') return 'file'
  const ext = attachmentExtension(filename)
  return filename.slice(0, filename.length - ext.length).slice(0, 255 - ext.length).toWellFormed() + ext
}
function attachmentFilename({ type, name, previewId }) {
  if (typeof previewId !== 'string' || !nativeUuid.test(previewId)) return
  return type === 'file' ? previewId + attachmentExtension(name) : previewId
}
function attachmentsFor(input, capabilities) {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length > 16) throw reject(400, 'Invalid attachment list')
  let bytes = 0
  return input.map(file => {
    const generic = file?.type === 'file'
    if (!generic && (!['image','audio'].includes(file?.type) || !capabilities?.[file.type])) throw reject(400, 'Unsupported attachment type')
    const mimeType = generic && (file.mimeType === undefined || file.mimeType === '') ? 'application/octet-stream' : file.mimeType
    if (typeof mimeType !== 'string' || mimeType !== mimeType.trim() || !attachmentMime.test(mimeType) || (!generic && !mimeType.startsWith(file.type + '/'))) throw reject(400, 'Invalid attachment media type')
    if (file.type==='image' && capabilities.imageMimeTypes && !capabilities.imageMimeTypes.includes(mimeType)) throw reject(400,'Unsupported image format')
    if (typeof file.data !== 'string' || (!generic && !file.data.length) || file.data.length % 4 || /[^a-z0-9+/=]|=[^=]|={3}/i.test(file.data)) throw reject(400, 'Invalid attachment encoding')
    bytes += Buffer.byteLength(file.data,'base64')
    if (bytes > attachmentLimit) throw reject(413, 'Attachments exceed 8 MiB')
    return {type:file.type,mimeType,data:file.data,name:generic ? attachmentName(file.name) : String(file.name || file.type).slice(0,255)}
  })
}
const bodyLimit = 12 * 1024 * 1024
async function body(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw reject(415, 'Expected JSON')
  let length = 0
  const chunks = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > bodyLimit) throw reject(413, 'Request exceeds 12 MiB')
    chunks.push(chunk)
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks))
    if (data && !Array.isArray(data) && typeof data === 'object') return data
  } catch {}
  throw reject(400, 'Invalid JSON object')
}
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}

function normalizeContext(value) {
  if (!value) return
  const label = text => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined : undefined
  const count = tokens => Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : undefined
  const categories = Array.isArray(value.categories) ? value.categories.flatMap(row => {
    const name = label(row?.name)
    const tokens = count(row?.tokens)
    return name && tokens !== undefined ? [{ name, tokens }] : []
  }) : []
  const requestTokens = Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'].flatMap(key => {
    const tokens = count(value.requestTokens?.[key])
    return tokens === undefined ? [] : [[key, tokens]]
  }))
  const { source } = value
  const used = count(value.used)
  const size = count(value.size) || undefined
  if (used === undefined && size === undefined && !categories.length && !Object.keys(requestTokens).length) return
  return { used, size, categories, model: label(value.model),
    ...(used !== undefined && typeof value.estimated === 'boolean' ? { estimated: value.estimated } : {}),
    ...(['native', 'lastRequest'].includes(source) ? { source } : {}),
    ...(Object.keys(requestTokens).length ? { requestTokens } : {}) }
}
export function apply(ctx, config = {}) {
  mkdirSync(store, { recursive: true, mode: 0o700 })
  const mediaRoot = join(realpathSync(store), 'media')
  function mediaDirectory(id, create = false) {
    if (typeof id !== 'string' || basename(id) !== id || !id || id === '.' || id === '..') throw reject(404,'Attachment not found')
    const directory = join(mediaRoot, id)
    for (const path of [mediaRoot, directory]) {
      if (create) {
        try { mkdirSync(path, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
      }
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return
      if (!stat.isDirectory()) throw reject(403, 'Attachment storage is not accessible')
    }
    return directory
  }
  function storedAttachment(record, key) {
    if (!record || typeof key !== 'string' || !nativeUuid.test(key)) throw reject(404, 'Attachment not found')
    const attachment = record.messages?.flatMap(message => message.attachments || []).find(item => item.previewId === key)
    const directory = attachment && mediaDirectory(record.id)
    if (!directory) throw reject(404, 'Attachment not found')
    const filename = attachmentFilename(attachment)
    if (!lstatSync(join(directory, filename), { throwIfNoEntry: false })?.isFile()) throw reject(404, 'Attachment not found')
    return { attachment, directory, filename }
  }
  const sessions = new Map()
  const handoffStore = createHandoffStore(store)
  handoffStore.cleanupOldEntries()
  const stagedNativeHandoffs = new Map()
  const injectedNativeHandoffs = new Map()
  const engines = createEngineRegistry(config)
  const dshGateway = createDshGateway(ctx, (sessionId, catalogChanged) => {
    const s = sessions.get(sessionId)
    if (!s?.adapterLaunch?.dshProfile || !s.adapter) return
    const options = s.adapter.options
    const capabilitiesMedia = s.adapter.capabilities
    const fields = dshAdapterFields(s.adapterLaunch,s.adapter)
    const optionsChanged = !isDeepStrictEqual(s.record.options,options)
    const mediaChanged = !isDeepStrictEqual(s.record.capabilitiesMedia,capabilitiesMedia)
    if (!optionsChanged && !mediaChanged && s.record.dshReasoningEffort===fields.dshReasoningEffort &&
        s.record.dshProfileName===fields.dshProfileName) return
    const next = {...s.record,...fields,options,capabilitiesMedia}
    save(s,next)
    Object.assign(s.record,next)
    s.adapterLaunch = {...s.adapterLaunch,dshReasoningEffort:fields.dshReasoningEffort,dshTitleModel:savedTitleModel(options)}
    s.adapter.refreshCommands?.()
    if (catalogChanged) broadcast(s,'snapshot',snapshot(s))
    else {
      if (optionsChanged) broadcast(s,'options',options)
      if (mediaChanged) broadcast(s,'capabilities',sessionCapabilities(s))
    }
  }, (sessionId, {provider,model,routeMode}) => {
    const s = sessions.get(sessionId)
    const message = s?.turn?.userMessage
    if (!message || s.turn.settling) return
    const routes = message.dshRoutes ??= []
    let route = routes.find(item=>item.provider===provider && item.model===model && item.routeMode===routeMode)
    if (!route) {
      route = {provider,model,routeMode}
      routes.push(route)
      publishMessage(s,message)
    }
    return status => {
      if (!s.record.messages.includes(message) || route.lastHttpError===status) return
      route.lastHttpError = status
      publishMessage(s,message)
    }
  }, config.nativeEndpoints, (engine, provider) => {
    const override = engineProfiles(engine).overrides?.['dsh:' + encodeURIComponent(provider)]
    if (!override || typeof override !== 'object') return undefined
    const mode = ['auto', 'converted', 'direct'].includes(override.routePolicy) ? override.routePolicy : undefined
    const baseUrl = typeof override.baseUrl === 'string' && override.baseUrl.trim() ? override.baseUrl.trim() : undefined
    const authStyle = ['bearer', 'x-api-key'].includes(override.authStyle) ? override.authStyle : undefined
    return mode || baseUrl || authStyle
      ? { ...(mode ? { mode } : {}), ...(baseUrl ? { baseUrl } : {}), ...(authStyle ? { authStyle } : {}) }
      : undefined
  })
  const catalog = nativeCatalog({registry:engines})
  const viewDir = join(store,'workspace-state')
  mkdirSync(viewDir,{recursive:true,mode:0o700})
  const archivePath = join(viewDir,'archive.json')
  const archives = new Map(existsSync(archivePath) ? JSON.parse(readFileSync(archivePath,'utf8')) : [])
  const preferencesPath = join(viewDir,'preferences.json')
  const preferences = new Map(existsSync(preferencesPath) ? JSON.parse(readFileSync(preferencesPath,'utf8')) : [])
  function writeViewState(path, entries) {
    writeFileSync(path+'.tmp',JSON.stringify([...entries]),{mode:0o600})
    renameSync(path+'.tmp',path)
  }
  function storePreferences(id, value) {
    const next = new Map(preferences)
    next.set(id, value)
    writeViewState(preferencesPath,next)
    preferences.set(id,value)
  }
  const archiveChanges = new Set()
  const renameChanges = new Set()
  const accountChanges = new Set()
  const agySigningOut = new Set()
  const deleting = new Set()
  const deleted = new Map()
  let accountUsage = createAccountUsageCache()
  const changeKey = record => nativeId(record.engine,record.remoteId || record.id)
  const previousNativeIds = record => record.engine === 'codex' && Array.isArray(record.previousRemoteIds) ? record.previousRemoteIds : []
  const isPreviousNativeParent = (record, indexed) => Boolean(indexed?.nativeParent && previousNativeIds(record).includes(indexed.nativeParent))
  const isChild = (record, indexed) => Boolean(record.parentId || record.nativeParent || record.isChild ||
    (!isPreviousNativeParent(record,indexed) && (indexed?.parentId || indexed?.nativeParent || indexed?.isChild)))
  const indexedRecord = (record, native) => native.get(record.remoteId ? changeKey(record) : record.id)
  function visibleRecords(cached, native) {
    const knownNativeIds = new Set(cached.flatMap(record => [changeKey(record),
      ...previousNativeIds(record).map(id => nativeId(record.engine,id))]))
    return [...cached.filter(r=>r.messages.length || r.queue.length || r.imported || r.forkedFrom || r.parentId),
      ...[...native.values()].filter(record=>!knownNativeIds.has(changeKey(record)))]
  }
  const activeSession = (s, includeDshConfiguration = true) =>
    ((includeDshConfiguration || !s.configuringDshOption) && (s.busy || s.opening)) ||
    s.forking || s.cancelling || s.switchingAccount || activeTask(s.record.taskStatus)
  function requirePresent(id, record = sessions.get(id)?.record) {
    const key=record && changeKey(record)
    if (deleted.has(id) || deleted.has(key)) throw reject(404,'Unknown session')
    if (deleting.has(id) || deleting.has(key)) throw reject(409,'Session deletion in progress')
  }
  async function deleteProvider(record, indexed) {
    if (typeof record.remoteId !== 'string' || !nativeUuid.test(record.remoteId) || isChild(record,indexed)) return
    const provider=engines.get(record.engine)
    if (typeof provider?.deleteSession !== 'function') return
    if (provider.supportsDelete && !await provider.supportsDelete()) return
    return provider
  }
  function nativeDescendants(root, catalogRows) {
    const children=new Map()
    for (const row of catalogRows.values()) {
      if (row.engine!==root.engine || !row.nativeParent || !nativeUuid.test(row.remoteId)) continue
      if (!children.has(row.nativeParent)) children.set(row.nativeParent,[])
      children.get(row.nativeParent).push(row.remoteId)
    }
    const ids=new Set([root.remoteId])
    for (const id of ids) for (const child of children.get(id) || []) ids.add(child)
    return ids
  }
  function deleteScope(record, remoteIds) {
    const aliases=[...sessions.values()].filter(s=>s.record.engine===record.engine && remoteIds.has(s.record.remoteId))
    const nativeIds=[...remoteIds].map(remoteId=>nativeId(record.engine,remoteId))
    const targets=new Set([record.id,...nativeIds,...aliases.map(s=>s.record.id)])
    const related=new Set(aliases)
    for (const s of sessions.values()) {
      if (targets.has(s.record.parentId)) related.add(s)
    }
    const keys=new Set([...targets,...[...related].flatMap(s=>[s.record.id,changeKey(s.record)])])
    return {aliases,related,keys}
  }
  async function purgeDeleted(ids) {
    for (const id of ids) {
      const s=sessions.get(id)
      if (s) {
        clearTimeout(s.idleTimer)
        clearTimeout(s.saveTimer)
        clearInterval(s.indexTimer)
        await Promise.allSettled(s.terminalStarts?.values() ?? [])
        await Promise.all(Array.from(s.terminals?.values() ?? [], term => term.retention.dispose()))
        sessions.delete(id)
        for (const res of s.clients) res.end()
      }
      rmSync(join(store,id+'.json'),{force:true})
      rmSync(join(store,id+'.json.tmp'),{force:true})
      if (lstatSync(mediaRoot,{throwIfNoEntry:false})?.isDirectory()) rmSync(join(mediaRoot,id),{recursive:true,force:true})
    }
    for (const [path, current] of [[preferencesPath,preferences],[archivePath,archives]]) {
      if (!ids.some(id=>current.has(id))) continue
      const next=new Map(current)
      for (const id of ids) next.delete(id)
      writeViewState(path,next)
      for (const id of ids) current.delete(id)
    }
  }
  async function deleteSession(id, data) {
    if (!validSessionId(id) || data.confirmId!==id) throw reject(400,'Confirm the exact session ID')
    if (deleting.has(id)) throw reject(409,'Session deletion in progress')
    if (deleted.has(id)) {
      const deletedIds=deleted.get(id)
      await purgeDeleted(deletedIds)
      return {deletedIds}
    }
    const native=await catalog.list(true)
    const record=sessions.get(id)?.record ?? native.get(id)
    if (!record) throw reject(404,'Unknown session')
    const provider=await deleteProvider(record,native.get(changeKey(record)))
    if (!provider) throw reject(409,'This session does not support native deletion')
    requirePresent(id,record)

    const remoteIds=nativeDescendants(record,native)
    const {aliases,related,keys}=deleteScope(record,remoteIds)
    if ([...keys].some(key=>deleting.has(key) || archiveChanges.has(key) || renameChanges.has(key)) || [...related].some(activeSession)) {
      throw reject(409,'Wait for the session and active subagents to finish')
    }
    if (!aliases.every(s=>validSessionId(s.record.id))) throw reject(409,'A session alias could not be verified')
    for (const key of keys) deleting.add(key)
    try {
      for (const s of aliases) {
        clearTimeout(s.idleTimer)
        if (s.closing) await s.closing
        if (!s.adapter) continue
        const adapter=s.adapter
        s.adapter=null
        await adapter.close()
      }
      await provider.deleteSession({remoteId:record.remoteId,cwd:record.cwd,signal:controller.signal})
      const rootIds=[id,changeKey(record),...aliases.filter(s=>s.record.remoteId===record.remoteId).map(s=>s.record.id)]
      const deletedIds=[...new Set(rootIds)]
      for (const removed of deletedIds) deleted.set(removed,deletedIds)
      const current=await catalog.refreshEngine(record.engine).then(()=>catalog.list()).catch(()=>undefined)
      for (const remoteId of remoteIds) {
        const nativeKey=nativeId(record.engine,remoteId)
        if (remoteId===record.remoteId || !current || current.has(nativeKey)) continue
        deletedIds.push(nativeKey,...aliases.filter(s=>s.record.remoteId===remoteId).map(s=>s.record.id).filter(alias=>alias!==nativeKey))
      }
      for (const removed of deletedIds) deleted.set(removed,deletedIds)
      await purgeDeleted(deletedIds)
      return {deletedIds}
    } finally {
      for (const key of keys) deleting.delete(key)
    }
  }
  function legacyArchived(record) {
    const direct = preferences.get(record.id)?.archived
    if (typeof direct === 'boolean') return direct
    if (record.remoteId) {
      const nativePref = preferences.get(nativeId(record.engine, record.remoteId))?.archived
      if (typeof nativePref === 'boolean') return nativePref
    }
    return Boolean(archives.get(record.id))
  }
  function supportsNativeArchive(record) {
    return Boolean(record.remoteId && typeof engines.get(record.engine)?.setArchived === 'function')
  }
  function supportsLocalArchive(record) {
    return engines.get(record.engine)?.localArchive === true
  }
  function archiveMode(record, indexed) {
    if (indexed?.archived !== true && legacyArchived(record)) {
      return supportsLocalArchive(record) && !supportsNativeArchive(record) ? 'local' : 'legacy'
    }
    if (supportsNativeArchive(record)) return 'native'
    return supportsLocalArchive(record) ? 'local' : 'unsupported'
  }
  function isArchived(record, indexed) {
    return Boolean((indexed?.archived ?? record.archived) || legacyArchived(record))
  }
  function syncArchived(record, entry) {
    if (typeof entry?.archived === 'boolean') record.archived=entry.archived
  }
  async function changeArchive(record, archived, entry, { refresh = true } = {}) {
    requirePresent(record.id,record)
    const key=changeKey(record)
    if (archiveChanges.has(key)) throw reject(409,'Archive change in progress')
    if (renameChanges.has(key)) throw reject(409,'Rename in progress')
    const all=[...sessions.values()]
    const aliases=all.filter(s=>s.record.id===record.id ||
      (record.remoteId && s.record.engine===record.engine && s.record.remoteId===record.remoteId))
    const roots=new Set([record.id,...aliases.map(s=>s.record.id)])
    const mode=archiveMode(record,entry)
    if(mode==='unsupported' || (mode==='legacy' && archived && !engines.get(record.engine)?.setArchived)) {
      throw reject(409,'This engine does not support native archiving')
    }
    if(aliases.some(activeSession) ||
        (archived && all.some(child=>roots.has(child.record.parentId) && child.busy))) {
      throw reject(409,'Wait for the active session or subagent to finish')
    }
    archiveChanges.add(key)
    try {
      if (mode === 'local') {
        if (archived) {
          for (const s of aliases) {
            if (s.closing) await s.closing
            if (!s.adapter) continue
            clearTimeout(s.idleTimer)
            const adapter = s.adapter
            s.adapter = null
            await adapter.close()
          }
        }
        const prefIds = new Set(roots)
        if (record.remoteId) prefIds.add(nativeId(record.engine, record.remoteId))
        for (const prefId of prefIds) {
          const prev = preferences.get(prefId) || {}
          if (archived || prev.archived || archives.get(prefId)) {
            storePreferences(prefId, { ...prev, archived, pinnedAt: archived ? undefined : prev.pinnedAt })
          }
        }
        record.archived = archived
        for (const s of aliases) s.record.archived = archived
        return { archived, archiveMode: 'local' }
      }
      if(mode==='native' || archived) {
        for(const s of aliases) {
          if(s.closing) await s.closing
          if(!s.adapter) continue
          clearTimeout(s.idleTimer)
          const adapter=s.adapter
          s.adapter=null
          await adapter.close()
        }
        const provider=engines.get(record.engine)
        const launch=record.engine==='agy' ? accountLaunch(record,provider,agyHistoryProfileId(record)) : {}
        await provider.setArchived({remoteId:record.remoteId,cwd:record.cwd,archived,signal:controller.signal,...launch})
        record.archived=archived
        for(const s of aliases) {
          s.record.archived=archived
          if (record.engine==='agy' && agyHistoryProfileId(record)!=='default') save(s)
        }
        if (refresh) await catalog.refreshEngine(record.engine)
      }
      const previous=preferences.get(record.id) || {}
      // Clear the legacy override, including archive.json, without masking subsequent CLI changes.
      if (legacyArchived(record) || (archived && previous.pinnedAt)) {
        storePreferences(record.id,{...previous,archived:false,pinnedAt:archived ? undefined : previous.pinnedAt})
      }
      return {archived}
    } finally { archiveChanges.delete(key) }
  }
  function sameWorkspaceCwd(a, b) {
    const norm = raw => {
      if (typeof raw !== 'string') return ''
      let value = raw.trim()
      if (!value) return ''
      if (value.startsWith('\\\\?\\UNC\\') || value.startsWith('//?/UNC/')) value = '\\\\' + value.slice(8)
      else if (value.startsWith('\\\\?\\') || value.startsWith('//?/')) value = value.slice(4)
      const isWinDrive = /^[A-Za-z]:(?:[\\/]|$)/.test(value)
      const isWinUnc = /^\\\\[^\\]/.test(value)
      if (isWinDrive || isWinUnc) {
        value = value.replace(/\//g, '\\')
        value = isWinUnc ? '\\\\' + value.slice(2).replace(/\\+/g, '\\') : value.replace(/\\+/g, '\\')
        if (value.length > 3 && value.endsWith('\\')) value = value.replace(/\\+$/, '')
        if (/^[A-Za-z]:$/.test(value)) value += '\\'
        return value.toLowerCase()
      }
      value = value.replace(/\/+/g, '/')
      if (value.length > 1 && value.endsWith('/')) value = value.replace(/\/+$/, '')
      return value
    }
    return norm(a) === norm(b)
  }
  async function archiveWorkspace(cwd) {
    const native = await catalog.list()
    const cached = [...sessions.values()].map(s => s.record)
    const entries = visibleRecords(cached,native)
    const archivedIds = []
    const refreshedEngines = new Set()
    let skippedActive = 0
    let skippedUnsupported = 0
    for (const r of entries) {
      const key = changeKey(r)
      if (!engines.has(r.engine) || deleted.has(r.id) || deleted.has(key)) continue
      const indexed = indexedRecord(r,native)
      if (isChild(r, indexed)) continue
      if (!sameWorkspaceCwd(r.cwd, cwd)) continue
      syncArchived(r, indexed)
      if (isArchived(r, indexed)) continue
      const mode = archiveMode(r, indexed)
      if (mode === 'unsupported' || (mode === 'legacy' && !engines.get(r.engine)?.setArchived)) {
        skippedUnsupported += 1
        continue
      }
      try {
        await changeArchive(r, true, indexed, { refresh: false })
        archivedIds.push(r.id)
        if (mode !== 'local') refreshedEngines.add(r.engine)
        const current = sessions.get(r.id)
        if (current) broadcast(current, 'snapshot', snapshot(current))
      } catch (error) {
        if (error?.status === 409) skippedActive += 1
        else throw error
      }
    }
    if (refreshedEngines.size) {
      await Promise.all([...refreshedEngines].map(engine => catalog.refreshEngine(engine)))
    }
    return { cwd, archivedIds, skippedActive, skippedUnsupported }
  }
  function renameMode(record, entry) {
    if (isChild(record,entry) || isArchived(record,entry) || record.resumable===false || entry?.resumable===false) return 'unsupported'
    const provider=engines.get(record.engine)
    if (typeof provider?.rename === 'function') return record.remoteId ? 'native' : 'unsupported'
    return provider?.localRename === true ? 'local' : 'unsupported'
  }
  async function renameSession(record, entry, title, mode) {
    const supported=renameMode(record,entry)
    if (mode!==undefined && mode!=='local') throw reject(400,'Unknown rename mode')
    if (supported==='local' && mode==='local') {
      storePreferences(record.id,{...preferences.get(record.id),title})
      return {title}
    }
    if (supported!=='native') {
      if (isArchived(record,entry)) throw reject(409,'Restore the session before renaming it')
      if (supported==='local') throw reject(409,'This engine requires explicit local renaming')
      throw reject(409,'This conversation does not support native renaming')
    }
    if (mode==='local') throw reject(400,'Use native renaming for this engine')
    const provider=engines.get(record.engine)
    const key=changeKey(record)
    if (archiveChanges.has(key) || renameChanges.has(key) || accountChanges.has(key)) throw reject(409,'Another session change is in progress')
    title=title.replace(/\s+/g,' ').trim()
    renameChanges.add(key)
    try {
      const launch=record.engine==='agy' ? accountLaunch(record,provider,agyHistoryProfileId(record)) : {}
      await provider.rename({remoteId:record.remoteId,cwd:record.cwd,title,signal:controller.signal,...launch})
      const aliases=[...sessions.values()].filter(s=>s.record.id===record.id || changeKey(s.record)===key)
      const ids=new Set([record.id,key,...aliases.map(s=>s.record.id)])
      const next=new Map(preferences)
      for (const id of ids) {
        const previous=next.get(id)
        if (!previous || !Object.hasOwn(previous,'title')) continue
        const {title: oldTitle,...remaining}=previous
        if (Object.keys(remaining).length) next.set(id,remaining)
        else next.delete(id)
      }
      if ([...ids].some(id=>preferences.get(id)!==next.get(id))) {
        writeViewState(preferencesPath,next)
        for (const id of ids) {
          if (next.has(id)) preferences.set(id,next.get(id))
          else preferences.delete(id)
        }
      }
      for (const s of aliases) {
        s.record.nativeTitle=title
        s.record.nativeRenamed=true
        save(s)
        broadcast(s,'snapshot',snapshot(s))
      }
      await catalog.refreshEngine(record.engine)
      return {title}
    } finally { renameChanges.delete(key) }
  }
  function displayTitle(record, indexed) {
    return preferences.get(record.id)?.title ?? (record.forkedFrom && !record.nativeRenamed ? record.title : undefined) ?? indexed?.nativeTitle ?? record.nativeTitle ?? record.title
  }
  function forkTitle(record) {
    const title=displayTitle(record)
    const suffix=/(?:\((\d+)\)|（(\d+)）)$/u.exec(title)
    if(!suffix) return title+' (1)'
    const next=BigInt(suffix[1] ?? suffix[2])+1n
    return title.slice(0,suffix.index)+(suffix[1] ? '('+next+')' : '（'+next+'）')
  }
  function canFork(record) {
    const definition = engines.get(record.engine)
    return Boolean(record.remoteId && !record.parentId && !record.nativeParent && record.resumable !== false &&
      typeof definition?.fork === 'function' && (definition.forkCapability !== 'negotiated' || record.capabilitiesMedia?.fork))
  }
  function agyForkUnavailable(record) {
    return record.engine==='agy' && engines.get('agy')?.forkCapability==='negotiated' && !record.capabilitiesMedia?.fork
  }
  const activeTask = status => ['queued','running','waiting'].includes(status)
  const transcriptVersion = engine => ['agy','codex'].includes(engine) ? 9 : 8
  const capabilityUpdates = list => (Array.isArray(list) ? list : [])
    .filter(item => ['available_commands_update', 'usage_update'].includes(item?.update?.sessionUpdate))
  const hasDisplayActivity = update =>
    (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text' &&
      typeof update.content.text === 'string' && Boolean(update.content.text.trim())) ||
    ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && Boolean(update.toolCallId)) ||
    (update.sessionUpdate === 'plan' && Array.isArray(update.entries) && update.entries.length > 0)
  function compactTool(tool) {
    if (!tool || typeof tool !== 'object') return tool
    const locations = toolLocations(tool.locations)
    const execution = commandExecution(tool.execution)
    const diffs = toolDiffs(tool.diffs)
    const read = toolRead(tool.read)
    const search = toolSearch(tool.search)
    const error = toolErrorText(tool.error)
    return {
      ...(tool.sessionUpdate ? { sessionUpdate: tool.sessionUpdate } : {}),
      toolCallId: tool.toolCallId,
      ...(tool.title !== undefined ? { title: tool.title } : {}),
      ...(tool.kind !== undefined ? { kind: tool.kind } : {}),
      ...(tool.status !== undefined ? { status: tool.status } : {}),
      ...(locations.length ? { locations } : {}),
      ...(execution ? { execution } : {}),
      ...(diffs ? { diffs } : {}),
      ...(read ? { read } : {}),
      ...(search ? { search } : {}),
      ...(error ? { error } : {}),
    }
  }
  const compactMessages = messages => messages.map(message => {
    const tools = message?.tools?.length ? message.tools.map(compactTool) : undefined
    const steps = Array.isArray(message?.steps) && message.steps.length
      ? message.steps.map(step => step?.kind === 'tool' ? { kind: 'tool', tool: compactTool(step.tool) } : step)
      : undefined
    return (tools || steps) ? { ...message, ...(tools ? { tools } : {}), ...(steps ? { steps } : {}) } : message
  })
  // Repair only an adjacent inversion whose user input and answer are unique in the native log.
  function restoreAgySteeringOrder(messages, native) {
    const positions = new Map()
    for (const [index, row] of native.entries()) {
      if (!row.text) continue
      const key = row.role + '\n' + row.text.trim()
      positions.set(key, positions.has(key) ? -1 : index)
    }
    for (let i = 1; i + 1 < messages.length; i++) {
      const [previous, answer, input] = messages.slice(i - 1, i + 2)
      if (previous.role !== 'user' || answer.role !== 'assistant' || input.role !== 'user' || !answer.text || !input.text) continue
      const pos = positions.get('user\n' + input.text.trim())
      if (!(pos > 0) || positions.get('assistant\n' + answer.text.trim()) !== pos + 1) continue
      const activity = native[pos - 1]
      const hasActivity = activity.role === 'assistant' && !activity.text
      const preceding = native[pos - (hasActivity ? 2 : 1)]
      if (preceding?.role !== 'user' || preceding.text.trim() !== previous.text.trim()) continue
      messages.splice(i, 2, ...(hasActivity ? [activity] : []), input, {...answer,...native[pos + 1]})
      i += hasActivity ? 2 : 1
    }
  }
  function turnsByText(messages) {
    const turns = new Map()
    let turn = []
    const addTurn = () => {
      if (!turn.length) return
      const text = turn.filter(message => message.role === 'user' || message.text)
      const key = JSON.stringify(text.map(({ role, text }) => [role, text.trim()]))
      turns.set(key, turns.has(key) ? undefined : turn)
    }
    for (const message of messages) {
      if (message.role === 'user') {
        addTurn()
        turn = [message]
      } else if (turn.length) {
        turn.push(message)
      }
    }
    addTurn()
    return turns
  }
  function restoreImportedCodexToolOrder(saved, native) {
    const nativeTurns = turnsByText(native)
    for (const [key, savedTurn] of turnsByText(saved)) {
      const nativeTurn = nativeTurns.get(key)
      if (!savedTurn || !nativeTurn) continue
      const turn = savedTurn.filter(message => message.role === 'user' || message.text)
      const source = nativeTurn.filter(message => message.role === 'user' || message.text)
      // Match existing tool IDs inside a uniquely identified turn and keep the saved tool metadata.
      for (let index = 1; index < turn.length - 1; index++) {
        const progress = turn[index]
        const next = turn[index + 1]
        if (progress.phase !== 'commentary' || !progress.tools?.length) continue
        const nextIds = new Set(source[index + 1].tools?.map(tool => tool.toolCallId))
        const nextTools = new Set(next.tools?.map(tool => tool.toolCallId))
        const moved = progress.tools.filter(tool => nextIds.has(tool.toolCallId) && !nextTools.has(tool.toolCallId))
        if (!moved.length) continue
        const movedIds = new Set(moved.map(tool => tool.toolCallId))
        const previousTools = progress.tools.filter(tool => !movedIds.has(tool.toolCallId))
        const previousSteps = progress.steps?.filter(step => step?.kind !== 'tool' || !movedIds.has(step.tool?.toolCallId))
        if (previousTools.length) progress.tools = previousTools
        else delete progress.tools
        if (previousSteps?.length) progress.steps = previousSteps
        else delete progress.steps
        const nextSteps = next.steps ?? [
          ...(next.thought ? [{ kind: 'thought', text: next.thought }] : []),
          ...(next.plan?.length ? [{ kind: 'plan', entries: next.plan }] : []),
          ...(next.tools ?? []).map(tool => ({ kind: 'tool', tool })),
        ]
        next.tools = [...moved, ...(next.tools ?? [])]
        next.steps = [...moved.map(tool => ({ kind: 'tool', tool })), ...nextSteps]
      }
    }
  }
  function restoreCommandExecutions(saved, native, engine) {
    const tools = message => message.tools?.length ? message.tools
      : message.steps?.filter(step => step?.kind === 'tool').map(step => step.tool) ?? []
    const indexed = (messages, keyFor = tool => tool.toolCallId) => {
      const index = new Map()
      for (const message of messages) {
        for (const tool of tools(message)) {
          const key = tool && keyFor(tool)
          if (key) index.set(key, index.has(key) ? undefined : tool)
        }
      }
      return index
    }
    const synthetic = tool => /^tool-\d+$/.test(tool.toolCallId)
    const agyCommand = tool => tool.kind === 'execute' ? tool.execution?.command : undefined
    const agySavedCommand = tool => tool.kind === 'execute' && tool.sessionUpdate && !synthetic(tool)
      ? tool.execution?.command ?? tool.title : undefined
    const nativeById = indexed(native)
    const addExecution = (message, findNative) => {
      const executionById = new Map()
      for (const tool of tools(message)) {
        const source = tool && findNative(tool)
        if (!source?.execution) continue
        const execution = commandExecution(completeExecution(source.execution, tool.execution))
        if (isDeepStrictEqual(execution, tool.execution)) continue
        const status = source.execution.exitCode !== undefined && (isPendingToolStatus(tool.status) || !tool.status)
          ? source.status ?? tool.status : tool.status
        executionById.set(tool.toolCallId, { execution, status })
      }
      if (executionById.size) {
        const enrich = tool => executionById.has(tool?.toolCallId)
          ? compactTool({ ...tool, ...executionById.get(tool.toolCallId) }) : tool
        if (message.tools) message.tools = message.tools.map(enrich)
        if (message.steps) message.steps = message.steps.map(step =>
          step?.kind === 'tool' ? { ...step, tool: enrich(step.tool) } : step)
      }
    }
    for (const message of saved) {
      addExecution(message, tool => synthetic(tool) ? undefined : nativeById.get(tool.toolCallId))
    }
    const nativeTurns = turnsByText(native)
    for (const [key, turn] of turnsByText(saved)) {
      const nativeTurn = nativeTurns.get(key)
      if (!turn || !nativeTurn) continue
      const source = indexed(nativeTurn)
      const nativeCommands = engine === 'agy' ? indexed(nativeTurn, agyCommand) : undefined
      const savedCommands = nativeCommands ? indexed(turn, agySavedCommand) : undefined
      for (const message of turn) {
        addExecution(message, tool => {
          if (synthetic(tool)) {
            const match = source.get(tool.toolCallId)
            if (match?.title === tool.title && match?.kind === tool.kind) return match
          } else if (savedCommands) {
            const command = agySavedCommand(tool)
            if (savedCommands.get(command) === tool) return nativeCommands.get(command)
          }
        })
      }
    }
  }
  function foldTurnActivity(updates) {
    let thought = ''
    let plan = []
    const tools = new Map()
    const steps = []
    const toolStepById = new Map()
    let planStep
    for (const { update } of Array.isArray(updates) ? updates : []) {
      if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
        const chunk = update.content.text
        thought += chunk
        const last = steps.at(-1)
        if (last?.kind === 'thought') last.text += chunk
        else steps.push({ kind: 'thought', text: chunk })
      } else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
        const nextTool = compactTool({ ...tools.get(update.toolCallId), ...update })
        tools.set(update.toolCallId, nextTool)
        const existingStep = toolStepById.get(update.toolCallId)
        if (existingStep) existingStep.tool = nextTool
        else {
          const step = { kind: 'tool', tool: nextTool }
          toolStepById.set(update.toolCallId, step)
          steps.push(step)
        }
      } else if (update?.sessionUpdate === 'plan' && Array.isArray(update.entries)) {
        plan = update.entries
        if (!planStep && plan.length) {
          planStep = { kind: 'plan' }
          steps.push(planStep)
        }
        if (planStep) planStep.entries = plan
      }
    }
    const cleanSteps = steps
      .map(step => step.kind === 'thought' ? { kind: 'thought', text: step.text.trim() } : step)
      .filter(step => (step.kind !== 'thought' || step.text) && (step.kind !== 'plan' || step.entries.length))
    return { thought: thought.trim(), plan, tools: [...tools.values()], steps: cleanSteps }
  }
  const statusClients = new Set()
  const isChildSession = r => Boolean(r?.parentId || r?.nativeParent || r?.isChild)
  function pendingReviewArtifactsForStatus(s) {
    const r = s.record
    if (r.engine !== 'agy' || r.resumable === false || isArchived(r) || s.unreadError) return []
    if (s.busy || s.opening || hasPendingTools(s)) return []
    const artifacts = s.reviewArtifacts ??= reviewArtifacts(r)
    return artifacts.filter(item => item?.pending === true)
  }
  function sessionStatusSnapshot() {
    const items = []
    for (const s of sessions.values()) {
      const r = s.record
      if (isChildSession(r)) continue
      const pendingReviews = pendingReviewArtifactsForStatus(s)
      const hasAttention = s.permissions.size > 0 || s.elicitations.size > 0 || pendingReviews.length > 0
      const state = hasAttention
        ? 'attention'
        : ((!s.configuringDshOption && s.busy) || hasPendingTools(s))
          ? 'running'
          : s.unreadError
            ? 'error'
            : s.unreadDone
              ? 'done'
              : null
      if (!state) continue
      const statusElicitations = [
        ...[...s.elicitations.values()].map(req => req.kind === 'plan-review' ? {
          id: req.id, kind: req.kind,
        } : {
          id: req.id,
          message: req.message || '',
          mode: req.mode || 'form',
          ...(req.url ? { url: req.url } : {}),
          ...(req.requestedSchema ? { requestedSchema: req.requestedSchema } : {}),
          questionCount: Object.keys(req.requestedSchema?.properties ?? {}).filter(key => !key.endsWith('_other')).length,
        }),
        ...pendingReviews.map(item => ({
          id: `review:${item.path}`,
          kind: 'plan-review',
        })),
      ]
      items.push({
        id: r.id,
        title: displayTitle(r),
        engine: r.engine,
        cwd: r.cwd,
        state,
        ...(state === 'error' && r.lastError ? { error: r.lastError } : {}),
        updatedAt: r.updatedAt || Date.now(),
        ...(s.permissions.size > 0 ? {
          permissions: [...s.permissions.values()].map(req => ({
            id: req.toolCall.toolCallId,
            title: req.toolCall.title || '',
            detail: req.toolCall.rawInput?.command || req.toolCall.rawInput?.file_path || req.toolCall.rawInput?.path || '',
            options: Array.isArray(req.options) ? req.options.map(o => ({ optionId: o.optionId, name: o.name, kind: o.kind })) : [],
          })),
        } : {}),
        ...(statusElicitations.length > 0 ? { elicitations: statusElicitations } : {}),
      })
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt)
  }
  function nativeHandoffSnapshot() {
    const pending = {}
    for (const item of handoffStore.listPendingNative()) {
      if (item?.targetSessionId) {
        pending[item.targetSessionId] = {
          id: item.id,
          targetSessionId: item.targetSessionId,
          source: item.source,
          mode: item.mode,
          stats: item.stats,
          prompt: item.prompt,
          createdAt: item.createdAt,
        }
      }
    }
    return { pending, links: handoffStore.listNativeLinks() }
  }
  function broadcastGlobalStatus(extra) {
    if (!statusClients.size) return
    const payload = { sessions: sessionStatusSnapshot(), nativeHandoffs: nativeHandoffSnapshot(), ...(extra || {}) }
    const frame = 'data: ' + JSON.stringify(payload) + '\n\n'
    for (const client of statusClients) client.write(frame)
  }
  const profilesFile = join(store, 'profiles.json')
  function readProfiles() {
    try {
      const parsed = JSON.parse(readFileSync(profilesFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  function writeProfiles(data, {invalidateAccountUsage = true} = {}) {
    writeFileSync(profilesFile + '.tmp', JSON.stringify(data), { mode: 0o600 })
    renameSync(profilesFile + '.tmp', profilesFile)
    if (invalidateAccountUsage) accountUsage=createAccountUsageCache()
  }
  function engineProfiles(engineId) {
    const all = readProfiles()
    const entry = all[engineId] || {}
    const list = Array.isArray(entry.list) ? entry.list : []
    const defaultProfileId = typeof entry.defaultProfileId === 'string' ? entry.defaultProfileId : 'default'
    const overrides = entry.overrides && typeof entry.overrides === 'object' ? entry.overrides : {}
    const defaultOptions = entry.defaultOptions && typeof entry.defaultOptions === 'object' ? entry.defaultOptions : {}
    const defaultDshModels = entry.defaultDshModels && typeof entry.defaultDshModels === 'object' ? entry.defaultDshModels : {}
    return { defaultProfileId, list, overrides, defaultOptions, defaultDshModels }
  }
  function dshDefaults(profile, modelId) {
    const preferred = profile.defaults
    const dshModel = modelId ?? profile.models.find(item => item.id === preferred?.model)?.id ?? profile.models[0].id
    const dshTitleModel = profile.models.find(item => item.id === preferred?.titleModel)?.id
    const effort = preferred?.efforts?.[dshModel]
    return { dshModel, dshReasoningEffort: typeof effort === 'string' ? effort : undefined, dshTitleModel }
  }
  function rememberDshOption(record, id, value) {
    const all = readProfiles()
    const entry = { ...all[record.engine] }
    const accounts = { ...entry.defaultDshModels }
    const previous = accounts[record.profileId]
    const defaults = { ...previous }
    if (id === 'model') defaults.model = value
    if (id === 'reasoning_effort' && record.dshModel) {
      defaults.efforts = { ...defaults.efforts, [record.dshModel]: record.dshReasoningEffort ?? null }
    }
    if (id === 'dsh_title_model') defaults.titleModel = savedTitleModel(record.options) ?? null
    if (isDeepStrictEqual(previous, defaults)) return
    accounts[record.profileId] = defaults
    entry.defaultDshModels = accounts
    all[record.engine] = entry
    writeProfiles(all, {invalidateAccountUsage:false})
  }
  function sanitizeEnvMap(raw) {
    const env = {}
    for (const [k, v] of Object.entries(raw || {})) {
      if (typeof k === 'string' && /^[A-Z_][A-Z0-9_]*$/i.test(k) && typeof v === 'string' && v.trim()) {
        env[k] = v.trim()
      }
    }
    return Object.keys(env).length ? env : undefined
  }
  function linkSharedItem(src, dst) {
    if (!existsSync(src) || existsSync(dst)) return
    const isDir = (() => { try { return statSync(src).isDirectory() } catch { return false } })()
    try {
      symlinkSync(src, dst, process.platform === 'win32' && isDir ? 'junction' : undefined)
    } catch {
      if (process.platform === 'win32' && !isDir) {
        try { linkSync(src, dst) } catch {}
      }
    }
  }
  function agyIsolatedEnv(profileId) {
    const dir = join(store, 'profiles', 'agy', profileId)
    const config = join(dir, '.config')
    mkdirSync(config, { recursive: true, mode: 0o700 })
    const nativeAgy = agyDataDirectory(homedir())
    const isolatedAgy = agyDataDirectory(dir)
    migrateAgySharedHistory(nativeAgy, isolatedAgy, linkSharedItem)
    const winDirs = process.platform === 'win32' ? {
      USERPROFILE: dir,
      APPDATA: join(dir, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(dir, 'AppData', 'Local'),
    } : {}
    for (const folder of Object.values(winDirs)) mkdirSync(folder, { recursive: true, mode: 0o700 })
    return {
      HOME: dir,
      XDG_CONFIG_HOME: config,
      ...winDirs,
      // AGY's Linux keyring uses one entry for all homes; disable D-Bus so it
      // falls back to file storage. On Windows, SSH_CONNECTION forces file-based
      // credential fallback instead of sharing Windows Credential Manager.
      ...(process.platform === 'linux'
        ? { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null/dsh-agy-private-bus', ANTIGRAVITY_CREDENTIAL_SCOPE: undefined }
        : process.platform === 'win32'
          ? { SSH_CONNECTION: '127.0.0.1 12345 127.0.0.1 22', ANTIGRAVITY_CREDENTIAL_SCOPE: undefined }
          : { ANTIGRAVITY_CREDENTIAL_SCOPE: `dsh-agy-${profileId}` }),
      ANTIGRAVITY_GEMINI_DIR: undefined,
      ANTIGRAVITY_APP_DATA_DIR: undefined,
      ANTIGRAVITY_CONFIG_REL_DIR: undefined,
      AGY_ACCOUNT: undefined,
      AGY_ADC_AUTH: undefined,
    }
  }
  function migrateAllAgyProfiles() {
    const agyProfilesDir = join(store, 'profiles', 'agy')
    if (!existsSync(agyProfilesDir)) return
    const nativeAgy = agyDataDirectory(homedir())
    for (const entry of readdirSync(agyProfilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        migrateAgySharedHistory(nativeAgy, agyDataDirectory(join(agyProfilesDir, entry.name)), linkSharedItem)
      } catch {}
    }
  }
  migrateAllAgyProfiles()
  function resolveProfileEnv(engineId, profileId, pendingProfile) {
    if (!profileId || profileId === 'default') return undefined
    const profile = pendingProfile || engineProfiles(engineId).list.find(item => item.id === profileId)
    if (!profile) return undefined
    if (engineId === 'agy' && profile.kind !== 'env') {
      return profile.kind === 'isolated' ? agyIsolatedEnv(profileId) : undefined
    }
    if (profile.kind === 'env') {
      const env = {}
      for (const [k, v] of Object.entries(profile.env || {})) {
        if (typeof k === 'string' && /^[A-Z_][A-Z0-9_]*$/i.test(k) && typeof v === 'string' && v) env[k] = v
      }
      return Object.keys(env).length ? env : undefined
    }
    const dir = join(store, 'profiles', engineId, profile.id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (engineId === 'codex') {
      const base = process.env.CODEX_HOME || join(homedir(), '.codex')
      for (const item of ['sessions', 'archived_sessions', 'state_5.sqlite', 'session_index.jsonl']) {
        linkSharedItem(join(base, item), join(dir, item))
      }
      return {
        CODEX_HOME: dir,
        OPENAI_API_KEY: undefined, OPENAI_BASE_URL: undefined, CODEX_API_KEY: undefined, CODEX_ACCESS_TOKEN: undefined,
        OPENAI_FEDERATION_RULE_ID: undefined, OPENAI_IDENTITY_TOKEN_FILE: undefined, OPENAI_WORKLOAD_IDENTITY_CONTEXT: undefined,
      }
    }
    if (engineId === 'claude') {
      const base = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
      linkSharedItem(join(base, 'projects'), join(dir, 'projects'))
      return {
        CLAUDE_CONFIG_DIR: dir,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: dir,
        ...Object.fromEntries(claudeExternalAuthEnvKeys.map(key => [key, undefined])),
      }
    }
    return undefined
  }
  function sessionProfiles(provider, {list, overrides, defaultDshModels} = engineProfiles(provider.id)) {
    const defaults = [{id:'default', name:'Default', kind:'default'}]
    const raw = provider.id === 'agy'
      ? [...defaults, ...list.filter(item => item.kind === 'isolated')]
      : [...defaults, ...(provider.configProfiles?.() || []), ...list].filter(item => {
          if (item.kind === 'env') return Boolean(sanitizeEnvMap(item.env) || sanitizeEnvMap(overrides[item.id]?.env))
          return item.kind !== 'snapshot' && (item.kind !== 'isolated' || ['codex','claude'].includes(provider.id))
        })
    const profiles = raw.map(item => ({ ...item, disabled: Boolean(overrides[item.id]?.disabled) }))
    if (supportsDsh(provider.id)) profiles.push(...dshGateway.profiles(provider.id).map(item => ({
      ...item, disabled: Boolean(overrides[item.id]?.disabled), defaults: defaultDshModels?.[item.id],
    })))
    return profiles
  }
  function availableDefaultProfileId(engine, profileId, available) {
    if (!isDshProfile(engine, profileId) || available.some(item => item.id === profileId && !item.disabled)) return profileId
    return available.find(item => !item.disabled)?.id ?? profileId
  }
  function nativeDefaultProfileId(engine, profileId = engineProfiles(engine).defaultProfileId) {
    return isDshProfile(engine, profileId) ? 'default' : profileId
  }
  function agyAutomaticName(item) {
    return item.kind === 'isolated' && (item.autoNamed ?? /^Antigravity #\d+$/.test(item.name))
  }
  let defaultAgyAuth, defaultAgyAuthPending
  async function profileAuthStatus(provider, profileId, env) {
    const options = { signal: controller.signal, env }
    if (provider.id !== 'agy' || profileId !== 'default') return provider.authStatus(options)
    if (!defaultAgyAuthPending) {
      const pending = Promise.resolve().then(() => provider.authStatus(options)).then(auth => {
        if (defaultAgyAuthPending === pending) defaultAgyAuth = auth
        return auth
      }).finally(() => {
        if (defaultAgyAuthPending === pending) defaultAgyAuthPending = undefined
      })
      defaultAgyAuthPending = pending
    }
    return defaultAgyAuthPending
  }
  function sessionProfileIdentity(provider, item) {
    if (item.kind !== 'default' && item.kind !== 'isolated') return
    if (provider.id === 'agy') {
      if (item.id === 'default' && provider.authStatus) {
        const account = defaultAgyAuth?.authenticated ? defaultAgyAuth.account : undefined
        return account !== 'Google OAuth' ? account : undefined
      }
      const home = item.id === 'default' ? undefined : join(store, 'profiles', 'agy', item.id)
      return provider.readOAuthAccount?.(home)
    }
    const status = engineAdmin.get(provider.id)
    if (status?.authProfileId === item.id && status.authenticated) return status.authIdentity
  }
  function sessionProfileName(provider, item, account) {
    if (provider.id === 'agy' && (item.id === 'default' || agyAutomaticName(item))) return account || item.name
    return item.name
  }
  function sessionProfileId(record) {
    return record.profileId ?? (record.imported || record.engine==='agy' ? 'default' : nativeDefaultProfileId(record.engine))
  }
  function agyHistoryProfileId(record) {
    return record.agyHistoryProfileId ?? sessionProfileId(record)
  }
  function agyHistoryDirectory(record, provider) {
    return agyDataDirectory(accountLaunch(record,provider,agyHistoryProfileId(record)).env?.HOME)
  }
  function reviewArtifacts(record) {
    const provider = engines.get('agy')
    if (record.engine !== 'agy' || !nativeUuid.test(record.remoteId) || !provider?.reviewArtifacts) return []
    try {
      const home = accountLaunch(record, provider, agyHistoryProfileId(record)).env?.HOME
      for (const root of new Set([agyDataDirectory(home), agyIdeDataDirectory(home)])) {
        const brain = join(root, 'brain', record.remoteId)
        const artifacts = provider.reviewArtifacts(brain)
        if (artifacts.length) {
          const nativeUserAt = provider.lastUserInputAt?.(brain) || 0
          const cutoff = Math.max(
            Number(record.lastUserPromptAt) || 0,
            Number(record.agyReviewDismissedAt) || 0,
            nativeUserAt,
          )
          const lastRole = record.messages?.at(-1)?.role
          return artifacts.map(item => ({
            ...item,
            pending: lastRole !== 'user' && item.updatedAt > cutoff,
          }))
        }
      }
    } catch { /* The account or its native history may have been removed. */ }
    return []
  }
  function agyRuntimeRoot(record) {
    return join(store,'agy-sessions',record.remoteId)
  }
  function agyArtifact(record, requestedPath) {
    if (!nativeUuid.test(record.remoteId)) return {requestedPath,allowedRoots:[]}
    const provider=engines.get(record.engine)
    const brain=join(agyHistoryDirectory(record,provider),'brain',record.remoteId)
    if (!lstatSync(brain,{throwIfNoEntry:false})?.isDirectory()) return {requestedPath,allowedRoots:[]}
    const canonical=realpathSync(brain)
    let absolute=requestedPath
    if (typeof absolute==='string' && absolute.startsWith('file://')) {
      try { absolute=fileURLToPath(absolute) } catch { absolute=undefined }
    }
    if (typeof absolute==='string' && isAbsolute(absolute)) {
      const nativePath=relative(brain,absolute)
      const [runtimeId,account,folder,id,...path]=relative(join(store,'agy-sessions'),absolute).split(sep)
      if (nativeUuid.test(runtimeId) && account?.startsWith('account-') && folder==='brain' && id===record.remoteId) requestedPath=join(canonical,...path)
      else if (!isAbsolute(nativePath) && nativePath!=='..' && !nativePath.startsWith('..'+sep)) requestedPath=join(canonical,nativePath)
    }
    return {requestedPath,allowedRoots:[canonical]}
  }
  function hasSessionHistory(record) {
    return Boolean(record.imported || record.forkedFrom || record.hasWebTurns || record.messages.length)
  }
  function profileSettings(profile, overrides) {
    const provider = profile.modelProvider && overrides[`provider:${profile.modelProvider}`]
    const own = overrides[profile.id]
    return { env:{...sanitizeEnvMap(profile.env),...sanitizeEnvMap(provider?.env),...sanitizeEnvMap(own?.env)},
      baseUrl:own?.baseUrl || provider?.baseUrl }
  }
  function profileModelProvider(provider, profile, overrides) {
    if (!profile || provider.id!=='codex') return
    if (profile.kind==='dsh') return 'dsh-direct-chat'
    const env=profile.kind==='isolated' ? {CODEX_HOME:join(store,'profiles','codex',profile.id)} : profileSettings(profile,overrides).env
    return profile.modelProvider || provider.defaultModelProvider?.(env,profile.configProfile)
  }
  const historyEnv = /^(HOME|USERPROFILE|CODEX_HOME|CLAUDE_CONFIG_DIR|XDG_(CONFIG|DATA|STATE)_HOME)$/i
  function sharesSessionHistory(engine, profile, overrides) {
    if (!profile || !['codex','claude'].includes(engine) || Object.keys(profileSettings(profile,overrides).env).some(key=>historyEnv.test(key))) return false
    if (profile.kind !== 'isolated') return true
    const root = engine === 'codex' ? process.env.CODEX_HOME || join(homedir(),'.codex') : process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')
    const directory = join(store,'profiles',engine,profile.id)
    const trees = engine === 'codex' ? ['sessions','archived_sessions'] : ['projects']
    return trees.every(name=>{
      const rootPath=join(root,name), profilePath=join(directory,name)
      try {
        if (!lstatSync(profilePath,{throwIfNoEntry:false})) return true
        return realpathSync(rootPath)===realpathSync(profilePath)
      } catch { return false }
    })
  }
  function sessionAccount(s, includeDshConfiguration = true) {
    const r=s.record
    const id=sessionProfileId(r)
    const provider=engines.get(r.engine)
    const profiles=engineProfiles(r.engine)
    const available=provider ? sessionProfiles(provider,profiles) : []
    const defaultProfileId=availableDefaultProfileId(r.engine,profiles.defaultProfileId,available)
    const current=available.find(item=>item.id===id)
    const describe=item=>{
      const account=sessionProfileIdentity(provider,item)
      const name=sessionProfileName(provider,item,account ?? null)
      const label=item.id==='default'
        ? (name !== item.name && name) || account || 'Default configuration'
        : name || item.id
      const modes = item.kind === 'dsh' && item.models?.map(model=>model.routeMode)
      const routeMode = modes?.length && modes.every(Boolean) ? (modes.every(mode=>mode===modes[0]) ? modes[0] : 'mixed') : undefined
      return {id:item.id,label,kind:item.kind,isDefault:item.id===defaultProfileId,...(account ? {account} : {}),...(routeMode ? {routeMode} : {})}
    }
    const retainedHistory=hasSessionHistory(r)
    const canResumeAgy=r.engine==='agy' && (!retainedHistory || nativeUuid.test(r.remoteId))
    const choices=available.filter(item=>item.id===id || (!item.disabled &&
      (canResumeAgy || sharesSessionHistory(r.engine,item,profiles.overrides)))).map(describe)
    const key=changeKey(r)
    const missingDsh=!current && isDshProfile(r.engine,id)
    const canChoose=Boolean((current || missingDsh) && choices.length>(missingDsh ? 0 : 1) &&
      (canResumeAgy || missingDsh || sharesSessionHistory(r.engine,current,profiles.overrides)) &&
      (!retainedHistory || r.remoteId))
    const readOnly=isChildSession(r) || r.resumable===false || isArchived(r)
    const busy=canChoose && (activeSession(s,includeDshConfiguration) || accountChanges.has(key) || archiveChanges.has(key) || renameChanges.has(key) || deleting.has(key) ||
      r.queue.length || s.permissions.size || s.elicitations.size || hasPendingTools(s) || [...sessions.values()].some(other=>other!==s && (
        (other.record.parentId===r.id && activeSession(other,includeDshConfiguration)) ||
        (r.remoteId && other.record.engine===r.engine && other.record.remoteId===r.remoteId && (other.adapter || activeSession(other,includeDshConfiguration)))
      )))
    const canSwitch=canChoose && !readOnly && !busy
    const switchBlockedReason=!canSwitch && available.some(item=>item.id!==id && !item.disabled)
      ? (!current && !missingDsh) ? 'unavailable' : readOnly ? 'readOnly' : busy ? 'busy' : 'history'
      : undefined
    const selected=choices.find(choice=>choice.id===id) ?? {id,label:r.dshProfileName || profiles.list.find(item=>item.id===id)?.name || id,
      ...(isDshProfile(r.engine,id) ? {kind:'dsh'} : {})}
    return {...selected,canSwitch,choices,
      ...(switchBlockedReason ? {switchBlockedReason} : {})}
  }
  function savedTitleModel(options) {
    const selected = options?.find(option=>option.id==='dsh_title_model')?.currentValue
    return selected?.startsWith('model:') ? selected.slice(6) : undefined
  }
  function accountLaunch(record, provider, profileId = sessionProfileId(record), switching = false) {
    if (isDshProfile(record.engine,profileId)) {
      if (switching) {
        const target = sessionProfiles(provider).find(item => item.id === profileId && !item.disabled)
        if (!target) throw reject(409, 'The selected account is unavailable')
        return {engine:record.engine,dshProfile:profileId,...dshDefaults(target)}
      }
      return {engine:record.engine,dshProfile:profileId,dshModel:record.dshModel,
        dshReasoningEffort:record.dshReasoningEffort,dshTitleModel:savedTitleModel(record.options)}
    }
    const profiles=engineProfiles(record.engine)
    const profile=sessionProfiles(provider,profiles).find(item=>item.id===profileId)
    if (!profile) throw reject(409,'The account bound to this session is unavailable')
    const {env:overrides,baseUrl}=profileSettings(profile,profiles.overrides)
    const baseEnv=profile.kind==='isolated' ? resolveProfileEnv(record.engine,profileId) : undefined
    const env={...overrides,...baseEnv}
    const modelProvider=profile.modelProvider || (switching ?
      hasSessionHistory(record) && profileModelProvider(provider,profile,profiles.overrides) : record.modelProvider)
    const extraArgs=record.engine==='codex' ? [
      ...(profileId.startsWith('config:') ? ['-c',`profile=${profileId.slice('config:'.length)}`] :
        profileId.startsWith('provider:') ? ['-c',`model_provider=${modelProvider}`] : []),
      ...(baseUrl && modelProvider ? ['-c',`model_providers.${modelProvider}.base_url=${JSON.stringify(baseUrl)}`] : []),
    ] : []
    return { ...(Object.keys(env).length ? {env} : {}), ...(extraArgs.length ? {extraArgs} : {}), ...(modelProvider ? {modelProvider} : {}) }
  }
  async function startAccountAdapter(launch, sessionId, start) {
    if (!launch.dshProfile) return start(launch)
    const binding = await dshGateway.launch(launch.dshProfile,sessionId,launch.dshModel,launch.dshReasoningEffort,controller.signal,launch.engine,launch.dshTitleModel)
    const originalSetModel = binding.setModel.bind(binding)
    binding.setModel = value => {
      const remembered = engineProfiles(launch.engine).defaultDshModels?.[launch.dshProfile]?.efforts?.[value]
      return originalSetModel(value, typeof remembered === 'string' ? remembered : undefined)
    }
    const {env, revoke} = binding
    try {
      controller.signal.throwIfAborted()
      const args = launch.engine === 'claude' ? {claudeModel:binding.model,claudeDsh:binding}
        : launch.engine === 'codex' ? {codexDsh:binding} : {agyDsh:binding}
      const adapter = await start({env,...args})
      adapter.getDshReasoningEffort = () => binding.reasoningEffort
      adapter.getDshContextWindow = () => binding.contextWindow
      const close = adapter.close.bind(adapter)
      let closing
      adapter.close = () => closing ??= Promise.resolve().then(close).finally(revoke)
      return adapter
    } catch (error) {
      revoke()
      throw error
    }
  }
  function profileLoginCommand(provider, env) {
    const base = provider?.loginCommand || provider?.id || ''
    if (!base) return ''
    if (!env) return base
    const unset = Object.entries(env).filter(([, value]) => value === undefined).map(([key]) => '-u ' + key)
    const prefix = Object.entries(env)
      .filter(([k, v]) => v && ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'ANTIGRAVITY_CREDENTIAL_SCOPE'].includes(k))
      .map(([k, v]) => `${k}='${v.replaceAll("'", "'\\''")}'`)
      .join(' ')
    return [unset.length ? 'env ' + unset.join(' ') : '', prefix, base].filter(Boolean).join(' ')
  }
  function closeIdleAdapters(engineId, profileId) {
    const closing = []
    for (const s of sessions.values()) {
      if (s.record.engine !== engineId || (profileId && sessionProfileId(s.record) !== profileId) ||
          activeSession(s) || hasPendingTools(s)) continue
      if (s.adapter) {
        const adapter = s.adapter
        s.adapter = null
        s.view = undefined
        const closed = Promise.resolve().then(() => adapter.close()).finally(() => { s.closing = null })
        s.closing = closed.catch(() => {})
        closing.push(closed)
      } else if (s.closing) {
        closing.push(s.closing)
      }
    }
    return closing
  }

  function broadcastEngineAccountSnapshots(engineId) {
    for (const s of sessions.values()) {
      if (s.record.engine === engineId && s.clients.size) broadcast(s, 'snapshot', snapshot(s))
    }
  }

  async function listEngineProfilesWithStatus(provider) {
    if (supportsDsh(provider.id)) await dshGateway.refresh().catch(() => {})
    const settings = engineProfiles(provider.id)
    const { list, overrides } = settings
    const available = sessionProfiles(provider, settings)
    const defaultProfileId = availableDefaultProfileId(provider.id, settings.defaultProfileId, available)
    const configList = typeof provider.configProfiles === 'function' ? provider.configProfiles() : []
    const entries = [
      { id: 'default', name: 'Default', kind: 'default', isDefault: defaultProfileId === 'default' },
      ...configList.map(item => ({ ...item, isDefault: defaultProfileId === item.id })),
      ...list.map(item => ({ ...item, isDefault: defaultProfileId === item.id })),
    ]
    const native = await Promise.all(entries.map(async item => {
      const override = overrides[item.id]
      const env = item.kind === 'config'
        ? sanitizeEnvMap(override?.env)
        : resolveProfileEnv(provider.id, item.id)
      let auth
      if (item.kind === 'config') {
        const providerOverride = item.modelProvider ? overrides[`provider:${item.modelProvider}`] : undefined
        if (item.envKey) {
          const hasKey = Boolean(env?.[item.envKey] || providerOverride?.env?.[item.envKey] || process.env[item.envKey] || item.hasInlineKey)
          const effectiveUrl = override?.baseUrl || providerOverride?.baseUrl || item.defaultBaseUrl || ''
          auth = {
            authenticated: hasKey,
            account: hasKey
              ? (effectiveUrl ? `${item.name} · ${effectiveUrl}` : item.name)
              : `Missing ${item.envKey}`,
          }
        } else if (item.hasInlineKey) {
          auth = { authenticated: true, account: item.defaultBaseUrl ? `${item.name} · ${item.defaultBaseUrl}` : item.name }
        } else {
          auth = typeof provider.authStatus === 'function'
            ? await provider.authStatus({ signal: controller.signal }).catch(() => ({}))
            : {}
        }
      } else if (item.kind === 'snapshot' && provider.id === 'agy') {
        auth = { authenticated: false, account: item.name }
      } else {
        auth = typeof provider.authStatus === 'function'
          ? await profileAuthStatus(provider, item.id, env).catch(() => ({}))
          : {}
      }
      return {
        id: item.id,
        name: provider.id === 'agy' && agyAutomaticName(item) && auth?.account && auth.account !== 'Google OAuth'
          ? auth.account : item.name,
        kind: item.kind,
        isDefault: item.isDefault,
        disabled: Boolean(override?.disabled),
        authenticated: auth?.authenticated,
        account: auth?.account,
        authLabel: auth?.label,
        envKey: item.envKey || '',
        defaultBaseUrl: item.defaultBaseUrl || '',
        baseUrl: override?.baseUrl || item.defaultBaseUrl || '',
        hasEnvKeyOverride: Boolean(item.envKey && env?.[item.envKey]),
        envKeys: item.kind === 'env' ? Object.keys(item.env || {}) : Object.keys(env || {}).filter(key => env[key] !== undefined),
        loginCommand: ['env', 'config', 'snapshot'].includes(item.kind) ? '' : profileLoginCommand(provider, env),
      }
    }))
    return [...native, ...available.filter(item => item.kind === 'dsh').map(item => {
      const override = overrides[item.id]
      return {
        id: item.id, name: item.name, kind: item.kind, isDefault: item.id === defaultProfileId, disabled: item.disabled,
        ...(override?.routePolicy ? { routePolicy: override.routePolicy } : {}),
        ...(override?.baseUrl ? { baseUrl: override.baseUrl } : {}),
        ...(override?.authStyle ? { authStyle: override.authStyle } : {}),
      }
    })]
  }

  const loginJobs = new Map()
  const loginInProgress = job => job.status === 'waiting_url' || job.status === 'waiting_auth' || job.status === 'finishing'
  const activeLogin = engineId => [...loginJobs.values()].reverse().find(job =>
    (!engineId || job.engineId === engineId) && loginInProgress(job))
  const loginDetails = job => ({
    engineId: job.engineId,
    loginId: job.id,
    profileId: job.profileId,
    authUrl: job.authUrl,
    needsCode: job.needsCode,
    status: job.status,
    account: job.account,
    error: job.error,
    errorCode: job.errorCode,
  })
  function retainFinishedLogin(job, status, error) {
    clearTimeout(job.timer)
    job.status = status
    job.error = error
    job.authUrl = undefined
    job.timer = setTimeout(() => loginJobs.delete(job.id), 5 * 60_000)
    job.timer.unref?.()
  }
  function removePendingProfile(job) {
    if (!job.pendingProfile) return
    try { rmSync(join(store, 'profiles', job.engineId, job.profileId), { recursive: true, force: true }) } catch {}
  }
  function stopLogin(job, status, error) {
    if (!loginInProgress(job)) return
    retainFinishedLogin(job, status, error)
    try { job.child.kill() } catch {}
  }
  function startEngineLogin(provider, { profileId, createProfile } = {}) {
    if (!provider?.loginSpec?.bin) throw reject(400, 'This engine does not support interactive web login')
    if (profileId !== undefined) textField(profileId, 'profileId')
    if (createProfile !== undefined && typeof createProfile !== 'boolean') throw reject(400, 'createProfile must be a boolean')
    const profiles = engineProfiles(provider.id)
    let targetProfileId = profileId || nativeDefaultProfileId(provider.id, profiles.defaultProfileId)
    const existing = activeLogin(provider.id)
    if (existing) {
      if (existing.creating === Boolean(createProfile) && (createProfile || existing.profileId === targetProfileId)) return loginDetails(existing)
      throw reject(409, 'Finish or cancel the current sign-in before starting another')
    }
    const isAgy = provider.id === 'agy'
    let pendingProfile
    if (createProfile) {
      if (!provider.loginSpec.multiOAuth || !['agy', 'claude', 'codex'].includes(provider.id)) {
        throw reject(409, 'This engine does not support isolated OAuth accounts')
      }
      targetProfileId = randomUUID()
      pendingProfile = { id: targetProfileId, kind: 'isolated' }
    } else if (targetProfileId !== 'default' && !sessionProfiles(provider, profiles).some(item => item.id === targetProfileId && item.kind === 'isolated')) {
      throw reject(409, 'Choose a default or isolated OAuth account to sign in')
    }
    if (isAgy && (agySigningOut.has(targetProfileId) || [...sessions.values()].some(session =>
      session.record.engine === 'agy' && session.switchingAccount === targetProfileId))) {
      throw reject(409, 'The account is changing in a session')
    }
    const env = resolveProfileEnv(provider.id, targetProfileId, pendingProfile)
    const finishDefaultAgyOAuth = isAgy && targetProfileId === 'default' && provider.finishDefaultOAuth
    const previousOAuthMarker = finishDefaultAgyOAuth ? provider.nativeOAuthMarker?.(env) : undefined
    const child = spawnCli(provider.loginSpec.bin, provider.loginSpec.args || [], {
      cwd: isAgy && env?.HOME ? env.HOME : homedir(),
      env: { ...process.env, ...env, BROWSER: 'true', DISPLAY: undefined, WAYLAND_DISPLAY: undefined },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const job = {
      id: randomUUID(),
      engineId: provider.id,
      profileId: targetProfileId,
      creating: Boolean(createProfile),
      pendingProfile,
      child,
      needsCode: Boolean(provider.loginSpec.needsCode),
      status: 'waiting_url',
      timer: setTimeout(() => stopLogin(job, 'error', 'Sign-in timed out'), 5 * 60_000),
    }
    job.timer.unref?.()
    loginJobs.set(job.id, job)
    let output = ''
    let diagnosticTail = ''
    let nativeLoginOutput = ''
    const onChunk = chunk => {
      if (isAgy && loginInProgress(job)) {
        const recent = diagnosticTail + stripVTControlCharacters(chunk.toString())
        if (/invalid_grant|access_denied/i.test(recent)) job.errorCode = 'engineSettings.oauthRejected'
        else if (!job.errorCode && /failed to exchange|token exchange failed/i.test(recent)) job.errorCode = 'engineSettings.oauthExchange'
        else if (!job.errorCode && /failed to (?:save|store|write) (?:oauth |the )?(?:token|credentials)/i.test(recent)) job.errorCode = 'engineSettings.oauthStore'
        diagnosticTail = recent.slice(-48)
      }
      if (job.status !== 'waiting_url') return
      output = (output + chunk.toString()).slice(-16000)
      const text = stripVTControlCharacters(output)
      const pattern = isAgy
        ? /https:\/\/accounts\.google\.com\/[^\s"'<>]+(?=[\s"'<>])/
        : /https:\/\/[^\s"'<>]+(?=[\s"'<>])/
      const match = pattern.exec(text)
      if (match) {
        job.authUrl = match[0]
        job.status = 'waiting_auth'
      }
    }
    child.stdout?.on('data', chunk => {
      if (finishDefaultAgyOAuth) nativeLoginOutput = (nativeLoginOutput + chunk.toString()).slice(-2048)
      onChunk(chunk)
    })
    child.stderr?.on('data', onChunk)
    child.stdin?.on('error', () => {})
    child.once('error', err => {
      if (loginInProgress(job)) retainFinishedLogin(job, 'error', err.message)
      removePendingProfile(job)
    })
    child.once('close', async code => {
      if (!loginInProgress(job)) {
        removePendingProfile(job)
        return
      }
      diagnosticTail = ''
      if (code !== 0) {
        retainFinishedLogin(job, 'error', `Sign-in exited (${code ?? 'signal'})`)
        removePendingProfile(job)
        return
      }
      job.status = 'finishing'
      clearTimeout(job.timer)
      try {
        const auth = finishDefaultAgyOAuth
          ? await finishDefaultAgyOAuth({ output: stripVTControlCharacters(nativeLoginOutput), previousMarker: previousOAuthMarker,
            signal: controller.signal, env })
          : await provider.authStatus?.({ signal: controller.signal, env })
        if (!loginInProgress(job)) return
        if (typeof provider.authStatus === 'function' && auth?.authenticated !== true) {
          if (isAgy) job.errorCode ??= 'engineSettings.oauthMissing'
          if (isAgy) throw new Error('Antigravity finished without saving OAuth credentials for this account. Start a new sign-in and submit the code or final callback URL from that attempt.')
          throw new Error(`${provider.label} exited without storing OAuth credentials`)
        }
        job.account = auth?.account
        const all = readProfiles()
        const cur = all[provider.id] || { defaultProfileId: 'default', list: [] }
        if (job.pendingProfile) {
          const list = Array.isArray(cur.list) ? cur.list : []
          let number = list.length + 1
          while (list.some(item => item.name === `${provider.label} #${number}`)) number++
          const fallbackName = `${provider.label} #${number}`
          const name = !isAgy && job.account && job.account !== 'Google OAuth' ? job.account : fallbackName
          cur.list = [...list, { ...job.pendingProfile, name, ...(isAgy ? { autoNamed: true } : {}) }]
          all[provider.id] = cur
          writeProfiles(all)
          job.pendingProfile = undefined
        } else if (!isAgy && job.account && job.account !== 'Google OAuth') {
          const item = cur.list?.find(profile => profile.id === targetProfileId)
          if (item?.autoNamed) {
            item.name = job.account
            delete item.autoNamed
            writeProfiles(all)
          }
        }
        closeIdleAdapters(provider.id, targetProfileId)
        accountUsage = createAccountUsageCache()
        await inspectEngineAdmin(provider, { remote: false })
        if (finishDefaultAgyOAuth) {
          defaultAgyAuthPending = undefined
          defaultAgyAuth = auth
        }
        broadcastEngineAccountSnapshots(provider.id)
        if (loginInProgress(job)) retainFinishedLogin(job, 'done')
      } catch (error) {
        if (loginInProgress(job)) retainFinishedLogin(job, 'error', error.message)
      } finally {
        removePendingProfile(job)
      }
    })
    return loginDetails(job)
  }

  const engineAdmin = new Map()
  async function inspectEngineAdmin(provider, { remote = false } = {}) {
    if (!provider) return undefined
    const prev = engineAdmin.get(provider.id) || {}
    if (prev.pending) return prev.pending
    const job = (async () => {
      const next = { ...prev, updating: false, error: undefined }
      const { defaultProfileId: configuredProfileId, list, overrides } = engineProfiles(provider.id)
      const defaultProfileId = nativeDefaultProfileId(provider.id, configuredProfileId)
      const defaultEnv = resolveProfileEnv(provider.id, defaultProfileId)
      const unavailableAgy = provider.id === 'agy' && defaultProfileId !== 'default' &&
        !list.some(item => item.id === defaultProfileId && item.kind === 'isolated')
      try {
        const info = !remote && typeof provider.cliInfo === 'function'
          ? await provider.cliInfo({ signal: controller.signal, env: defaultEnv })
          : typeof provider.checkUpdate === 'function'
          ? await provider.checkUpdate({ signal: controller.signal, remote, env: defaultEnv })
          : typeof provider.cliInfo === 'function'
            ? await provider.cliInfo({ signal: controller.signal, env: defaultEnv })
            : undefined
        if (info?.version) { next.version = info.version; next.installed = true }
        if (info?.latestVersion) next.latestVersion = info.latestVersion
        next.updateAvailable = Boolean(next.version && next.latestVersion && compareSemver(next.version, next.latestVersion) < 0)
      } catch (error) {
        if (error.code === 'ENOENT') {
          next.installed = false
          delete next.version
          delete next.latestVersion
          delete next.authenticated
          delete next.account
          delete next.authIdentity
          next.updateAvailable = false
        }
      }
      if (next.installed !== false && typeof provider.authStatus === 'function') {
        try {
          const auth = unavailableAgy ? { authenticated: false } : await profileAuthStatus(provider, defaultProfileId, defaultEnv)
          next.authProfileId = defaultProfileId
          if (auth && auth.authenticated !== undefined) next.authenticated = auth.authenticated
          next.account = auth?.account
          next.authLabel = auth?.label
          next.authIdentity = auth?.identity && !sanitizeEnvMap(overrides[defaultProfileId]?.env) &&
            !excludesSubscriptionQuota(provider.id, provider.defaultModelProvider?.(defaultEnv), { ...process.env, ...defaultEnv })
            ? auth.identity : undefined
        } catch {}
      }
      if (provider.loginCommand) next.loginCommand = unavailableAgy ? undefined : profileLoginCommand(provider, defaultEnv)
      next.checkedAt = Date.now()
      delete next.pending
      engineAdmin.set(provider.id, next)
      return next
    })()
    engineAdmin.set(provider.id, { ...prev, pending: job })
    return job
  }
  async function updateEngineAdmin(provider) {
    if (!provider || typeof provider.updateCli !== 'function') throw reject(400, 'This engine does not support CLI updates')
    const prev = engineAdmin.get(provider.id) || {}
    if (prev.updating) throw reject(409, 'Engine update already in progress')
    engineAdmin.set(provider.id, { ...prev, updating: true, error: undefined })
    try {
      const res = await provider.updateCli({ signal: controller.signal })
      let busySessions = 0
      for (const s of sessions.values()) {
        if (s.record.engine !== provider.id || !s.adapter) continue
        if (s.busy || s.opening || hasPendingTools(s)) {
          busySessions++
        } else {
          const adapter = s.adapter
          s.adapter = null
          s.closing = Promise.resolve(adapter.close()).catch(() => {}).finally(() => { s.closing = null })
        }
      }
      const next = {
        ...prev,
        updating: false,
        version: res?.version || prev.version,
        latestVersion: res?.version || prev.latestVersion,
        updateAvailable: false,
        restartRequired: busySessions > 0 || Boolean(res?.restartSuggested),
        busySessions,
        lastOutput: res?.output,
        checkedAt: Date.now(),
      }
      engineAdmin.set(provider.id, next)
      return next
    } catch (err) {
      const next = { ...prev, updating: false, error: err?.message || 'Update failed' }
      engineAdmin.set(provider.id, next)
      throw err
    }
  }
  const startupCheckTimer = setTimeout(() => {
    void engines.ready.then(() => Promise.allSettled(
      engines.list().filter(p => p.cliInfo || p.checkUpdate || p.authStatus).map(p => inspectEngineAdmin(p, { remote: false }))
    ))
  }, 1500)
  startupCheckTimer.unref?.()
  const controller = new AbortController()
  function attach(record, draft = false) {
    record.profileId ??= sessionProfileId(record)
    if (isDshProfile(record.engine,record.profileId)) {
      const legacy = legacyClaudeDshBinding(record.profileId)
      if (legacy) Object.assign(record,legacy)
    }
    record.capabilities = capabilityUpdates(record.capabilities)
    record.queue ??= []
    const session = { record, draft, clients: new Set(), permissions: new Map(), elicitations: new Map(), updates: [...record.capabilities], busy: false, queuePaused: Boolean(record.queue.length), lastText: null, adapter: null, opening: null, closing: null, idleTimer: null, saveTimer: null }
    for (const item of record.queue) {
      if (!item.attachments?.some(file => file.bytes === undefined)) continue
      try {
        const files = queuedFiles(session, item)
        item.attachments.forEach((file, index) => {
          if (file.bytes === undefined && typeof files[index]?.data === 'string') {
            file.bytes = Buffer.byteLength(files[index].data, 'base64')
          }
        })
      } catch { /* Missing payloads can still be removed from a restored queue. */ }
    }
    sessions.set(record.id, session)
    return session
  }
  for (const file of readdirSync(store).filter(file => file.endsWith('.json'))) {
    const record = JSON.parse(readFileSync(join(store, file), 'utf8'))
    if (typeof record.engine === 'string' && file === record.id + '.json') {
      const stat=statSync(join(store,file))
      if (record.imported && record.updatedAt > record.sourceModified) record.hasWebTurns = true
      record.createdAt ||= stat.birthtimeMs || stat.mtimeMs
      record.updatedAt ||= stat.mtimeMs
      record.messages = compactMessages(record.messages)
      const previousProfileId = record.profileId
      const session = attach(record)
      let changed = record.profileId !== previousProfileId
      if (activeTask(record.taskStatus)) {
        record.taskStatus = 'interrupted'
        changed = true
      }
      if (record.nativeAgents?.some(agent => activeTask(agent.status))) {
        record.nativeAgents = record.nativeAgents.map(agent => activeTask(agent.status) ? {...agent,status:'interrupted'} : agent)
        changed = true
      }
      if (Array.isArray(record.messages)) {
        const settleTool = tool => (tool && (tool.status === 'in_progress' || tool.status === 'pending')
          ? { ...tool, status: 'interrupted' }
          : tool)
        const settleStep = step => {
          if (step?.kind === 'tool' && step.tool) return { ...step, tool: settleTool(step.tool) }
          if (step?.kind === 'question' && step.question?.status === 'pending') {
            return { ...step, question: { ...step.question, status: 'interrupted' } }
          }
          return step
        }
        let toolsChanged = false
        const settledMessages = record.messages.map(msg => {
          if (!msg || typeof msg !== 'object') return msg
          const hasPendingTools = Array.isArray(msg.tools) && msg.tools.some(t => t && (t.status === 'in_progress' || t.status === 'pending'))
          const hasPendingSteps = Array.isArray(msg.steps) && msg.steps.some(st =>
            (st?.kind === 'tool' && st.tool && (st.tool.status === 'in_progress' || st.tool.status === 'pending')) ||
            (st?.kind === 'question' && st.question?.status === 'pending'))
          if (!hasPendingTools && !hasPendingSteps) return msg
          toolsChanged = true
          return {
            ...msg,
            ...(hasPendingTools ? { tools: msg.tools.map(settleTool) } : {}),
            ...(hasPendingSteps ? { steps: msg.steps.map(settleStep) } : {}),
          }
        })
        if (toolsChanged) {
          record.messages = settledMessages
          changed = true
        }
      }
      if (changed) save(session)
    }
  }
  function save(s, record = s.record, force = false) {
    clearTimeout(s.saveTimer)
    s.saveTimer = null
    if (deleted.has(record.id) || (!force && !record.queue.length &&
        (s.importViewOnly || (s.draft && record.messages.length === 0)))) return
    const path = join(store, record.id + '.json')
    writeFileSync(path + '.tmp', JSON.stringify(record), { mode: 0o600 })
    renameSync(path + '.tmp', path)
  }
  const isPendingToolStatus = status => status === 'in_progress' || status === 'pending'
  const hasPendingTools = s => Boolean(s.pendingTools?.size)
  function scheduleRelease(s) {
    clearTimeout(s.idleTimer)
    if (s.clients.size || s.busy || s.opening || s.cancelling || s.switchingAccount || hasPendingTools(s) || (!s.adapter && !s.importViewOnly)) return
    s.idleTimer = setTimeout(() => {
      const adapter = s.adapter
      s.adapter = null
      if (!s.terminals?.size && !s.terminalStarts?.size && !s.record.queue.length && (s.importViewOnly || (s.draft && !s.record.messages.length))) sessions.delete(s.record.id)
      if (!adapter) return
      s.closing = Promise.resolve(adapter.close()).catch(() => {}).finally(() => { s.closing = null })
    }, 10 * 60_000).unref()
  }
  function broadcast(s, type, data) {
    const frame = 'data: ' + JSON.stringify({ type, data }) + '\n\n'
    for (const res of s.clients) res.write(frame)
  }
  function publishMessage(s, message, clearActivity = false) {
    broadcast(s, 'message', { index: s.record.messages.lastIndexOf(message), message, clearActivity })
  }
  function isExecutionProgress(previous, next) {
    return next.execution && previous && isPendingToolStatus(next.status) && next.status === previous.status &&
      next.title === previous.title && next.kind === previous.kind && isDeepStrictEqual(next.locations, previous.locations)
  }
  function queueExecutionPreview(s, id, preview) {
    if (!s.clients.size) return
    const previews = s.executionPreviews ??= new Map()
    previews.set(id, preview)
    s.executionPreviewTimer ??= setTimeout(() => {
      s.executionPreviewTimer = undefined
      const messages = new Set()
      for (const item of previews.values()) {
        if (item.message) messages.add(item.message)
        else if (s.updates.includes(item)) broadcast(s, 'update', item)
      }
      previews.clear()
      for (const message of messages) {
        if (s.record.messages.includes(message)) publishMessage(s, message)
      }
    }, 50).unref()
  }
  function setNativeTitle(s, value, notify = true) {
    const title = typeof value === 'string' ? value.replace(/\s+/g,' ').trim().slice(0,256) || undefined : undefined
    if (title === s.record.nativeTitle) return false
    s.record.nativeTitle=title
    if (notify && s.clients.size) broadcast(s,'snapshot',snapshot(s))
    return true
  }
  function nativeSyncBusy(s) {
    return s.busy || s.opening || s.forking || s.cancelling || s.switchingAccount ||
      s.permissions.size > 0 || s.elicitations.size > 0 || hasPendingTools(s)
  }
  function releaseNativeAdapter(s) {
    const adapter = s.adapter
    if (!adapter) return
    s.adapter = null
    s.view = undefined
    s.closing = Promise.resolve().then(() => adapter.close()).catch(() => {}).finally(() => { s.closing = null })
  }
  async function nativeEntryFor(r, force = false) {
    if (!r.remoteId) return
    const provider = engines.get(r.engine)
    if (!provider) return
    if (isDshProfile(r.engine,sessionProfileId(r)) && force && provider.history) {
      return catalog.findInDirectory(r.engine,r.remoteId)
    }
    if (['agy', 'codex', 'claude'].includes(r.engine) && !isDshProfile(r.engine,sessionProfileId(r))) {
      const id = r.engine === 'agy' ? agyHistoryProfileId(r) : sessionProfileId(r)
      const settings = engineProfiles(r.engine)
      const profile = sessionProfiles(provider, settings).find(item => item.id === id)
      if (!profile) return
      const env = profileSettings(profile, settings.overrides).env
      const home = env.HOME || env.USERPROFILE
      const privateHome = profile.kind === 'isolated' ? join(store, 'profiles', r.engine, id) : undefined
      let directory
      if (r.engine === 'agy' && (privateHome || home)) directory = agyDataDirectory(privateHome || home)
      if (r.engine === 'codex') directory = privateHome || env.CODEX_HOME || (home && join(home, '.codex'))
      if (r.engine === 'claude') directory = privateHome || env.CLAUDE_CONFIG_DIR || (home && join(home, '.claude'))
      if (directory || (force && provider.history)) return catalog.findInDirectory(r.engine, r.remoteId, directory)
    }
    return (await catalog.list()).get(nativeId(r.engine, r.remoteId))
  }
  function nativeRevision(entry) {
    let source = entry.file
    if (source && entry.engine === 'agy') {
      const logs = join(dirname(source), 'brain', entry.remoteId, '.system_generated', 'logs')
      source = ['transcript_full.jsonl', 'transcript.jsonl'].map(name => join(logs, name)).find(existsSync)
    }
    const stat = source && statSync(source, { throwIfNoEntry: false })
    return [entry.updatedAt, source, stat?.size, stat?.mtimeMs].join('|')
  }
  async function mergeNativeContinuation(s, entry, force) {
    const r = s.record
    if (!entry || r.remoteId!==entry.remoteId || !r.messages.length || nativeSyncBusy(s)) return false
    if (s.nativeSync) return s.nativeSync
    const revision = nativeRevision(entry)
    const web = r.messages
    const length = web.length
    const updatedAt = r.updatedAt
    const account = sessionProfileId(r)
    const check = s.nativeMergeCheck
    if (!force && check?.revision === revision && check.web === web && check.length === length && check.updatedAt === updatedAt) return false
    s.nativeSync = (async () => {
      const rows = await catalog.messages(entry).catch(() => undefined)
      requirePresent(r.id, r)
      if (r.remoteId!==entry.remoteId || sessionProfileId(r)!==account) return false
      if (!rows?.length) {
        s.nativeReadUnavailable = true
        return false
      }
      s.nativeReadUnavailable = false
      const native = compactMessages(rows)
      if (nativeSyncBusy(s) || r.messages !== web || web.length !== length || r.updatedAt !== updatedAt) return false
      const start = r.nativeTailStart ?? length
      let result = compareNativeHistory(web.slice(0, start), native, {
        attachmentPath: attachment => {
          const file = attachmentFilename(attachment)
          return file && join(mediaRoot, r.id, file)
        },
      })
      if (r.nativeTailStart != null && result.status === 'synced') {
        result = compareNativeTail(web.slice(start), result.additions)
      }
      const wasConflict = s.nativeConflict
      s.nativeConflict = result.status === 'conflict'
      if (result.status === 'synced') {
        const next = { ...r, messages: [...web.slice(0, start), ...result.additions], nativeTailStart: start,
          updatedAt: Math.max(updatedAt || 0, entry.updatedAt || 0) }
        save(s, next, true)
        Object.assign(r, next)
        releaseNativeAdapter(s)
      }
      s.nativeMergeCheck = { revision, web: r.messages, length: r.messages.length, updatedAt: r.updatedAt }
      if (Boolean(wasConflict) !== s.nativeConflict || result.status === 'synced') broadcast(s, 'snapshot', snapshot(s))
      return result.status === 'synced'
    })().finally(() => { s.nativeSync = null })
    return s.nativeSync
  }
  function isAgyChildTranscript(r) {
    return r.engine === 'agy' && r.imported && r.parentId && !r.requestId && !r.hasWebTurns
  }
  async function syncImportedFromEntry(s, entry, force = false) {
    const r = s.record
    const isolatedAgy = r.engine === 'agy' && agyHistoryProfileId(r) !== 'default' && !isAgyChildTranscript(r)
    if (['codex', 'agy'].includes(r.engine) && (!r.imported || r.hasWebTurns || isolatedAgy)) {
      return mergeNativeContinuation(s, entry, force)
    }
    if (entry && r.engine === 'claude' && (!r.imported || r.hasWebTurns)) {
      const readTerminal = engines.get('claude')?.history?.terminalMessages
      const previous = r.claudeTerminalTail
      const updatedAt = r.updatedAt
      const since = previous?.since ?? updatedAt
      const unavailable = () => r.remoteId !== entry.remoteId || s.busy || s.opening || s.forking ||
        s.cancelling || s.switchingAccount || hasPendingTools(s)
      if (!readTerminal || unavailable() || entry.updatedAt <= (previous?.modified ?? updatedAt)) return false
      if (s.nativeSync) return s.nativeSync
      s.nativeSync = (async () => {
        const messages = compactMessages(await readTerminal(entry, since))
        requirePresent(r.id, r)
        if (!messages.length || unavailable() || r.updatedAt !== updatedAt || r.claudeTerminalTail !== previous) return false
        const start = previous?.start ?? r.messages.length
        r.messages = [...r.messages.slice(0, start), ...messages]
        r.claudeTerminalTail = { since, start, modified: entry.updatedAt }
        r.updatedAt = entry.updatedAt
        // The next web prompt must resume the transcript with the terminal turns included.
        releaseNativeAdapter(s)
        save(s)
        return true
      })().finally(() => { s.nativeSync = null })
      return s.nativeSync
    }
    if (!entry || !r.imported || r.hasWebTurns || isolatedAgy ||
        s.busy || s.opening || s.forking || s.cancelling || s.switchingAccount || hasPendingTools(s)) {
      return false
    }
    const childRevision = isAgyChildTranscript(r) ? nativeRevision(entry) : undefined
    if (!(entry.updatedAt > (r.sourceModified ?? r.updatedAt ?? 0)) &&
        (childRevision === undefined || childRevision === s.childTranscriptRevision)) return false
    if (s.nativeSync) return s.nativeSync
    s.nativeSync = (async () => {
      const version = transcriptVersion(entry.engine)
      const [messages, metrics] = await Promise.all([
        catalog.messages(entry).then(compactMessages),
        catalog.metrics(entry),
      ])
      requirePresent(r.id, r)
      if (r.remoteId !== entry.remoteId || r.hasWebTurns || s.busy || s.opening ||
          s.forking || s.cancelling || s.switchingAccount || hasPendingTools(s)) {
        return false
      }
      if (!messages.length && r.messages.length) return false
      r.updatedAt = entry.updatedAt
      r.sourceModified = entry.updatedAt
      s.childTranscriptRevision = childRevision
      r.resumable = entry.resumable
      r.transcriptVersion = version
      r.parentId = indexedParentId(r,entry) ?? r.parentId
      if (messages.length) {
        r.messages = messages
        delete r.historyNotice
      }
      if (metrics) {
        r.metrics = metrics
        s.metricsSourceModified = entry.updatedAt
      } else if (s.importViewOnly) {
        r.metrics = {}
      }
      if (!s.importViewOnly) save(s)
      if (['codex', 'agy'].includes(r.engine)) releaseNativeAdapter(s)
      return true
    })().finally(() => { s.nativeSync = null })
    return s.nativeSync
  }
  async function refreshNativeMetadata(s) {
    const {remoteId,parentId}=s.record
    if (!remoteId || (parentId && !isAgyChildTranscript(s.record))) return
    let artifactsChanged = false
    if (s.record.engine === 'agy') {
      const documents = reviewArtifacts(s.record)
      if (JSON.stringify(documents) !== JSON.stringify(s.reviewArtifacts)) {
        s.reviewArtifacts = documents
        artifactsChanged = true
      }
    }
    const entry=await nativeEntryFor(s.record)
    if (!entry || s.record.remoteId!==remoteId) {
      if (artifactsChanged) {
        broadcast(s,'snapshot',snapshot(s))
        broadcastGlobalStatus()
      }
      return
    }
    const wasArchived=isArchived(s.record)
    syncArchived(s.record,entry)
    const synced=await syncImportedFromEntry(s,entry)
    if (s.record.remoteId!==remoteId) return
    if (synced && s.record.engine === 'agy') {
      const documents = reviewArtifacts(s.record)
      if (JSON.stringify(documents) !== JSON.stringify(s.reviewArtifacts)) {
        s.reviewArtifacts = documents
        artifactsChanged = true
      }
    }
    const titleChanged=entry.nativeTitle ? setNativeTitle(s,entry.nativeTitle,false) : false
    if(artifactsChanged || synced || wasArchived!==isArchived(s.record) || titleChanged) broadcast(s,'snapshot',snapshot(s))
    if(artifactsChanged || wasArchived!==isArchived(s.record)) broadcastGlobalStatus()
  }
  function emit(s, type, data) {
    if (type === 'history' && s.record.imported && Array.isArray(data?.messages)) {
      if (data.messages.length && !s.record.messages.length) {
        s.record.messages=compactMessages(data.messages)
        delete s.record.historyNotice
        broadcast(s,'snapshot',snapshot(s))
      }
      return
    }
    if (type === 'usage') {
      if (s.startedAt == null) return
      s.turnHasUsage = true
      const metrics = s.record.metrics ??= {}
      for (const key of ['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','reasoningTokens','contextUsed','contextSize']) {
        if (Number.isSafeInteger(data[key]) && data[key] >= 0) metrics[key] = data[key]
      }
      if (data.sessionTokens) {
        const totals = Object.fromEntries(['input','output','cacheRead','reasoning','total']
          .filter(key => Number.isSafeInteger(data.sessionTokens[key]) && data.sessionTokens[key] >= 0)
          .map(key => [key, data.sessionTokens[key]]))
        if (Object.keys(totals).length) metrics.sessionTokens = totals
      }
      broadcast(s,'metrics',metrics)
      return
    }
    if (type === 'agent' && data?.id) {
      const agents = s.record.nativeAgents ??= []
      const id = 'native:' + data.id
      const existing = agents.find(agent => agent.id === id)
      if (existing) Object.assign(existing,data,{id})
      else agents.push({...data,id,kind:'native'})
      broadcast(s,'agents',agentList(s))
      return
    }
    const u = data?.update
    if (type === 'update' && u?.sessionUpdate === 'session_info_update' && Object.hasOwn(u,'title') && !s.record.parentId) {
      setNativeTitle(s,u.title)
    }
    if (type === 'update' && u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
      if (!u.content.text) return
      s.retryNotice = null
      const boundary = !s.lastText || s.afterActivity || (u.messageId && s.lastMessageId !== u.messageId)
      if (boundary) {
        if (s.lastText && !s.lastText.phase) {
          s.lastText.phase = 'commentary'
          publishMessage(s, s.lastText)
        }
        s.lastMessageId = u.messageId
        s.lastText = { role: 'assistant', text: '' }
        if (u.phase === 'commentary' || u.phase === 'final_answer') s.lastText.phase = u.phase
        collectActivity(s, s.lastText)
        s.record.messages.push(s.lastText)
      }
      s.lastText.text += u.content.text
      s.saveTimer ??= setTimeout(() => save(s), 750)
      if (boundary) {
        publishMessage(s, s.lastText, true)
        return
      }
    } else if (type === 'update' && u?.sessionUpdate === 'config_option_update') {
      s.record.options = u.configOptions
      broadcast(s, 'options', u.configOptions)
    } else if (type === 'update' && ['available_commands_update','usage_update'].includes(u?.sessionUpdate)) {
      s.record.capabilities = [...(s.record.capabilities || []).filter(item => item.update.sessionUpdate !== u.sessionUpdate),data]
      s.updates = s.updates.filter(item => item.update.sessionUpdate !== u.sessionUpdate)
      s.updates.push(data)
      if (u.sessionUpdate==='usage_update' && !s.busy && !s.importViewOnly && s.record.messages.length) {
        s.saveTimer ??= setTimeout(() => save(s), 750)
      }
    } else if (type === 'update' && u) {
      const isTool = u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update'
      if (u.sessionUpdate === 'tool_call') s.retryNotice = null
      if (isTool && s.record.engine === 'agy' && /subagent/i.test(`${u.title ?? ''} ${u.name ?? ''}`)) {
        void refreshIndexedAgents(s, true).catch(() => {})
      }
      if (isTool && u.toolCallId && u.status) {
        if (isPendingToolStatus(u.status)) (s.pendingTools ??= new Set()).add(u.toolCallId)
        else s.pendingTools?.delete(u.toolCallId)
        syncTurnWait(s)
      }
      const index = isTool && u.toolCallId
        ? s.updates.findIndex(({ update }) => update?.toolCallId === u.toolCallId) : -1
      const previous = index >= 0 ? s.updates[index].update : undefined
      const stored = isTool ? { update: compactTool({ ...previous, ...u }) } : data
      if (u.sessionUpdate === 'tool_call_update' && u.toolCallId && index < 0) {
        const target = s.record.messages.findLast(message => message.tools?.some(tool => tool?.toolCallId === u.toolCallId))
        if (target) {
          const previous = target.tools.find(tool => tool?.toolCallId === u.toolCallId)
          const tool = compactTool({ ...previous, ...u })
          if (isDeepStrictEqual(tool, previous)) return
          target.tools = target.tools.map(row => row === previous ? tool : row)
          if (Array.isArray(target.steps)) target.steps = target.steps.map(step =>
            step?.kind === 'tool' && step.tool?.toolCallId === u.toolCallId ? { kind: 'tool', tool } : step)
          s.saveTimer ??= setTimeout(() => save(s), 750)
          if (isExecutionProgress(previous, tool)) {
            queueExecutionPreview(s, u.toolCallId, { message: target })
          } else {
            s.executionPreviews?.delete(u.toolCallId)
            publishMessage(s, target)
          }
          if (!s.busy && !hasPendingTools(s)) {
            scheduleRelease(s)
            broadcastGlobalStatus()
          }
          return
        }
      }
      if (hasDisplayActivity(u) && s.lastText && !s.afterActivity) {
        s.afterActivity = true
        if (!s.lastText.phase) {
          s.lastText.phase = 'commentary'
          publishMessage(s, s.lastText)
        }
      }
      if (index < 0) s.updates.push(stored)
      else s.updates[index] = stored
      if (!s.busy && hasDisplayActivity(u)) {
        const activity = finishActivity(s)
        if (activity) {
          s.saveTimer ??= setTimeout(() => save(s), 750)
          publishMessage(s, activity, true)
        }
        if (!hasPendingTools(s)) {
          scheduleRelease(s)
          broadcastGlobalStatus()
        }
        return
      }
      if (isExecutionProgress(previous, stored.update)) {
        queueExecutionPreview(s, u.toolCallId, stored)
      } else {
        if (isTool) s.executionPreviews?.delete(u.toolCallId)
        broadcast(s, type, stored)
      }
      return
    } else if (type === 'retry') {
      s.retryNotice = data
    } else if (type === 'permission') {
      s.retryNotice = null
      s.permissions.set(data.toolCall.toolCallId, data)
      syncTurnWait(s)
      if (s.record.requestId) taskState(s,'waiting')
      broadcastGlobalStatus()
    } else if (type === 'elicitation') {
      s.retryNotice = null
      s.elicitations.set(data.id, data)
      persistQuestionStep(s, data)
      syncTurnWait(s)
      if (s.record.requestId) taskState(s,'waiting')
      broadcastGlobalStatus()
    } else if (type === 'elicitation_resolved') {
      if (!s.elicitations.delete(data.id)) return
      updateQuestionStep(s, data.id, { status: 'cancelled' })
      syncTurnWait(s)
      if (s.record.requestId && !s.permissions.size && !s.elicitations.size) taskState(s,'running')
      broadcastGlobalStatus()
    }
    broadcast(s, type, data)
  }
  function localIdFor(engine, remoteId) {
    if (!remoteId) return undefined
    return [...sessions.values()].find(s=>s.record.engine===engine && s.record.remoteId===remoteId)?.record.id ?? nativeId(engine,remoteId)
  }
  function indexedParentId(record, entry) {
    if (!isPreviousNativeParent(record,entry)) return localIdFor(record.engine,entry?.nativeParent)
  }
  function sessionForNativeAlias(id) {
    if (!id?.startsWith('local-')) return
    for (const session of sessions.values()) {
      const record = session.record
      const previous = previousNativeIds(record)
      if (previous.length && (changeKey(record)===id || previous.some(remoteId=>nativeId(record.engine,remoteId)===id))) return session
    }
  }
  function agentList(s) {
    const children = [...sessions.values()].filter(child => child.record.parentId === s.record.id && child.record.requestId)
    const indexed = new Map((s.indexedAgents || []).map(agent=>[agent.agentId || agent.remoteId,agent]))
    const agents = (s.record.nativeAgents || []).map(agent=>{
      const remoteId = agent.id.replace(/^native:/,'')
      const history = indexed.get(remoteId)
      if (!history) return agent
      indexed.delete(remoteId)
      return {...history,...agent,sessionId:history.sessionId,kind:'native'}
    })
    return [...agents,...indexed.values(),...children.map(({record:r}) => ({
      id:r.id, sessionId:r.id, kind:'parallel', name:r.title, status:r.taskStatus, detail:r.taskDetail,
    }))]
  }
  const hasRunningIndexedAgents = s => Boolean(s.indexedAgents?.some(agent => agent.status === 'running' || agent.status === 'in_progress'))
  async function refreshIndexedAgents(s, refresh = false) {
    if (!s.record.remoteId || !catalog.children) return
    if (s.indexPending) return s.indexPending
    s.indexPending=(async()=>{
      const children=await catalog.children(s.record.engine,s.record.remoteId,refresh)
      const next=children.map(child=>({
        id:'native:'+(child.agentId || child.remoteId),agentId:child.agentId,remoteId:child.remoteId,sessionId:localIdFor(child.engine,child.remoteId) ?? child.id,
        kind:'native',name:child.title || child.remoteId,status:child.status || (child.engine === 'agy' ? 'unknown' : 'idle'),
        ...(Number.isFinite(child.createdAt) && child.createdAt > 0 ? { createdAt: child.createdAt } : {}),
      }))
      if(JSON.stringify(next)!==JSON.stringify(s.indexedAgents||[])) {
        s.indexedAgents=next
        broadcast(s,'agents',agentList(s))
      }
    })().finally(()=>{s.indexPending=null})
    return s.indexPending
  }
  function taskState(s,status,detail) {
    s.record.taskStatus=status
    s.record.taskDetail=detail
    save(s)
    const parent=sessions.get(s.record.parentId)
    if(parent) broadcast(parent,'agents',agentList(parent))
  }
  function sessionCapabilities(s) {
    const r = s.record
    const media = (s.adapter ? undefined : s.view?.capabilities) ?? r.capabilitiesMedia
    return {...media,readOnly:r.resumable===false || isArchived(r),
      parallel:r.resumable!==false && !r.parentId && r.messages.length>0,steer:typeof s.adapter?.steer === 'function'}
  }
  function snapshot(s) {
    const {id, engine, cwd, messages, options} = s.record
    const busy = s.busy && !s.configuringDshOption
    const title=displayTitle(s.record)
    const view=s.adapter ? undefined : s.view
    const updates=Array.isArray(view?.commands)
      ? [...s.updates.filter(item=>item.update?.sessionUpdate!=='available_commands_update'),{update:{sessionUpdate:'available_commands_update',availableCommands:view.commands}}]
      : s.updates
    const waitingForAgyCatalog = engine === 'agy' && !isDshProfile(engine,s.record.profileId) && !s.adapter && !isArchived(s.record) && s.record.resumable !== false
    let visibleOptions = waitingForAgyCatalog ? (options ?? []).filter(option => !['model','thought_level'].includes(option.category ?? option.id)) : view?.options ?? options
    if (!s.adapter && isDshProfile(engine,s.record.profileId)) {
      const profile=dshGateway.profiles(engine).find(item=>item.id===s.record.profileId)
      if (profile?.models.some(model=>model.id===s.record.dshModel)) {
        visibleOptions=visibleOptions?.map(option=>option.id==='model' ? {...option,currentValue:s.record.dshModel,
          options:profile.models.map(({id,...rest})=>({value:id,...rest}))} : option)
      }
    }
    return { id, engine, title, cwd, messages, nativeConflict:Boolean(s.nativeConflict), options:visibleOptions, account:sessionAccount(s,false), canFork:canFork(s.record) && !isArchived(s.record), historyNotice:s.record.historyNotice, createdAt:s.record.createdAt, updatedAt:s.record.updatedAt, archived:isArchived(s.record), metrics:s.record.metrics || {}, agents:agentList(s), parentId:s.record.parentId,
      ...(s.record.handoffFrom ? { handoffFrom: s.record.handoffFrom } : {}),
      ...(s.record.handoffContext ? { handoffContext: s.record.handoffContext } : {}),
      ...(s.record.pendingHandoff ? { pendingHandoff: s.record.pendingHandoff } : {}),
      ...(engine === 'agy' ? {reviewArtifacts:s.reviewArtifacts ??= reviewArtifacts(s.record)} : {}),
      ...(engine === 'agy' && s.steering?.echo ? {steering:s.steering.echo} : {}),
      ...(s.openError ? { error: s.openError, ...(s.openErrorCode ? { errorCode: s.openErrorCode } : {}) }
        : s.record.lastError ? { error: s.record.lastError } : {}),
      ...(busy && s.retryNotice ? { retry: s.retryNotice } : {}),
      capabilities:sessionCapabilities(s),
      busy, runStartedAt: busy ? (s.turnStartedAt ?? undefined) : undefined, permissions: [...s.permissions.values()], elicitations: [...s.elicitations.values()], updates, queue:s.record.queue, queuePaused:s.queuePaused }
  }
  function inspectForView(s, definition) {
    if (s.inspecting || s.switchingAccount || !s.record.remoteId || isDshProfile(s.record.engine,s.record.profileId)) return
    const {remoteId,cwd,profileId}=s.record
    s.inspecting=Promise.resolve().then(()=>definition.inspect({remoteId,cwd,signal:controller.signal,
      savedOptions:s.record.options,...accountLaunch(s.record,definition)})).then(view=>{
      if (view && sessions.get(s.record.id)===s && s.record.profileId===profileId && !s.adapter && !s.busy && !s.switchingAccount && !s.opening && s.clients.size) {
        s.view=view
        broadcast(s,'snapshot',snapshot(s))
      }
    }).catch(()=>{
      // A transcript can still be read if the native metadata service is unavailable.
    }).finally(()=>{s.inspecting=null})
  }
  async function restoreOptions(adapter, options, keepModelSelection = true) {
    for (const {id,currentValue,category} of options ?? []) {
      if (!keepModelSelection && (['model','thought_level'].includes(category ?? id) || ['reasoning_effort','dsh_title_model'].includes(id))) continue
      const option = adapter.options.find(option => option.id === id)
      if (!option || typeof currentValue !== 'string' || option.currentValue === currentValue) continue
      if (option.type === 'select' && Array.isArray(option.options) && !option.options.some(choice =>
        Array.isArray(choice?.options) ? choice.options.some(entry => entry?.value === currentValue) : choice?.value === currentValue)) continue
      await adapter.configure(id,currentValue)
    }
  }
  async function startAdapter(record, definition, launch, emitUpdate, nextProfileId) {
    const retainedHistory=hasSessionHistory(record)
    const newAgy=nextProfileId && record.engine==='agy' && !retainedHistory
    const resumeId=!newAgy && (retainedHistory || definition.resumeEmpty || definition.replayHistory) ? record.remoteId : undefined
    if (retainedHistory && !resumeId) throw reject(409,'The native conversation cannot be resumed with this account')
    const profileId=nextProfileId ?? sessionProfileId(record)
    const separateHistory=resumeId && record.engine==='agy' && agyHistoryProfileId(record)!==profileId
    const savedOptions=record.options
    let forkedForProvider = false
    const adapter=await startAccountAdapter(launch,record.id,async options=>{
      const params = {engine:record.engine,cwd:record.cwd,...options,signal:controller.signal,emit:emitUpdate,
        ...(nextProfileId ? {switchingAccount:true} : {})}
      try {
        return await definition.start({...params,resumeId,forkRecipe:record.forkRecipe,
          replayHistory:Boolean(record.imported && definition.replayHistory && !record.messages.length),
          ...(separateHistory ? {historyDirectory:agyHistoryDirectory(record,definition),
            runtimeDirectory:join(agyRuntimeRoot(record),'account-'+encodeURIComponent(profileId))} : {})})
      } catch (error) {
        const targetProvider = launch.dshProfile ? 'dsh-direct-chat' : launch.modelProvider
        const providerLocked = error.code==='codex_provider_locked' || (error.code==='codex_provider_missing' &&
          targetProvider && record.modelProvider && targetProvider!==record.modelProvider)
        if (!nextProfileId || !resumeId || record.engine!=='codex' || !providerLocked || !definition.fork) throw error
        forkedForProvider = true
        return definition.fork({...params,sourceId:resumeId})
      }
    })
    try {
      if ((nextProfileId && !adapter.id) || (resumeId && (forkedForProvider ? adapter.id===resumeId : adapter.id!==resumeId))) {
        throw reject(409,'The selected account could not continue this conversation')
      }
      if (record.remoteId || record.parentId || savedOptions?.length) {
        const keepModelSelection = !launch.dshProfile && !(nextProfileId && isDshProfile(record.engine,sessionProfileId(record)))
        await restoreOptions(adapter,savedOptions,keepModelSelection)
      }
      return adapter
    } catch (error) {
      record.options=savedOptions
      await Promise.resolve().then(()=>adapter.close()).catch(()=>{})
      throw error
    }
  }
  function adapterFields(adapter, definition) {
    return {remoteId:adapter.id,options:adapter.options,modelProvider:adapter.modelProvider,
      capabilitiesMedia:adapter.capabilities || {},composerCapabilitiesVersion:definition.composerVersion}
  }
  function dshAdapterFields(launch,adapter) {
    if (!launch.dshProfile) return {dshProfileName:undefined,dshModel:undefined,dshReasoningEffort:undefined}
    return {
      dshProfileName:dshGateway.profiles(launch.engine).find(item=>item.id===launch.dshProfile)?.name,
      dshModel:adapter.options.find(option=>option.id==='model')?.currentValue,
      dshReasoningEffort:adapter.getDshReasoningEffort(),
    }
  }
  async function configureDshOption(s,adapter,id,value) {
    const option = adapter.options.find(option=>option.id===id)
    if (!option?.options.some(choice=>choice.value===value)) {
      throw reject(409,id==='reasoning_effort' ? 'The selected dsh reasoning effort is unavailable' : 'The selected dsh model is unavailable')
    }
    if (option.currentValue===value) {
      rememberDshOption(s.record,id,value)
      return
    }
    let optionsChanged, mediaChanged
    try {
      await adapter.configure(id,value)
      requireWritable(s)
      const options = adapter.options
      const capabilitiesMedia = adapter.capabilities
      optionsChanged = !isDeepStrictEqual(s.record.options,options)
      mediaChanged = !isDeepStrictEqual(s.record.capabilitiesMedia,capabilitiesMedia)
      const next = {...s.record,options,capabilitiesMedia,...dshAdapterFields(s.adapterLaunch,adapter)}
      save(s,next)
      Object.assign(s.record,next)
      s.adapterLaunch = {...s.adapterLaunch,dshModel:next.dshModel,dshReasoningEffort:next.dshReasoningEffort,dshTitleModel:savedTitleModel(next.options)}
      rememberDshOption(next,id,value)
    } catch (error) {
      // A timed-out control request can still change Claude's model. Reopen with the saved selection.
      releaseNativeAdapter(s)
      await s.closing
      throw error
    }
    if (optionsChanged) broadcast(s,'options',s.record.options)
    if (mediaChanged) broadcast(s,'capabilities',sessionCapabilities(s))
  }
  async function switchAccount(s, profileId) {
    requireWritable(s)
    const r=s.record
    const account=sessionAccount(s)
    const key=changeKey(r)
    if (profileId===account.id) return
    if (!account.choices.some(choice=>choice.id===profileId)) throw reject(409,'This account cannot continue the conversation')
    if (!account.canSwitch) throw reject(409,'The session cannot change accounts right now')
    const definition=engines.get(r.engine)
    const launch=accountLaunch(r,definition,profileId,true)
    s.switchingAccount=profileId
    accountChanges.add(key)
    clearTimeout(s.idleTimer)
    let adapter, adopted=false
    try {
      if (r.engine==='agy' && !launch.dshProfile) {
        if (agySigningOut.has(profileId) || activeLogin('agy')?.profileId===profileId) {
          throw reject(409,'Finish signing in or out before switching accounts')
        }
        if (profileId!=='default' && definition.authStatus) {
          const auth=await profileAuthStatus(definition,profileId,launch.env)
          if (!auth?.authenticated) throw reject(409,'Sign in to the selected Antigravity account before switching')
        }
      }
      if (s.closing) await s.closing
      if (s.adapter) {
        const previous=s.adapter
        s.adapter=null
        await previous.close()
      }
      const events=[]
      adapter=await startAdapter(r,definition,launch,(type,data)=>{
        if (!adopted) events.push([type,data])
        else if (s.adapter===adapter) emit(s,type,data)
      },profileId)
      requirePresent(r.id,r)
      controller.signal.throwIfAborted()
      if (!isDeepStrictEqual(launch,accountLaunch(r,definition,profileId,true))) {
        throw reject(409,'The selected account changed while opening the conversation')
      }
      const next={...r,...adapterFields(adapter,definition),...dshAdapterFields(launch,adapter),profileId,capabilities:[],
        ...(r.engine==='agy' && hasSessionHistory(r) ? {agyHistoryProfileId:agyHistoryProfileId(r)} : {})}
      if (r.engine==='codex' && hasSessionHistory(r) && r.remoteId && r.remoteId!==adapter.id) {
        next.previousRemoteIds=[...new Set([...(r.previousRemoteIds ?? []),r.remoteId])]
        next.hasWebTurns=true
      }
      save(s,next,s.importViewOnly)
      Object.assign(r,next)
      s.importViewOnly=false
      s.adapter=adapter
      s.adapterLaunch=launch.dshProfile ? {...launch,dshModel:r.dshModel,dshReasoningEffort:r.dshReasoningEffort,dshTitleModel:savedTitleModel(r.options)} : launch
      s.view=undefined
      s.updates=[]
      adopted=true
      for (const [type,data] of events) {
        if (data?.update?.sessionUpdate!=='config_option_update') emit(s,type,data)
      }
      events.length=0
    } finally {
      if (adapter && !adopted) await Promise.resolve().then(()=>adapter.close()).catch(()=>{})
      s.switchingAccount=null
      accountChanges.delete(key)
      scheduleRelease(s)
      broadcast(s,'snapshot',snapshot(s))
    }
  }
  async function open(s) {
    requireWritable(s)
    clearTimeout(s.idleTimer)
    if (s.closing) await s.closing
    requireWritable(s)
    if (s.adapter) return s.adapter
    if (!s.opening) {
      s.openError = undefined
      s.openErrorCode = undefined
      s.opening = (async () => {
        const r = s.record
        const definition = engines.get(r.engine)
        if (!definition) throw reject(404,'Engine not configured')
        const launch=accountLaunch(r,definition)
        let adapter, starting=true
        try {
          adapter=await startAdapter(r,definition,launch,(type,data)=>{
            if (starting || s.adapter===adapter) emit(s,type,data)
          })
        } finally { starting=false }
        const next={...r,...adapterFields(adapter,definition),...(launch.dshProfile ? dshAdapterFields(launch,adapter) : {})}
        try {
          controller.signal.throwIfAborted()
          save(s,next)
        } catch (error) {
          await Promise.resolve().then(()=>adapter.close()).catch(()=>{})
          throw error
        }
        Object.assign(r,next)
        s.adapter = adapter
        s.adapterLaunch=launch.dshProfile ? {...launch,dshModel:r.dshModel,dshReasoningEffort:r.dshReasoningEffort,dshTitleModel:savedTitleModel(r.options)} : launch
        s.view = undefined
        s.openError = undefined
        s.openErrorCode = undefined
        return adapter
      })().finally(() => {
        s.opening = null
        broadcastGlobalStatus()
      })
    }
    return s.opening
  }
  function prepareTurn(record,text,files, { consumeHandoff = false } = {}) {
    const created = []
    const references = []
    const discard = () => {
      for (const path of created) rmSync(path,{force:true})
    }
    try {
      let directory
      const attachments = files.map(({name,type,mimeType,data}) => {
        const metadata = {name,type,mimeType}
        if (type === 'audio') return metadata
        const bytes = Buffer.from(data,'base64')
        if (type === 'image' && !imageType(bytes)) return metadata
        directory ??= mediaDirectory(record.id,true)
        metadata.previewId = randomUUID()
        const path = join(directory,attachmentFilename(metadata))
        const fd = openSync(path,'wx',0o600)
        created.push(path)
        try { writeFileSync(fd,bytes) } finally { closeSync(fd) }
        if (type === 'file') references.push({name,mimeType,path})
        return metadata
      })
      const basePrompt = formatFilePrompt(text, references)
      const prompt = consumeHandoff && record.pendingHandoff?.prompt
        ? composeHandoffPrompt(record.pendingHandoff.prompt, basePrompt)
        : basePrompt
      return { prompt, media:files.filter(file => file.type !== 'file'), discard,
        message:{role:'user',text,...(attachments.length ? {attachments} : {})} }
    } catch (error) {
      discard()
      throw error
    }
  }
  function saveUserMessage(s,message,item,steering = false,position = s.record.messages.length) {
    const record = s.record
    const now = Date.now()
    const next = {
      ...record,
      messages: [...record.messages.slice(0,position),item ? {...message,queueItemId:item.id} : message,...record.messages.slice(position)],
      title: record.messages.length || record.handoffFrom ? record.title : (message.text.trim() || message.attachments?.[0]?.name || record.engine).slice(0,80),
      updatedAt: now,
      lastUserPromptAt: now,
      metrics: record.metrics || {},
      lastError: steering ? record.lastError : undefined,
      ...(!steering && record.pendingHandoff ? { pendingHandoff: undefined } : {}),
      ...(item ? {queue:record.queue.filter(row=>row!==item)} : {}),
      ...(record.imported ? {hasWebTurns:true} : {}),
      ...(record.claudeTerminalTail ? {claudeTerminalTail:undefined} : {}),
      ...(record.nativeTailStart != null ? {nativeTailStart:undefined} : {}),
    }
    // Acknowledged steering already entered the engine, even if local persistence fails.
    if (steering) {
      Object.assign(record,next)
      s.importViewOnly = false
    }
    save(s,next,true)
    Object.assign(record,next)
    s.importViewOnly = false
    if (record.engine === 'agy') s.reviewArtifacts = reviewArtifacts(record)
    if (item) discardQueueFiles(s,item)
    if (!record.queue.length) s.queuePaused = false
  }
  function collectActivity(s, message) {
    const activity = foldTurnActivity(s.updates)
    if (activity.thought) message.thought = activity.thought
    if (activity.plan.length) message.plan = activity.plan
    if (activity.tools.length) message.tools = activity.tools
    if (activity.steps.length) message.steps = activity.steps
    s.updates = capabilityUpdates(s.updates)
    s.afterActivity = false
    return Boolean(message.thought || message.plan || message.tools)
  }
  function finishActivity(s) {
    const message = { role: 'assistant', text: '' }
    if (!collectActivity(s, message)) return
    s.record.messages.push(message)
    return message
  }
  function persistQuestionStep(s, data) {
    const message = { role: 'assistant', text: '' }
    collectActivity(s, message)
    const question = {
      id: data.id,
      message: data.message || '',
      mode: data.mode || 'form',
      ...(data.url ? { url: data.url } : {}),
      ...(data.kind === 'plan-review' ? { kind: data.kind, ...(data.planText ? { planText: data.planText } : {}) } : {}),
      ...(data.requestedSchema ? { requestedSchema: data.requestedSchema } : {}),
      status: 'pending',
    }
    message.steps = [...(message.steps || []), { kind: 'question', question }]
    s.record.messages.push(message)
    s.afterActivity = true
    publishMessage(s, message, true)
    save(s, s.record, true)
  }
  function updateQuestionStep(s, id, patch) {
    for (let i = s.record.messages.length - 1; i >= 0; i--) {
      const msg = s.record.messages[i]
      if (!Array.isArray(msg?.steps)) continue
      const idx = msg.steps.findIndex(step => step?.kind === 'question' && step.question?.id === id)
      if (idx < 0) continue
      const steps = msg.steps.slice()
      steps[idx] = { ...steps[idx], question: { ...steps[idx].question, ...patch } }
      const updated = { ...msg, steps }
      s.record.messages[i] = updated
      publishMessage(s, updated)
      save(s, s.record, true)
      return true
    }
    return false
  }
  function settlePendingQuestions(s, status) {
    let changed = false
    for (let i = 0; i < s.record.messages.length; i++) {
      const msg = s.record.messages[i]
      if (!Array.isArray(msg?.steps) || !msg.steps.some(st => st?.kind === 'question' && st.question?.status === 'pending')) continue
      const steps = msg.steps.map(st => st?.kind === 'question' && st.question?.status === 'pending'
        ? { ...st, question: { ...st.question, status } }
        : st)
      const updated = { ...msg, steps }
      s.record.messages[i] = updated
      publishMessage(s, updated)
      changed = true
    }
    return changed
  }
  function syncTurnWait(s) {
    if (s.startedAt == null) return
    const waiting = s.permissions.size > 0 || s.elicitations.size > 0 || (s.pendingTools?.size ?? 0) > 0
    if (waiting && s.waitStartedAt == null) {
      s.waitStartedAt = performance.now()
    } else if (!waiting && s.waitStartedAt != null) {
      s.waitMs = (s.waitMs || 0) + (performance.now() - s.waitStartedAt)
      s.waitStartedAt = null
    }
  }
  function runTurn(s,a,text,files,item) {
    const prepared = prepareTurn(s.record,text,files,{ consumeHandoff: true })
    try { saveUserMessage(s,prepared.message,item) }
    catch (error) { prepared.discard(); throw error }
    const turn = s.turn = { settling:false, userMessage:s.record.messages.at(-1) }
    s.lastText = null
    s.afterActivity = false
    s.startedAt = performance.now()
    s.turnStartedAt = s.turnStartedAt ?? Date.now()
    s.waitStartedAt = null
    s.waitMs = 0
    s.turnHasUsage = false
    s.unreadDone = false
    s.unreadError = false
    s.retryNotice = null
    if (s.record.requestId) taskState(s,'running')
    s.updates = [...(s.record.capabilities || [])]
    broadcast(s,'snapshot',snapshot(s))
    broadcastGlobalStatus()
    const finish = async (type, result) => {
      turn.settling = true
      const pendingSteer = s.steering
      if (pendingSteer) {
        await Promise.race([pendingSteer.promise.catch(()=>{}), pendingSteer.aborted])
        if (s.steering === pendingSteer && pendingSteer.cancelled) s.steering = null
      }
      s.pendingTools?.clear()
      s.permissions.clear()
      s.elicitations.clear()
      syncTurnWait(s)
      const turnMs = performance.now() - s.startedAt
      const genMs = Math.max(1, turnMs - (s.waitMs || 0))
      s.record.metrics.turnMs = turnMs
      if (s.turnHasUsage && s.record.metrics.outputTokens !== undefined) {
        s.record.metrics.tps = Math.round(s.record.metrics.outputTokens / (genMs / 1000) * 10) / 10
      }
      broadcast(s,'metrics',s.record.metrics)
      s.startedAt = null
      s.turnStartedAt = null
      s.record.updatedAt = Date.now()
      if (s.record.requestId) taskState(s,type==='error'?'failed':result?.stopReason==='cancelled'?'cancelled':'completed',
        type==='error'?result.message:s.lastText?.text.slice(0,400))
      s.busy = false
      s.retryNotice = null
      s.turn = null
      s.permissions.clear()
      s.elicitations.clear()
      settlePendingQuestions(s, result?.stopReason === 'cancelled' ? 'cancelled' : 'interrupted')
      finishActivity(s)
      if (!s.clients.size && !isChildSession(s.record)) {
        if (type === 'error') s.unreadError = true
        else if (result?.stopReason !== 'cancelled') s.unreadDone = true
      }
      s.record.remoteId = a.id
      s.record.options = a.options
      if (type === 'error') s.record.lastError = typeof result?.message === 'string' && result.message ? result.message : 'Request failed'
      else if (turn.steerError) s.record.lastError = turn.steerError
      else delete s.record.lastError
      if (s.record.engine === 'agy') {
        s.reviewArtifacts = reviewArtifacts(s.record)
        void refreshIndexedAgents(s, true).catch(() => {})
      }
      save(s)
      if (type === 'error') {
        s.queuePaused = Boolean(s.record.queue.length)
        s.adapter = null
        s.closing = Promise.resolve(a.close()).catch(() => {}).finally(() => { s.closing = null })
      }
      const completed = type === 'done' && result?.stopReason !== 'cancelled' && !isChildSession(s.record)
        ? { id: s.record.id, at: s.record.updatedAt } : undefined
      broadcast(s,'snapshot',snapshot(s))
      broadcast(s,type,result)
      broadcastGlobalStatus(completed ? { completed } : undefined)
      scheduleRelease(s)
      drainQueue(s)
    }
    Promise.resolve().then(() => a.prompt(prepared.prompt,prepared.media))
      .then(result => finish('done',result || {}), err => finish('error',{message:err.message}))
      .catch(error=>queueFailure(s,error))
  }
  function requireWritable(s) {
    requirePresent(s.record.id,s.record)
    if (accountChanges.has(changeKey(s.record))) throw reject(409,'Session account change in progress')
    if (s.record.engine === 'agy' && agySigningOut.has(sessionProfileId(s.record))) {
      throw reject(409, 'This account is signing out')
    }
    if (isArchived(s.record) || archiveChanges.has(changeKey(s.record))) {
      throw reject(409,'Restore the session or finish the archive operation before continuing')
    }
    if (s.record.resumable===false) throw reject(409,'Read-only subagent transcript')
    if (controller.signal.aborted) throw reject(503,'Direct Chat is shutting down')
  }
  function queueFile(s,item,create = false) {
    const directory = mediaDirectory(s.record.id,create)
    if (!directory || !nativeUuid.test(item.id)) throw reject(409,'Queued attachments are unavailable')
    return join(directory,'queued-'+item.id+'.json')
  }
  function discardQueueFiles(s,item) {
    if (!item.attachments?.length) return
    try { rmSync(queueFile(s,item),{force:true}) } catch {}
  }
  function queuedFiles(s,item) {
    if (!item.attachments?.length) return []
    const fd = openSync(queueFile(s,item),constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.size > bodyLimit) throw reject(409,'Queued attachments are unavailable')
      const files = JSON.parse(readFileSync(fd,'utf8'))
      if (!Array.isArray(files)) throw reject(409,'Queued attachments are unavailable')
      return files
    } finally { closeSync(fd) }
  }
  function sendQueuedImage(res,s,itemId,indexParam) {
    const index = Number(indexParam)
    const item = s?.record.queue.find(row=>row.id===itemId)
    const attachment = Number.isSafeInteger(index) && index >= 0 && String(index) === indexParam
      ? item?.attachments?.[index] : undefined
    if (attachment?.type !== 'image') throw reject(404,'Queued image not found')
    let file
    try { file = queuedFiles(s,item)[index] }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
      throw reject(404,'Queued image not found')
    }
    if (file?.type !== attachment.type || file.mimeType !== attachment.mimeType || typeof file.data !== 'string') {
      throw reject(404,'Queued image not found')
    }
    const bytes = Buffer.from(file.data,'base64')
    if (bytes.length > attachmentLimit) throw reject(413,'Attachments exceed 8 MiB')
    const mimeType = imageType(bytes)
    if (!mimeType || mimeType !== attachment.mimeType) throw reject(415,'Unsupported queued image format')
    res.writeHead(200,{
      'Content-Type':mimeType, 'Content-Length':bytes.length,
      'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
    })
    res.end(bytes)
  }
  function replaceQueue(s,queue) {
    save(s,{...s.record,queue},true)
    s.record.queue = queue
    if (!queue.length) s.queuePaused = false
  }
  function queueFailure(s,error) {
    if (s.turn?.settling) {
      s.busy = false
      s.retryNotice = null
      s.turn = null
    }
    const message = typeof error?.message === 'string' && error.message ? error.message : 'Request failed'
    s.record.lastError = message
    if (!s.clients.size && !isChildSession(s.record)) s.unreadError = true
    s.queuePaused = Boolean(s.record.queue.length)
    try { save(s) }
    catch { /* Storage failures must leave the queue paused and the original error visible. */ }
    broadcast(s,'snapshot',snapshot(s))
    broadcast(s,'error',{message})
    broadcastGlobalStatus()
    scheduleRelease(s)
  }
  async function enqueue(s,text,files,clientRequestId) {
    await engines.get(s.record.engine)?.resolvePrompt?.({text,attachmentCount:files.length})
    requireWritable(s)
    if (s.forking) throw reject(409,'Session is busy')
    const item = {id:randomUUID(),text,...(clientRequestId ? {clientRequestId} : {}),...(files.length ? {
      attachments:files.map(({name,type,mimeType,data})=>({name,type,mimeType,bytes:Buffer.byteLength(data,'base64')})),
    } : {})}
    let payload
    try {
      if (files.length) {
        const fd = openSync(queueFile(s,item,true),'wx',0o600)
        payload = true
        try { writeFileSync(fd,JSON.stringify(files)) } finally { closeSync(fd) }
      }
      replaceQueue(s,[...s.record.queue,item])
    } catch (error) {
      if (payload) discardQueueFiles(s,item)
      throw error
    }
    drainQueue(s)
    broadcast(s,'snapshot',snapshot(s))
  }
  function pendingQueueItem(s,id) {
    const item = s.record.queue.find(row=>row.id===id)
    if (!item) {
      const enteredChat = typeof id === 'string' && s.record.messages.some(message=>message.queueItemId===id)
      throw Object.assign(reject(404,'Queued message is no longer pending'),{code:enteredChat ? 'queue_entered_chat' : 'queue_no_longer_pending'})
    }
    if (s.starting?.item===item || s.steering?.items.has(item)) throw Object.assign(reject(409,'Queued message is being sent'),{code:'queue_sending'})
    return item
  }
  async function editQueueItem(s,item,text) {
    if (item.attachments?.length) throw reject(409,'Only queued messages without attachments can be edited')
    await engines.get(s.record.engine)?.resolvePrompt?.({text,attachmentCount:0,adapter:s.adapter})
    requireWritable(s)
    if (pendingQueueItem(s,item.id)!==item) throw reject(409,'Queued message changed while it was being edited')
    replaceQueue(s,s.record.queue.map(row=>row===item ? {...item,text} : row))
    broadcast(s,'snapshot',snapshot(s))
  }
  async function startPrompt(s,text,files,item) {
    const starting = {item,cancelled:false}
    s.starting = starting
    s.busy = true
    s.turnStartedAt = Date.now()
    s.unreadDone = false
    s.unreadError = false
    broadcastGlobalStatus()
    try {
      const provider = engines.get(s.record.engine)
      if (!item) await provider?.resolvePrompt?.({text,attachmentCount:files.length})
      const a = await open(s)
      if (item) files = attachmentsFor(queuedFiles(s,item),a.capabilities)
      else if (s.adapterLaunch?.dshProfile && files.some(file=>file.type==='image')) files = attachmentsFor(files,a.capabilities)
      await provider?.resolvePrompt?.({text,attachmentCount:files.length,adapter:a})
      requireWritable(s)
      if (starting.cancelled) throw reject(409,'Turn was stopped before it started')
      runTurn(s,a,text,files,item)
    } catch (error) {
      s.busy = false
      s.turnStartedAt = null
      broadcastGlobalStatus()
      scheduleRelease(s)
      throw error
    } finally {
      s.starting = null
    }
  }
  function drainQueue(s) {
    const [item] = s.record.queue
    if (!item || s.queuePaused || s.busy || s.forking || s.cancelling || controller.signal.aborted ||
        isArchived(s.record) || archiveChanges.has(changeKey(s.record))) return
    void startPrompt(s,item.text,[],item).catch(error=>queueFailure(s,error))
  }
  function steer(s,entries,pauseOnFailure = false) {
    const a = s.adapter
    const turn = s.turn
    if (!turn || turn.settling || s.cancelling || typeof a?.steer !== 'function') {
      throw reject(409,'Current turn does not accept steering')
    }
    if (s.steering) throw reject(409,'Steering is in progress')
    const dispatched = Promise.withResolvers()
    dispatched.promise.catch(()=>{})
    const aborted = Promise.withResolvers()
    const pending = {
      items:new Set(entries.map(entry=>entry.item).filter(Boolean)),
      dispatched:dispatched.promise,
      aborted:aborted.promise,
      abort:aborted.resolve,
    }
    s.steering = pending
    let didDispatch = false
    pending.promise = Promise.resolve().then(async()=>{
      for (const {text,files,item} of entries) {
        const attachments = item ? attachmentsFor(queuedFiles(s,item),a.capabilities) : files
        const command = await engines.get(s.record.engine)?.resolvePrompt?.({text,attachmentCount:attachments.length,adapter:a})
        requireWritable(s)
        if (s.turn!==turn || turn.settling || pending.cancelled || command) {
          throw reject(409,'Current turn does not accept steering')
        }
        const prepared = prepareTurn(s.record,text,attachments)
        const boundary = () => {
          finishActivity(s)
          s.lastText = null
          s.afterActivity = false
          return s.record.messages.length
        }
        // Without a native echo, keep the dispatch position until ACP acknowledges.
        const dispatch = s.record.engine === 'agy' ? boundary() : undefined
        let recorded = false
        const commit = position => {
          if (recorded || (pending.cancelled && s.turn !== turn)) return
          recorded = true
          if (pending.echo) {
            if (item && Array.isArray(pending.echo.ids)) {
              const remaining = pending.echo.ids.filter(id => id !== item.id)
              pending.echo = remaining.length ? { ids: remaining } : null
            } else {
              pending.echo = null
            }
          }
          saveUserMessage(s,prepared.message,item,true,position)
          broadcast(s,'snapshot',snapshot(s))
        }
        try {
          let attempt
          try {
            attempt = Promise.resolve(a.steer(prepared.prompt,prepared.media,() => commit(boundary())))
          } catch (error) {
            attempt = Promise.reject(error)
          }
          if (!didDispatch) {
            didDispatch = true
            if (s.record.engine === 'agy') {
              pending.echo = item
                ? { ids: entries.map(entry => entry.item.id) }
                : {
                    text: prepared.message.text || (prepared.message.attachments ?? []).map(file => file.name).join(', '),
                    start: dispatch ?? s.record.messages.length,
                  }
              // Allow synchronous pre-dispatch rejections inside a.steer() to reject the HTTP request directly.
              await Promise.race([attempt, Promise.resolve()])
              broadcast(s,'snapshot',snapshot(s))
            }
            dispatched.resolve()
          }
          await attempt
        } catch (error) {
          if (recorded) continue
          prepared.discard()
          if (item && !error.status) s.queuePaused = true
          throw error
        }
        if (!recorded) commit(dispatch ?? boundary())
      }
      dispatched.resolve()
    }).catch(error=>{
      dispatched.reject(error)
      if (pauseOnFailure && s.record.queue.some(item=>pending.items.has(item))) s.queuePaused = true
      if (didDispatch && s.record.engine === 'agy' && !pending.cancelled && !s.cancelling) {
        const message = typeof error?.message === 'string' && error.message ? error.message : 'Request failed'
        turn.steerError = message
        s.record.lastError = message
        try { save(s) } catch {}
      }
      throw error
    }).finally(()=>{
      if (s.steering === pending) s.steering = null
      broadcast(s,'snapshot',snapshot(s))
    })
    return pending
  }
  async function runSteer(s,entries,pauseOnFailure = false) {
    const pending = steer(s,entries,pauseOnFailure)
    if (s.record.engine !== 'agy') return await pending.promise
    // AGY ACP holds a second session/prompt until turn completion; return after dispatch so new prompts can still queue.
    pending.promise.catch(()=>{})
    return await pending.dispatched
  }
  async function cancelTurn(s) {
    if (s.starting) {
      s.starting.cancelled = true
    } else if (s.record.requestId && s.busy && !s.adapter && s.opening) {
      taskState(s,'cancelled')
    } else if (s.cancelling) {
      await s.cancelling
    } else if (s.turn && !s.turn.settling) {
      if (s.steering) s.steering.cancelled = true
      s.cancelling = Promise.resolve().then(()=>s.adapter?.cancel())
      try { await s.cancelling }
      finally {
        s.cancelling = null
        scheduleRelease(s)
        drainQueue(s)
      }
    } else if (s.turn?.settling && s.steering) {
      s.steering.cancelled = true
      s.steering.abort()
      s.cancelling = Promise.resolve().then(()=>s.adapter?.cancel())
      try { await s.cancelling }
      finally {
        s.cancelling = null
        scheduleRelease(s)
        drainQueue(s)
      }
    }
  }
  async function listRows() {
    const native = await catalog.list()
    const cached = []
    const activeKeys = new Set()
    for (const s of sessions.values()) {
      const r=s.record
      cached.push(r)
      if (!activeSession(s)) continue
      activeKeys.add(changeKey(r))
      if (r.parentId) {
        activeKeys.add(r.parentId)
        const parent=sessions.get(r.parentId)?.record
        if (parent) activeKeys.add(changeKey(parent))
      }
    }
    const entries = visibleRecords(cached,native)
    const rows=[]
    for(const r of entries) {
      const key=changeKey(r)
      if(!engines.has(r.engine) || deleted.has(r.id) || deleted.has(key)) continue
      const indexed = indexedRecord(r,native)
      // A running adapter and its terminal transcript can have different local IDs.
      if(isChild(r,indexed)) continue
      const provider=await deleteProvider(r,indexed)
      if(deleted.has(r.id) || deleted.has(key)) continue
      const canDelete=Boolean(provider && !deleting.has(key) && !archiveChanges.has(key) &&
        !activeKeys.has(r.id) && !activeKeys.has(key))
      const renaming=renameMode(r,indexed)
      rows.push({id:r.id,engine:r.engine,title:displayTitle(r,indexed),pinned:Boolean(preferences.get(r.id)?.pinnedAt),pinnedAt:preferences.get(r.id)?.pinnedAt,canFork:canFork(r) && !sessions.get(r.id)?.busy,cwd:r.cwd,origin:r.id.startsWith('local-')?'terminal':'web',
        ...(agyForkUnavailable(r) ? {forkUnavailableReason:'agy-acp'} : {}),
        isChild:false, readOnly:r.resumable===false || indexed?.resumable===false,
        actions:{delete:canDelete,rename:renaming!=='unsupported'}, renameMode:renaming,
        archiveMode:archiveMode(r,indexed), canNativeArchive:supportsNativeArchive(r), archived:isArchived(r,indexed), createdAt:r.createdAt ?? indexed?.createdAt,
        updatedAt:Math.max(r.updatedAt || 0,indexed?.updatedAt || 0) || r.createdAt || 0})
    }
    return rows.sort((a,b)=>b.updatedAt-a.updatedAt)
  }
  async function loadMissingMetrics(session, entry) {
    if (!entry || session.record.remoteId!==entry.remoteId || session.busy ||
        session.metricsSourceModified === entry.updatedAt) return
    session.metricsSourceModified=entry.updatedAt
    const version=session.record.updatedAt
    const metrics=await catalog.metrics(entry)
    if (metrics && !session.busy && session.record.remoteId===entry.remoteId && version===session.record.updatedAt) {
      // Older saved snapshots predate context reporting. Preserve the live counters.
      const current=session.record.metrics || {}
      if (!Object.keys(current).length) { session.record.metrics=metrics; return }
      if (metrics.sessionTokens && !current.sessionTokens) current.sessionTokens = metrics.sessionTokens
      if (['inputTokens','outputTokens'].every(key =>
        current[key]===undefined || metrics[key]===undefined || current[key]===metrics[key])) {
        if (current.contextUsed===undefined && metrics.contextUsed!==undefined) {
          current.contextUsed=metrics.contextUsed
          if (metrics.contextEstimated) current.contextEstimated=true
        }
        for (const key of ['contextSize','reasoningTokens']) {
          if (current[key]===undefined && metrics[key]!==undefined) current[key]=metrics[key]
        }
      }
    }
  }
  async function repairHistory(session, entry) {
    const record = session.record
    if (session.busy || session.opening || !['agy', 'claude', 'codex'].includes(record.engine)) return
    const version = transcriptVersion(record.engine)
    if ((record.transcriptVersion ?? 0) >= version) return
    if (record.engine !== 'agy' && !record.messages.some(message => message.tools?.length ||
        message.steps?.some(step => step?.kind === 'tool'))) return
    const historyProfile = record.engine === 'agy' ? agyHistoryProfileId(record) : undefined
    if (!entry && historyProfile && historyProfile !== 'default' && nativeUuid.test(record.remoteId)) {
      try {
        const directory = agyHistoryDirectory(record, engines.get('agy'))
        entry = { engine: 'agy', remoteId: record.remoteId, file: join(directory, 'conversation_summaries.db') }
      } catch { return }
    }
    if (!entry) return
    session.historyRepair ??= (async () => {
      const native = await catalog.messages(entry).catch(() => [])
      requirePresent(record.id, record)
      if (!native.length || session.busy || session.opening || session.record !== record ||
          record.remoteId !== entry.remoteId || (historyProfile && historyProfile !== agyHistoryProfileId(record))) return
      if (entry.engine === 'codex' && record.imported && record.hasWebTurns && (record.transcriptVersion ?? 0) < 8) {
        restoreImportedCodexToolOrder(record.messages, native)
      }
      if (record.engine === 'agy') restoreAgySteeringOrder(record.messages, compactMessages(native))
      restoreCommandExecutions(record.messages, native, record.engine)
      record.transcriptVersion = version
      save(session)
    })().finally(() => { session.historyRepair = undefined })
    await session.historyRepair
  }
  async function lookup(id, refreshBeforePrompt = false) {
    const existing=sessions.get(id) ?? sessionForNativeAlias(id)
    id=existing?.record.id ?? id
    if (existing?.switchingAccount) return existing
    const force = Boolean(refreshBeforePrompt && existing?.record.messages.length &&
      ['codex', 'agy'].includes(existing.record.engine) && !nativeSyncBusy(existing))
    const isolatedAgyHistory = existing?.record.engine === 'agy' && agyHistoryProfileId(existing.record) !== 'default'
    if (!id?.startsWith('local-') || existing?.busy || existing?.adapter || existing?.opening || isolatedAgyHistory) {
      if (existing?.record.remoteId) {
        const r=existing.record
        const entry=await nativeEntryFor(r, force)
        if (entry && entry.remoteId!==r.remoteId) return existing
        if (!(await syncImportedFromEntry(existing,entry,force))) {
          await repairHistory(existing,entry)
        }
        if (!r.parentId) {
          await loadMissingMetrics(existing,entry)
          requirePresent(id,r)
          if (entry && entry.remoteId!==r.remoteId) return existing
          syncArchived(r,entry)
          const nativeParentId=indexedParentId(r,entry)
          if(nativeParentId) r.parentId=nativeParentId
          else if(entry?.nativeTitle) setNativeTitle(existing,entry.nativeTitle)
        }
      }
      return existing
    }
    const entry=existing ? await nativeEntryFor(existing.record, force) : (await catalog.list()).get(id) ?? (await catalog.list(true)).get(id)
    requirePresent(id,entry ?? existing?.record)
    if (!entry || (existing && entry.remoteId!==existing.record.remoteId)) return existing
    const version = transcriptVersion(entry.engine)
    if(existing && (existing.record.hasWebTurns ||
      (existing.record.sourceModified >= entry.updatedAt && existing.record.transcriptVersion === version))) {
      if (!(await syncImportedFromEntry(existing,entry,force))) await repairHistory(existing,entry)
      await loadMissingMetrics(existing,entry)
      requirePresent(id,entry)
      if (entry.remoteId!==existing.record.remoteId) return existing
      existing.record.parentId=indexedParentId(existing.record,entry) ?? existing.record.parentId
      syncArchived(existing.record,entry)
      existing.record.resumable=entry.resumable
      if(!existing.record.parentId) setNativeTitle(existing,entry.nativeTitle)
      return existing
    }
    const messages=compactMessages(await catalog.messages(entry))
    const metrics=await catalog.metrics(entry)
    requirePresent(id,entry)
    const record={
      ...(metrics ? {metrics} : {}),
      id, remoteId:entry.remoteId, engine:entry.engine, cwd:entry.cwd, title:entry.title, nativeTitle:entry.nativeTitle,
      createdAt:entry.createdAt, archived:entry.archived, resumable:entry.resumable, updatedAt:entry.updatedAt, sourceModified:entry.updatedAt, imported:true,
      transcriptVersion:version,
      ...(entry.modelProvider ? {modelProvider:entry.modelProvider} : {}),
      parentId:indexedParentId(existing?.record ?? entry,entry),
      historyNotice:messages.length ? undefined : '本机索引没有可显示的历史消息。',
    }
    const session=sessions.get(id)
    if(session) {
      if (!session.busy && !session.adapter && !session.opening && !session.switchingAccount &&
          session.record.remoteId===entry.remoteId) {
        if (!messages.length && session.record.messages.length) return session
        if (!metrics && session.importViewOnly && entry.updatedAt > session.record.sourceModified) session.record.metrics={}
        const upgraded = session.record.transcriptVersion !== version
        Object.assign(session.record,record)
        if (messages.length) {
          session.record.messages=messages
          if (upgraded) save(session)
        }
      }
      return session
    }
    const imported=attach({...record,messages,options:[]})
    imported.metricsSourceModified=entry.updatedAt
    imported.importViewOnly=true
    return imported
  }
  async function forkSession(source) {
    requireWritable(source)
    const record = source.record
    const agyForkHelp='Antigravity ACP has not reported fork support. Open the conversation in the Antigravity terminal and run /fork.'
    if (!canFork(record)) throw reject(409,agyForkUnavailable(record) ? agyForkHelp
      : 'This engine cannot fork this session')
    if (activeSession(source)) throw reject(409,'Session is busy')
    source.forking=true
    const id=randomUUID()
    const now=Date.now()
    let media
    let fork
    let adapter
    try {
      const originalMedia=mediaDirectory(record.id)
      if (originalMedia) {
        const filenames=new Set(record.messages.flatMap(message=>message.attachments || []).map(attachmentFilename).filter(Boolean))
        for (const filename of filenames) {
          const original=join(originalMedia,filename)
          const stat=lstatSync(original,{throwIfNoEntry:false})
          if (!stat) continue
          if (!stat.isFile()) throw reject(403,'Attachment storage is not accessible')
          if (!media) {
            const target=join(mediaRoot,id)
            mkdirSync(target,{mode:0o700})
            media=target
          }
          copyFileSync(original,join(media,filename),constants.COPYFILE_EXCL)
        }
      }
      const definition=engines.get(record.engine)
      const events=[]
      const launch=accountLaunch(record,definition)
      const profileId=sessionProfileId(record)
      const historyProfile=record.engine==='agy' ? agyHistoryProfileId(record) : undefined
      const separateHistory=historyProfile && historyProfile!==profileId
      adapter=await startAccountAdapter(launch,id,options=>definition.fork({
        sourceId:record.remoteId,sourceRecipe:record.forkRecipe,cwd:record.cwd,signal:controller.signal,...options,
        ...(separateHistory ? {historyDirectory:agyHistoryDirectory(record,definition),
          runtimeDirectory:join(agyRuntimeRoot(record),'account-'+encodeURIComponent(profileId))} : {}),
        emit:(type,data)=>{
          if (!fork) events.push([type,data])
          else if (fork.adapter===adapter) emit(fork,type,data)
        },
      }))
      if (!adapter?.id || adapter.id===record.remoteId) throw reject(502,'Engine did not return an independent session')
      await restoreOptions(adapter,record.options,!launch.dshProfile)
      fork=attach({id,remoteId:adapter.id,engine:record.engine,profileId,...dshAdapterFields(launch,adapter),modelProvider:adapter.modelProvider,cwd:record.cwd,
        ...(separateHistory ? {agyHistoryProfileId:historyProfile} : {}),
        forkedFrom:record.id,forkRecipe:adapter.forkRecipe,title:forkTitle(record),messages:structuredClone(record.messages),
        options:adapter.options ?? [],capabilitiesMedia:adapter.capabilities ?? {},createdAt:now,updatedAt:now})
      fork.adapter=adapter
      fork.adapterLaunch=accountLaunch(fork.record,definition)
      for(const [type,data] of events) emit(fork,type,data)
      save(fork)
      scheduleRelease(fork)
      return id
    } catch(error) {
      sessions.delete(id)
      if (media) rmSync(media,{recursive:true,force:true})
      if(adapter) await Promise.resolve(adapter.close()).catch(()=>{})
      if (record.engine==='agy' && error.code==='AGY_FORK_UNAVAILABLE') {
        record.capabilitiesMedia={...record.capabilitiesMedia,fork:false}
        source.forking=false
        save(source)
        broadcast(source,'snapshot',snapshot(source))
        throw reject(409,agyForkHelp)
      }
      throw error
    } finally { source.forking=false }
  }
  function parallel(s,data) {
    if(s.record.parentId || !s.record.messages.length) throw reject(400,'Open a primary conversation first')
    if (!Array.isArray(data.tasks) || data.tasks.length<1 || data.tasks.length>4) throw reject(400,'Provide one to four tasks')
    const tasks=data.tasks.map(value=>textField(value,'task').trim())
    if(tasks.some(task=>task.length>16000)) throw reject(400,'Task exceeds 16000 characters')
    const siblings=[...sessions.values()].filter(child=>child.record.parentId===s.record.id)
    const requestId = data.requestId === undefined ? randomUUID() : textField(data.requestId,'requestId')
    if (requestId.length>128) throw reject(400,'Invalid request ID')
    if(siblings.some(child=>child.record.requestId===requestId)) return
    if (siblings.filter(child=>activeTask(child.record.taskStatus)).length+tasks.length>4) throw reject(409,'Up to four tasks may run concurrently')
    const children=tasks.map(task=>{
      const child=attach({id:randomUUID(),engine:s.record.engine,profileId:s.record.profileId,dshProfileName:s.record.dshProfileName,dshModel:s.record.dshModel,dshReasoningEffort:s.record.dshReasoningEffort,cwd:s.record.cwd,title:task.slice(0,80),messages:[],options:structuredClone(s.record.options),parentId:s.record.id,requestId,taskStatus:'queued',createdAt:Date.now(),updatedAt:Date.now()})
      child.busy=true
      save(child)
      return child
    })
    broadcast(s,'agents',agentList(s))
    children.forEach((child,index)=>{
      open(child).then(adapter=>{
        if (child.record.taskStatus==='cancelled') {
          child.busy=false
          broadcast(child,'snapshot',snapshot(child))
          scheduleRelease(child)
        } else runTurn(child,adapter,tasks[index],[])
      }).catch(error=>{
        child.busy=false
        taskState(child,'failed',error.message)
        broadcast(child,'error',{message:error.message})
      })
    })
  }
  async function handle(req, res) {
    const admission = ctx.connection.admit(req)
    const denial = admission.rejection ?? (admission.peer?.principal.kind === 'owner' ? undefined : 403)
    if (denial !== undefined) { res.writeHead(denial); res.end(); return }
    await engines.ready
    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname
    if (path === '/api/direct-chat/engines' && req.method === 'GET') {
      const checks = engines.list()
        .filter(provider => provider.cliInfo && !engineAdmin.get(provider.id)?.checkedAt)
        .map(provider => inspectEngineAdmin(provider))
      if (engines.list().some(provider=>supportsDsh(provider.id))) checks.push(dshGateway.refresh().catch(()=>{}))
      await Promise.all(checks)
      const agy = engines.get('agy')
      if (agy?.authStatus && agy.readOAuthAccount) await profileAuthStatus(agy, 'default').catch(() => {})
      return json(res, 200, {
        engines: engines.list().map(provider => {
          const { id, label, meta, capabilities, updateCli, checkUpdate, cliInfo, logoutCli, loginSpec, loginCommand }=provider
          const admin = engineAdmin.get(id)
          const profiles=engineProfiles(id)
          const available=sessionProfiles(provider,profiles)
          const defaultProfileId=availableDefaultProfileId(id,profiles.defaultProfileId,available)
          const defaultDsh=available.find(item=>item.id===defaultProfileId && item.kind==='dsh' && !item.disabled)
          if (defaultDsh) dshGateway.warm(id, defaultDsh.id, dshDefaults(defaultDsh).dshModel)
          const { pending: _pending, authProfileId, authenticated, account, authLabel, authIdentity: _authIdentity, loginCommand: activeLoginCommand, ...status } = admin || {}
          if (authProfileId === defaultProfileId) {
            Object.assign(status, { authenticated, account, authLabel, loginCommand: activeLoginCommand })
          }
          return {
            id, label,
            ...(meta ? { meta } : {}),
            ...(capabilities ? { capabilities } : {}),
            canCheckUpdate: Boolean(checkUpdate || cliInfo),
            canUpdate: Boolean(updateCli),
            canLogout: Boolean(logoutCli),
            canLogin: Boolean(loginSpec),
            canMultiOAuth: Boolean(loginSpec?.multiOAuth),
            ...(loginCommand ? { loginCommand } : {}),
            defaultProfileId,
            profiles:available.map(item=>{
              const account=sessionProfileIdentity(provider,item)
              const defaultModelId=item.kind==='dsh' && item.models.find(model=>model.id===item.defaults?.model)?.id
              const override=item.kind==='dsh' ? profiles.overrides?.[item.id] : undefined
              return {id:item.id,name:sessionProfileName(provider,item,account),kind:item.kind,...(account ? {account} : {}),
                ...(item.disabled ? {disabled:true} : {}),
                ...(item.kind==='dsh' ? {provider:item.provider,models:item.models,
                  ...(defaultModelId ? {defaultModelId} : {}),
                  ...(override?.routePolicy ? {routePolicy:override.routePolicy} : {}),
                  ...(override?.baseUrl ? {baseUrl:override.baseUrl} : {}),
                  ...(override?.authStyle ? {authStyle:override.authStyle} : {})} : {})}
            }),
            ...(admin ? { status } : {}),
          }
        }),
      })
    }
    if (path.startsWith('/api/direct-chat/engines/')) {
      const [engineId, op, arg1, arg2] = path.slice('/api/direct-chat/engines/'.length).split('/')
      if (!engineId || !op) throw reject(404, 'Unknown endpoint')
      const provider = engineId === 'all' ? undefined : engines.get(engineId)
      if (op === 'login') {
        if (engineId === 'all' && arg1 === 'active' && !arg2 && req.method === 'GET') {
          const job = activeLogin()
          return json(res, 200, { login: job ? loginDetails(job) : null })
        }
        if (!provider) throw reject(404, 'Unknown engine')
        if (arg1 === 'start' && !arg2 && req.method === 'POST') {
          return json(res, 200, startEngineLogin(provider, await body(req)))
        }
        if (arg1 && !arg2 && req.method === 'GET') {
          const job = loginJobs.get(arg1)
          if (!job || job.engineId !== engineId) throw reject(404, 'Unknown login session')
          return json(res, 200, loginDetails(job))
        }
        if (arg1 && arg2 === 'code' && req.method === 'POST') {
          const job = loginJobs.get(arg1)
          if (!job || job.engineId !== engineId) throw reject(404, 'Unknown login session')
          const data = await body(req)
          const code = textField(data?.code, 'code').trim()
          if (/[\r\n]/.test(code) || code.length > 8192) throw reject(400, 'Invalid authorization code')
          const awaitingCode = job.status === 'waiting_auth' || (engineId !== 'agy' && job.status === 'waiting_url')
          if (!awaitingCode || !job.needsCode || !job.child.stdin?.writable) {
            throw reject(409, 'This sign-in is no longer waiting for an authorization code')
          }
          if (engineId === 'agy' && /^https?:/i.test(code)) {
            const callback = URL.parse(code)
            const expected = new URL(job.authUrl)
            const redirect = URL.parse(expected.searchParams.get('redirect_uri') || '')
            if (!callback?.searchParams.get('code') ||
                (redirect && (callback.origin !== redirect.origin || callback.pathname !== redirect.pathname)) ||
                (callback.searchParams.has('state') && expected.searchParams.has('state') &&
                  callback.searchParams.get('state') !== expected.searchParams.get('state'))) {
              throw Object.assign(reject(400, 'Paste the final callback URL or code from this sign-in'), { code: 'oauth_callback_invalid' })
            }
          }
          await new Promise((resolve, rejectWrite) => job.child.stdin.write(code + '\n', error => {
            if (error) rejectWrite(reject(409, 'This sign-in is no longer accepting authorization codes'))
            else resolve()
          }))
          return json(res, 200, { ok: true })
        }
        if (arg1 && arg2 === 'cancel' && req.method === 'POST') {
          const job = loginJobs.get(arg1)
          if (job && job.engineId === engineId) {
            if (job.status === 'finishing') throw reject(409, 'Sign-in is already being finalized')
            stopLogin(job, 'cancelled')
          }
          return json(res, 200, { ok: true })
        }
        throw reject(404, 'Unknown endpoint')
      }
      if (arg1 !== undefined) throw reject(404, 'Unknown endpoint')
      if (op === 'check' && req.method === 'POST') {
        if (engineId === 'all') {
          await Promise.allSettled(engines.list().map(p => inspectEngineAdmin(p, { remote: true })))
          return json(res, 200, { ok: true })
        }
        if (!provider) throw reject(404, 'Unknown engine')
        return json(res, 200, { status: await inspectEngineAdmin(provider, { remote: true }) })
      }
      if (op === 'update' && req.method === 'POST') {
        if (!provider) throw reject(404, 'Unknown engine')
        return json(res, 200, { status: await updateEngineAdmin(provider) })
      }
      if (op === 'logout' && req.method === 'POST') {
        if (!provider) throw reject(404, 'Unknown engine')
        if (typeof provider.logoutCli !== 'function') throw reject(400, 'This engine does not support logout')
        const data = await body(req)
        const profileId = typeof data?.profileId === 'string' && data.profileId ? data.profileId : nativeDefaultProfileId(engineId)
        const selected = sessionProfiles(provider).find(profile => profile.id === profileId)
        if (!selected) throw reject(404, 'Unknown account')
        if (!['default', 'isolated'].includes(selected.kind)) throw reject(409, 'This account uses configured credentials')
        const bound = [...sessions.values()].filter(s => s.record.engine === engineId &&
          (sessionProfileId(s.record) === profileId || s.switchingAccount === profileId))
        if (bound.some(s => activeSession(s) || s.record.queue.length || hasPendingTools(s))) {
          throw reject(409, 'Account is in use by a session')
        }
        const env = resolveProfileEnv(engineId, profileId)
        if (engineId === 'agy') {
          if (agySigningOut.has(profileId) || activeLogin('agy')?.profileId===profileId) {
            throw reject(409,'The account is already changing')
          }
          agySigningOut.add(profileId)
        }
        try {
          if (engineId === 'agy') {
            const closing = await Promise.allSettled(closeIdleAdapters(engineId, profileId))
            if (closing.some(result => result.status === 'rejected')) {
              throw reject(409, 'AGY could not close the sessions using this account')
            }
          }
          await provider.logoutCli({ signal: controller.signal, env })
          if (engineId === 'agy' && profileId === 'default') {
            defaultAgyAuthPending = undefined
            defaultAgyAuth = { authenticated: false }
          }
          if (engineId !== 'agy') closeIdleAdapters(engineId, profileId)
          accountUsage = createAccountUsageCache()
          if (engineId === 'agy') await engineAdmin.get(engineId)?.pending
          const status = await inspectEngineAdmin(provider, { remote: false })
          broadcastEngineAccountSnapshots(engineId)
          return json(res, 200, { status })
        } finally {
          if (engineId === 'agy') agySigningOut.delete(profileId)
        }
      }
      if (op === 'profiles' && req.method === 'GET') {
        if (!provider) throw reject(404, 'Unknown engine')
        return json(res, 200, { profiles: await listEngineProfilesWithStatus(provider) })
      }
      if (op === 'profiles' && req.method === 'POST') {
        if (!provider) throw reject(404, 'Unknown engine')
        const data = await body(req)
        const action = data?.action
        const dsh = isDshProfile(engineId, data?.profileId)
        if (dsh) {
          if (!['setDefault', 'setDisabled', 'update'].includes(action)) throw reject(400, 'DSH accounts are managed in DSH settings')
          await dshGateway.refresh()
        }
        const all = readProfiles()
        const cur = all[engineId] || { defaultProfileId: 'default', list: [] }
        cur.list = Array.isArray(cur.list) ? [...cur.list] : []
        if (action === 'create') {
          const name = textField(data.name, 'name').trim().slice(0, 60)
          const kind = data.kind === 'env' ? 'env' : data.kind === 'snapshot' ? 'snapshot' : 'isolated'
          if (kind === 'snapshot' && engineId === 'agy') throw reject(409, 'Add an isolated Google OAuth account')
          const profileId = randomUUID().slice(0, 8)
          const item = { id: profileId, name, kind, ...(kind === 'env' && data.env && typeof data.env === 'object' ? { env: data.env } : {}) }
          cur.list.push(item)
          all[engineId] = cur
          writeProfiles(all)
          resolveProfileEnv(engineId, profileId)
        } else if (action === 'setDefault') {
          const profileId = textField(data.profileId, 'profileId')
          const isConfig = (profileId.startsWith('config:') || profileId.startsWith('provider:')) &&
            typeof provider.configProfiles === 'function' &&
            provider.configProfiles().some(p => p.id === profileId)
          const availableDsh = dsh && dshGateway.profiles(engineId).some(p => p.id === profileId)
          if (profileId !== 'default' && !isConfig && !availableDsh && !cur.list.some(p => p.id === profileId)) throw reject(404, 'Unknown profile')
          if (engineId === 'agy' && profileId !== 'default' && !availableDsh && !cur.list.some(p => p.id === profileId && p.kind === 'isolated')) {
            throw reject(409, 'Choose an isolated AGY account or the native default account')
          }
          cur.defaultProfileId = profileId
          if (cur.overrides?.[profileId]?.disabled) {
            const nextOverride = { ...cur.overrides[profileId] }
            delete nextOverride.disabled
            if (Object.keys(nextOverride).length) cur.overrides[profileId] = nextOverride
            else delete cur.overrides[profileId]
          }
          all[engineId] = cur
          writeProfiles(all)
          await inspectEngineAdmin(provider, { remote: false })
        } else if (action === 'setDisabled') {
          const profileId = textField(data.profileId, 'profileId')
          const isConfig = (profileId.startsWith('config:') || profileId.startsWith('provider:')) &&
            typeof provider.configProfiles === 'function' &&
            provider.configProfiles().some(p => p.id === profileId)
          const availableDsh = dsh && dshGateway.profiles(engineId).some(p => p.id === profileId)
          if (profileId !== 'default' && !isConfig && !availableDsh && !cur.list.some(p => p.id === profileId)) throw reject(404, 'Unknown profile')
          cur.overrides = cur.overrides && typeof cur.overrides === 'object' ? { ...cur.overrides } : {}
          const nextOverride = { ...(cur.overrides[profileId] || {}) }
          if (data.disabled) nextOverride.disabled = true
          else delete nextOverride.disabled
          if (Object.keys(nextOverride).length) cur.overrides[profileId] = nextOverride
          else delete cur.overrides[profileId]
          if (data.disabled && cur.defaultProfileId === profileId) {
            const fallback = sessionProfiles(provider, { list: cur.list || [], overrides: cur.overrides }).find(p => p.id !== profileId && !p.disabled)
            if (fallback) cur.defaultProfileId = fallback.id
          }
          all[engineId] = cur
          writeProfiles(all)
          closeIdleAdapters(engineId, profileId)
          await inspectEngineAdmin(provider, { remote: false })
        } else if (action === 'update') {
          const profileId = textField(data.profileId, 'profileId')
          cur.overrides = cur.overrides && typeof cur.overrides === 'object' ? { ...cur.overrides } : {}
          if (dsh) {
            const availableDsh = dshGateway.profiles(engineId).some(p => p.id === profileId)
            if (!availableDsh) throw reject(404, 'Unknown profile')
            const prev = cur.overrides[profileId] || {}
            let routePolicy = prev.routePolicy
            if (data.routePolicy !== undefined) {
              if (data.routePolicy === '' || data.routePolicy === 'auto') routePolicy = undefined
              else if (['converted', 'direct'].includes(data.routePolicy)) routePolicy = data.routePolicy
              else throw reject(400, 'Invalid DSH route policy')
            }
            let baseUrl = prev.baseUrl
            if (data.baseUrl !== undefined) {
              const raw = typeof data.baseUrl === 'string' ? data.baseUrl.trim() : ''
              if (!raw) baseUrl = undefined
              else {
                const normalized = nativeDshEndpoint(raw)
                if (!normalized) throw reject(400, 'Enter a valid HTTPS or localhost base URL')
                baseUrl = normalized
              }
            }
            let authStyle = prev.authStyle
            if (data.authStyle !== undefined) {
              if (data.authStyle === '' || data.authStyle === 'default') authStyle = undefined
              else if (['bearer', 'x-api-key'].includes(data.authStyle)) authStyle = data.authStyle
              else throw reject(400, 'Invalid DSH authentication header style')
            }
            const nextOverride = {
              ...(prev.disabled ? { disabled: true } : {}),
              ...(routePolicy ? { routePolicy } : {}),
              ...(routePolicy === 'direct' && baseUrl ? { baseUrl } : {}),
              ...(routePolicy !== 'converted' && authStyle ? { authStyle } : {}),
            }
            if (Object.keys(nextOverride).length) cur.overrides[profileId] = nextOverride
            else delete cur.overrides[profileId]
            all[engineId] = cur
            writeProfiles(all)
            dshGateway.invalidateRoutes(engineId)
            closeIdleAdapters(engineId, profileId)
            broadcastEngineAccountSnapshots(engineId)
          } else {
            const item = cur.list.find(p => p.id === profileId)
            const renamingOAuth = item?.kind === 'isolated' && data.name !== undefined
            if (item && item.kind === 'env') {
              if (typeof data.name === 'string' && data.name.trim()) item.name = data.name.trim().slice(0, 60)
              if (data.env && typeof data.env === 'object') {
                item.env = { ...(item.env || {}), ...(sanitizeEnvMap(data.env) || {}) }
                for (const [k, v] of Object.entries(data.env)) {
                  if (v === '') delete item.env[k]
                }
              }
            } else if (renamingOAuth) {
              item.name = textField(data.name, 'name').trim().slice(0, 60)
              if (engineId === 'agy') item.autoNamed = false
              else delete item.autoNamed
            } else {
              const prev = cur.overrides[profileId] || {}
              const nextEnv = { ...(prev.env || {}) }
              if (data.env && typeof data.env === 'object') {
                for (const [k, v] of Object.entries(data.env)) {
                  if (typeof k !== 'string' || !/^[A-Z_][A-Z0-9_]*$/i.test(k)) continue
                  if (typeof v === 'string' && v.trim()) nextEnv[k] = v.trim()
                  else if (v === '') delete nextEnv[k]
                }
              }
              const nextOverride = {
                ...(prev.disabled ? { disabled: true } : {}),
                ...(Object.keys(nextEnv).length ? { env: nextEnv } : {}),
                ...(typeof data.baseUrl === 'string' && data.baseUrl.trim() ? { baseUrl: data.baseUrl.trim() } : {}),
              }
              if (Object.keys(nextOverride).length) cur.overrides[profileId] = nextOverride
              else delete cur.overrides[profileId]
            }
            all[engineId] = cur
            writeProfiles(all)
            if (!renamingOAuth) {
              closeIdleAdapters(engineId)
              await inspectEngineAdmin(provider, { remote: false })
            }
          }
        } else if (action === 'delete') {
          const profileId = textField(data.profileId, 'profileId')
          if (profileId === 'default') throw reject(400, 'Cannot delete default profile')
          if (!cur.list.some(p => p.id === profileId)) throw reject(404, 'Unknown profile')
          if ([...sessions.values()].some(s => s.record.engine === engineId &&
              (sessionProfileId(s.record) === profileId || s.switchingAccount === profileId) &&
              (activeSession(s) || s.record.queue.length || hasPendingTools(s)))) throw reject(409, 'Account is in use by a session')
          if (engineId === 'agy' && cur.list.some(p => p.id === profileId && p.kind === 'isolated') &&
              [...sessions.values()].some(s => s.record.engine === engineId &&
                (sessionProfileId(s.record) === profileId || agyHistoryProfileId(s.record) === profileId) &&
                hasSessionHistory(s.record))) {
            throw reject(409, 'This AGY account still contains conversation history')
          }
          cur.list = cur.list.filter(p => p.id !== profileId)
          if (cur.defaultProfileId === profileId) cur.defaultProfileId = 'default'
          all[engineId] = cur
          writeProfiles(all)
          const dir = join(store, 'profiles', engineId, profileId)
          if (existsSync(dir)) rmSync(dir, { recursive: true, force: true })
          await inspectEngineAdmin(provider, { remote: false })
        } else {
          throw reject(400, 'Unknown profile action')
        }
        broadcastEngineAccountSnapshots(engineId)
        return json(res, 200, { profiles: await listEngineProfilesWithStatus(provider) })
      }
      throw reject(404, 'Unknown endpoint')
    }
    if (path === '/api/direct-chat/status' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
      res.write(': connected\n\n')
      statusClients.add(res)
      res.write('data: ' + JSON.stringify({ sessions: sessionStatusSnapshot(), nativeHandoffs: nativeHandoffSnapshot() }) + '\n\n')
      const timer = setInterval(() => res.write(': heartbeat\n\n'), 20000)
      res.on('close', () => { clearInterval(timer); statusClients.delete(res) })
      return
    }
    if (path === '/api/direct-chat/status/ack' && req.method === 'POST') {
      const data = await body(req)
      if (typeof data?.id === 'string' && data.id) {
        const target = sessions.get(data.id)
        if (target) {
          target.unreadDone = false
          target.unreadError = false
        }
      } else {
        for (const item of sessions.values()) {
          item.unreadDone = false
          item.unreadError = false
        }
      }
      broadcastGlobalStatus()
      return json(res, 200, { ok: true })
    }
    if (path === '/api/direct-chat/workspaces/archive' && req.method === 'POST') {
      const data = await body(req)
      if (typeof data?.cwd !== 'string') throw reject(400, 'Expected a workspace path')
      return json(res, 200, await archiveWorkspace(data.cwd))
    }
    if (path === '/api/direct-chat/workspaces/git-branches' && req.method === 'GET') {
      const cwd = url.searchParams.get('cwd') || ''
      const closed = new AbortController()
      const onClose = () => closed.abort()
      res.once('close', onClose)
      try {
        const signal = AbortSignal.any([controller.signal, closed.signal])
        const info = await gitBranchInfo(cwd, signal)
        if (!res.destroyed) return json(res, 200, info)
      } finally {
        res.off('close', onClose)
      }
      return
    }
    if (path === '/api/direct-chat/workspaces/worktree' && req.method === 'POST') {
      const data = await body(req)
      if (typeof data?.cwd !== 'string' || !data.cwd) throw reject(400, 'Expected a workspace path')
      const from = data.from === undefined || data.from === null ? null : textField(data.from, 'from')
      const closed = new AbortController()
      const onClose = () => closed.abort()
      res.once('close', onClose)
      try {
        const signal = AbortSignal.any([controller.signal, closed.signal])
        const created = await createWorkspaceWorktree(data.cwd, from, signal)
        if (!res.destroyed) return json(res, 201, created)
      } finally {
        res.off('close', onClose)
      }
      return
    }
    const loadSourceForHandoff = async (sourceEngine, sourceSessionId, signal) => {
      if (sourceEngine === 'native') {
        const nativeSource = await readNativeSessionForHandoff(ctx, sourceSessionId, signal)
        const pendingNative = handoffStore.getPendingNative(sourceSessionId)
        const nativeLink = handoffStore.getNativeLink(sourceSessionId)
        const priorHandoffId = nativeSource?.priorHandoffId || nativeLink?.id || pendingNative?.id || pendingNative?.source?.id
        const priorContext = priorHandoffId ? handoffStore.readContext(priorHandoffId) : null
        if (!nativeSource && !priorContext) throw reject(404, 'Unknown DSH session')
        const turns = mergeInheritedTurns(priorContext?.turns, nativeSource?.turns)
        if (!turns.length) throw reject(400, 'This session has no messages to hand off')
        return {
          source: {
            engine: 'native',
            sessionId: sourceSessionId,
            title: nativeSource?.title || priorContext?.source?.title || 'DSH',
            cwd: nativeSource?.cwd || priorContext?.source?.cwd || '',
            modelSpec: nativeSource?.modelSpec,
          },
          turns,
          canSummarize: Boolean(ctx.llm),
        }
      }
      if (!engines.has(sourceEngine)) throw reject(400, 'Unknown source engine')
      const s = await lookup(sourceSessionId, false)
      if (!s) throw reject(404, 'Unknown session')
      requirePresent(sourceSessionId, s.record)
      if (s.record.engine !== sourceEngine) throw reject(400, 'Source engine does not match session')
      const normalized = extractDirectMessages(s.record.messages)
      const currentTurns = groupIntoTurns(normalized)
      const priorContext = s.record.handoffContext
        || (s.record.handoffFrom?.id ? handoffStore.readContext(s.record.handoffFrom.id) : null)
      const turns = mergeInheritedTurns(priorContext?.turns, currentTurns)
      if (!turns.length) throw reject(400, 'This session has no messages to hand off')
      const definition = engines.get(sourceEngine)
      const dshProfile = isDshProfile(sourceEngine, s.record.profileId)
      let dshBinding
      let cliEnv
      let cliModel
      if (dshProfile) {
        await dshGateway.refresh().catch(() => {})
        const profile = dshGateway.profiles(sourceEngine).find(item => item.id === s.record.profileId)
        const provider = profile?.provider || decodeURIComponent(s.record.profileId.slice(4))
        dshBinding = { provider, model: s.record.dshModel || profile?.defaultModelId }
      } else {
        const launch = accountLaunch(s.record, definition)
        cliEnv = launch?.env
        cliModel = s.record.options?.find(opt => opt.id === 'model' || opt.category === 'model')?.currentValue
      }
      return {
        source: {
          engine: sourceEngine,
          sessionId: s.record.id,
          title: displayTitle(s.record),
          cwd: s.record.cwd,
        },
        turns,
        dshBinding,
        cliEnv,
        cliModel,
        canSummarize: dshProfile ? Boolean(ctx.llm) : true,
      }
    }
    const createSessionFromInput = async (input, extraRecord = {}) => {
      if (!engines.has(input.engine)) throw reject(400, 'Unknown engine')
      const targetPath = input.cwd || homedir()
      if (typeof targetPath !== 'string' || !isAbsolute(targetPath) || !existsSync(targetPath) || !statSync(targetPath).isDirectory()) {
        throw reject(400, 'Choose an existing absolute directory')
      }
      const provider = engines.get(input.engine)
      const explicitId = input.profileId === undefined ? undefined : textField(input.profileId, 'profileId')
      const configuredId = engineProfiles(input.engine).defaultProfileId
      if (isDshProfile(input.engine, explicitId ?? configuredId)) await dshGateway.refresh()
      const profiles = engineProfiles(input.engine)
      const available = sessionProfiles(provider, profiles)
      const requestedId = explicitId ?? availableDefaultProfileId(input.engine, profiles.defaultProfileId, available)
      const dshRequested = isDshProfile(input.engine, requestedId)
      const legacy = dshRequested ? legacyClaudeDshBinding(requestedId) : undefined
      const resolved = available.find(item => item.id === (legacy?.profileId ?? requestedId) && !item.disabled)
      if (!resolved) throw reject(400, 'Choose an available account')
      const profileId = resolved.id
      let dshSelection
      if (resolved.kind === 'dsh') {
        if (input.dshModel != null && typeof input.dshModel !== 'string') throw reject(400, 'Expected a dsh model ID')
        const explicitModel = (input.dshModel?.trim() ? input.dshModel : legacy?.dshModel)
        if (explicitModel && !resolved.models.some(model => model.id === explicitModel)) throw reject(400, 'Choose an available dsh model')
        dshSelection = dshDefaults(resolved, explicitModel)
      }
      const initialOptions = ['model', 'thought_level', 'mode']
        .filter(key => (resolved.kind !== 'dsh' || key === 'mode') && typeof profiles.defaultOptions?.[key] === 'string' && profiles.defaultOptions[key])
        .map(key => ({ id: key, currentValue: profiles.defaultOptions[key] }))
      if (input.engine === 'agy' && dshSelection?.dshTitleModel) {
        initialOptions.push({ id: 'dsh_title_model', currentValue: 'model:' + dshSelection.dshTitleModel })
      }
      const s = attach({
        id: randomUUID(),
        engine: input.engine,
        profileId,
        ...(dshSelection ? { dshProfileName: resolved.name, dshModel: dshSelection.dshModel, dshReasoningEffort: dshSelection.dshReasoningEffort } : {}),
        cwd: realpathSync(targetPath),
        title: extraRecord.title || input.engine,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        messages: [],
        options: initialOptions,
        ...extraRecord,
      }, input.draft === true)
      try { await open(s) } catch (err) { sessions.delete(s.record.id); throw err }
      if (extraRecord.handoffFrom) save(s)
      scheduleRelease(s)
      return s
    }
    if (path === '/api/direct-chat/handoff/native' && req.method === 'GET') {
      return json(res, 200, nativeHandoffSnapshot())
    }
    if (path.startsWith('/api/direct-chat/handoff/context/') && req.method === 'GET') {
      const handoffId = decodeURIComponent(path.slice('/api/direct-chat/handoff/context/'.length))
      if (!handoffId || handoffId.includes('/')) throw reject(400, 'Invalid handoff ID')
      const context = handoffStore.readContext(handoffId)
      if (!context) throw reject(404, 'Handoff context not found')
      return json(res, 200, context)
    }
    if (path === '/api/direct-chat/handoff/native/attach' && req.method === 'POST') {
      const data = await body(req)
      const handoffId = textField(data.handoffId, 'handoffId').trim()
      const targetSessionId = textField(data.targetSessionId, 'targetSessionId').trim()
      const staged = stagedNativeHandoffs.get(handoffId)
      if (!staged) throw reject(404, 'Handoff payload expired or not found')
      stagedNativeHandoffs.delete(handoffId)
      const pending = handoffStore.setPendingNative(targetSessionId, staged)
      broadcastGlobalStatus()
      return json(res, 200, { pending })
    }
    if (path === '/api/direct-chat/handoff/native/clear' && req.method === 'POST') {
      const data = await body(req)
      const sessionId = textField(data.sessionId, 'sessionId').trim()
      const cleared = handoffStore.clearPendingNative(sessionId)
      if (cleared) broadcastGlobalStatus()
      return json(res, 200, { cleared })
    }
    if (path === '/api/direct-chat/handoff/preview' && req.method === 'POST') {
      const data = await body(req)
      const sourceEngine = textField(data.sourceEngine, 'sourceEngine').trim()
      const sourceSessionId = textField(data.sourceSessionId, 'sourceSessionId').trim()
      const targetEngine = textField(data.targetEngine, 'targetEngine').trim()
      if (targetEngine !== 'native' && !engines.has(targetEngine)) throw reject(400, 'Unknown target engine')
      if (sourceEngine === targetEngine) throw reject(400, 'Choose a different target agent')
      const closed = new AbortController()
      const onClose = () => closed.abort()
      res.once('close', onClose)
      try {
        const signal = AbortSignal.any([controller.signal, closed.signal])
        const loaded = await loadSourceForHandoff(sourceEngine, sourceSessionId, signal)
        const workspace = await collectWorkspaceSnapshot(loaded.source.cwd, signal)
        const pkg = buildHandoffPackage({ source: loaded.source, turns: loaded.turns, workspace })
        if (!res.destroyed) {
          return json(res, 200, {
            source: loaded.source,
            targetEngine,
            workspace,
            mode: pkg.mode,
            stats: pkg.stats,
            previewPrompt: pkg.prompt,
            canSummarize: loaded.canSummarize,
          })
        }
      } finally {
        res.off('close', onClose)
      }
      return
    }
    if (path === '/api/direct-chat/handoff/create' && req.method === 'POST') {
      const data = await body(req)
      const sourceEngine = textField(data.sourceEngine, 'sourceEngine').trim()
      const sourceSessionId = textField(data.sourceSessionId, 'sourceSessionId').trim()
      const targetEngine = textField(data.targetEngine, 'targetEngine').trim()
      const summarize = data.summarize === true
      const targetNativeSessionId = typeof data.targetNativeSessionId === 'string' && data.targetNativeSessionId.trim()
        ? data.targetNativeSessionId.trim() : undefined
      if (targetEngine !== 'native' && !engines.has(targetEngine)) throw reject(400, 'Unknown target engine')
      if (sourceEngine === targetEngine) throw reject(400, 'Choose a different target agent')
      const closed = new AbortController()
      const onClose = () => closed.abort()
      res.once('close', onClose)
      try {
        const signal = AbortSignal.any([controller.signal, closed.signal])
        const loaded = await loadSourceForHandoff(sourceEngine, sourceSessionId, signal)
        const workspace = await collectWorkspaceSnapshot(loaded.source.cwd, signal)
        const handoffId = randomUUID()
        const transcriptMd = formatTranscriptMarkdown({ source: loaded.source, turns: loaded.turns, workspace })
        const transcriptPath = handoffStore.writeTranscript(handoffId, transcriptMd)

        let summary = ''
        let summaryModel = ''
        if (summarize) {
          const result = await generateSourceModelSummary({
            source: loaded.source,
            turns: loaded.turns,
            workspace,
            targetEngine,
            llm: ctx.llm,
            dshBinding: loaded.dshBinding,
            cliEnv: loaded.cliEnv,
            cliModel: loaded.cliModel,
            signal,
          })
          summary = result.summary
          summaryModel = result.model
        }

        const pkg = buildHandoffPackage({
          source: loaded.source,
          turns: loaded.turns,
          workspace,
          summary,
          summaryEngine: loaded.source.engine,
          transcriptPath,
        })
        const now = Date.now()
        const handoffFrom = {
          id: handoffId,
          engine: loaded.source.engine,
          sessionId: loaded.source.sessionId,
          title: loaded.source.title,
          cwd: loaded.source.cwd,
          mode: pkg.mode,
          summaryUsed: pkg.stats.summaryUsed,
          ...(summaryModel ? { summaryModel } : {}),
          createdAt: now,
        }
        const displayContext = buildHandoffDisplayContext({
          id: handoffId,
          source: loaded.source,
          targetEngine,
          turns: loaded.turns,
          workspace,
          summary,
          summaryModel,
          mode: pkg.mode,
          stats: pkg.stats,
          prompt: pkg.prompt,
          createdAt: now,
        })
        handoffStore.writeContext(handoffId, displayContext)
        const pendingPayload = {
          id: handoffId,
          prompt: pkg.prompt,
          mode: pkg.mode,
          stats: pkg.stats,
          source: handoffFrom,
          createdAt: now,
        }

        if (targetEngine === 'native') {
          const hostCtx = ctx.root ?? ctx
          const agentsSvc = (() => { try { return hostCtx.get?.('agents') ?? ctx.agents } catch { return ctx.agents } })()
          const workspaceRegistry = (() => { try { return hostCtx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry } catch { return ctx.workspaceRegistry } })()
          const defaultModelSvc = (() => { try { return hostCtx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel } catch { return ctx.agentDefaultModel } })()

          // Preferred native path (identical to DSH's own fork): create a real, non-blank seeded
          // native DSH session on Host and attach it to the workspace so it opens directly into
          // an active conversation with zero Hero page and zero CSS workarounds.
          if (!targetNativeSessionId && typeof agentsSvc?.create === 'function' && workspaceRegistry) {
            const targetCwd = loaded.source.cwd && existsSync(loaded.source.cwd)
              ? realpathSync(loaded.source.cwd) : realpathSync(homedir())
            const nativeSessionId = `session-${randomUUID()}`
            const summaryLabel = `Handoff from ${engineDisplayName(handoffFrom.engine)}${handoffFrom.title ? `: ${handoffFrom.title}` : ''}`.slice(0, 120)
            const handoffMessage = Object.freeze({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: pkg.prompt }],
              source: {
                kind: 'direct-chat:handoff',
                form: 'notice',
                summary: summaryLabel,
                handoffId,
                sourceEngine: handoffFrom.engine,
                sourceSessionId: handoffFrom.sessionId,
                sourceTitle: handoffFrom.title,
              },
            })
            const seed = [
              { type: 'turn/start', seq: 0, time: now, data: { turn: 1 } },
              { type: 'user/message', seq: 1, time: now, surfaceOp: 'append', data: handoffMessage },
              { type: 'turn/end', seq: 2, time: now, data: { turn: 1, reason: { kind: 'completed' } } },
              ...(handoffFrom.title ? [{
                type: 'session/title',
                seq: 3,
                time: now,
                data: { title: handoffFrom.title.slice(0, 120), messageSeqs: [], source: { kind: 'user' } },
              }] : []),
            ]
            let agentOptions = {}
            try {
              const sel = defaultModelSvc?.currentSelection?.()
              if (sel?.provider && sel?.model) agentOptions = { provider: sel.provider, model: sel.model }
            } catch {}
            let workspace = workspaceRegistry.list?.()?.find(ws => sameWorkspaceCwd(ws.path, targetCwd))
            if (!workspace && typeof workspaceRegistry.create === 'function') {
              workspace = await workspaceRegistry.create(targetCwd)
            }
            await agentsSvc.create({
              sessionId: nativeSessionId,
              seed,
              meta: { cwd: targetCwd },
              agentOptions,
            })
            if (workspace && typeof workspace.attachSession === 'function') {
              await workspace.attachSession(nativeSessionId)
            }
            handoffStore.setNativeLink(nativeSessionId, handoffFrom)
            broadcastGlobalStatus()
            if (!res.destroyed) {
              return json(res, 201, {
                handoffId,
                targetEngine: 'native',
                targetSessionId: nativeSessionId,
                seeded: true,
                cwd: targetCwd,
                source: handoffFrom,
                stats: pkg.stats,
              })
            }
            return
          }

          if (targetNativeSessionId) {
            const pending = handoffStore.setPendingNative(targetNativeSessionId, pendingPayload)
            broadcastGlobalStatus()
            if (!res.destroyed) {
              return json(res, 201, {
                handoffId,
                targetEngine: 'native',
                targetSessionId: targetNativeSessionId,
                cwd: loaded.source.cwd,
                source: handoffFrom,
                stats: pkg.stats,
                pending,
              })
            }
          } else {
            // Clean up any stale staged entries (>10 min)
            for (const [key, item] of stagedNativeHandoffs) {
              if (now - item.createdAt > 10 * 60 * 1000) stagedNativeHandoffs.delete(key)
            }
            stagedNativeHandoffs.set(handoffId, pendingPayload)
            if (!res.destroyed) {
              return json(res, 201, {
                handoffId,
                targetEngine: 'native',
                cwd: loaded.source.cwd,
                source: handoffFrom,
                stats: pkg.stats,
              })
            }
          }
          return
        }

        const targetCwd = loaded.source.cwd && existsSync(loaded.source.cwd) ? loaded.source.cwd : homedir()
        const created = await createSessionFromInput(
          {
            engine: targetEngine,
            cwd: targetCwd,
            profileId: data.profileId,
            dshModel: data.dshModel,
            draft: false,
          },
          {
            title: loaded.source.title || targetEngine,
            handoffFrom,
            handoffContext: displayContext,
            pendingHandoff: pendingPayload,
          },
        )
        broadcastGlobalStatus()
        if (!res.destroyed) {
          return json(res, 201, {
            handoffId,
            targetEngine,
            session: snapshot(created),
            stats: pkg.stats,
          })
        }
      } finally {
        res.off('close', onClose)
      }
      return
    }
    if (path !== base && !path.startsWith(base + '/')) throw reject(404, 'Unknown endpoint')
    const [id, action, extra] = path.slice(base.length + 1).split('/')
    if (extra !== undefined) throw reject(404, 'Unknown endpoint')
    if (!id && req.method === 'GET') {
      return json(res,200,{sessions:await listRows()})
    }
    if (!id && req.method === 'POST') {
      const input = await body(req)
      const s = await createSessionFromInput(input)
      return json(res, 201, snapshot(s))
    }
    if (!action && req.method==='DELETE') return json(res,200,await deleteSession(id,await body(req)))
    requirePresent(id)
    if (['archive','rename','pin'].includes(action) && req.method==='POST') {
      const data=await body(req)
      const native=await catalog.list()
      const current=sessions.get(id) ?? sessionForNativeAlias(id)
      const row=current?.record ?? native.get(id)
      const entry=row && indexedRecord(row,native)
      if(row) syncArchived(row,entry)
      if (!row) throw reject(404,'Unknown session')
      requirePresent(row.id,row)
      const previous=preferences.get(row.id) || {}
      let result
      if (action==='archive') {
        if (typeof data.archived!=='boolean') throw reject(400,'Expected an archive state')
        result=await changeArchive(row,data.archived,entry)
      } else if(action==='rename') {
        const title=textField(data.title,'title').trim()
        if(title.length>256) throw reject(400,'Title exceeds 256 characters')
        result=await renameSession(row,entry,title,data.mode)
      } else {
        if(typeof data.pinned!=='boolean') throw reject(400,'Expected a pin state')
        if(data.pinned && isArchived(row)) throw reject(409,'Restore the conversation before pinning it')
        const pinnedAt=data.pinned ? previous.pinnedAt || Date.now() : undefined
        storePreferences(row.id,{...previous,pinnedAt})
        result={pinned:data.pinned,pinnedAt}
      }
      if(current) broadcast(current,'snapshot',snapshot(current))
      return json(res,200,{id:row.id,...result})
    }
    if(action==='attachment' && req.method==='GET') {
      const r=sessions.get(id)?.record
      requirePresent(id,r)
      const {attachment,directory,filename}=storedAttachment(r,url.searchParams.get('key'))
      const preview=await previewFile(directory,filename,{privateRoot:mediaRoot,privateDirectory:directory})
      return json(res,200,{...preview,path:attachment.name})
    }
    if (action==='queue-image' && req.method==='GET') {
      const s = sessions.get(id)
      requirePresent(id,s?.record)
      return sendQueuedImage(res,s,url.searchParams.get('item'),url.searchParams.get('index'))
    }
    if (['file', 'files', 'diff', 'diff-text', 'media', 'document', 'download'].includes(action) &&
        (req.method === 'GET' || (action === 'download' && req.method === 'HEAD'))) {
      const record=sessions.get(id)?.record ?? (await catalog.list()).get(id)
      if(!record) throw reject(404,'Unknown session')
      requirePresent(id,record)
      if (action === 'download') return sendDownload(res, record.cwd, url.searchParams.get('path'), {
        privateRoot: mediaRoot, range: req.headers.range, headersOnly: req.method === 'HEAD',
      })
      if (action === 'diff' || action === 'diff-text') {
        const closed = new AbortController()
        const onClose = () => closed.abort()
        res.once('close', onClose)
        try {
          const signal = AbortSignal.any([controller.signal, closed.signal])
          const scope = url.searchParams.get('scope') ?? 'uncommitted'
          const changes = action === 'diff' ? await workspaceDiff(record.cwd, signal, scope)
            : await workspaceDiffText(record.cwd, signal, scope, url.searchParams.get('path'), url.searchParams.get('digest'))
          if (!res.destroyed) return json(res, 200, changes)
        } catch (error) {
          if (!res.destroyed) throw error
        } finally { res.off('close', onClose) }
        return
      }
      const key = url.searchParams.get('attachment')
      const stored = key !== null && ['media', 'document'].includes(action) ? storedAttachment(record, key) : undefined
      const cwd = stored?.directory ?? record.cwd
      const path = stored?.filename ?? url.searchParams.get('path')
      const review = !stored && record.engine === 'agy' && isAbsolute(path ?? '') && reviewArtifacts(record).find(item => item.path === path)
      const artifact = review ? {requestedPath:path,allowedRoots:[dirname(path)]} : !stored && record.engine === 'agy' && record.agyHistoryProfileId ? agyArtifact(record,path) : undefined
      const requestedPath = artifact?.requestedPath ?? path
      const scope = stored ? { privateRoot: mediaRoot, privateDirectory: stored.directory } : {
        allowedRoots: artifact?.allowedRoots ?? (record.engine === 'agy' && record.profileId && record.profileId !== 'default'
          ? [join(agyDataDirectory(join(store,'profiles','agy',record.profileId)),'brain')]
          : (() => {
              const provider = engines.get(record.engine)
              if (!provider?.readableRoots) return undefined
              let env
              try { env = accountLaunch(record, provider).env } catch {}
              return provider.readableRoots({ home: homedir(), cwd, ...(env ? { env } : {}) })
            })()),
        privateRoot: mediaRoot,
        privateDirectory: mediaDirectory(record.id),
      }
      if (action === 'files') return json(res, 200, await listWorkspaceDirectory(cwd, requestedPath ?? '', scope))
      if (action === 'document') {
        const closed = new AbortController()
        const onClose = () => closed.abort()
        res.once('close', onClose)
        try {
          const officeKit = ctx.get?.('officeKit') ?? ctx.get?.('officeToPdf')
          await sendDocument(res, cwd, requestedPath, scope, {
            officeKit, sessionId: record.id, range: req.headers.range,
            signal: AbortSignal.any([controller.signal, closed.signal]),
          })
        } catch (error) {
          if (!res.destroyed) throw error
        } finally { res.off('close', onClose) }
        return
      }
      if (action === 'media') {
        const media = await openMediaFile(cwd, requestedPath, scope)
        return sendMedia(res, media, req.headers.range)
      }
      return json(res, 200, await previewFile(cwd, requestedPath, scope))
    }
    if(action==='usage' && req.method==='GET') {
      const session = sessions.get(id)
      const indexed = session ? undefined : (await catalog.list()).get(id)
      const record = session?.record ?? (indexed && {...indexed,imported:true})
      if (!record) throw reject(404,'Unknown session')
      requirePresent(id,record)
      const engine = engines.get(record.engine)
      if (!engine) throw reject(404,'Engine not configured')
      const profileId=sessionProfileId(record)
      const requested=url.searchParams.get('profileId')
      if (session?.switchingAccount || (requested!==null && requested!==profileId)) throw reject(409,'The session account changed')
      const launch=accountLaunch(record,engine,profileId)
      const options = { cwd: record.cwd, signal: controller.signal, ...launch }
      const cache=accountUsage
      const cachedOnly = url.searchParams.get('cached') === '1'
      const force = url.searchParams.get('refresh') === '1'
      const requireSameAccount = () => {
        requirePresent(id,record)
        if (session?.switchingAccount || sessionProfileId(record)!==profileId || accountUsage!==cache) throw reject(409,'The session account changed')
      }
      if (launch.dshProfile === 'dsh:deepseek-official') {
        const readKey = () => resolveOfficialDeepSeekBalanceKey(ctx, 'deepseek-official')
        const apiKey = await readKey()
        requireSameAccount()
        if (apiKey) {
          const key = deepSeekBalanceCacheKey(apiKey)
          const report = await cache(key, { kind: 'balance', cachedOnly, force,
            query: () => queryDeepSeekBalance(apiKey, controller.signal) })
          const current = await readKey()
          requireSameAccount()
          if (!current || deepSeekBalanceCacheKey(current) !== key) throw reject(409,'The session account changed')
          return json(res,200,report)
        }
      }
      const effectiveEnv={...process.env,...launch.env}
      if (launch.dshProfile || excludesSubscriptionQuota(record.engine, launch.modelProvider, effectiveEnv)) {
        return json(res,200,{status:'unavailable',reason:'noSubscriptionQuota',limits:[],observedAt:null,stale:false,refreshing:false,refreshFailed:false})
      }
      const report = await cache(JSON.stringify([record.engine,profileId]), {
        cachedOnly,
        force,
        readLocal: engine.cachedAccountUsage && (() => engine.cachedAccountUsage(options)),
        query: async () => {
          const adapter=session?.adapter?.accountUsage && isDeepStrictEqual(session.adapterLaunch?.env,launch.env) &&
            isDeepStrictEqual(session.adapterLaunch?.extraArgs,launch.extraArgs) ? session.adapter : undefined
          if (adapter) {
            try { return await adapter.accountUsage(options) }
            catch { /* A closed wire can be retried through the engine. */ }
          }
          return engine.accountUsage?.(options)
        },
      })
      requireSameAccount()
      return json(res,200,report)
    }
    if (action==='context' && req.method==='GET') {
      const session=sessions.get(id) ?? sessionForNativeAlias(id)
      let entry=session ? undefined : (await catalog.list()).get(id) ?? (await catalog.list(true)).get(id)
      const record=session?.record ?? entry
      if (!record) throw reject(404,'Unknown session')
      requirePresent(id,record)
      const live=normalizeContext(await Promise.resolve().then(()=>session?.adapter?.context?.()).catch(()=>undefined))
      if (!live && !entry && record.remoteId) {
        if (record.engine==='agy' && nativeUuid.test(record.remoteId)) {
          const history=agyHistoryDirectory(record,engines.get(record.engine))
          entry={...record,file:join(history,'conversation_summaries.db')}
        } else entry=(await catalog.list()).get(nativeId(record.engine,record.remoteId))
      }
      const stored=live ? undefined : normalizeContext(await catalog.context?.(entry))
      const existing=normalizeContext(session?.updates.findLast(item=>item.update?.sessionUpdate==='usage_update')?.update)
      const metrics=normalizeContext({used:record.metrics?.contextUsed,size:record.metrics?.contextSize,estimated:record.metrics?.contextEstimated})
      requirePresent(id,record)
      const report=live ?? stored ?? existing ?? metrics
      const dshProfileId = isDshProfile(record.engine, sessionProfileId(record)) ? sessionProfileId(record) : undefined
      const dshContextSize = dshProfileId
        ? (session?.adapter?.getDshContextWindow?.() ?? dshGateway.contextWindow(dshProfileId, record.dshModel))
        : undefined
      if (!report && !dshContextSize) return json(res,200,{categories:[]})
      const size=(Number.isSafeInteger(dshContextSize) && dshContextSize > 0 ? dshContextSize : undefined) ??
        report?.size ?? [existing,metrics].find(row=>row?.size && (!report?.model || !row.model || report.model===row.model))?.size
      return json(res,200,{...(report ?? {categories:[]}),...(size ? {size} : {})})
    }
    if ((action === 'sync-native' || action === 'native-preview') && req.method === 'POST') {
      const s = sessions.get(id) ?? await lookup(id)
      if (!s) throw reject(404, 'Unknown session')
      const r = s.record
      requirePresent(id, r)
      if (!['agy', 'codex', 'claude'].includes(r.engine)) throw reject(400, 'Unsupported engine')
      if (action === 'sync-native' && nativeSyncBusy(s)) return json(res, 200, { status: 'busy' })
      const account = sessionProfileId(r)
      const entry = await nativeEntryFor(r, true)
      requirePresent(id, r)
      if (!entry || entry.remoteId !== r.remoteId || account !== sessionProfileId(r)) {
        if (action === 'native-preview') throw reject(404, 'Native history unavailable')
        return json(res, 200, { status: 'unavailable' })
      }
      if (action === 'native-preview') {
        const messages = (await catalog.messages(entry)).map(({ role, text, thought, tools }) => ({
          role, text, ...(thought ? { thought } : {}), ...(tools?.length ? { tools: tools.map(({ kind, status }) => ({ kind, status })) } : {}),
        }))
        requirePresent(id, r)
        if (account !== sessionProfileId(r) || entry.remoteId !== r.remoteId) throw reject(409, 'Session changed')
        return json(res, 200, { messages })
      }
      const changed = await syncImportedFromEntry(s, entry, true)
      broadcast(s, 'snapshot', snapshot(s))
      return json(res, 200, { status: nativeSyncBusy(s) ? 'busy' : s.nativeReadUnavailable ? 'unavailable' : s.nativeConflict ? 'conflict' : changed ? 'synced' : 'current' })
    }
    const s = await lookup(id, action === 'prompt' && req.method === 'POST')
    if (!s) throw reject(404, 'Unknown session')
    if (req.method==='GET' && ((!action && !s.adapter && isDshProfile(s.record.engine,s.record.profileId)) ||
        (action==='events' && supportsDsh(s.record.engine)))) {
      await dshGateway.refresh().catch(()=>{})
    }
    requirePresent(id,s.record)
    if (action === 'mcp' && req.method === 'GET') {
      const adapter = s.adapter ?? await open(s).catch(() => undefined)
      requirePresent(id, s.record)
      const text = await Promise.resolve().then(() => adapter?.mcpStatus?.()).catch(() => undefined)
      return json(res, 200, typeof text === 'string' && text ? { status: 'available', text } : { status: 'unavailable', text: '' })
    }
    if (action === 'terminal' && (req.method === 'GET' || req.method === 'POST')) {
      requirePresent(id, s.record)
      s.terminals ??= new Map()
      if (req.method === 'GET' && url.searchParams.get('list') === '1') {
        return json(res, 200, { terminals: Array.from(s.terminals.values()).filter(term => !term.retention.closed).map(term => term.info) })
      }
      const createTerminal = async (termId, cols = 80, rows = 24) => {
        const reqDsh = getDshRequire()
        const { Terminal } = reqDsh('@xterm/headless')
        const { SerializeAddon } = reqDsh('@xterm/addon-serialize')
        const startCwd = s.record.cwd && existsSync(s.record.cwd) ? s.record.cwd : homedir()
        const shellPath = [process.env.SHELL, '/bin/bash', '/bin/sh'].find(p => typeof p === 'string' && p && existsSync(p)) || '/bin/sh'
        const shellName = basename(shellPath)
        const validCols = Number.isSafeInteger(cols) && cols >= 2 && cols <= 500 ? cols : 80
        const validRows = Number.isSafeInteger(rows) && rows >= 1 && rows <= 200 ? rows : 24
        const ptyProcess = await spawnTerminalProcess(ctx, getDshRequire, {
          shellPath, cwd: startCwd, cols: validCols, rows: validRows, signal: controller.signal,
        })
        let headless, serializer
        try {
          controller.signal.throwIfAborted()
          requirePresent(id, s.record)
          if (s.closedTerminalIds?.has(termId)) throw reject(410, 'Terminal was closed')
          headless = new Terminal({ cols: validCols, rows: validRows, scrollback: 1000, allowProposedApi: true })
          serializer = new SerializeAddon()
          headless.loadAddon(serializer)
        } catch (error) {
          await ptyProcess.terminate()
          headless?.dispose()
          throw error
        }
        const clients = new Set()
        const broadcastTerm = frame => {
          const payload = `data: ${JSON.stringify(frame)}\n\n`
          for (const client of clients) client.write(payload)
        }
        const term = {
          holds: new Map(),
          id: termId,
          ptyProcess,
          headless,
          serializer,
          clients,
          broadcastTerm,
          info: {
            id: termId,
            title: shellName,
            cwd: startCwd,
            cols: validCols,
            rows: validRows,
            state: 'running',
            exitCode: null,
          },
          environment: {
            cwd: startCwd,
            maxInputBytes: 65536,
            maxCols: 500,
            maxRows: 200,
            scrollback: 1000,
          },
        }
        term.retention = new TerminalRetention({
          inspect: ptyProcess.inspectActivity,
          terminate: async () => {
            await ptyProcess.terminate()
            s.closedTerminalIds ??= new Set()
            s.closedTerminalIds.add(termId)
            s.terminals.delete(termId)
            for (const hold of term.holds.values()) clearTimeout(hold.timer)
            term.holds.clear()
            broadcastTerm({ type: 'missing' })
            for (const client of clients) client.end()
            clients.clear()
            headless.dispose()
            if (!controller.signal.aborted) scheduleRelease(s)
          },
          onError: () => ctx.logger?.warn?.('Direct Chat terminal cleanup failed'),
        })
        ptyProcess.onData(data => {
          headless.write(data, () => {
            broadcastTerm({ type: 'output', data })
          })
        })
        ptyProcess.onExit(({ exitCode, error }) => {
          term.info = { ...term.info, state: error ? 'failed' : 'exited', exitCode: typeof exitCode === 'number' ? exitCode : null }
          broadcastTerm({ type: 'state', info: term.info })
        })
        s.terminals.set(termId, term)
        return term
      }
      const ensureTerminal = async (termId, cols, rows) => {
        const term = s.terminals.get(termId)
        if (s.closedTerminalIds?.has(termId) || term?.retention.closed) throw reject(410, 'Terminal was closed')
        if (term) return term
        s.terminalStarts ??= new Map()
        if (s.terminalStarts.has(termId)) return s.terminalStarts.get(termId)
        const start = createTerminal(termId, cols, rows)
        s.terminalStarts.set(termId, start)
        try { return await start } finally { s.terminalStarts.delete(termId) }
      }

      if (req.method === 'GET') {
        const termId = url.searchParams.get('termId') || 'default'
        const cols = Number(url.searchParams.get('cols')) || 80
        const rows = Number(url.searchParams.get('rows')) || 24
        const term = url.searchParams.get('attach') === '1'
          ? s.terminals.get(termId)
          : await ensureTerminal(termId, cols, rows)
        if (res.destroyed) return
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-store',
          'X-Accel-Buffering': 'no',
        })
        const release = term?.retention.hold()
        if (!release) {
          res.write('data: {"type":"missing"}\n\n')
          return res.end()
        }
        const attachmentId = url.searchParams.get('attachmentId') || undefined
        term.controller = res
        term.info = { ...term.info, controllerId: attachmentId }
        term.broadcastTerm({ type: 'state', info: term.info })
        res.write(': connected\n\n')
        term.clients.add(res)
        res.write(`data: ${JSON.stringify({
          type: 'snapshot',
          screen: term.serializer.serialize(),
          info: term.info,
          environment: term.environment,
        })}\n\n`)
        const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20_000)
        res.on('close', () => {
          clearInterval(heartbeat)
          release()
          term.clients.delete(res)
          if (term.controller === res) {
            term.controller = undefined
            term.info = { ...term.info, controllerId: undefined }
            term.broadcastTerm({ type: 'state', info: term.info })
          }
        })
        return
      }

      const payload = await body(req)
      requirePresent(id, s.record)
      const termId = typeof payload?.termId === 'string' && payload.termId ? payload.termId : 'default'
      if (payload?.action === 'retain') {
        const { windowId, termIds } = payload
        if (typeof windowId !== 'string' || !windowId || windowId.length > 128 || !Array.isArray(termIds)) {
          throw reject(400, 'Invalid terminal hold')
        }
        const wanted = new Set(termIds)
        for (const term of s.terminals.values()) {
          const old = term.holds.get(windowId)
          if (old) clearTimeout(old.timer)
          if (!wanted.has(term.id) || term.retention.closed) {
            old?.release()
            term.holds.delete(windowId)
            continue
          }
          const release = old?.release ?? term.retention.hold()
          if (!release) continue
          const timer = setTimeout(() => {
            term.holds.delete(windowId)
            release()
          }, 5 * 60_000).unref()
          term.holds.set(windowId, { release, timer })
        }
        return json(res, 200, { ok: true })
      }
      if (payload?.action === 'create') {
        const term = await ensureTerminal(termId, payload.cols, payload.rows)
        return json(res, 200, { terminal: term.info })
      }
      if (payload?.action === 'close') {
        s.closedTerminalIds ??= new Set()
        s.closedTerminalIds.add(termId)
        await s.terminalStarts?.get(termId)?.catch(() => {})
        await s.terminals.get(termId)?.retention.close()
        return json(res, 200, { closed: true })
      }
      if (payload?.action !== 'write' && payload?.action !== 'resize') throw reject(400, 'Unsupported terminal action')
      const term = s.terminals.get(termId)
      if (!term || term.retention.closed) throw reject(404, 'Terminal no longer exists')
      if (!term.controller || (term.info.controllerId ?? undefined) !== payload.attachmentId) {
        throw reject(409, 'Terminal input belongs to another connection')
      }
      if (payload?.action === 'write') {
        if (typeof payload.data === 'string' && payload.data && term.info.state === 'running') {
          term.retention.invalidate()
          await term.ptyProcess.write(payload.data)
        }
        return json(res, 200, { ok: true })
      }
      if (payload?.action === 'resize') {
        const cols = Number(payload.cols)
        const rows = Number(payload.rows)
        if (Number.isSafeInteger(cols) && cols >= 2 && cols <= 500 &&
            Number.isSafeInteger(rows) && rows >= 1 && rows <= 200 &&
            term.info.state === 'running') {
          await term.ptyProcess.resize(cols, rows)
          term.headless.resize(cols, rows)
          term.info = { ...term.info, cols, rows }
          term.broadcastTerm({ type: 'state', info: term.info })
        }
        return json(res, 200, { ok: true })
      }
    }
    if (action==='dismiss-review' && req.method==='POST') {
      const payload = await body(req)
      requirePresent(id, s.record)
      const requestedAt = Number(payload?.dismissedAt)
      const nextAt = Number.isFinite(requestedAt) && requestedAt > 0 ? requestedAt : Date.now()
      s.record.agyReviewDismissedAt = Math.max(Number(s.record.agyReviewDismissedAt) || 0, nextAt)
      s.unreadDone = false
      if (s.record.engine === 'agy') {
        s.reviewArtifacts = reviewArtifacts(s.record)
        void refreshIndexedAgents(s, true).catch(() => {})
      }
      if (!s.importViewOnly) save(s)
      broadcast(s, 'snapshot', snapshot(s))
      broadcastGlobalStatus()
      return json(res, 200, { ok: true })
    }
    if(action==='fork' && req.method==='POST') {
      await body(req)
      requirePresent(id,s.record)
      if (archiveChanges.has(changeKey(s.record))) throw reject(409,'Archive change in progress')
      return json(res,201,{id:await forkSession(s)})
    }
    if (action==='account' && req.method==='POST') {
      const {profileId}=await body(req)
      await switchAccount(s,textField(profileId,'profileId'))
      return json(res,200,snapshot(s))
    }
    if (!action && req.method==='GET') await refreshIndexedAgents(s)
    if (!action && req.method === 'GET') {
      requirePresent(id,s.record)
      return json(res, 200, snapshot(s))
    }
    if (action === 'events' && req.method === 'GET') {
      await refreshIndexedAgents(s)
      requirePresent(id,s.record)
      res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-store', 'X-Accel-Buffering':'no' })
      res.write(': connected\n\n')
      clearTimeout(s.idleTimer)
      s.clients.add(res)
      if (s.unreadDone || s.unreadError) {
        s.unreadDone = false
        s.unreadError = false
        broadcastGlobalStatus()
      }
      res.write('data: ' + JSON.stringify({type:'snapshot',data:snapshot(s)}) + '\n\n')
      const definition=engines.get(s.record.engine)
      // Opening history should not take a native writer lock.
      if (definition?.inspect && !s.adapter && !s.busy && !s.opening && !isArchived(s.record) && s.record.resumable!==false) {
        inspectForView(s,definition)
      } else if (!definition?.inspect && !(definition?.id === 'agy' && isChildSession(s.record)) && (definition?.id === 'agy' || (s.record.imported && !s.record.messages.length) || (definition?.composerVersion !== undefined && s.record.composerCapabilitiesVersion !== definition.composerVersion)) &&
          !isArchived(s.record) && s.record.resumable!==false && !s.adapter && !s.busy && !archiveChanges.has(changeKey(s.record))) {
        open(s).then(()=>{
          broadcast(s,'snapshot',snapshot(s))
          scheduleRelease(s)
        }).catch(error=>{
          // Keep the reason on the live session so a reconnect shows it instead
          // of looping on “Connecting…” with no explanation.
          s.openError=typeof error?.message==='string'&&error.message?error.message:'Request failed'
          s.openErrorCode=typeof error?.code==='string'?error.code:undefined
          broadcast(s,'snapshot',snapshot(s))
          broadcast(s,'error',{message:s.openError,...(s.openErrorCode?{code:s.openErrorCode}:{})})
        })
      }
      const timer = setInterval(() => res.write(': heartbeat\n\n'), 20000)
      if (!s.indexTimer) s.indexTimer=setInterval(()=>{
        const agyLive = s.record.engine === 'agy' && (s.busy || hasRunningIndexedAgents(s))
        const childLive = isAgyChildTranscript(s.record)
        const now = Date.now()
        if (!agyLive && !childLive && now - (s.lastIndexPollAt || 0) < 5000) return
        s.lastIndexPollAt = now
        void refreshIndexedAgents(s, agyLive).catch(()=>{})
        void refreshNativeMetadata(s).catch(()=>{})
      }, s.record.engine === 'agy' ? 2000 : 5000).unref()
      res.on('close', () => {if(s.clients.size===1){clearInterval(s.indexTimer);s.indexTimer=null};clearInterval(timer); s.clients.delete(res); scheduleRelease(s)})
      return
    }
    if (req.method !== 'POST') throw reject(405, 'Use POST')
    const data = await body(req)
    requirePresent(id,s.record)
    if (!['cancel','approve','elicit'].includes(action)) requireWritable(s)
    else if (s.record.resumable===false) throw reject(409,'Read-only subagent transcript')
    if (!['cancel','approve','elicit','configure','prompt','queue','parallel','clear-handoff'].includes(action)) throw reject(404, 'Unknown action')
    if (action === 'clear-handoff') {
      if (s.record.pendingHandoff) {
        delete s.record.pendingHandoff
        save(s)
        broadcast(s, 'snapshot', snapshot(s))
      }
      return json(res, 200, snapshot(s))
    }
    if (action === 'configure' && (s.busy || s.forking || s.cancelling)) throw reject(409, 'Session is busy')
    if (action === 'parallel') {
      if (s.configuringDshOption) throw reject(409,'Session is busy')
      if (s.record.imported) await open(s)
      requireWritable(s)
      parallel(s,data)
      return json(res,202,snapshot(s))
    }
    if (action === 'approve') {
      if (!s.permissions.has(data.id)) throw reject(409, 'Permission request expired')
      await s.adapter.approve(data.id, data.option)
      s.permissions.delete(data.id)
      syncTurnWait(s)
      if(s.record.requestId && !s.permissions.size && !s.elicitations.size) taskState(s,'running')
      broadcast(s,'permission_resolved',{id:data.id})
      broadcastGlobalStatus()
    } else if (action === 'elicit') {
      const elicitId = textField(data.id, 'id')
      if (!s.elicitations.has(elicitId) || typeof s.adapter?.elicit !== 'function') throw reject(409, 'Elicitation request expired')
      const elicitAction = textField(data.action, 'action')
      if (!['accept', 'decline', 'cancel'].includes(elicitAction)) throw reject(400, 'Invalid elicitation action')
      if (elicitAction === 'accept' && (data.content === undefined || typeof data.content !== 'object' || data.content === null || Array.isArray(data.content))) {
        throw reject(400, 'Invalid elicitation content')
      }
      await s.adapter.elicit(elicitId, { action: elicitAction, ...(elicitAction === 'accept' ? { content: data.content } : {}) })
      s.elicitations.delete(elicitId)
      updateQuestionStep(s, elicitId, {
        status: elicitAction === 'accept' ? 'answered' : elicitAction === 'decline' ? 'declined' : 'cancelled',
        ...(elicitAction === 'accept' ? { answer: data.content } : {}),
      })
      syncTurnWait(s)
      if (s.record.requestId && !s.permissions.size && !s.elicitations.size) taskState(s, 'running')
      broadcast(s, 'elicitation_resolved', { id: elicitId })
      broadcastGlobalStatus()
    } else if (action === 'cancel') {
      await cancelTurn(s)
    } else if (action === 'configure') {
      const optId = textField(data.id,'id')
      const optValue = textField(data.value,'value')
      const dshOption = ['model','reasoning_effort','dsh_title_model'].includes(optId) && isDshProfile(s.record.engine,sessionProfileId(s.record))
      const previousAdapter = s.adapter
      s.busy = true
      if (dshOption) s.configuringDshOption = true
      else s.turnStartedAt = Date.now()
      try {
        const a = await open(s)
        if (dshOption) {
          await configureDshOption(s,a,optId,optValue)
        } else {
          s.record.options = await a.configure(optId, optValue)
          s.record.capabilitiesMedia = a.capabilities || {}
          s.importViewOnly=false
          const configured = s.record.options?.find(item => item.id === optId)
          const prefKey = ['model','thought_level','mode'].includes(optId)
            ? optId
            : (['model','thought_level','mode'].includes(configured?.category) ? configured.category : null)
          if (prefKey) {
            const all = readProfiles()
            const cur = all[s.record.engine] && typeof all[s.record.engine] === 'object' ? { ...all[s.record.engine] } : {}
            cur.defaultOptions = { ...(cur.defaultOptions && typeof cur.defaultOptions === 'object' ? cur.defaultOptions : {}), [prefKey]: optValue }
            all[s.record.engine] = cur
            writeProfiles(all)
          }
          save(s)
          broadcast(s,'options',s.record.options)
        }
      } finally {
        s.busy = false
        s.configuringDshOption = false
        broadcastGlobalStatus()
        if (!dshOption || !previousAdapter || previousAdapter!==s.adapter) broadcast(s,'snapshot',snapshot(s))
        scheduleRelease(s)
        drainQueue(s)
      }
    } else if (action === 'queue') {
      if (data.action === 'resume') {
        if (s.busy || s.forking || s.cancelling) throw reject(409,'Wait for the current turn to finish')
        s.queuePaused = false
        drainQueue(s)
        broadcast(s,'snapshot',snapshot(s))
        return json(res,202,snapshot(s))
      }
      if (data.action === 'steer-all') {
        const entries = s.record.queue.map(item=>({text:item.text,item}))
        if (entries.length) await runSteer(s,entries,true)
      } else {
        if (!['remove','edit','steer'].includes(data.action)) throw reject(400,'Unknown queue action')
        const item = pendingQueueItem(s,data.id)
        if (data.action === 'remove') {
          replaceQueue(s,s.record.queue.filter(row=>row!==item))
          discardQueueFiles(s,item)
          broadcast(s,'snapshot',snapshot(s))
        } else if (data.action === 'edit') {
          await editQueueItem(s,item,textField(data.text,'text'))
        } else {
          await runSteer(s,[{text:item.text,item}])
        }
      }
    } else {
      const {delivery,clientRequestId} = data
      if (delivery!==undefined && !['queue','steer'].includes(delivery)) throw reject(400,'Unknown message delivery mode')
      if (delivery===undefined && (s.busy || s.forking || s.cancelling)) throw reject(409,'Session is busy')
      const files = attachmentsFor(data.attachments,s.view?.capabilities ?? s.record.capabilitiesMedia)
      const text = files.length && data.text === '' ? '' : textField(data.text,'text')
      if (delivery==='queue') {
        if (clientRequestId!==undefined && (typeof clientRequestId!=='string' || clientRequestId.length!==36 || !nativeUuid.test(clientRequestId))) {
          throw reject(400,'clientRequestId must be a UUID')
        }
        await enqueue(s,text,files,clientRequestId)
      } else if (delivery==='steer') await runSteer(s,[{text,files}])
      else await startPrompt(s,text,files)
      if (delivery!==undefined) return json(res,202,snapshot(s))
      return json(res,202,{accepted:true})
    }
    return json(res,200,snapshot(s))
  }
  ctx.effect(() => {
    const disposePreStep = typeof ctx.on === 'function' ? ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      const decision = await next()
      if (decision?.kind === 'reject' || signal?.aborted) return decision
      if (!Array.isArray(decision?.messages) || decision.messages.length === 0) return decision
      const targetSessionId = agent?.session?.id
      const pending = targetSessionId ? handoffStore.getPendingNative(targetSessionId) : null
      if (!pending?.prompt) return decision
      const summaryLabel = `Handoff from ${engineDisplayName(pending.source?.engine)}${pending.source?.title ? `: ${pending.source.title}` : ''}`.slice(0, 120)
      const handoffMessage = Object.freeze({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: pending.prompt }],
        source: {
          kind: 'direct-chat:handoff',
          form: 'notice',
          summary: summaryLabel,
          handoffId: pending.id,
          sourceEngine: pending.source?.engine,
          sourceSessionId: pending.source?.sessionId,
          sourceTitle: pending.source?.title,
        },
      })
      injectedNativeHandoffs.set(handoffMessage.id, { sessionId: targetSessionId, pending })
      return { ...decision, messages: [handoffMessage, ...decision.messages] }
    }, { global: true, prepend: true }) : undefined
    const disposeSessionEvent = typeof ctx.on === 'function' ? ctx.on('session/event', (session, event) => {
      if (event?.type !== 'user/message') return
      const msgId = event.data?.id
      const tracked = msgId ? injectedNativeHandoffs.get(msgId) : null
      if (!tracked || tracked.sessionId !== session?.id) return
      injectedNativeHandoffs.delete(msgId)
      handoffStore.clearPendingNative(tracked.sessionId)
      if (tracked.pending?.source) {
        handoffStore.setNativeLink(tracked.sessionId, tracked.pending.source)
      }
      broadcastGlobalStatus()
    }, { global: true }) : undefined
    const unregister = ctx.webServer.register({kind:'prefix',path:'/api/direct-chat',handler:(req,res) =>
      handle(req,res).catch(err => {
        if (!res.headersSent) {
          const localizedCode = err.code === 'agy_unreachable' || err.code === 'agy_cli_missing'
          const exposeCode = typeof err.code === 'string' && /^[a-z][a-z0-9_]*$/.test(err.code) &&
            ((err.status >= 400 && err.status < 500) || localizedCode)
          json(res, err.status || 500, { error: err.message, message: err.message, ...(exposeCode ? { code: err.code } : {}) })
        } else res.end()
      })
    })
    return () => {
      disposePreStep?.()
      disposeSessionEvent?.()
      injectedNativeHandoffs.clear()
      stagedNativeHandoffs.clear()
      clearTimeout(startupCheckTimer)
      for (const job of loginJobs.values()) {
        stopLogin(job, 'cancelled')
        clearTimeout(job.timer)
      }
      loginJobs.clear()
      unregister()
      controller.abort()
      const closingTerminals = []
      for (const s of sessions.values()) {
        for (const res of s.clients) res.end()
        for (const pending of s.terminalStarts?.values() ?? []) closingTerminals.push(pending.catch(() => {}))
        for (const term of s.terminals?.values() ?? []) closingTerminals.push(term.retention.dispose())
        clearTimeout(s.idleTimer)
        clearTimeout(s.executionPreviewTimer)
        clearInterval(s.indexTimer)
        if (s.saveTimer) save(s)
        s.adapter?.close()
      }
      return Promise.all([...closingTerminals,dshGateway.dispose()])
    }
  })
}
