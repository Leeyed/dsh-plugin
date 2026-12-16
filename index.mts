import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EngineEmit } from './engines/types.mjs'
import type { RuntimeEngine } from './registry.mjs'
import { nativeHandoffHost, type PluginHost, type PluginConfig } from './server/plugin-host.mjs'
import { registerDshChatTool } from './server/dsh-chat-tool.mjs'
import type { Adapter, LiveSession, InitialRecord } from './server/live-session.mjs'
import type { SessionEvent } from './server/session-events.mjs'
import type { MessageDeliveryDependencies } from './server/message-delivery.mjs'
import type { SessionRecord, SessionMessage, Delivery } from './server/session-storage.mjs'
import type { PreparedHistory } from './server/session-checkpoints.mjs'
import type { NativeSessionEntry as Entry } from './server/session-identity.mjs'
import type { AccountLaunch, ConnectionSource } from './server/session-profiles.mjs'

import { randomUUID } from 'node:crypto'
import { copyFileSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { handleTerminal } from './server/session-terminal.mjs'
import { createAdapterShutdown } from './server/adapter-shutdown.mjs'
import { createSessionAgents } from './server/session-agents.mjs'
import { createAccountUsageCache } from './server/account-usage-cache.mjs'
import { normalizeContext } from './server/session-context.mjs'
import { excludesSubscriptionQuota } from './server/subscription-quota.mjs'
import { deepSeekBalanceCacheKey, queryDeepSeekBalance } from './server/deepseek-balance.mjs'
import { agyDataDirectory } from './server/agy-session-history.mjs'
import { createAgyReviewArtifacts } from './server/agy-review-artifacts.mjs'
import { createProfileStore, dshDefaults, savedTitleModel, type ProfileSettings } from './server/profile-store.mjs'
import { createProfileDirectories } from './server/profile-directories.mjs'
import { createEngineHttp } from './server/engine-http.mjs'
import { createProfileStatus } from './server/profile-status.mjs'
import { handleSharedAssets } from './server/shared-assets-http.mjs'
import { scheduleHistoryUpgrade } from './server/history-upgrade.mjs'
import { HistoryBusy } from './server/history-write.mjs'
import { createSessionLaunch } from './server/session-launch.mjs'
import { createEngineLogins, profileLoginCommand } from './server/engine-login.mjs'
import { createEngineRegistry } from './registry.mjs'
import { createDshGateway, legacyClaudeDshBinding } from './server/dsh-gateway.mjs'
import { resolveOfficialDeepSeekBalanceKey } from './server/dsh-official-balance-key.mjs'

import { createEngineAdmin } from './server/engine-admin.mjs'
import { createSessionWorkspaceHttp } from './server/session-workspace-http.mjs'
import { sendDirectoryDownload } from './server/workspace-archive.mjs'
import { cancelIdleRelease, createLiveSession, hasPendingTools, syncTurnWait } from './server/live-session.mjs'
import { handoffOptions, changedHandoffOptions, selectedHandoffOptions, verifyHandoffOptions, deliverManualHandoff, deliverChatMessage } from './server/message-delivery.mjs'
import { sessionGroupStore } from './server/session-groups.mjs'
import { changeKey, previousNativeIds, isPreviousNativeParent, isChild, indexedRecord, visibleRecords,
  relatedSessionIds, groupMemberIds, changeGroup } from './server/session-identity.mjs'
import { switchSessionBinding, type BindingChange } from './server/session-binding-switch.mjs'
import { availableDefaultProfileId, createSessionProfiles, dshProfileId, hasSessionHistory, isDshSource, profileSettings } from './server/session-profiles.mjs'
import { createImportReader, historyLocation, historyProfile, importRevision, nativeRevision } from './server/session-history-source.mjs'
import { titlePrefix } from './server/preview-text.mjs'
import { agyAccountPrecheck, isResumeAdapterIdValid, knownNativeLayout, planSessionResume, shouldForkAfterProviderLock, switchedHistoryMetadata } from './server/session-resume-policy.mjs'
import { normalizeCwdKey } from './shared/workspace-path.mjs'
import { supportsNativeSync } from './shared/native-sync.mjs'
import { createSessionEvents } from './server/session-events.mjs'
import { inspectContinuation } from './server/native-continuation.mjs'
import { pendingQueueItem } from './server/turn-input.mjs'
import { createSessionTurns } from './server/session-turns.mjs'
import { createModelRefresh } from './server/session-model-refresh.mjs'
import { sideQuestionText } from './shared/side-question.mjs'
import { createTranscriptView } from './server/session-transcript.mjs'
import { nativeCatalog, nativeId, nativeUuid } from './server/native-history.mjs'
import { terminalResumeCommand } from './server/terminal-resume.mjs'
import { restoreReplyMetadata } from './server/turn-reply.mjs'
import { sessionConfigId, supportsSessionConfig } from './server/session-config.mjs'
import { petEnabled, observePet } from './server/session-pet.mjs'
import { activeTask, compactMessages, forkTailIndex, restoreAgySteeringOrder, restoreCommandExecutions,
  restoreImportedCodexToolOrder, transcriptVersion } from './server/transcript-activity.mjs'
import { cleanHandoffTitle } from './server/handoff.mjs'
import { nativeSessionHeader, readNativeSessionForHandoff } from './server/handoff-messages.mjs'
import { createHandoffHttp, type HandoffFields } from './server/handoff-http.mjs'
import { createHandoffStore } from './server/handoff-store.mjs'
import { createNativeHandoffBridge } from './server/native-handoff-bridge.mjs'
import { recentDshMessages, resolveDshMessage, validHostSessionId } from './server/dsh-message-source.mjs'
import { readTail } from './server/chat-read.mjs'
import { deliverDshMessage } from './server/dsh-message-target.mjs'
import { body, isObject, json, reject, requestError, textField } from './server/http.mjs'
import { attachmentFilename, attachmentsFor, createSessionAttachments } from './server/session-attachments.mjs'
import { createSessionStorage, messageCount, validSessionId } from './server/session-storage.mjs'
import { createSessionResidency, type LoadSession } from './server/session-residency.mjs'
import { createSessionViewState } from './server/session-view-state.mjs'
import { workspaceDiscovery, type WorkspaceCandidate } from './server/workspace-discovery.mjs'
import { createChatToolServer, type ChatTool } from './server/chat-tool.mjs'
import { createChatSend } from './server/chat-send.mjs'

type Identity = Pick<SessionRecord, 'engine' | 'id' | 'remoteId'>
type Row = SessionRecord | (Entry & Partial<SessionRecord>)
type HistoryCheck = 'poll' | 'prompt' | 'force'
type Input = Record<string, unknown>
function permissionDetail(input: unknown) {
  if (!input || typeof input !== 'object') return ''
  return ('command' in input && input.command) || ('file_path' in input && input.file_path) || ('path' in input && input.path) || ''
}

export const name = 'direct-chat'
export const inject = { webServer: true, connection: true, tools: false, subprocess: false, llm: false, attachments: false, settings: false, credentials: false, deepseekAccount: false, configEditor: false, launchEnvironment: false, sessionQuery: false, sessions: false, agents: false, sessionController: false, sessionPersistence: false, agentDefaultModel: false, workspaceRegistry: false }
const base = '/api/direct-chat/sessions'
const store = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'direct-chat')

export function apply(ctx: PluginHost, config: PluginConfig = {}) {
  mkdirSync(store, { recursive: true, mode: 0o700 })
  const attachments = createSessionAttachments(store)
  const { mediaRoot, mediaDirectory, storedAttachment, discardQueueFiles, restoreQueueSizes, sendQueuedImage } = attachments
  const sessions = new Map<string, LiveSession>()
  const sessionStorage = createSessionStorage(store, message => ctx.logger?.warn?.(message))
  const pendingMessageSends = new Set()
  const pendingDrafts = new Set<string>()
  const pendingHandoffOptions = new Set()
  const handoffStore = createHandoffStore(store)
  handoffStore.cleanupOldEntries()
  const nativeHandoffs = createNativeHandoffBridge<string>({ store: handoffStore, createMessageId: () => randomUUID(), broadcastGlobalStatus })
  const { nativeHandoffSnapshot } = nativeHandoffs
  const engines = createEngineRegistry(config)
  const dshGateway = createDshGateway(ctx, (sessionId, catalogChanged) => {
    const s = sessions.get(sessionId)
    if (!s?.adapterLaunch?.dshProfile || !s.adapter || s.configuring || s.unconfirmedOptions === s.adapter) return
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
    if (!message || s.turn?.settling) return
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
    const mode = ['auto', 'converted', 'direct'].includes(override.routePolicy ?? '') ? override.routePolicy : undefined
    const baseUrl = typeof override.baseUrl === 'string' && override.baseUrl.trim() ? override.baseUrl.trim() : undefined
    const authStyle = ['bearer', 'x-api-key'].includes(override.authStyle ?? '') ? override.authStyle : undefined
    return mode || baseUrl || authStyle
      ? { ...(mode ? { mode } : {}), ...(baseUrl ? { baseUrl } : {}), ...(authStyle ? { authStyle } : {}) }
      : undefined
  }, engines.dshClient)
  const catalog = nativeCatalog({registry:engines})
  const readImport = createImportReader(catalog)
  const viewDir = join(store,'workspace-state')
  mkdirSync(viewDir,{recursive:true,mode:0o700})
  const sessionGroups = sessionGroupStore(join(viewDir,'session-groups.sqlite'))
  const { archives, preferences, nativeSends, storePreferences, rememberNativeSend,
    legacyArchived, forgetPreferences, forgetTitles } = createSessionViewState(viewDir)
  const archiveChanges = new Map<string, string>()
  const renameChanges = new Map<string, string>()
  const bindingChanges = new Set<string>()
  const agySigningOut = new Set<string>()
  const deleting = new Map<string, string>()
  const shutdown = createAdapterShutdown()
  const deleted = new Map<string, string[]>()
  let accountUsage = createAccountUsageCache()
  const configuringDshOnly = (s: LiveSession) => s.configuring === 'dsh' && !s.turn
  const activeSession = (s: LiveSession, includeDshConfiguration = true) =>
    Boolean(((includeDshConfiguration || !configuringDshOnly(s)) && (s.busy || s.opening)) ||
      s.forking || s.cancelling || s.bindingChange || activeTask(s.record.taskStatus))
  function requirePresent(id: string, record: Identity | undefined = sessions.get(id)?.record) {
    sessionStorage.requireReadable(id)
    const key=record && changeKey(record)
    if (deleted.has(id) || (key && deleted.has(key))) throw reject(404,'Unknown session')
    if (deleting.has(id) || (key && deleting.has(key))) throw reject(409,'Session deletion in progress')
  }
  async function deletePolicy(provider?: RuntimeEngine, settings?: ProfileSettings) {
    if (typeof provider?.deleteSession !== 'function') return
    try {
      if (!provider.supportsDelete || await provider.supportsDelete() === true) return () => true
      // Never run a profile-supplied executable while listing sessions. These
      // adapters verify the actual command after the user confirms deletion.
      if (settings && provider.checksDeleteOnLaunch === true) {
        const ids = customCliProfiles(provider,settings)
        if (ids.size) return (record: Row) => ids.has(historyLaunchProfile(record,provider) ?? '')
      }
    } catch { /* Optional probes must not disable unrelated sessions. */ }
  }
  async function deleteProvider(record: Row, indexed?: Entry) {
    if (typeof record.remoteId !== 'string' || !nativeUuid.test(record.remoteId) || isChild(record,indexed)) return
    const provider=engines.get(record.engine)
    const allowed = await deletePolicy(provider,readProfiles()[record.engine])
    if (allowed?.(record)) return provider
  }
  function nativeDescendants(engine: string, remoteId: string, catalogRows: ReadonlyMap<string, Entry>) {
    const children=new Map<string, string[]>()
    for (const row of catalogRows.values()) {
      if (row.engine!==engine || !row.nativeParent || !nativeUuid.test(row.remoteId)) continue
      const siblings = children.get(row.nativeParent) ?? []
      siblings.push(row.remoteId)
      children.set(row.nativeParent, siblings)
    }
    const ids=new Set([remoteId])
    for (const id of ids) for (const child of children.get(id) || []) ids.add(child)
    return ids
  }
  function deleteScope(record: Row, remoteIds: Set<string>) {
    const aliases=[...sessions.values()].filter(s=>s.record.engine===record.engine && s.record.remoteId && remoteIds.has(s.record.remoteId))
    const nativeIds=[...remoteIds].map(remoteId=>nativeId(record.engine,remoteId))
    const targets=new Set([record.id,...nativeIds,...aliases.map(s=>s.record.id)])
    const related=new Set(aliases)
    for (const s of sessions.values()) {
      if (s.record.parentId && targets.has(s.record.parentId)) related.add(s)
    }
    const keys=new Set([...targets,...[...related].flatMap(s=>[s.record.id,changeKey(s.record)])])
    return {aliases,related,keys}
  }
  async function purgeDeleted(ids: string[]) {
    sessionGroups.forgetDirect(ids)
    const removedAgyRemotes = new Set<string>()
    for (const id of ids) {
      const s=sessions.get(id)
      if (s) {
        if (s.record.engine === 'agy' && s.record.remoteId && nativeUuid.test(s.record.remoteId)) removedAgyRemotes.add(s.record.remoteId)
        cancelIdleRelease(s)
        await sessionStorage.cancel(id)
        clearInterval(s.indexTimer)
        await Promise.allSettled(s.terminalStarts?.values() ?? [])
        await Promise.all(Array.from(s.terminals?.values() ?? [], term => term.retention.dispose()))
        forgetSession(id)
        for (const res of s.clients) res.end()
      }
      await sessionStorage.remove(id)
      if (lstatSync(mediaRoot,{throwIfNoEntry:false})?.isDirectory()) rmSync(join(mediaRoot,id),{recursive:true,force:true})
    }
    for (const remoteId of removedAgyRemotes) {
      if ([...sessions.values()].some(s => s.record.engine === 'agy' && s.record.remoteId === remoteId)) continue
      const agySessionDir = join(store, 'agy-sessions', remoteId)
      if (!lstatSync(agySessionDir, {throwIfNoEntry:false})?.isDirectory()) continue
      // A legacy refresh may have replaced a token link with the only up-to-date credential.
      const hasCredential = readdirSync(agySessionDir,{withFileTypes:true}).some(entry => entry.isDirectory() &&
        lstatSync(join(agySessionDir,entry.name,'antigravity-oauth-token'),{throwIfNoEntry:false})?.isFile())
      if (!hasCredential) rmSync(agySessionDir, { recursive: true, force: true })
    }
    forgetPreferences(ids)
  }
  async function deleteSession(id: string, data: Input, load: LoadSession) {
    if (!validSessionId(id) || data.confirmId!==id) throw reject(400,'Confirm the exact session ID')
    if (deleting.has(id)) throw reject(409,'Session deletion in progress')
    const previous = deleted.get(id)
    if (previous) {
      await purgeDeleted(previous)
      return { deletedIds: previous }
    }
    let native=await catalog.list()
    const current=sessions.get(id) ?? sessionForNativeAlias(id)
      ?? (id.startsWith('local-') ? [...sessions.values()].find(s=>changeKey(s.record)===id) : undefined)
    let record=current?.record ?? native.get(id)
    if (!record) {
      native=await catalog.list(true)
      record=native.get(id)
    }
    if (!record) throw reject(404,'Unknown session')
    const provider=await deleteProvider(record,native.get(changeKey(record)))
    if (!provider?.deleteSession || !record.remoteId) throw reject(409,'This session does not support native deletion')
    requirePresent(id,record)

    const remoteIds=nativeDescendants(record.engine,record.remoteId,native)
    const {aliases,related,keys}=deleteScope(record,remoteIds)
    for (const key of keys) sessionStorage.requireReadable(key)
    if ([...keys].some(key=>deleting.has(key) || archiveChanges.has(key) || renameChanges.has(key)) || [...related].some(adapterInUse)) {
      throw reject(409,'Wait for the session and active subagents to finish')
    }
    if (!aliases.every(s=>validSessionId(s.record.id))) throw reject(409,'A session alias could not be verified')
    for (const key of keys) deleting.set(key, record.engine)
    try {
      // An unopened alias may have a readable header but damaged messages.
      // Verify it before asking the CLI to remove the other copy.
      for (const s of aliases) await load(s.record)
      controller.signal.throwIfAborted()
      for (const s of aliases) {
        cancelIdleRelease(s)
        const closing = shutdown.release(s)
        if (closing) await closing
      }
      for (const key of keys) shutdown.requireSafe(key)
      const deleteLaunch = historyLaunch(record, provider)
      try {
        await provider.deleteSession({remoteId:record.remoteId,cwd:record.cwd,signal:controller.signal,...deleteLaunch})
      } catch (error) {
        // The native thread may already be gone (a CLI deletion or an opened
        // but unused handoff target). The local record is then the only copy,
        // so finish the deletion locally instead of stranding it.
        const { status, code } = requestError(error)
        if (controller.signal.aborted || (status !== 404 && (status || code)) || !(await nativeSessionMissing(record))) throw error
      }
      const rootIds=[id,changeKey(record),...aliases.filter(s=>s.record.remoteId===record.remoteId).map(s=>s.record.id)]
      const deletedIds=[...new Set(rootIds)]
      for (const removed of deletedIds) deleted.set(removed,deletedIds)
      if (remoteIds.size > 1) {
        const refreshed=await catalog.refreshEngine(record.engine).then(()=>catalog.list()).catch(()=>undefined)
        for (const remoteId of remoteIds) {
          const nativeKey=nativeId(record.engine,remoteId)
          if (remoteId===record.remoteId || !refreshed || refreshed.has(nativeKey)) continue
          deletedIds.push(nativeKey,...aliases.filter(s=>s.record.remoteId===remoteId).map(s=>s.record.id).filter(alias=>alias!==nativeKey))
        }
      } else {
        void catalog.refreshEngine(record.engine).catch(()=>undefined)
      }
      for (const removed of deletedIds) deleted.set(removed,deletedIds)
      await purgeDeleted(deletedIds)
      return {deletedIds}
    } finally {
      for (const key of keys) deleting.delete(key)
    }
  }
  function supportsNativeArchive(record: Row) {
    return Boolean(record.remoteId && typeof engines.get(record.engine)?.setArchived === 'function')
  }
  function supportsLocalArchive(record: Row) {
    return engines.get(record.engine)?.localArchive === true
  }
  // A locally persisted session can outlive its native thread, for example a
  // handoff target that was opened but never received a turn. Only trust this
  // answer when the engine can actually enumerate native history.
  async function nativeSessionMissing(record: Row) {
    const provider = engines.get(record.engine)
    if (!provider?.history || typeof record.remoteId !== 'string' || !nativeUuid.test(record.remoteId)) return false
    try { return !(await nativeEntryFor(record, true, true)) }
    catch { return false }
  }
  function archiveMode(record: Row, indexed?: Entry) {
    if (indexed?.archived !== true && legacyArchived(record)) {
      // Local fallback sets both aliases. A missed index lookup alone isn't
      // evidence that a native thread is gone (e.g. a separate account home).
      if (!indexed && record.remoteId && preferences.get(record.id)?.archived &&
          preferences.get(changeKey(record))?.archived) return 'local'
      return supportsLocalArchive(record) && !supportsNativeArchive(record) ? 'local' : 'legacy'
    }
    if (supportsNativeArchive(record)) return 'native'
    return supportsLocalArchive(record) ? 'local' : 'unsupported'
  }
  function isArchived(record: Row, indexed?: Entry) {
    return Boolean((indexed?.archived ?? record.archived) || legacyArchived(record))
  }
  function syncArchived(record: Row, entry?: Entry) {
    if (typeof entry?.archived === 'boolean') record.archived=entry.archived
  }
  async function changeArchive(record: Row, archived: boolean, entry?: Entry, { refresh = true } = {}) {
    requirePresent(record.id,record)
    const key=changeKey(record)
    if (archiveChanges.has(key)) throw reject(409,'Archive change in progress')
    if (renameChanges.has(key)) throw reject(409,'Rename in progress')
    const all=[...sessions.values()]
    const aliases=all.filter(s=>s.record.id===record.id ||
      (record.remoteId && s.record.engine===record.engine && s.record.remoteId===record.remoteId))
    const roots=new Set([record.id,...aliases.map(s=>s.record.id)])
    let mode=archiveMode(record,entry)
    // Do not let a stale remoteId make a session permanently unarchivable: if
    // the native thread is gone, archive it in DSH instead.
    if (mode === 'native' && !entry && await nativeSessionMissing(record)) mode = 'local'
    if(mode==='unsupported' || (mode==='legacy' && archived && !engines.get(record.engine)?.setArchived)) {
      throw reject(409,'This engine does not support native archiving')
    }
    if(aliases.some(adapterInUse) ||
        (archived && all.some(child=>child.record.parentId && roots.has(child.record.parentId) && adapterInUse(child)))) {
      throw reject(409,'Wait for the active session or subagent to finish')
    }
    archiveChanges.set(key, record.engine)
    try {
      if (mode === 'local') {
        if (archived) {
          for (const s of aliases) {
            cancelIdleRelease(s)
            const closing = shutdown.release(s)
            if (closing) await closing
          }
        }
        shutdown.requireSafe(key)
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
          cancelIdleRelease(s)
          const closing = shutdown.release(s)
          if (closing) await closing
        }
        shutdown.requireSafe(key)
        const provider=engines.get(record.engine)
        if (!provider?.setArchived || !record.remoteId) throw reject(409,'This engine does not support native archiving')
        const launch=historyLaunch(record,provider)
        await provider.setArchived({remoteId:record.remoteId,cwd:record.cwd,archived,signal:controller.signal,...launch})
        record.archived=archived
        for(const s of aliases) {
          s.record.archived=archived
          if (record.engine==='agy' && !agyProfileSharesHistory(provider,agyHistoryProfileId(s.record))) save(s)
        }
        if (refresh) await catalog.refreshEngine(record.engine)
      }
      const previous=preferences.get(record.id) || {}
      // Clear the legacy override, including archive.json, without masking subsequent CLI changes.
      if (legacyArchived(record) || (archived && previous.pinnedAt)) {
        storePreferences(record.id,{...previous,archived:false,pinnedAt:archived ? undefined : previous.pinnedAt})
      }
      // A DSH-local archive also records the native alias; clear it on restore.
      if (!archived && record.remoteId) {
        const nativePrefId=changeKey(record)
        const nativePref=preferences.get(nativePrefId)
        if (nativePref?.archived) storePreferences(nativePrefId,{...nativePref,archived:false})
      }
      record.archived=archived
      for(const s of aliases) s.record.archived=archived
      return {archived}
    } finally {
      archiveChanges.delete(key)
      for (const s of aliases) scheduleRelease(s)
    }
  }
  function sameWorkspaceCwd(a: string, b: string) {
    return normalizeCwdKey(a) === normalizeCwdKey(b)
  }
  async function archiveWorkspace(cwd: string) {
    const native = await catalog.list()
    const cached = [...sessions.values()].map(s => s.record)
    const entries = visibleRecords(cached,native)
    const archivedIds = []
    const refreshedEngines = new Set<string>()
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
        if (current?.clients.size) broadcast(current, 'snapshot', snapshot(current))
      } catch (error) {
        if (requestError(error).status === 409) skippedActive += 1
        else throw error
      }
    }
    if (refreshedEngines.size) {
      await Promise.all([...refreshedEngines].map(engine => catalog.refreshEngine(engine)))
    }
    return { cwd, archivedIds, skippedActive, skippedUnsupported }
  }
  function renameMode(record: Row, entry?: Entry) {
    if (shutdown.failedKeys.has(changeKey(record))) return 'unsupported'
    if (isChild(record,entry) || isArchived(record,entry) || record.resumable===false || entry?.resumable===false) return 'unsupported'
    const provider=engines.get(record.engine)
    if (typeof provider?.rename === 'function') return record.remoteId ? 'native' : 'unsupported'
    return provider?.localRename === true ? 'local' : 'unsupported'
  }
  async function renameSession(record: Row, entry: Entry | undefined, title: string, mode: unknown) {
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
    if (!provider?.rename || !record.remoteId) throw reject(409,'This conversation does not support native renaming')
    const key=changeKey(record)
    if (archiveChanges.has(key) || renameChanges.has(key) || bindingChanges.has(key)) throw reject(409,'Another session change is in progress')
    title=title.replace(/\s+/g,' ').trim()
    renameChanges.set(key, record.engine)
    try {
      const launch=historyLaunch(record,provider)
      await provider.rename({remoteId:record.remoteId,cwd:record.cwd,title,signal:controller.signal,...launch})
      const aliases=[...sessions.values()].filter(s=>s.record.id===record.id || changeKey(s.record)===key)
      const ids=new Set([record.id,key,...aliases.map(s=>s.record.id)])
      forgetTitles(ids)
      for (const s of aliases) {
        s.record.nativeTitle=title
        s.record.nativeRenamed=true
        save(s)
        if (s.clients.size) broadcast(s,'snapshot',snapshot(s))
      }
      await catalog.refreshEngine(record.engine)
      return {title}
    } finally { renameChanges.delete(key) }
  }
  function cleanNativeTitle(title: unknown) {
    if (typeof title !== 'string') return undefined
    const cleaned = cleanHandoffTitle(title)
    return cleaned || undefined
  }
  function displayTitle(record: Row, indexed?: Entry) {
    const indexedTitle = cleanNativeTitle(indexed?.nativeTitle)
    const recordNativeTitle = cleanNativeTitle(record.nativeTitle)
    return preferences.get(record.id)?.title ?? ((record.forkedFrom || record.handoffFrom) && !record.nativeRenamed ? record.title : undefined) ?? indexedTitle ?? recordNativeTitle ?? record.title
  }
  function forkTitle(record: SessionRecord) {
    const title=displayTitle(record) ?? record.engine
    const suffix=/(?:\((\d+)\)|（(\d+)）)$/u.exec(title)
    if(!suffix) return title+' (1)'
    const next=BigInt(suffix[1] ?? suffix[2])+1n
    return title.slice(0,suffix.index)+(suffix[1] ? '('+next+')' : '（'+next+'）')
  }
  function canFork(record: Row) {
    if (shutdown.failedKeys.has(changeKey(record)) || !supportsSessionConfig(record,namedConfigs)) return false
    const definition = engines.get(record.engine)
    return Boolean(record.remoteId && !record.parentId && !record.nativeParent && record.resumable !== false &&
      typeof definition?.fork === 'function' && (definition.forkCapability !== 'negotiated' || record.capabilitiesMedia?.fork))
  }
  function agyForkUnavailable(record: Row) {
    return record.engine==='agy' && engines.get('agy')?.forkCapability==='negotiated' && !record.capabilitiesMedia?.fork
  }
  const statusClients = new Map<ServerResponse, ReturnType<typeof setInterval>>()
  function pendingReviewArtifactsForStatus(s: LiveSession) {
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
      if (isChild(r)) continue
      const pendingReviews = pendingReviewArtifactsForStatus(s)
      const hasAttention = s.permissions.size > 0 || s.elicitations.size > 0 || pendingReviews.length > 0 || chatSend.view(s)?.request
      const state = hasAttention
        ? 'attention'
        : ((!configuringDshOnly(s) && s.busy) || hasPendingTools(s) || showsRunningAgents(s))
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
            detail: permissionDetail(req.toolCall.rawInput),
            options: Array.isArray(req.options) ? req.options.map(o => ({ optionId: o.optionId, name: o.name, kind: o.kind })) : [],
          })),
        } : {}),
        ...(statusElicitations.length > 0 ? { elicitations: statusElicitations } : {}),
      })
    }
    return items.sort((a, b) => b.updatedAt - a.updatedAt)
  }
  function globalStatus() {
    return {petEnabled:petEnabled(),sessions:sessionStatusSnapshot(),nativeHandoffs:nativeHandoffSnapshot(),nativeChatRequests:chatSend.nativeRequests()}
  }
  function broadcastGlobalStatus(extra?: object) {
    if (!statusClients.size) return
    const payload = { ...globalStatus(), ...extra }
    const frame = 'data: ' + JSON.stringify(payload) + '\n\n'
    for (const client of statusClients.keys()) client.write(frame)
  }
  const { readProfiles, writeProfiles, engineProfiles, rememberDshOption } = createProfileStore(store, () => {
    accountUsage = createAccountUsageCache()
  })
  const { allEngineProfileLists, prepareProfileHome, prepareProfileLinks, resolveProfileEnv } = createProfileDirectories(store, engineProfiles)
  let profilesReadable = true
  try { readProfiles() } catch {
    profilesReadable = false
    ctx.logger?.warn?.('Cannot read profiles.json; skipped account directory checks')
  }
  const controller = new AbortController()
  const modelRefresh = createModelRefresh(controller.signal)
  const discovery = workspaceDiscovery({directory:viewDir, registry:ctx.workspaceRegistry, signal:controller.signal,
    warn:message=>ctx.logger?.warn?.(message)})
  const { namedConfigs, requireSessionConfig, supportsNamedSource, checkNamedLaunch, profileConfigChoices, supportsDsh, startConfigured } = createSessionLaunch({
    store, presets: config.sessionConfigs, signal: controller.signal, engineProfiles, prepareProfileLinks, dshGateway,
    capabilities: engine => engines.get(engine),
    agyAccountChanging: id => agySigningOut.has(id) || activeLogin('agy')?.profileId === id,
  })
  const isDshProfile = (engine: string, id: unknown) => dshProfileId(id) && supportsDsh(engine)
  const { sessionProfiles, customCliProfiles, remainingAccounts, nativeDefaultProfileId, sessionProfileId, agyHistoryProfileId,
    profileModelProvider, sharesSessionHistory, accountLaunch } = createSessionProfiles({
    store, engineProfiles, resolveProfileEnv, supportsDsh, dshProfiles: engine => dshGateway.profiles(engine),
    sharedHistoryEnv: engine => engines.get(engine)?.sharedHistoryEnv,
  })
  function agyHistoryHome(record: Row, provider?: RuntimeEngine) {
    return accountLaunch(record, provider, agyHistoryProfileId(record)).env?.HOME
  }
  function agyHistoryDirectory(record: Row, provider?: RuntimeEngine) {
    return agyDataDirectory(agyHistoryHome(record, provider))
  }
  const { reviewArtifacts, agyArtifact } = createAgyReviewArtifacts<Row, RuntimeEngine>({
    store, getProvider: engine => engines.get(engine), historyHome: agyHistoryHome,
  })
  function agyProfileSharesHistory(provider: RuntimeEngine | undefined, profileId?: string) {
    if (!profileId || profileId === 'default' || isDshProfile('agy', profileId)) return true
    const profiles = engineProfiles('agy')
    const profile = provider
      ? sessionProfiles(provider, profiles).find(item => item.id === profileId)
      : profiles.list.find(item => item.id === profileId)
    return Boolean(profile && sharesSessionHistory('agy', profile, profiles.overrides))
  }
  function agyNeedsSeparateHistory(record: Row, provider: RuntimeEngine | undefined, targetProfileId = sessionProfileId(record)) {
    if (record.engine !== 'agy') return false
    const historyProfile = agyHistoryProfileId(record)
    if (historyProfile === targetProfileId) return false
    return !(agyProfileSharesHistory(provider, historyProfile) && agyProfileSharesHistory(provider, targetProfileId))
  }
  function agyLaunchHistory(record: Row, provider: RuntimeEngine | undefined, profileId = sessionProfileId(record)) {
    if (!agyNeedsSeparateHistory(record, provider, profileId)) return
    if (!isDshProfile('agy', profileId)) throw Object.assign(reject(409, 'Switch to the account that owns this Antigravity history before continuing.'), {code:'agy_history_account_required'})
    return agyHistoryDirectory(record, provider)
  }
  function sessionBindings(s: LiveSession, includeDshConfiguration = true) {
    const r=s.record
    const id=sessionProfileId(r)
    const provider=engines.get(r.engine)
    const profiles=engineProfiles(r.engine)
    const available=provider ? sessionProfiles(provider,profiles) : []
    const defaultProfileId=availableDefaultProfileId(profiles.defaultProfileId,available)
    const current=available.find(item=>item.id===id)
    const describe=(item: ConnectionSource)=>{
      const account=provider && sessionProfileIdentity(provider,item)
      const name=provider && sessionProfileName(provider,item,account ?? null)
      const label=item.id==='default'
        ? (name !== item.name && name) || account || 'Default configuration'
        : name || item.id
      const modes = isDshSource(item) ? item.models.map(model=>model.routeMode) : undefined
      const routeMode = modes?.length && modes.every(Boolean) ? (modes.every(mode=>mode===modes[0]) ? modes[0] : 'mixed') : undefined
      return {id:item.id,label,kind:item.kind,isDefault:item.id===defaultProfileId,...(account ? {account} : {}),...(routeMode ? {routeMode} : {})}
    }
    const retainedHistory=hasSessionHistory(r)
    const emptyAgy=r.engine==='agy' && !retainedHistory
    const missingProfile=!current
    const historyProfile=r.engine==='agy' ? available.find(item=>item.id===agyHistoryProfileId(r)) ?? current : current
    const currentSharesHistory=(missingProfile && knownNativeLayout(r.engine) && (!r.agyHistoryProfileId || agyProfileSharesHistory(provider,r.agyHistoryProfileId))) ||
      sharesSessionHistory(r.engine,historyProfile,profiles.overrides)
    const canReturnAgyHome=(item: { id: string })=>r.engine==='agy' && retainedHistory && Boolean(r.agyHistoryProfileId) && item.id===r.agyHistoryProfileId && item.id!==id
    const compatibleSources=sessionConfigId(r)==='default' ? available : available.filter(item=>item.id===id || supportsNamedSource(r.engine,item,profiles.overrides))
    const choices=compatibleSources.filter(item=>item.id===id || (!item.disabled &&
      (emptyAgy || (currentSharesHistory && sharesSessionHistory(r.engine,item,profiles.overrides)) || canReturnAgyHome(item)))).map(describe)
    const key=changeKey(r)
    const canChoose=Boolean(choices.length>(missingProfile ? 0 : 1) &&
      (emptyAgy || currentSharesHistory || choices.some(choice=>canReturnAgyHome(choice))) &&
      (!retainedHistory || (r.engine==='agy' ? nativeUuid.test(r.remoteId ?? '') : r.remoteId)))
    const canConfigure=Boolean(current && supportsNamedSource(r.engine,current,profiles.overrides) &&
      r.messages.length && nativeUuid.test(r.remoteId ?? '') && !s.nativeConflict && !s.nativeReadUnavailable &&
      (!r.agyHistoryProfileId || r.agyHistoryProfileId===id))
    const readOnly=isChild(r) || r.resumable===false || isArchived(r) || shutdown.failedKeys.has(key)
    const busy=(canChoose || canConfigure) && (activeSession(s,includeDshConfiguration) || bindingChanges.has(key) || archiveChanges.has(key) || renameChanges.has(key) || deleting.has(key) ||
      r.queue.length || hasLiveWork(s) || [...sessions.values()].some(other=>other!==s && (
        (other.record.parentId===r.id && activeSession(other,includeDshConfiguration)) ||
        (r.remoteId && other.record.engine===r.engine && other.record.remoteId===r.remoteId && (other.adapter || other.closing || activeSession(other,includeDshConfiguration)))
      )))
    const canSwitch=canChoose && !readOnly && !busy
    const switchBlockedReason=!canSwitch && available.some(item=>item.id!==id && !item.disabled)
      ? readOnly ? 'readOnly' : canChoose && busy ? 'busy' : (!current && !choices.length) || !compatibleSources.some(item=>item.id!==id && !item.disabled) ? 'unavailable' : 'history'
      : undefined
    const selected=choices.find(choice=>choice.id===id) ?? {id,label:r.dshProfileName || profiles.list.find(item=>item.id===id)?.name || id,
      ...(isDshProfile(r.engine,id) ? {kind:'dsh'} : {})}
    return {account:{...selected,canSwitch,choices,...(switchBlockedReason ? {switchBlockedReason} : {})},
      canSwitchConfig:canConfigure && !readOnly && !busy}
  }
  function hasLiveWork(s: LiveSession) {
    return Boolean(s.askingSideQuestion) || s.permissions.size > 0 || s.elicitations.size > 0 || hasPendingTools(s) || hasRunningAgents(s)
  }
  function adapterInUse(s: LiveSession) {
    return activeSession(s) || hasLiveWork(s)
  }
  function closeIdleAdapters(engineId: string, profileId?: string) {
    const closing = []
    for (const s of sessions.values()) {
      if (s.record.engine !== engineId || (profileId && sessionProfileId(s.record) !== profileId) ||
          adapterInUse(s)) continue
      const closed = shutdown.release(s)
      if (closed) closing.push(closed)
    }
    return closing
  }

  function broadcastEngineAccountSnapshots(engineId: string) {
    for (const s of sessions.values()) {
      if (s.record.engine === engineId && s.clients.size) broadcast(s, 'snapshot', snapshot(s))
    }
  }

  const { localIdFor, agentList, notifyAgents, observedAgentStatus, refreshForView, showsRunningAgents,
    hasRunningAgents, refreshIndexedAgents, scheduleAgentRefresh, ensureAgentPoll, detach } = createSessionAgents({
    sessions, signal: controller.signal, children: catalog.children, findChild: nativeEntryFor, broadcastGlobalStatus,
    notifyStatus: (s, status) => broadcast(s, 'observedAgentStatus', status),
    notify: s => {
      broadcast(s, 'agents', agentList(s))
      // A worker can wake the parent just after reporting completion.
      if (s.adapter && !s.clients.size && !adapterInUse(s)) scheduleRelease(s)
    }, interval: record => isAgyChildTranscript(record) ? 2000 : 5000,
  })
  function forgetSession(id: string) {
    sessionStorage.cancel(id)
    const session = sessions.get(id)
    if (session) {
      cancelIdleRelease(session)
      session.inspecting?.controller.abort()
      modelRefresh.forget(session)
      detach(session)
    }
    sessions.delete(id)
  }
  const { profileAuthStatus, replaceDefaultAgyAuth, sessionProfileIdentity, sessionProfileName, listEngineProfilesWithStatus } = createProfileStatus({
    store, signal: controller.signal, engineProfiles, resolveProfileEnv, sessionProfiles,
    adminStatus: engine => engineAdmin.get(engine),
    async refreshSources(engine) { if (supportsDsh(engine)) await dshGateway.refresh().catch(() => {}) },
  })
  const { engineAdmin, inspectEngineAdmin, updateEngineAdmin } = createEngineAdmin({
    signal: controller.signal, engineProfiles, nativeDefaultProfileId, resolveProfileEnv, profileAuthStatus, profileLoginCommand,
    closeIdleAfterUpdate(engineId) {
      closeIdleAdapters(engineId)
      return [...sessions.values()].filter(s => s.record.engine === engineId && (s.adapter || s.opening)).length
    },
  })
  const { activeLogin, handleLogin, disposeLogins } = createEngineLogins({
    store, signal: controller.signal, engineProfiles, readProfiles, writeProfiles, nativeDefaultProfileId, prepareProfileHome, resolveProfileEnv,
    agyAccountChanging: id => agySigningOut.has(id) || [...sessions.values()].some(s => s.record.engine === 'agy' &&
      s.bindingChange && (s.bindingChange.profileId ?? sessionProfileId(s.record)) === id),
    async signedIn(provider, profileId, defaultAuth) {
      closeIdleAdapters(provider.id, profileId)
      accountUsage = createAccountUsageCache()
      await inspectEngineAdmin(provider, { remote: false })
      if (defaultAuth) replaceDefaultAgyAuth(defaultAuth)
      broadcastEngineAccountSnapshots(provider.id)
    },
  })
  const startupCheckTimer = setTimeout(() => {
    void engines.ready.then(() => Promise.allSettled([
      catalog.list(),
      ...engines.list().map(provider => deletePolicy(provider)),
      ...engines.list().filter(p => p.cliInfo || p.checkUpdate || p.authStatus).map(p => inspectEngineAdmin(p, { remote: false })),
    ]))
  }, 150)
  startupCheckTimer.unref?.()
  function attach(record: InitialRecord, draft = false) {
    record.profileId ??= sessionProfileId(record)
    if (isDshProfile(record.engine,record.profileId)) {
      const legacy = legacyClaudeDshBinding(record.profileId)
      if (legacy) Object.assign(record,legacy)
    }
    const session = createLiveSession(record, draft)
    for (const item of session.record.queue) restoreQueueSizes(session, item)
    sessions.set(record.id, session)
    return session
  }
  const transcriptView = createTranscriptView()
  const residency = createSessionResidency(sessions, sessionStorage, transcriptView, adapterInUse, controller.signal, {
    refresh: refreshIndexedAgents, release: shutdown.release, forget: forgetSession,
  })
  const { scheduleRelease } = residency
  const restored = sessionStorage.restore(controller.signal, (record, changed) => {
    const previousProfileId = record.profileId
    const session = attach(record)
    if (changed || record.profileId !== previousProfileId) save(session)
    return true
  }, record => Boolean(profilesReadable || record.profileId || record.imported || record.engine === 'agy')).then(() => !controller.signal.aborted, () => {
    ctx.logger?.warn?.('Could not finish restoring Direct Chat sessions; requests are disabled until restart')
    return false
  })
  function shouldSave(s: LiveSession, record: SessionRecord, force = false) {
    return !deleted.has(record.id) && (force || record.queue.length > 0 ||
      (!s.importViewOnly && (!s.draft || messageCount(record) > 0)))
  }
  function scheduleSave(s: LiveSession) {
    if (controller.signal.aborted || sessions.get(s.record.id) !== s || deleted.has(s.record.id)) return
    sessionStorage.schedule(s.record.id, () => {
      if (!shouldSave(s, s.record)) return
      if (!s.draftGroupId) return s.record
      save(s)
    })
  }
  function save(s: LiveSession, record = s.record, force = false, history?: PreparedHistory) {
    if (!shouldSave(s, record, force)) {
      sessionStorage.cancel(record.id)
      return
    }
    sessionStorage.write(record, history)
    // Only the prepared draft that becomes a conversation takes membership.
    if (s.draftGroupId && (record.messages.length || record.queue.length)) {
      const groupId=s.draftGroupId
      delete s.draftGroupId
      try {
        sessionGroups.change({action:'move',kind:'direct',groupId,cwd:record.cwd},[record.id])
      } catch (error) {
        // A group can be disbanded while its composer is open; keep the accepted message.
        const { status } = requestError(error)
        if (status!==404 && status!==409) ctx.logger?.warn?.('Could not save Direct Chat draft group')
      }
    }
  }
  const deferredClients = new WeakSet<ServerResponse>()
  const streamClosed = (res: ServerResponse) => res.destroyed || res.writableEnded || controller.signal.aborted
  function withDeferredActivity<T extends object>(s: LiveSession, data: T) {
    return { ...data, messages:transcriptView.messages(s.record.messages, s.busy) }
  }
  function broadcast(s: LiveSession, type: string, data: unknown) {
    if (!s.clients.size) return
    let full: string | undefined, deferred: string | undefined
    const frame = (payload: unknown) => 'data: ' + JSON.stringify({ type, data:payload }) + '\n\n'
    for (const res of s.clients) {
      if (streamClosed(res)) continue
      if (type === 'snapshot' && deferredClients.has(res) && isObject(data)) {
        res.write(deferred ??= frame(withDeferredActivity(s, data)))
      } else res.write(full ??= frame(data))
    }
  }
  function publishMessage(s: LiveSession, message: SessionMessage, clearActivity = false) {
    broadcast(s, 'message', { index: s.record.messages.lastIndexOf(message), message, clearActivity })
  }
  function setNativeTitle(s: LiveSession, value: unknown, notify = true) {
    const title = typeof value === 'string' ? titlePrefix(value.replace(/\s+/g,' ').trim(),256) || undefined : undefined
    if (title === s.record.nativeTitle) return false
    s.record.nativeTitle=title
    if (notify && s.clients.size) broadcast(s,'snapshot',snapshot(s))
    return true
  }
  function nativeSyncBusy(s: LiveSession, owner?: BindingChange) {
    return s.busy || s.opening || s.forking || s.cancelling || owner?.interrupted || (s.bindingChange && s.bindingChange!==owner) ||
      hasLiveWork(s)
  }
  function historyLaunchProfile(record: Row, provider?: RuntimeEngine) {
    const id = historyProfile(record)
    if (id && !(record.engine === 'agy' && agyProfileSharesHistory(provider, id))) return id
  }
  function historyLaunch(record: Row, provider?: RuntimeEngine) {
    const id = historyLaunchProfile(record, provider)
    if (!id) return {}
    const { env } = accountLaunch(record, provider, id)
    return env ? { env } : {}
  }
  async function nativeEntryFor(r: Row, force = false, requireSource = false) {
    if (!r.remoteId) return
    const provider = engines.get(r.engine)
    if (!provider) return
    const id = historyProfile(r)
    if (!id || isDshProfile(r.engine,id)) {
      if (force && provider.history) return catalog.findInDirectory(r.engine,r.remoteId)
    } else if (knownNativeLayout(r.engine) || requireSource) {
      const settings = engineProfiles(r.engine)
      const profile = sessionProfiles(provider, settings).find(item => item.id === id)
      if (!profile) {
        if (requireSource) throw reject(409, 'The account bound to this session is unavailable')
        return
      }
      const env = profileSettings(profile, settings.overrides).env
      const privateHome = profile.kind === 'isolated' ? join(store, 'profiles', r.engine, id) : undefined
      const { directory, metadataDirectory } = historyLocation(r.engine, env, privateHome)
      if (directory || (force && provider.history)) return catalog.findInDirectory(r.engine, r.remoteId, directory, metadataDirectory)
    }
    return catalog.find(r.engine, r.remoteId)
  }
  async function mergeNativeContinuation(s: LiveSession, entry: Entry | undefined, mode: HistoryCheck, owner?: BindingChange) {
    const r = s.record
    // A viewer may already be reading the previous revision. Check the file
    // again after that read before accepting a prompt from the browser.
    if (mode === 'prompt' && s.nativeSync) {
      const account = sessionProfileId(r)
      await s.nativeSync
      requirePresent(r.id, r)
      if (sessionProfileId(r) !== account) throw reject(409, 'Session account changed before sending')
    }
    if (!entry || r.remoteId!==entry.remoteId || !r.messages.length || nativeSyncBusy(s,owner)) return false
    if (s.nativeSync) return s.nativeSync
    const { key: revision, reusableForPrompt } = nativeRevision(entry)
    const web = r.messages
    const length = web.length
    const updatedAt = r.updatedAt
    const account = sessionProfileId(r)
    const check = s.nativeMergeCheck
    const read = engines.get(r.engine)?.history?.continuation
    const reuse = mode === 'poll' || (reusableForPrompt && !s.nativeConflict &&
      (check?.fileBacked || (mode === 'prompt' && r.engine === 'codex')))
    if (reuse && !s.nativeReadUnavailable && check?.revision === revision && check.account === account &&
        check.web === web && check.length === length && check.updatedAt === updatedAt) return false
    s.nativeMergeCheck = undefined
    s.nativeSync = (async () => {
      const nativeTailStart = r.nativeTailStart ?? r.claudeTerminalTail?.start
      const cursor = s.nativeCursor?.account === account ? s.nativeCursor?.position : undefined
      const prefix = nativeTailStart == null ? web : web.slice(0, nativeTailStart)
      const inspected = await inspectContinuation(web, {
        nativeTailStart, switched: Boolean(r.hasWebTurns && previousNativeIds(r).length && !isChild(r, entry)),
        attachmentPath: attachment => {
          const file = attachmentFilename(attachment)
          return file && join(mediaRoot, r.id, file)
        },
      }, async position => read && entry.file
        ? read({ file: entry.file, remoteId: entry.remoteId }, prefix, position)
        : { rows: await catalog.messages(entry), start: 0 }, cursor)
      requirePresent(r.id, r)
      if (controller.signal.aborted || sessions.get(r.id) !== s || r.remoteId!==entry.remoteId || sessionProfileId(r)!==account) return false
      if (nativeSyncBusy(s,owner) || r.messages !== web || web.length !== length || r.updatedAt !== updatedAt) return false
      if (entry.file && nativeRevision(entry).key !== revision) {
        s.nativeReadUnavailable = true
        if (mode === 'prompt') throw reject(409, 'CLI history changed while sending. Please retry.')
        return false
      }
      if (!inspected) {
        s.nativeReadUnavailable = true
        return false
      }
      const { window, result } = inspected
      s.nativeReadUnavailable = false
      const wasConflict = s.nativeConflict
      if (result.status === 'synced') {
        const next = { ...r, messages: result.messages, nativeTailStart: result.nativeTailStart, claudeTerminalTail: undefined,
          updatedAt: Math.max(updatedAt || 0, entry.updatedAt || 0, result.messages.at(-1)?.timestamp ?? 0) }
        save(s, next, true)
        Object.assign(r, next)
        shutdown.release(s)
      }
      s.nativeConflict = result.status === 'conflict'
      const position = !s.nativeConflict && r.nativeTailStart == null ? window.checkpoint?.(r.messages) : undefined
      s.nativeCursor = position ? { account, position } : window.start ? s.nativeCursor : undefined
      s.nativeMergeCheck = { revision, account, web: r.messages, length: r.messages.length, updatedAt: r.updatedAt,
        fileBacked: Boolean(window.fileBacked) }
      if (Boolean(wasConflict) !== s.nativeConflict || result.status === 'synced') broadcast(s, 'snapshot', snapshot(s))
      return result.status === 'synced'
    })().finally(() => { s.nativeSync = null })
    return s.nativeSync
  }
  function isAgyChildTranscript(r: SessionRecord) {
    return r.engine === 'agy' && r.imported && r.parentId && !r.requestId && !r.hasWebTurns
  }
  async function syncImportedFromEntry(s: LiveSession, entry: Entry | undefined, mode: HistoryCheck = 'poll', owner?: BindingChange) {
    const r = s.record
    const isolatedAgy = r.engine === 'agy' && agyHistoryProfileId(r) !== 'default' && !isAgyChildTranscript(r)
    if (supportsNativeSync(r.engine) && (!r.imported || r.hasWebTurns || isolatedAgy)) {
      return mergeNativeContinuation(s, entry, mode, owner)
    }
    if (!entry || !r.imported || r.hasWebTurns || isolatedAgy || nativeSyncBusy(s,owner)) {
      return false
    }
    const revision = importRevision(entry,s.importViewOnly)
    const version = transcriptVersion(entry.engine)
    if (!(entry.updatedAt > (r.sourceModified ?? r.updatedAt ?? 0)) && (r.transcriptVersion ?? 0) >= version &&
        (revision === undefined || revision === s.importedTranscriptRevision)) return false
    if (s.nativeSync) return s.nativeSync
    s.nativeSync = (async () => {
      const [messages, metrics] = await Promise.all([
        catalog.messages(entry).then(compactMessages),
        catalog.metrics(entry),
      ])
      requirePresent(r.id, r)
      if (r.remoteId !== entry.remoteId || r.hasWebTurns || nativeSyncBusy(s,owner)) {
        return false
      }
      if (!messages.length && r.messages.length) return false
      r.updatedAt = entry.updatedAt
      r.sourceModified = entry.updatedAt
      s.importedTranscriptRevision = revision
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
      if (['codex', 'agy'].includes(r.engine)) shutdown.release(s)
      return true
    })().finally(() => { s.nativeSync = null })
    return s.nativeSync
  }
  async function refreshNativeMetadata(s: LiveSession) {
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
  const { emit: publishEvent, finishActivity, updateQuestionStep, settlePendingQuestions } = createSessionEvents({
    broadcast, broadcastGlobalStatus, publishMessage, snapshot, save, scheduleSave, setNativeTitle, scheduleRelease, notifyAgents,
    refreshAgents: scheduleAgentRefresh, taskState,
  })
  function indexedParentId(record: Row, entry?: Entry) {
    if (!isPreviousNativeParent(record,entry)) return localIdFor(record.engine,entry?.nativeParent)
  }
  function sessionForNativeAlias(id: string) {
    if (!id?.startsWith('local-')) return
    for (const session of sessions.values()) {
      const record = session.record
      const previous = previousNativeIds(record)
      if (previous.length && (changeKey(record)===id || previous.some(remoteId=>nativeId(record.engine,remoteId)===id))) return session
    }
  }
  function taskState(s: LiveSession, status: string, detail?: string) {
    s.record.taskStatus=status
    s.record.taskDetail=detail
    save(s)
    const parent=s.record.parentId && sessions.get(s.record.parentId)
    if(parent) broadcast(parent,'agents',agentList(parent))
  }
  function canRefreshModels(s: LiveSession) {
    const r = s.record
    if (r.resumable === false || isArchived(r) || isDshProfile(r.engine,r.profileId)) return false
    return s.adapter ? typeof s.adapter.refreshModels === 'function' :
      Boolean(r.remoteId && supportsSessionConfig(r) && engines.get(r.engine)?.inspectModels)
  }
  async function refreshModels(s: LiveSession, force: boolean) {
    if (!canRefreshModels(s) || !s.clients.size || s.busy || s.opening || s.closing || s.inspecting || s.unconfirmedOptions) {
      throw reject(409,'Model refresh unavailable')
    }
    const {adapter, record} = s
    const {remoteId, cwd, profileId, configId} = record
    const definition = engines.get(record.engine)
    await modelRefresh.refresh(s, force, async signal => {
      if (adapter?.refreshModels) return adapter.refreshModels(signal)
      if (!remoteId || !definition?.inspectModels) throw reject(409,'Model refresh unavailable')
      return definition.inspectModels({remoteId,cwd,signal,...accountLaunch(record,definition)})
    }, options => {
      requireWritable(s)
      if (sessions.get(record.id)!==s || s.adapter!==adapter || s.configuring || s.unconfirmedOptions ||
          record.remoteId!==remoteId || record.profileId!==profileId || record.configId!==configId || (!adapter && (s.opening || s.busy))) {
        throw reject(409,'Session changed')
      }
      const changed = !isDeepStrictEqual(modelRefresh.visible(s),options)
      if (adapter) {
        record.options = options
        if (!isDeepStrictEqual(record.capabilitiesMedia,adapter.capabilities)) {
          record.capabilitiesMedia = adapter.capabilities
          broadcast(s,'capabilities',sessionCapabilities(s))
        }
      }
      if (changed) broadcast(s,'options',options)
    })
  }
  function sessionCapabilities(s: LiveSession) {
    const r = s.record
    const media = (s.adapter ? undefined : s.view?.capabilities) ?? r.capabilitiesMedia
    return {...media,...(canRefreshModels(s) ? {refreshModels:true} : {}),readOnly:r.resumable===false || isArchived(r),
      parallel:r.resumable!==false && !r.parentId && r.messages.length>0,steer:typeof s.adapter?.steer === 'function'}
  }
  const receiptView = ({requestId,digest,...receipt}: Delivery) => receipt
  function snapshot(s: LiveSession) {
    const {id, engine, cwd, messages, options} = s.record
    const busy = s.busy && !configuringDshOnly(s)
    const title=displayTitle(s.record)
    const view=s.adapter ? undefined : s.view
    const updates=Array.isArray(view?.commands)
      ? [...s.updates.filter(item=>item.update?.sessionUpdate!=='available_commands_update'),{update:{sessionUpdate:'available_commands_update',availableCommands:view.commands}}]
      : s.updates
    const waitingForAgyCatalog = engine === 'agy' && !isDshProfile(engine,s.record.profileId) && !s.adapter && !isArchived(s.record) && s.record.resumable !== false
    let visibleOptions = waitingForAgyCatalog ? (options ?? []).filter(option => !['model','thought_level'].includes(option.category ?? option.id)) : modelRefresh.visible(s)
    if (!s.adapter && isDshProfile(engine,s.record.profileId)) {
      const profile=dshGateway.profiles(engine).find(item=>item.id===s.record.profileId)
      const currentValue = s.record.dshModel
      if (currentValue && profile?.models.some(model=>model.id===currentValue)) {
        visibleOptions=visibleOptions?.map(option=>option.id==='model' ? {...option,currentValue,
          options:profile.models.map(({id,...rest})=>({value:id,...rest}))} : option)
      }
    }
    return { id, engine, title, cwd, messages, nativeConflict:Boolean(s.nativeConflict), options:visibleOptions, ...sessionBindings(s,false), canFork:canFork(s.record) && !isArchived(s.record), historyNotice:s.record.historyNotice, createdAt:s.record.createdAt, updatedAt:s.record.updatedAt, archived:isArchived(s.record), metrics:s.record.metrics || {}, agents:agentList(s), parentId:s.record.parentId,
      observedAgentStatus:observedAgentStatus(s), forkTailIndex:forkTailIndex(messages),
      ...(agyForkUnavailable(s.record) ? {forkUnavailableReason:'agy-acp'}
        : s.nativeReadUnavailable ? {forkUnavailableReason:'native-history'} : {}),
      configId:sessionConfigId(s.record), engineReady:Boolean(s.adapter), composerReady:Boolean(s.adapter || s.view),
      chatSend:chatSend.view(s),
      ...(s.codexLoginWarning ? {codexLoginWarning:true} : {}),
      ...(s.record.handoffFrom ? { handoffFrom: s.record.handoffFrom } : {}),
      ...(s.record.manualHandoffs?.length ? {manualHandoffs:s.record.manualHandoffs.map(receiptView)} : {}),
      ...(s.record.handoffContext ? { handoffContext: s.record.handoffContext } : {}),
      ...(s.record.pendingHandoff ? { pendingHandoff: s.record.pendingHandoff } : {}),
      ...(engine === 'agy' ? {reviewArtifacts:s.reviewArtifacts ??= reviewArtifacts(s.record)} : {}),
      ...(s.steering?.echo ? {steering:s.steering.echo} : {}),
      ...(s.openError ? { error: s.openError, ...(s.openErrorCode ? { errorCode: s.openErrorCode } : {}) }
        : s.record.lastError ? { error: s.record.lastError } : {}),
      ...(busy && s.retryNotice ? { retry: s.retryNotice } : {}),
      capabilities:sessionCapabilities(s),
      busy, runStartedAt: busy ? (s.turnStartedAt ?? undefined) : undefined, permissions: [...s.permissions.values()], elicitations: [...s.elicitations.values()], updates, queue:s.record.queue, queuePaused:s.queuePaused }
  }
  async function prepareComposer(s: LiveSession) {
    if (s.busy || s.forking || s.cancelling) throw reject(409,'Session is busy')
    if (s.adapter) return
    if (s.inspecting) return s.inspecting.done
    const definition = engines.get(s.record.engine)
    const {remoteId,cwd,profileId}=s.record
    if (!definition?.inspect || !remoteId || !supportsSessionConfig(s.record) || isDshProfile(s.record.engine,profileId)) {
      if (s.nativeConflict) throw reject(409,'Native history has diverged')
      await open(s)
      if (s.adapter && s.clients.size) broadcast(s,'snapshot',snapshot(s))
      return
    }
    // Metadata-only requests must not resume a thread held by an external CLI.
    if (!s.clients.size) throw reject(409,'Session viewer disconnected')
    const inspection = new AbortController()
    const signal = AbortSignal.any([controller.signal,inspection.signal])
    const done = Promise.resolve().then(()=>{
      signal.throwIfAborted()
      return definition.inspect?.({remoteId,cwd,signal,savedOptions:s.record.options,...accountLaunch(s.record,definition)})
    }).then(view=>{
      if (view && !signal.aborted && sessions.get(s.record.id)===s && s.record.remoteId===remoteId && s.record.profileId===profileId &&
          !s.adapter && !s.busy && !s.bindingChange && !s.opening && s.clients.size) {
        modelRefresh.forget(s)
        s.view=view
        modelRefresh.prime(s)
        broadcast(s,'snapshot',snapshot(s))
      }
    }).finally(()=>{ if (s.inspecting?.controller===inspection) s.inspecting=undefined })
    s.inspecting = {controller:inspection,done}
    return done
  }
  async function restoreOptions(adapter: Adapter, options: SessionRecord['options'], keepModelSelection = true) {
    for (const {id,currentValue,category} of options ?? []) {
      if (!keepModelSelection && (['model','thought_level'].includes(category ?? id) || ['reasoning_effort','dsh_title_model'].includes(id))) continue
      const option = adapter.options.find(option => option.id === id)
      if (!option || typeof currentValue !== 'string' || option.currentValue === currentValue) continue
      if (option.type === 'select' && Array.isArray(option.options) && !option.options.some(choice =>
        choice && 'options' in choice ? choice.options.some((entry: { value: string }) => entry?.value === currentValue) : choice?.value === currentValue)) continue
      await adapter.configure(id,currentValue)
    }
  }
  function withChatTool(id:string, definition:RuntimeEngine, start:(tool?:ChatTool)=>Promise<Adapter>) {
    return definition.chatTool === true
      ? chatTools.launch((adapter,name,args,signal) => chatSend.call(id,adapter,name,args,signal),start) : start()
  }
  async function startAdapter(record: SessionRecord, definition: RuntimeEngine, launch: AccountLaunch, emitUpdate: EngineEmit, nextProfileId?: string, purpose?: 'probe') {
    requireSessionConfig(record)
    const switchingAccount=Boolean(nextProfileId), engine=record.engine
    const {resumeId,replayHistory,missingResumeId}=planSessionResume({engine,switchingAccount,retainedHistory:hasSessionHistory(record),
      remoteId:record.remoteId,resumeEmpty:definition.resumeEmpty,replayHistory:definition.replayHistory,imported:record.imported,hasMessages:Boolean(record.messages.length)})
    if (missingResumeId) throw reject(409,'The native conversation cannot be resumed with this account')
    const profileId=nextProfileId ?? sessionProfileId(record)
    const historyDirectory=resumeId && agyLaunchHistory(record,definition,profileId)
    const savedOptions=record.options
    let forkedForProvider = false
    const start = (chatTool?:ChatTool) => startConfigured(record,launch,record.id,async options=>{
      const params = {engine:record.engine,cwd:record.cwd,...options,signal:controller.signal,emit:emitUpdate,...(chatTool ? {chatTool} : {}),
        ...(nextProfileId ? {switchingAccount:true} : {})}
      try {
        const input = {...params,resumeId,forkRecipe:record.forkRecipe,replayHistory,
          ...(historyDirectory ? {historyDirectory} : {})}
        return await definition.start(input)
      } catch (error) {
        if (!definition.fork || !resumeId || !shouldForkAfterProviderLock({engine,switchingAccount,resumeId,canFork:true,errorCode:requestError(error).code,
          isDshTarget:Boolean(launch.dshProfile),targetModelProvider:launch.modelProvider,currentModelProvider:record.modelProvider})) throw error
        forkedForProvider = true
        return definition.fork({...params,sourceId:resumeId})
      }
    })
    const adapter:Adapter = purpose === 'probe' || isChild(record) ? await start() : await withChatTool(record.id,definition,start)
    try {
      if (!isResumeAdapterIdValid({switchingAccount,resumeId,forkedForProvider,adapterId:adapter.id})) {
        throw reject(409,'The selected account could not continue this conversation')
      }
      if (record.remoteId || record.parentId || savedOptions?.length) {
        const keepModelSelection = !launch.dshProfile && !(nextProfileId && isDshProfile(record.engine,sessionProfileId(record)))
        await restoreOptions(adapter,savedOptions,keepModelSelection)
      }
      return adapter
    } catch (error) {
      record.options=savedOptions
      await shutdown.close(adapter, record, nextProfileId).catch(()=>{})
      throw error
    }
  }
  function adapterFields(adapter: Adapter, definition: RuntimeEngine) {
    return {remoteId:adapter.id,options:adapter.options,modelProvider:adapter.modelProvider,
      capabilitiesMedia:adapter.capabilities || {},composerCapabilitiesVersion:definition.composerVersion}
  }
  function dshAdapterFields(launch: AccountLaunch | undefined, adapter: Adapter) {
    if (!launch?.dshProfile || !launch.engine) return {dshProfileName:undefined,dshModel:undefined,dshReasoningEffort:undefined}
    return {
      dshProfileName:dshGateway.profiles(launch.engine).find(item=>item.id===launch.dshProfile)?.name,
      dshModel:adapter.getDshModel?.() ?? adapter.options.find(option=>option.id==='model')?.currentValue,
      dshReasoningEffort:adapter.getDshReasoningEffort?.(),
    }
  }
  function releaseUnconfirmed(s: LiveSession) {
    if (s.unconfirmedOptions && s.adapter===s.unconfirmedOptions && !s.turn && !hasLiveWork(s)) shutdown.release(s)
  }
  async function resetFailedConfiguration(s: LiveSession, adapter: Adapter) {
    if (s.adapter!==adapter) return
    // Do not close a writer that woke or still owns a background task.
    s.unconfirmedOptions = adapter
    releaseUnconfirmed(s)
    if (s.closing) await s.closing
  }
  async function configureDshOption(s: LiveSession, adapter: Adapter, id: string, value: string) {
    const option = adapter.options.find(option=>option.id===id)
    if (!option?.options.some(choice=>'value' in choice && choice.value===value)) {
      throw reject(409,id==='reasoning_effort' ? 'The selected dsh reasoning effort is unavailable' : 'The selected dsh model is unavailable')
    }
    if (option.currentValue===value) {
      rememberDshOption({...s.record,profileId:sessionProfileId(s.record)},id,value)
      return
    }
    let optionsChanged, mediaChanged
    try {
      await adapter.configure(id,value)
      requireWritable(s)
      if (s.adapter!==adapter) throw reject(409,'Engine disconnected during configuration')
      const options = adapter.options
      const capabilitiesMedia = adapter.capabilities
      optionsChanged = !isDeepStrictEqual(s.record.options,options)
      mediaChanged = !isDeepStrictEqual(s.record.capabilitiesMedia,capabilitiesMedia)
      const next = {...s.record,options,capabilitiesMedia,...dshAdapterFields(s.adapterLaunch,adapter)}
      save(s,next)
      Object.assign(s.record,next)
      s.adapterLaunch = {...s.adapterLaunch,dshModel:next.dshModel,dshReasoningEffort:next.dshReasoningEffort,dshTitleModel:savedTitleModel(next.options)}
      rememberDshOption({...next,profileId:sessionProfileId(next)},id,value)
    } catch (error) {
      // A timed-out control request can still change Claude's model. Reopen with the saved selection.
      await resetFailedConfiguration(s,adapter)
      throw error
    }
    if (optionsChanged) broadcast(s,'options',s.record.options)
    if (mediaChanged) broadcast(s,'capabilities',sessionCapabilities(s))
  }
  function prepareAccountSwitch(s: LiveSession, profileId: string) {
    const r=s.record
    const definition=engines.get(r.engine)
    if (!definition) throw reject(409, 'The account bound to this session is unavailable')
    const launch=accountLaunch(r,definition,profileId,true)
    checkNamedLaunch(r,launch)
    const precheck=agyAccountPrecheck({engine:r.engine,isDshTarget:Boolean(launch.dshProfile),profileId,hasAuthStatus:Boolean(definition.authStatus)})
    return {
      checkAccess:precheck.checkLoginTransition ? async ()=>{
        if (agySigningOut.has(profileId) || activeLogin('agy')?.profileId===profileId) {
          throw reject(409,'Finish signing in or out before switching accounts')
        }
        if (precheck.checkAuthStatus) {
          const auth=await profileAuthStatus(definition,profileId,launch.env)
          if (!auth?.authenticated) throw reject(409,'Sign in to the selected Antigravity account before switching')
        }
      } : undefined,
      start(emitUpdate: EngineEmit) {
        // A background release may have failed while the switch waited for it.
        shutdown.requireSafe(changeKey(r))
        return startAdapter(r,definition,launch,emitUpdate,profileId)
      },
      binding(adapter: Adapter) {
        requirePresent(r.id,r)
        controller.signal.throwIfAborted()
        if (!isDeepStrictEqual(launch,accountLaunch(r,definition,profileId,true)) || !sessionBindings(s).account.choices.some(item=>item.id===profileId)) {
          throw reject(409,'The selected account changed while opening the conversation')
        }
        const retainedHistory=hasSessionHistory(r)
        const history=switchedHistoryMetadata({engine:r.engine,retainedHistory,remoteId:r.remoteId,adapterId:adapter.id,
          previousRemoteIds:r.previousRemoteIds,separateAgyHistory:retainedHistory && agyNeedsSeparateHistory(r,definition,profileId),agyHistoryProfileId:agyHistoryProfileId(r)})
        const next={...r,...adapterFields(adapter,definition),...dshAdapterFields(launch,adapter),...history,profileId,capabilities:[]}
        if (next.agyHistoryProfileId===undefined) delete next.agyHistoryProfileId
        return {record:next,launch:boundLaunch(launch,next)}
      },
    }
  }
  function boundLaunch(launch: AccountLaunch, record: SessionRecord) {
    return launch.dshProfile ? {...launch,dshModel:record.dshModel,dshReasoningEffort:record.dshReasoningEffort,dshTitleModel:savedTitleModel(record.options)} : launch
  }
  function prepareConfigSwitch(s: LiveSession, change: BindingChange & {configId:string}) {
    const {configId}=change
    const r=s.record, definition=engines.get(r.engine)
    if (!definition) throw reject(409,'Engine not configured')
    const profileId=sessionProfileId(r), remoteId=r.remoteId
    const launch=accountLaunch(r,definition,profileId)
    const selection=checkNamedLaunch({...r,configId},launch)
    const validate=()=>{
      requirePresent(r.id,r)
      controller.signal.throwIfAborted()
      shutdown.requireSafe(changeKey(r))
      const profiles=engineProfiles(r.engine)
      const source=sessionProfiles(definition,profiles).find(item=>item.id===profileId)
      if (!source || !supportsNamedSource(r.engine,source,profiles.overrides) || sessionProfileId(r)!==profileId ||
          !isDeepStrictEqual(launch,accountLaunch(r,definition)) || !isDeepStrictEqual(selection,checkNamedLaunch({...r,configId},launch))) {
        throw Object.assign(reject(409,'The source or configuration changed while opening the conversation'),{code:'config_source_changed'})
      }
      if (r.remoteId!==remoteId || s.nativeConflict || s.nativeReadUnavailable || isArchived(r) || isChild(r) ||
          r.resumable===false || hasLiveWork(s) || r.queue.length) throw configHistoryError()
    }
    return {
      async checkAccess() {
        // Only this lock holder may import terminal turns before replacing the writer.
        const entry=await nativeEntryFor(r,true,true)
        if (!entry || entry.remoteId!==remoteId || entry.resumable===false || isArchived(r,entry) || isChild(r,entry) ||
            activeTask(entry.status) || entry.status==='in_progress') throw configHistoryError()
        await refreshIndexedAgents(s)
        if (hasLiveWork(s)) throw configHistoryError()
        await syncImportedFromEntry(s,entry,'force',change)
        validate()
        if (sessionStorage.pending(s.record.id)) save(s)
      },
      start(emitUpdate: EngineEmit) {
        // Closing the old CLI may have yielded to source edits or sign-out.
        validate()
        return startAdapter({...r,configId},definition,launch,emitUpdate)
      },
      binding(adapter: Adapter) {
        validate()
        if (adapter.id!==remoteId) throw configHistoryError()
        const fields=adapterFields(adapter,definition)
        if (r.options?.some(({id,currentValue})=>typeof currentValue==='string' &&
            !fields.options.some(option=>option.id===id && option.currentValue===currentValue))) {
          throw Object.assign(reject(409,'The selected configuration could not preserve the current session options'),{code:'config_options_changed'})
        }
        return {record:{...r,...fields,configId,capabilities:[]},launch}
      },
    }
  }
  function configHistoryError() {
    return Object.assign(reject(409,'Cannot verify an idle, resumable CLI history'),{code:'config_history_unavailable'})
  }
  async function switchBinding(s: LiveSession, change: BindingChange) {
    requireWritable(s)
    const {account,canSwitchConfig}=sessionBindings(s)
    if (change.configId!==undefined) {
      if (change.configId===sessionConfigId(s.record)) return
      if (!canSwitchConfig || s.nativeSync || s.historyRepair) throw configHistoryError()
    } else {
      if (change.profileId===account.id) return
      requireSessionConfig(s.record)
      if (!account.choices.some(choice=>choice.id===change.profileId)) throw reject(409,'This account cannot continue the conversation')
      if (!account.canSwitch) throw reject(409,'The session cannot change accounts right now')
    }
    await switchSessionBinding(s,change,{
      currentProfileId:account.id,key:changeKey(s.record),locks:bindingChanges,
      close:(adapter, owner)=>shutdown.close(adapter, s.record, owner),
      prepare:()=>change.configId!==undefined ? prepareConfigSwitch(s,change) : prepareAccountSwitch(s,change.profileId),
      save:(next,force)=>save(s,next,force),emit:(...event: SessionEvent)=>emit(s,...event),
      notify(){
        if (!s.bindingChange) scheduleRelease(s)
        broadcast(s,'snapshot',snapshot(s))
        broadcastGlobalStatus()
      },
    })
    if (s.adapter) watchAdapter(s,s.adapter)
  }
  function watchAdapter(s: LiveSession, adapter: Adapter) {
    modelRefresh.prime(s)
    if (!(adapter.disconnected instanceof Promise)) return
    const disconnected = () => {
      if (controller.signal.aborted || s.adapter !== adapter || sessions.get(s.record.id) !== s) return
      // Detach immediately; open() still waits for the writer's confirmed shutdown.
      shutdown.release(s)
      let changed = false
      for (const agent of s.record.nativeAgents ?? []) {
        if (!activeTask(agent.status) && agent.status !== 'in_progress') continue
        agent.status = 'interrupted'
        delete agent.startedAt
        changed = true
      }
      if (changed) {
        notifyAgents(s)
        scheduleSave(s)
      }
      if (s.clients.size) broadcast(s,'snapshot',snapshot(s))
      broadcastGlobalStatus()
      scheduleRelease(s)
    }
    void adapter.disconnected.then(disconnected,disconnected)
  }
  async function open(s: LiveSession, purpose?: 'probe') {
    requireWritable(s)
    releaseUnconfirmed(s)
    if (s.unconfirmedOptions) throw reject(409,'Wait for background work to finish before reopening the session')
    cancelIdleRelease(s)
    if (s.closing) await s.closing
    requireWritable(s)
    if (s.adapter) return s.adapter
    if (!s.opening) {
      modelRefresh.forget(s)
      s.codexLoginWarning=false
      s.openError = undefined
      s.openErrorCode = undefined
      s.opening = (async () => {
        const r = s.record
        const definition = engines.get(r.engine)
        if (!definition) throw reject(404,'Engine not configured')
        const launch=accountLaunch(r,definition)
        let adapter: Adapter | undefined, starting=true
        try {
          adapter=await startAdapter(r,definition,launch,(...event)=>{
            if (starting || s.adapter===adapter) emit(s,...event)
          },undefined,purpose)
          controller.signal.throwIfAborted()
          const pending = shouldSave(s,r) && sessionStorage.prepareHistory(r)
          const history = pending ? await pending : undefined
          try {
            requireWritable(s)
            const next={...r,...adapterFields(adapter,definition),...(launch.dshProfile ? dshAdapterFields(launch,adapter) : {})}
            save(s,next,false,history)
            Object.assign(r,next)
          } finally { history?.discard() }
        } catch (error) {
          starting=false
          if (adapter) await shutdown.close(adapter, r).catch(()=>{})
          throw error
        }
        starting=false
        s.adapter = adapter
        watchAdapter(s,adapter)
        s.adapterLaunch=boundLaunch(launch,r)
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
  const { emit, runTurn, replaceQueue, queueFailure, enqueue, editQueueItem, startPrompt, drainQueue, runSteer, cancelTurn } = createSessionTurns({
    prepareHistory: sessionStorage.prepareHistory,
    shareSettledHistory: record => {
      void sessionStorage.shareSettledHistory(record,transcriptView.transfer).catch(() => {
        ctx.logger?.warn?.('Could not reuse a Direct Chat history snapshot; keeping live messages')
      })
    },
    attachments, open, requireWritable, reviewArtifacts, scheduleRelease, save, taskState, broadcast, broadcastGlobalStatus,
    snapshot, emit: publishEvent, finishActivity, settlePendingQuestions, release: shutdown.release, releaseUnconfirmed,
    canDrain: record => !controller.signal.aborted && !isArchived(record) && !archiveChanges.has(changeKey(record)),
    resolvePrompt: (engine, input) => {
      if (sideQuestionText(input.text) !== undefined) throw reject(400, 'Use the side question action for /btw')
      return engines.get(engine)?.resolvePrompt?.(input)
    },
    refreshEngine: engine => catalog.refreshEngine(engine),
    refreshAfterTurn(s) {
      void refreshIndexedAgents(s).then(() => ensureAgentPoll(s)).catch(() => {})
      // Start the viewer's comparison while the user is reading the reply.
      if (s.record.engine !== 'codex' || !s.clients.size || s.record.queue.length || isChild(s.record)) return
      void residency.reading(async read => {
        const r = s.record, account = sessionProfileId(r)
        await read(r)
        if (!s.clients.size || nativeSyncBusy(s) || controller.signal.aborted) return
        const entry = await nativeEntryFor(r, true)
        if (!s.clients.size || controller.signal.aborted || sessions.get(r.id) !== s || sessionProfileId(r) !== account) return
        await mergeNativeContinuation(s, entry, 'poll')
      }).catch(() => {})
    },
  })
  function requireWritable(s: LiveSession) {
    requirePresent(s.record.id,s.record)
    shutdown.requireSafe(changeKey(s.record))
    if (bindingChanges.has(changeKey(s.record))) throw reject(409,'Session account or configuration change in progress')
    if (s.record.engine === 'agy' && agySigningOut.has(sessionProfileId(s.record))) {
      throw reject(409, 'This account is signing out')
    }
    if (isArchived(s.record) || archiveChanges.has(changeKey(s.record))) {
      throw reject(409,'Restore the session or finish the archive operation before continuing')
    }
    if (s.record.resumable===false) throw reject(409,'Read-only subagent transcript')
    if (controller.signal.aborted) throw reject(503,'Direct Chat is shutting down')
  }
  async function discardHandoffDraft(s?: LiveSession) {
    if (!s?.draft || s.record.messages.length || s.record.queue.length || s.clients.size || s.busy) return
    forgetSession(s.record.id)
    shutdown.release(s)
    await s.closing
  }
  const delivery: Omit<MessageDeliveryDependencies<LiveSession>, 'lookup'> = {
    sessions, nativeSends, rememberNativeSend, hasEngine: id => engines.has(id), requireWritable, displayTitle,
    activeSession, hasRunningAgents, hasPendingTools, requireSessionConfig, drainQueue, queueFailure,
    checkAgyLaunchHistory: record => agyLaunchHistory(record, engines.get(record.engine)),
    startPrompt: (session, text, confirm) => startPrompt(session, text, [], undefined, confirm),
    resolveNativeSource: (id, locator, role, text) => resolveDshMessage(ctx, id, locator, role, text, controller.signal),
    deliverNative: input => deliverDshMessage(ctx, { ...input, signal: controller.signal }),
    listNativeWorkspaces: () => ctx.workspaceRegistry?.list?.(),
    hasPendingNativeHandoff: id => Boolean(handoffStore.getPendingNative(id)),
  }
  const chatTools = createChatToolServer()
  const chatSend = createChatSend({
    sessions,list:listRows,
    async recent({id,engine,cwd},signal) {
      if (engine==='native') return recentDshMessages(ctx,id.slice('native:'.length),cwd,signal)
      const record=sessions.get(id)?.record
      const entry=record ? undefined : (await catalog.list()).get(id)
      const row=record ?? entry
      if (!row || row.cwd!==cwd || row.engine!==engine || isChild(row)) throw reject(409,'Session unavailable')
      const key=changeKey(row)
      const verify=()=>{
        signal.throwIfAborted()
        requirePresent(id,row)
        if (record!==sessions.get(id)?.record || changeKey(row)!==key || isArchived(row) || archiveChanges.has(key) || bindingChanges.has(key)) throw reject(409,'Session changed')
      }
      verify()
      if (entry) {
        const revision=importRevision(entry,true)
        const messages=await catalog.messages(entry)
        verify()
        if (revision!==importRevision(entry,true)) throw reject(409,'Transcript changed')
        return {messages:messages.slice(-readTail),total:messages.length}
      }
      if (!record) throw reject(409,'Session unavailable')
      const result=await sessionStorage.recent(record,readTail,signal)
      verify()
      return result
    },
    nativeChanged:() => { if (!controller.signal.aborted) broadcastGlobalStatus() },
    busy:s => Boolean(activeSession(s) || s.record.queue.length || s.closing || hasPendingTools(s) || hasRunningAgents(s)),
    changed(s) {
      if (controller.signal.aborted) return
      if (s.clients.size) broadcast(s,'snapshot',snapshot(s))
      broadcastGlobalStatus()
    },
    deliver:input => residency.reading(load => deliverChatMessage(input,{...delivery,lookup:lookupSession.bind(undefined,load)})),
  })
  function nativeGroupWorkspace(sessionId: string) {
    const workspace = ctx.workspaceRegistry?.list?.().find(ws => ws.sessionIds?.includes(sessionId))?.path
      || nativeSessionHeader(ctx.sessions?.get?.(sessionId))?.cwd
    if (workspace || !ctx.sessionQuery?.observeSession) return workspace
    return ctx.sessionQuery.observeSession(sessionId, { signal: controller.signal, projectionMode: 'none' })
      .catch(() => null).then(view => {
        try { return view?.header?.cwd } finally { view?.[Symbol.dispose]?.() }
      })
  }
  async function listRows(relatedTo: string | null, refreshSidebar = false) {
    const native = await catalog.list()
    const cached = [...sessions.values()].map(s=>s.record)
    const entries: Row[] = visibleRecords(cached,native)
    const related = relatedTo ? relatedSessionIds(cached, relatedTo, nativeSends.values()) : undefined
    const engineIds = [...new Set(entries.map(r => r.engine).filter(id => engines.has(id)))]
    const profileData = readProfiles()
    const deletableEngines = new Map<string, (record: Row) => boolean>()
    const resumeEngines = new Map<string, Pick<RuntimeEngine, 'terminalResumeArgs'>>()
    await Promise.all(engineIds.map(async engineId => {
      const provider = engines.get(engineId)
      if (provider?.prepareTerminalResume) {
        const available=await Promise.resolve().then(()=>provider.prepareTerminalResume?.()).catch(()=>undefined)
        resumeEngines.set(engineId,available ?? {})
      }
      const allowed = await deletePolicy(provider,profileData[engineId])
      if (allowed) deletableEngines.set(engineId,allowed)
    }))
    const activeKeys = new Set(shutdown.failedKeys)
    const nativeWriters = new Set<string>()
    for (const s of sessions.values()) {
      const r=s.record
      if (s.adapter || s.closing || r.queue.length || s.permissions.size || s.elicitations.size || hasPendingTools(s) || hasRunningAgents(s)) nativeWriters.add(changeKey(r))
      if (!adapterInUse(s)) continue
      activeKeys.add(changeKey(r))
      if (r.parentId) {
        activeKeys.add(r.parentId)
        const parent=sessions.get(r.parentId)?.record
        if (parent) activeKeys.add(changeKey(parent))
      }
    }
    const rows=[]
    const memberships=sessionGroups.directMembers()
    const candidates: WorkspaceCandidate[] | undefined = refreshSidebar ? [] : undefined
    for(const r of entries) {
      const key=changeKey(r)
      if(!engines.has(r.engine) || deleted.has(r.id) || deleted.has(key)) continue
      const indexed = indexedRecord(r,native)
      // A running adapter and its terminal transcript can have different local IDs.
      if(isChild(r,indexed)) continue
      const source = profileData[r.engine]
      const supportsEngineDelete = typeof r.remoteId === 'string' && nativeUuid.test(r.remoteId) &&
        deletableEngines.get(r.engine)?.(r)
      const canDelete=Boolean(supportsEngineDelete && !deleting.has(key) && !archiveChanges.has(key) &&
        !activeKeys.has(r.id) && !activeKeys.has(key))
      const renaming=renameMode(r,indexed)
      const mode=archiveMode(r,indexed)
      const archived=isArchived(r,indexed), readOnly=r.resumable===false || indexed?.resumable===false
      candidates?.push({cwd:r.cwd, archived, readOnly, workspaceDiscovery:indexed?.workspaceDiscovery})
      const resumeCommand = indexed && indexed.resumable !== false &&
        !isArchived(r,indexed) && !activeKeys.has(r.id) && !activeKeys.has(key) && !nativeWriters.has(key) &&
        !bindingChanges.has(key) && !archiveChanges.has(key) && !renameChanges.has(key) && !deleting.has(key) &&
        terminalResumeCommand(resumeEngines.get(r.engine) ?? engines.get(r.engine), {...r, modelProvider:r.modelProvider ?? indexed.modelProvider},
          r.profileId ?? (r.imported || r === indexed || r.engine === 'agy' ? 'default' : nativeDefaultProfileId(r.engine,source?.defaultProfileId ?? 'default')), source?.overrides ?? {})
      const group=memberships.size && groupMemberIds(r).map(id=>memberships.get(id)).find(g=>g && g.workspace===normalizeCwdKey(r.cwd))
      rows.push({id:r.id,engine:r.engine,title:displayTitle(r,indexed),pinned:Boolean(preferences.get(r.id)?.pinnedAt),pinnedAt:preferences.get(r.id)?.pinnedAt,canFork:canFork(r) && !sessions.get(r.id)?.busy,cwd:r.cwd,origin:r.id.startsWith('local-')?'terminal':'web',
        ...(group ? {sessionGroup:{id:group.id,name:group.name}} : {}),
        ...(related?.has(r.id) ? {related:true} : {}),
        ...(resumeCommand ? {resumeCommand} : {}),
        ...(agyForkUnavailable(r) ? {forkUnavailableReason:'agy-acp'} : {}),
        isChild:false, readOnly,
        actions:{delete:canDelete,rename:renaming!=='unsupported'}, renameMode:renaming,
        archiveMode:mode, canNativeArchive:mode!=='local' && supportsNativeArchive(r), archived, createdAt:r.createdAt ?? indexed?.createdAt,
        updatedAt:Math.max(r.updatedAt || 0,indexed?.updatedAt || 0) || r.createdAt || 0})
    }
    if (candidates) discovery.schedule(candidates)
    if (relatedTo && !relatedTo.startsWith('native:') && ctx.sessionController?.list && ctx.sessionPersistence && ctx.workspaceRegistry?.list) {
      const attached=new Map(ctx.workspaceRegistry.list().flatMap(w=>w.sessionIds.map(id=>[id,w.path])))
      const archived=new Set(ctx.workspaceRegistry.archivedSessionIds)
      const groups=new Map(sessionGroups.list().flatMap(g=>g.nativeIds.map(id=>[id,g])))
      // Use the host's sidebar summaries; do not load or resume each native transcript for the picker.
      const summaries=await ctx.sessionController.list({},controller.signal).catch(()=>null)
      for (const item of summaries?.items ?? []) {
        const id=item.sessionId, cwd=attached.get(id), key='native:'+id
        if (!cwd || !sameWorkspaceCwd(cwd,item.cwd) || !validHostSessionId(id) || archived.has(id) || item.blank || item.origin==='subagent' || item.formatStatus==='migration-required') continue
        const group=groups.get(id)
        rows.push({id:key,nativeSessionId:id,engine:'native',native:true,cwd,title:item.projections?.values?.title || basename(cwd) || id,
          busy:item.running,updatedAt:item.updatedAt,related:related?.has(key),
          ...(group && sameWorkspaceCwd(cwd,group.cwd) ? {sessionGroup:{id:group.id,name:group.name}} : {})})
      }
    }
    return rows.sort((a,b)=>b.updatedAt-a.updatedAt)
  }
  async function loadMissingMetrics(session: LiveSession, entry?: Entry) {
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
      if ((['inputTokens','outputTokens'] as const).every(key =>
        current[key]===undefined || metrics[key]===undefined || current[key]===metrics[key])) {
        if (current.contextUsed===undefined && metrics.contextUsed!==undefined) {
          current.contextUsed=metrics.contextUsed
          if (metrics.contextEstimated) current.contextEstimated=true
        }
        for (const key of ['contextSize','reasoningTokens'] as const) {
          if (current[key]===undefined && metrics[key]!==undefined) current[key]=metrics[key]
        }
      }
    }
  }
  async function repairHistory(session: LiveSession, entry?: Parameters<typeof catalog.messages>[0]) {
    const record = session.record
    if (session.busy || session.opening || !supportsNativeSync(record.engine)) return
    const version = transcriptVersion(record.engine)
    if ((record.transcriptVersion ?? 0) >= version) return
    if (!record.messages.length) return
    const historyProfile = record.engine === 'agy' ? agyHistoryProfileId(record) : undefined
    if (!entry && historyProfile && historyProfile !== 'default' && record.remoteId && nativeUuid.test(record.remoteId)) {
      try {
        const directory = agyHistoryDirectory(record, engines.get('agy'))
        entry = { engine: 'agy', cwd: record.cwd, remoteId: record.remoteId, file: join(directory, 'conversation_summaries.db') }
      } catch { return }
    }
    if (!entry) return
    const web=record.messages, updatedAt=record.updatedAt, profileId=sessionProfileId(record)
    session.historyRepair ??= (async () => {
      const native = await catalog.messages(entry).catch(() => [])
      requirePresent(record.id, record)
      if (!native.length || session.busy || session.opening || session.record !== record ||
          record.remoteId !== entry.remoteId || web!==record.messages || updatedAt!==record.updatedAt || profileId!==sessionProfileId(record) ||
          session.bindingChange || (historyProfile && historyProfile !== agyHistoryProfileId(record))) return
      // Repairs replace top-level fields, leaving decoded nested values immutable.
      for (const [pos,row] of web.entries()) if (Object.isFrozen(row)) web[pos] = {...row}
      if (!session.nativeConflict) restoreReplyMetadata(web,native)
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
  async function lookupSession(load: LoadSession, id: string, refreshBeforePrompt = false, fork?: 'session' | 'footer'): Promise<LiveSession | undefined> {
    const existing=sessions.get(id) ?? sessionForNativeAlias(id)
    id=existing?.record.id ?? id
    if (existing) {
      const pending = load(existing.record)
      if (pending) { await pending; requirePresent(id, existing.record) }
    }
    if (existing?.bindingChange) return existing
    const force = Boolean((refreshBeforePrompt || fork) && existing?.record.messages.length &&
      supportsNativeSync(existing.record.engine) &&
      !nativeSyncBusy(existing))
    const check: HistoryCheck = !force ? 'poll' : fork ? 'force' : 'prompt'
    const isolatedAgyHistory = existing?.record.engine === 'agy' && agyHistoryProfileId(existing.record) !== 'default'
    if (!id?.startsWith('local-') || existing?.busy || existing?.adapter || existing?.opening || isolatedAgyHistory) {
      if (existing?.record.remoteId) {
        const r=existing.record
        const entry=await nativeEntryFor(r, force)
        if (entry && entry.remoteId!==r.remoteId) return existing
        if (!(await syncImportedFromEntry(existing,entry,check))) {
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
      (existing.record.sourceModified !== undefined && existing.record.sourceModified >= entry.updatedAt && existing.record.transcriptVersion === version))) {
      if (!(await syncImportedFromEntry(existing,entry,check))) await repairHistory(existing,entry)
      await loadMissingMetrics(existing,entry)
      requirePresent(id,entry)
      if (entry.remoteId!==existing.record.remoteId) return existing
      existing.record.parentId=indexedParentId(existing.record,entry) ?? existing.record.parentId
      syncArchived(existing.record,entry)
      existing.record.resumable=entry.resumable
      if(!existing.record.parentId) setNativeTitle(existing,entry.nativeTitle)
      return existing
    }
    // Capture before reading: an append during the read must remain visible to the next poll.
    const revision = importRevision(entry,!existing || existing.importViewOnly)
    const preview = !existing && !refreshBeforePrompt && !fork
    const previous = existing?.record.messages
    const {messages,metrics} = await readImport(entry,revision,preview)
    requirePresent(id,entry)
    const session=sessions.get(id)
    // Another request may have published or advanced this conversation while
    // we read the CLI. Recheck its current binding instead of applying stale rows.
    if (session && (session !== existing || session.record.messages !== previous)) {
      return lookupSession(load,id,refreshBeforePrompt,fork)
    }
    const record={
      ...(metrics ? {metrics} : {}),
      id, remoteId:entry.remoteId, engine:entry.engine, cwd:entry.cwd, title:entry.title, nativeTitle:entry.nativeTitle,
      createdAt:entry.createdAt ?? entry.updatedAt, archived:entry.archived, resumable:entry.resumable, updatedAt:entry.updatedAt, sourceModified:entry.updatedAt, imported:true,
      transcriptVersion:version,
      ...(entry.modelProvider ? {modelProvider:entry.modelProvider} : {}),
      parentId:indexedParentId(existing?.record ?? entry,entry),
      historyNotice:messages.length ? undefined : '本机索引没有可显示的历史消息。',
    }
    if(session) {
      if (!session.record.hasWebTurns && !session.busy && !session.adapter && !session.opening && !session.bindingChange &&
          session.record.remoteId===entry.remoteId) {
        if (!messages.length && session.record.messages.length) return session
        if (!metrics && session.importViewOnly && session.record.sourceModified !== undefined && entry.updatedAt > session.record.sourceModified) session.record.metrics={}
        const upgraded = session.record.transcriptVersion !== version
        Object.assign(session.record,record)
        session.importedTranscriptRevision=revision
        if (messages.length) {
          session.record.messages=messages
          if (upgraded) save(session)
        }
      }
      return session
    }
    const imported=attach({...record,messages,options:[]})
    imported.importedTranscriptRevision=revision
    imported.metricsSourceModified=entry.updatedAt
    imported.importViewOnly=true
    load(imported.record)
    return imported
  }
  async function forkSession(source: LiveSession, tail: unknown) {
    requireWritable(source)
    const record = source.record
    const forkRejected=(code: string,message: string)=>Object.assign(reject(409,message),{code})
    const configId = requireSessionConfig(record)
    const definition=engines.get(record.engine)
    const historyDirectory=agyLaunchHistory(record,definition)
    const agyForkHelp='Antigravity ACP has not reported fork support. Open the conversation in the Antigravity terminal and run /fork.'
    const sourceId = record.remoteId
    const forkAdapter = definition?.fork?.bind(definition)
    if (!definition || !canFork(record) || !sourceId || !forkAdapter) throw agyForkUnavailable(record) ? forkRejected('fork_agy_unsupported',agyForkHelp)
      : forkRejected('fork_unsupported','This engine cannot fork this session')
    if (activeSession(source) || (tail!==undefined && (nativeSyncBusy(source) || record.queue.length))) {
      throw forkRejected('fork_busy','Session is busy or has queued messages')
    }
    if (tail!==undefined) {
      if (source.nativeConflict) throw forkRejected('fork_conflict','The CLI and web histories have diverged')
      const index=forkTailIndex(record.messages)
      if (source.openError || record.lastError || index===undefined || !isObject(tail) || tail.index!==index || tail.text!==record.messages[index].text) {
        throw forkRejected('fork_tail_changed','This reply is no longer a forkable session tip.')
      }
      if (source.nativeReadUnavailable) throw forkRejected('fork_native_unavailable','Could not verify the current CLI history')
    }
    source.forking=true
    const id=randomUUID()
    const now=Date.now()
    let media
    let fork: LiveSession | undefined
    let adapter: Adapter | undefined
    try {
      const originalMedia=mediaDirectory(record.id)
      if (originalMedia) {
        const filenames=new Set(record.messages.flatMap(message=>message.attachments || []).map(attachmentFilename).filter(name => name !== undefined))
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
      const events: SessionEvent[] = []
      const launch=accountLaunch(record,definition)
      const profileId=sessionProfileId(record)
      const historyProfile=record.engine==='agy' ? agyHistoryProfileId(record) : undefined
      adapter=await withChatTool(id,definition,chatTool=>startConfigured(record,launch,id,options=>forkAdapter({
        sourceId,sourceRecipe:record.forkRecipe,cwd:record.cwd,signal:controller.signal,...options,...(chatTool ? {chatTool} : {}),
        ...(historyDirectory ? {historyDirectory} : {}),
        emit:(...event: SessionEvent)=>{
          if (!fork) events.push(event)
          else if (fork.adapter===adapter) emit(fork,...event)
        },
      })))
      if (!adapter?.id || adapter.id===record.remoteId) throw reject(502,'Engine did not return an independent session')
      await restoreOptions(adapter,record.options,!launch.dshProfile)
      fork=attach({id,remoteId:adapter.id,engine:record.engine,configId,profileId,...dshAdapterFields(launch,adapter),modelProvider:adapter.modelProvider,cwd:record.cwd,
        ...(historyDirectory ? {agyHistoryProfileId:historyProfile} : {}),
        forkedFrom:record.id,forkRecipe:adapter.forkRecipe,title:forkTitle(record),messages:structuredClone(record.messages),
        ...(record.manualHandoffs?.length ? {manualHandoffs:structuredClone(record.manualHandoffs.map(receiptView))} : {}),
        options:adapter.options ?? [],capabilitiesMedia:adapter.capabilities ?? {},createdAt:now,updatedAt:now})
      fork.adapter=adapter
      watchAdapter(fork,adapter)
      fork.adapterLaunch=accountLaunch(fork.record,definition)
      for(const event of events) emit(fork,...event)
      save(fork)
      scheduleRelease(fork)
      return id
    } catch(error) {
      forgetSession(id)
      if (media) rmSync(media,{recursive:true,force:true})
      if(adapter) await shutdown.close(adapter, {id,engine:record.engine,remoteId:adapter.id,
        profileId:record.profileId,agyHistoryProfileId:record.agyHistoryProfileId}).catch(()=>{})
      if (record.engine==='agy' && requestError(error).code==='AGY_FORK_UNAVAILABLE') {
        record.capabilitiesMedia={...record.capabilitiesMedia,fork:false}
        source.forking=false
        save(source)
        broadcast(source,'snapshot',snapshot(source))
        throw forkRejected('fork_agy_unsupported',agyForkHelp)
      }
      throw error
    } finally { source.forking=false }
  }
  function parallel(s: LiveSession, data: Input) {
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
      const child=attach({id:randomUUID(),engine:s.record.engine,configId:requireSessionConfig(s.record),profileId:s.record.profileId,dshProfileName:s.record.dshProfileName,dshModel:s.record.dshModel,dshReasoningEffort:s.record.dshReasoningEffort,cwd:s.record.cwd,title:titlePrefix(task,80),messages:[],options:structuredClone(s.record.options),parentId:s.record.id,requestId,taskStatus:'queued',createdAt:Date.now(),updatedAt:Date.now()})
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
  function workspaceScope(record: Row, requestedPath: string | null) {
    const artifact = agyArtifact(record, requestedPath)
    if (artifact) return artifact
    const provider = engines.get(record.engine)
    if (record.engine === 'agy' && record.profileId && record.profileId !== 'default' &&
        !isDshProfile('agy', record.profileId) && engineProfiles('agy').list.some(item => item.id === record.profileId && item.kind === 'isolated')) {
      return { requestedPath, allowedRoots: [join(agyDataDirectory(join(store, 'profiles', 'agy', record.profileId)), 'brain')] }
    }
    if (provider?.readableRoots) {
      let env
      try { env = accountLaunch(record, provider).env } catch { return { requestedPath, allowedRoots: [] } }
      return { requestedPath, allowedRoots: provider.readableRoots({ home: homedir(), cwd: record.cwd, ...(env ? { env } : {}) }) }
    }
    if (record.engine === 'agy' && record.remoteId && nativeUuid.test(record.remoteId)) {
      const brain = join(agyDataDirectory(homedir()), 'brain', record.remoteId)
      if (lstatSync(brain, { throwIfNoEntry: false })?.isDirectory()) return { requestedPath, allowedRoots: [realpathSync(brain)] }
    }
    return { requestedPath }
  }
  const { handleWorkspaceGit, handleSessionWorkspace } = createSessionWorkspaceHttp<Row>({
    signal: controller.signal, mediaRoot, requirePresent, mediaDirectory, storedAttachment, workspaceScope,
    cachedRecord: id => sessions.get(id)?.record, indexedRecord: async id => (await catalog.list()).get(id),
    officeKit: () => ctx.get?.('officeKit') ?? ctx.get?.('officeToPdf'),
  })
  async function prepareSessionRecord(input: Input, groupId?: unknown): Promise<InitialRecord> {
    if (typeof input.engine !== 'string') throw reject(400, 'Unknown engine')
    const provider = engines.get(input.engine)
    if (!provider) throw reject(400, 'Unknown engine')
    if (input.configId !== undefined && typeof input.configId !== 'string') throw Object.assign(
      reject(409, 'This engine cannot enforce the selected session configuration. The native default was not substituted.'),
      { code: 'session_config_unsupported' })
    const configId = requireSessionConfig({ engine: input.engine, configId: input.configId })
    const targetPath = input.cwd || homedir()
    if (typeof targetPath !== 'string' || !isAbsolute(targetPath) || !existsSync(targetPath) || !statSync(targetPath).isDirectory()) {
      throw reject(400, 'Choose an existing absolute directory')
    }
    const cwd = realpathSync(targetPath)
    if (groupId !== undefined) {
      if (input.draft !== true || typeof groupId !== 'string' || !nativeUuid.test(groupId)) throw reject(400,'Invalid draft group ID')
      sessionGroups.requireWorkspace(groupId,cwd)
    }
    const explicitId = input.profileId === undefined ? undefined : textField(input.profileId, 'profileId')
    const configuredId = engineProfiles(input.engine).defaultProfileId
    if (isDshProfile(input.engine, explicitId ?? configuredId)) await dshGateway.refresh()
    const profiles = engineProfiles(input.engine)
    const available = sessionProfiles(provider, profiles)
    const requestedId = explicitId ?? availableDefaultProfileId(profiles.defaultProfileId, available)
    const dshRequested = isDshProfile(input.engine, requestedId)
    const legacy = dshRequested ? legacyClaudeDshBinding(requestedId) : undefined
    const resolved = available.find(item => item.id === (legacy?.profileId ?? requestedId) && !item.disabled)
    if (!resolved) throw reject(400, 'Choose an available account')
    const profileId = resolved.id
    if (configId!=='default') checkNamedLaunch({ engine: input.engine, configId },accountLaunch({engine:input.engine,profileId,configId},provider,profileId))
    let dshSelection
    if (isDshSource(resolved)) {
      if (input.dshModel != null && typeof input.dshModel !== 'string') throw reject(400, 'Expected a dsh model ID')
      const explicitModel = (input.dshModel?.trim() ? input.dshModel : legacy?.dshModel)
      if (explicitModel && !resolved.models.some(model => model.id === explicitModel)) throw Object.assign(reject(400, 'Choose an available dsh model'),{code:'dsh_model_unavailable'})
      dshSelection = dshDefaults(resolved, explicitModel)
    }
    const initialOptions = ['model', 'thought_level', 'mode']
      .filter(key => (resolved.kind !== 'dsh' || key === 'mode') && typeof profiles.defaultOptions?.[key] === 'string' && profiles.defaultOptions[key])
      .map(key => ({ id: key, currentValue: profiles.defaultOptions[key] }))
    if (input.engine === 'agy' && dshSelection?.dshTitleModel) {
      initialOptions.push({ id: 'dsh_title_model', currentValue: 'model:' + dshSelection.dshTitleModel })
    }
    return {
      id: randomUUID(),
      engine: input.engine,
      configId,
      profileId,
      ...(dshSelection ? { dshProfileName: resolved.name, dshModel: dshSelection.dshModel, dshReasoningEffort: dshSelection.dshReasoningEffort } : {}),
      cwd,
      title: input.engine,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      transcriptVersion: transcriptVersion(input.engine),
      messages: [],
      options: initialOptions,
    }
  }
  async function createSessionFromInput(input: Input, groupId?: unknown) {
    const s = attach(await prepareSessionRecord(input, groupId), input.draft === true)
    if (typeof groupId === 'string') s.draftGroupId = groupId
    try { await open(s) } catch (err) { forgetSession(s.record.id); throw err }
    scheduleRelease(s)
    return s
  }
  async function prepareHandoffSession(input: Input) {
    const record = await prepareSessionRecord(input)
    return (fields: HandoffFields) => {
      const s = attach({ ...record, ...fields })
      try { save(s) } catch (error) { forgetSession(s.record.id); throw error }
      void open(s).then(() => {
        broadcast(s, 'snapshot', snapshot(s))
        broadcastGlobalStatus()
        scheduleRelease(s)
      }).catch(error => {
        s.openError = typeof error?.message === 'string' && error.message ? error.message : 'Request failed'
        s.openErrorCode = typeof error?.code === 'string' ? error.code : undefined
        broadcast(s, 'snapshot', snapshot(s))
        broadcast(s, 'error', { message: s.openError, ...(s.openErrorCode ? { code: s.openErrorCode } : {}) })
      })
      return s
    }
  }
  const handoffHttp = (lookup: MessageDeliveryDependencies<LiveSession>['lookup']) => createHandoffHttp({
    signal: controller.signal, handoffStore, nativeHandoffs, engines, dshGateway,
    isDshProfile, accountLaunch, lookup, requirePresent, displayTitle, snapshot, prepareHandoffSession,
    broadcastGlobalStatus, llm: () => ctx.llm,
    readNativeSource: (id, signal) => readNativeSessionForHandoff(ctx, id, signal),
    readNativeDraft: (id, locator, role, text, signal) => resolveDshMessage(ctx, id, locator, role, text, signal, true),
    requireWritable, activeSession, pendingDrafts,
    nativeHost: () => nativeHandoffHost(ctx),
  })
  const handleEngineHttp = createEngineHttp({
    store, signal: controller.signal, engines, sessions, agySigningOut, supportsDsh, dshGateway,
    engineAdmin, inspectEngineAdmin, updateEngineAdmin, activeLogin, handleLogin,
    readProfiles, writeProfiles, engineProfiles, resolveProfileEnv,
    sessionProfiles, remainingAccounts, nativeDefaultProfileId, sessionProfileId, agyHistoryProfileId,
    profileModelProvider, sharesSessionHistory, profileAuthStatus, replaceDefaultAgyAuth,
    sessionProfileIdentity, sessionProfileName, listEngineProfilesWithStatus,
    namedConfigs, supportsNamedSource, profileConfigChoices, adapterInUse, closeIdleAdapters, requireClosed: shutdown.requireClosed,
    broadcastEngineAccountSnapshots,
    invalidateAccountUsage() { accountUsage = createAccountUsageCache() },
    saveSnapshot(s) { save(s); if (s.clients.size) broadcast(s, 'snapshot', snapshot(s)) },
  })
  function requireHistoryIdle(engineIds: readonly string[], afterClose: boolean) {
    controller.signal.throwIfAborted()
    for (const engine of engineIds) {
      shutdown.requireClosed(engine)
      if (activeLogin(engine) || (engine === 'agy' && agySigningOut.size) ||
          [archiveChanges, renameChanges, deleting].some(changes => [...changes.values()].includes(engine))) {
        throw new HistoryBusy('Finish account and history changes before migrating history')
      }
    }
    for (const s of sessions.values()) {
      if (!engineIds.includes(s.record.engine)) continue
      if (adapterInUse(s) || bindingChanges.has(changeKey(s.record)) || s.record.queue.length || s.closing ||
          s.terminalStarts?.size || s.terminals?.size || (afterClose && s.adapter)) {
        throw new HistoryBusy('Finish active sessions before migrating history')
      }
    }
  }
  function reconcileAgyHistory() {
    const provider = engines.get('agy')
    for (const s of sessions.values()) {
      if (s.record.engine !== 'agy' || !s.record.agyHistoryProfileId) continue
      if (!agyProfileSharesHistory(provider, s.record.agyHistoryProfileId)) continue
      delete s.record.agyHistoryProfileId
      save(s)
      if (s.clients.size) broadcast(s, 'snapshot', snapshot(s))
    }
  }
  async function handle(req: IncomingMessage, res: ServerResponse, load: LoadSession) {
    const admission = ctx.connection.admit(req)
    const denial = admission.rejection ?? (admission.peer?.principal.kind === 'owner' ? undefined : 403)
    if (denial !== undefined) { res.writeHead(denial); res.end(); return }
    if (!await restored || controller.signal.aborted) throw reject(503,'Direct Chat sessions are unavailable')
    await engines.ready
    if (controller.signal.aborted) throw reject(503,'Direct Chat is shutting down')
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    if(path==='/api/direct-chat/session-configs') {
      if(req.method==='GET') return json(res,200,namedConfigs.snapshot())
      if(req.method==='POST') return json(res,200,namedConfigs.change(await body(req),(id,removing)=>[...sessions.values()].some(s=>
        s.bindingChange?.configId===id || (s.record.configId===id && (removing || s.adapter || activeSession(s) || s.closing)))))
      throw reject(405,'Method not allowed')
    }
    const engineRequest = handleEngineHttp(req, res, url)
    if (engineRequest) return engineRequest
    if (path.startsWith('/api/direct-chat/shared-assets/')) {
      return handleSharedAssets(req, res, url, {
        store, allEngineProfileLists, closeIdleAdapters, broadcastEngineAccountSnapshots,
        refreshEngine: engine => catalog.refreshEngine(engine),
        requireIdle: requireHistoryIdle, reconcileAgyHistory,
      })
    }
    if (path === '/api/direct-chat/status' && req.method === 'GET') {
      if (streamClosed(res)) return
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
      res.write(': connected\n\n')
      res.write('data: ' + JSON.stringify(globalStatus()) + '\n\n')
      const timer = setInterval(() => res.write('event: heartbeat\ndata: {}\n\n'), 20_000)
      statusClients.set(res, timer)
      res.once('close', () => { clearInterval(timer); statusClients.delete(res) })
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
    if (path === '/api/direct-chat/native/download-dir' && (req.method === 'GET' || req.method === 'HEAD')) {
      const sessionId = url.searchParams.get('sessionId') || ''
      const workspaceId = url.searchParams.get('workspaceId') || ''
      const requestedPath = url.searchParams.get('path') ?? ''
      if (!sessionId && !workspaceId) throw reject(400, 'Expected a sessionId or workspaceId')
      const closed = new AbortController()
      const onClose = () => closed.abort()
      res.once('close', onClose)
      try {
        const signal = AbortSignal.any([controller.signal, closed.signal])
        const workspaceRegistry = (() => { try { return ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry } catch { return ctx.workspaceRegistry } })()
        const sessionsSvc = (() => { try { return ctx.get?.('sessions') ?? ctx.sessions } catch { return ctx.sessions } })()
        const sessionQuery = (() => { try { return ctx.get?.('sessionQuery') ?? ctx.sessionQuery } catch { return ctx.sessionQuery } })()
        let cwd = ''
        const workspaces = typeof workspaceRegistry?.list === 'function' ? workspaceRegistry.list() : []
        if (workspaceId) {
          cwd = workspaces?.find(ws => ws.id === workspaceId)?.path || ''
        }
        if (!cwd && sessionId) {
          cwd = workspaces?.find(ws => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId))?.path || ''
        }
        if (!cwd && sessionId && typeof sessionsSvc?.get === 'function') {
          cwd = nativeSessionHeader(sessionsSvc.get(sessionId))?.cwd || ''
        }
        if (!cwd && sessionId && typeof sessionQuery?.observeSession === 'function') {
          const observation = await sessionQuery.observeSession(sessionId, { signal, projectionMode: 'none' }).catch(() => null)
          if (observation) {
            try { cwd = observation.header?.cwd || '' } finally { observation?.[Symbol.dispose]?.() }
          }
        }
        if (!cwd) throw reject(404, 'Unknown workspace or session')
        await sendDirectoryDownload(res, cwd, requestedPath, {
          privateRoot: mediaRoot,
          allowAbsolute: true,
          headersOnly: req.method === 'HEAD',
          signal,
        })
      } finally {
        res.off('close', onClose)
      }
      return
    }
    if (path === '/api/direct-chat/sidebar/refresh' && req.method==='POST') {
      await body(req,1024)
      const rows = await listRows(null,true)
      return json(res,200,{sessions:rows})
    }
    if (path === '/api/direct-chat/session-groups' && req.method==='GET') return json(res,200,{groups:sessionGroups.list()})
    if (path === '/api/direct-chat/session-groups' && req.method==='POST') {
      const groups = await changeGroup(await body(req), {
        store: sessionGroups, resolveNativeWorkspace: nativeGroupWorkspace,
        direct: { listNative: () => catalog.list(), listCached: () => [...sessions.values()].map(s => s.record),
          hasEngine: engine => engines.has(engine), requirePresent },
      })
      return json(res, 200, { groups })
    }
    if (path === '/api/direct-chat/workspaces/archive' && req.method === 'POST') {
      const data = await body(req)
      if (typeof data?.cwd !== 'string') throw reject(400, 'Expected a workspace path')
      return json(res, 200, await archiveWorkspace(data.cwd))
    }
    const gitRequest = handleWorkspaceGit(req, res, url)
    if (gitRequest) return gitRequest
    if (path === '/api/direct-chat/handoff/chat-send' && req.method === 'GET') {
      res.setHeader('Cache-Control','no-store')
      return json(res,200,chatSend.nativePreview(url.searchParams.get('source') ?? '',url.searchParams.get('request') ?? ''))
    }
    if (path === '/api/direct-chat/handoff/chat-send' && req.method === 'POST') {
      await chatSend.decide(await body(req,512*1024))
      return json(res,200,{ok:true})
    }
    if (path === '/api/direct-chat/handoff/message/options' && req.method === 'POST') {
      const data=await body(req)
      if (!data || typeof data.requestId!=='string' || !nativeUuid.test(data.requestId) || !data.cwd || !data.engine ||
          Object.keys(data).some(k=>!['requestId','engine','cwd','profileId','configId'].includes(k) || typeof data[k]!=='string' || !data[k].trim())) throw reject(400,'Invalid destination options request')
      if (pendingHandoffOptions.has(data.requestId) || pendingHandoffOptions.size>=3) throw reject(409,'Destination options are still loading')
      pendingHandoffOptions.add(data.requestId)
      let probe
      try {
        probe=attach(await prepareSessionRecord(data),true)
        await open(probe,'probe')
        return json(res,200,{options:handoffOptions(probe.adapter)})
      } finally {
        await discardHandoffDraft(probe)
        pendingHandoffOptions.delete(data.requestId)
      }
    }
    const lookup = lookupSession.bind(undefined,load)
    if (path === '/api/direct-chat/handoff/message' && req.method === 'POST') {
      const data=await body(req)
      if (pendingMessageSends.has(data.requestId)) throw reject(409,'This send is still in progress')
      pendingMessageSends.add(data.requestId)
      let draft
      try {
        const result=await deliverManualHandoff(data,async input=>{
          draft=await createSessionFromInput({...input,dshModel:input.model})
          if (!input.model && !input.permission) return draft
          const provider = engines.get(input.engine)
          if (!draft.adapter || !provider) throw changedHandoffOptions()
          draft.busy=true
          try {
            for (const {option,value} of selectedHandoffOptions(draft.adapter,input)) {
              if (option.currentValue!==value) await draft.adapter.configure(option.id,value)
            }
            verifyHandoffOptions(draft.adapter,input)
            Object.assign(draft.record,adapterFields(draft.adapter,provider))
          } finally { draft.busy=false }
          return draft
        }, {...delivery,lookup})
        return json(res,202,result)
      } catch (error) {
        await discardHandoffDraft(draft)
        if (isObject(data.newSession) && data.newSession.model && requestError(error).code==='dsh_model_unavailable') throw changedHandoffOptions()
        throw error
      }
      finally { pendingMessageSends.delete(data.requestId) }
    }
    if (path.startsWith('/api/direct-chat/handoff/')) {
      const handoffRequest = handoffHttp(lookup)(req, res, url)
      if (handoffRequest) return handoffRequest
    }
    if (path !== base && !path.startsWith(base + '/')) throw reject(404, 'Unknown endpoint')
    const [id, action, extra] = path.slice(base.length + 1).split('/')
    if (extra !== undefined) throw reject(404, 'Unknown endpoint')
    const deferActivity = url.searchParams.get('activity') === 'deferred' || req.headers['x-direct-chat-activity'] === 'deferred'
    const responseSnapshot = (s: LiveSession) => {
      const data = snapshot(s)
      return deferActivity ? withDeferredActivity(s, data) : data
    }
    if (!id && req.method === 'GET') {
      const relatedTo=url.searchParams.get('relatedTo')
      if (relatedTo!==null && !(relatedTo.startsWith('native:') ? validHostSessionId(relatedTo.slice(7)) : validSessionId(relatedTo))) throw reject(400,'Invalid source session')
      return json(res,200,{sessions:await listRows(relatedTo)})
    }
    if (!id && req.method === 'POST') {
      const input = await body(req)
      const s = await createSessionFromInput(input, input.groupId)
      return json(res, 201, snapshot(s))
    }
    if (!action && req.method==='DELETE') return json(res,200,await deleteSession(id,await body(req),load))
    requirePresent(id)
    const cached = sessions.get(id) ?? sessionForNativeAlias(id)
    if (cached && (['activity','sync-native','native-preview','config','attachment'].includes(action) || url.searchParams.has('attachment'))) {
      await load(cached.record)
      requirePresent(cached.record.id, cached.record)
    }
    if (action === 'activity' && req.method === 'GET') {
      // A disclosure reads the existing view, never re-imports history or starts an engine.
      const session = sessions.get(id) ?? sessionForNativeAlias(id)
      if (!session) throw reject(404, 'Unknown session')
      requirePresent(session.record.id, session.record)
      return json(res, 200, transcriptView.detail(session.record.messages, url.searchParams))
    }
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
      if(current?.clients.size) broadcast(current,'snapshot',snapshot(current))
      return json(res,200,{id:row.id,...result})
    }
    const workspaceRequest = handleSessionWorkspace(req, res, url, id, action)
    if (workspaceRequest) return workspaceRequest
    if (action==='queue-image' && req.method==='GET') {
      const s = sessions.get(id)
      requirePresent(id,s?.record)
      return sendQueuedImage(res,s,url.searchParams.get('item'),url.searchParams.get('index'))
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
      if (session?.bindingChange || (requested!==null && requested!==profileId)) throw reject(409,'The session account changed')
      const launch=accountLaunch(record,engine,profileId)
      const options = { cwd: record.cwd, signal: controller.signal, ...launch }
      const cache=accountUsage
      const cachedOnly = url.searchParams.get('cached') === '1'
      const force = url.searchParams.get('refresh') === '1'
      const requireSameAccount = () => {
        requirePresent(id,record)
        if (session?.bindingChange || sessionProfileId(record)!==profileId || accountUsage!==cache) throw reject(409,'The session account changed')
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
      if (launch.dshProfile || excludesSubscriptionQuota(engine, launch.modelProvider, launch.env)) {
        return json(res,200,{status:'unavailable',reason:'noSubscriptionQuota',limits:[],observedAt:null,stale:false,refreshing:false,refreshFailed:false})
      }
      const report = await cache(JSON.stringify([record.engine,profileId]), {
        cachedOnly,
        force,
        readLocal: engine.cachedAccountUsage?.bind(engine, options),
        query: async () => {
          const adapter=session?.adapter?.accountUsage && isDeepStrictEqual(session.adapterLaunch?.env,launch.env) &&
            isDeepStrictEqual(session.adapterLaunch?.extraArgs,launch.extraArgs) ? session.adapter : undefined
          if (adapter?.accountUsage) {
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
      const indexed = session ? undefined : (await catalog.list()).get(id) ?? (await catalog.list(true)).get(id)
      let entry: Parameters<typeof catalog.context>[0] = indexed
      const record: Row | undefined = session?.record ?? indexed
      if (!record) throw reject(404,'Unknown session')
      requirePresent(id,record)
      const live=normalizeContext(await Promise.resolve().then(()=>session?.adapter?.context?.()).catch(()=>undefined))
      if (!live && !entry && record.remoteId) {
        if (record.engine==='agy' && nativeUuid.test(record.remoteId)) {
          const history=agyHistoryDirectory(record,engines.get(record.engine))
          entry={...record,remoteId:record.remoteId,file:join(history,'conversation_summaries.db')}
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
      const size=(dshContextSize && Number.isSafeInteger(dshContextSize) && dshContextSize > 0 ? dshContextSize : undefined) ??
        report?.size ?? [existing,metrics].find(row=>row?.size && (!report?.model || !row.model || report.model===row.model))?.size
      return json(res,200,{...(report ?? {categories:[]}),...(size ? {size} : {})})
    }
    if ((action === 'sync-native' || action === 'native-preview') && req.method === 'POST') {
      const s = sessions.get(id) ?? await lookup(id)
      if (!s) throw reject(404, 'Unknown session')
      const r = s.record
      requirePresent(id, r)
      if (!supportsNativeSync(r.engine)) throw reject(400, 'Unsupported engine')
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
      const changed = await syncImportedFromEntry(s, entry, 'force')
      broadcast(s, 'snapshot', snapshot(s))
      return json(res, 200, { status: nativeSyncBusy(s) ? 'busy' : s.nativeReadUnavailable ? 'unavailable' : s.nativeConflict ? 'conflict' : changed ? 'synced' : 'current' })
    }
    if (action==='config' && req.method==='POST') {
      const data=await body(req)
      if (Object.keys(data).some(key=>key!=='configId')) throw reject(400,'Expected only a configuration ID')
      const configId=textField(data.configId,'configId')
      const s=sessions.get(id) ?? sessionForNativeAlias(id) ?? await lookup(id)
      if (!s) throw reject(404,'Unknown session')
      await switchBinding(s,{configId})
      return json(res,200,responseSnapshot(s))
    }
    const forking=action==='fork' && req.method==='POST'
    const {tail:forkTail}=forking ? await body(req) : {}
    // Only the browser's event stream can receive a second snapshot. Keep
    // one-shot reads, imports, child status and write checks synchronous.
    const savedView = deferActivity && action === 'events' && req.method === 'GET' && cached &&
      cached.record.remoteId && supportsNativeSync(cached.record.engine) && !isChild(cached.record) &&
      (!cached.record.imported || cached.record.hasWebTurns) && messageCount(cached.record) &&
      cached.record.transcriptVersion === transcriptVersion(cached.record.engine) ? cached : undefined
    if (savedView) await load(savedView.record)
    const s = savedView ?? await lookup(id, (action === 'prompt' || action === 'side-question') && req.method === 'POST', forking ? (forkTail === undefined ? 'session' : 'footer') : undefined)
    if (!s) throw reject(404, 'Unknown session')
    const backgroundCatalog = deferActivity && action === 'events' && supportsDsh(s.record.engine) &&
      !isDshProfile(s.record.engine, s.record.profileId)
    if (req.method==='GET' && ((!action && !s.adapter && isDshProfile(s.record.engine,s.record.profileId)) ||
        (action==='events' && !backgroundCatalog && supportsDsh(s.record.engine)))) {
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
      return handleTerminal({ctx, signal: controller.signal, session: s,
        requirePresent: () => requirePresent(id, s.record), scheduleRelease: () => scheduleRelease(s),
      }, req, res, url)
    }
    if (action==='dismiss-review' && req.method==='POST') {
      const payload = await body(req)
      requirePresent(id, s.record)
      const requestedAt = Number(payload?.dismissedAt)
      const nextAt = Number.isFinite(requestedAt) && requestedAt > 0 ? requestedAt : Date.now()
      s.record.agyReviewDismissedAt = Math.max(Number(s.record.agyReviewDismissedAt) || 0, nextAt)
      s.unreadDone = false
      if (s.record.engine === 'agy') s.reviewArtifacts = reviewArtifacts(s.record)
      if (!s.importViewOnly) save(s)
      broadcast(s, 'snapshot', snapshot(s))
      broadcastGlobalStatus()
      return json(res, 200, { ok: true })
    }
    if(forking) {
      requirePresent(id,s.record)
      if (archiveChanges.has(changeKey(s.record))) throw reject(409,'Archive change in progress')
      return json(res,201,{id:await forkSession(s,forkTail)})
    }
    if (action==='account' && req.method==='POST') {
      const {profileId}=await body(req)
      await switchBinding(s,{profileId:textField(profileId,'profileId')})
      return json(res,200,responseSnapshot(s))
    }
    if (!action && req.method === 'GET') {
      await refreshForView(s)
      requirePresent(id,s.record)
      return json(res, 200, responseSnapshot(s))
    }
    if (action === 'events' && req.method === 'GET') {
      // A client can leave during a cold import, before we can observe close.
      if (streamClosed(res)) return
      if (!savedView) await refreshForView(s)
      if (streamClosed(res)) return
      requirePresent(id,s.record)
      res.writeHead(200, { 'Content-Type':'text/event-stream', 'Cache-Control':'no-store', 'X-Accel-Buffering':'no' })
      res.write(': connected\n\n')
      cancelIdleRelease(s)
      s.clients.add(res)
      if (deferActivity) deferredClients.add(res)
      if (s.unreadDone || s.unreadError) {
        s.unreadDone = false
        s.unreadError = false
        broadcastGlobalStatus()
      }
      const initial = responseSnapshot(s)
      res.write('data: ' + JSON.stringify({type:'snapshot',data:initial}) + '\n\n')
      if (backgroundCatalog) {
        // For native CLI bindings the DSH directory only supplies alternative choices.
        const { account } = initial
        void dshGateway.refresh().then(() => {
          if (streamClosed(res) || !s.clients.has(res) || sessions.get(s.record.id) !== s) return
          if (!isDeepStrictEqual(account, sessionBindings(s, false).account)) {
            res.write('data: ' + JSON.stringify({type:'snapshot',data:responseSnapshot(s)}) + '\n\n')
          }
        }).catch(() => {})
      }
      const definition=engines.get(s.record.engine)
      // Only a missing transcript can require a live replay just to read history.
      if (definition?.replayHistory && s.record.imported && !s.record.messages.length && !isChild(s.record) &&
          !isArchived(s.record) && s.record.resumable!==false && !s.adapter && !s.busy && !s.bindingChange && !archiveChanges.has(changeKey(s.record))) {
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
      const timer = setInterval(() => { if (!streamClosed(res)) res.write(': heartbeat\n\n') }, 20000)
      if (!s.indexTimer) s.indexTimer=setInterval(()=>{
        void refreshForView(s).catch(()=>{})
        void residency.reading(async read => {
          await read(s.record)
          await refreshNativeMetadata(s)
        }).catch(()=>{})
      },isAgyChildTranscript(s.record) ? 2000 : 5000).unref()
      res.on('close', () => {
        clearInterval(timer)
        if (!s.clients.delete(res)) return
        if (!s.clients.size) {
          clearInterval(s.indexTimer)
          s.indexTimer=undefined
          s.inspecting?.controller.abort()
          s.inspecting=undefined
          if (!s.adapter) modelRefresh.forget(s)
          s.view=undefined
        }
        scheduleRelease(s)
        residency.trim()
      })
      if (savedView) {
        void refreshForView(s).catch(() => {})
        void residency.reading(async read => {
          const { record } = s
          const before = { metrics: { ...record.metrics }, archived: isArchived(record), parentId: record.parentId,
            resumable: record.resumable, unavailable: s.nativeReadUnavailable }
          const current = await lookupSession(read, record.id)
          if (controller.signal.aborted || current !== s || sessions.get(record.id) !== s || !s.clients.size) return
          // A changed transcript or title already published its own snapshot.
          if (before.archived !== isArchived(record) || before.parentId !== record.parentId ||
              before.resumable !== record.resumable || Boolean(before.unavailable) !== Boolean(s.nativeReadUnavailable) ||
              !isDeepStrictEqual(before.metrics, record.metrics ?? {})) broadcast(s, 'snapshot', snapshot(s))
        }).catch(() => {})
      }
      return
    }
    if (req.method !== 'POST') throw reject(405, 'Use POST')
    const data = await body(req)
    requirePresent(id,s.record)
    if (!['cancel','approve','elicit'].includes(action)) requireWritable(s)
    else if (s.record.resumable===false) throw reject(409,'Read-only subagent transcript')
    if (action === 'refresh-models') {
      if (Object.keys(data).some(key=>key!=='force') || (data.force!==undefined && typeof data.force!=='boolean')) throw reject(400,'Expected a boolean force flag')
      requireSessionConfig(s.record)
      await refreshModels(s,data.force === true)
      return json(res,200,{ok:true})
    }
    if (!['cancel','approve','elicit','configure','prepare','prompt','side-question','queue','parallel','clear-handoff'].includes(action)) throw reject(404, 'Unknown action')
    if (['configure','prepare','prompt','side-question','queue','parallel'].includes(action)) {
      requireSessionConfig(s.record)
      if (s.record.agyHistoryProfileId && hasSessionHistory(s.record)) agyLaunchHistory(s.record,engines.get(s.record.engine))
    }
    if (action === 'side-question') {
      const question = textField(data.question, 'question').trim()
      if (Object.keys(data).length !== 1 || question.length > 32_768) throw reject(400, 'Expected one text question')
      if (!engines.get(s.record.engine)?.capabilities?.sideQuestion || !s.record.remoteId || !s.record.messages.length ||
          s.nativeConflict || s.nativeReadUnavailable) throw reject(409, 'Side questions unavailable in this conversation')
      if (s.askingSideQuestion || s.configuring || s.forking || s.cancelling) throw reject(409, 'Side question is busy')
      const client = new AbortController()
      const disconnect = () => client.abort()
      const signal = AbortSignal.any([client.signal, controller.signal, AbortSignal.timeout(120_000)])
      if (res.destroyed) return
      res.once('close', disconnect)
      s.askingSideQuestion = true
      try {
        if (s.clients.size) broadcast(s, 'bindings', sessionBindings(s, false))
        const adapter = await open(s)
        requireWritable(s)
        signal.throwIfAborted()
        if (!adapter.sideQuestion || s.adapter !== adapter) throw reject(409, 'Side questions unavailable')
        const text = await adapter.sideQuestion(question, signal)
        requireWritable(s)
        if (signal.aborted || s.adapter !== adapter || typeof text !== 'string' || !text.trim()) throw reject(502, 'No side answer')
        return json(res, 200, { text })
      } finally {
        s.askingSideQuestion = false
        res.off('close', disconnect)
        scheduleRelease(s)
        if (s.clients.size && !controller.signal.aborted) broadcast(s, 'bindings', sessionBindings(s, false))
      }
    }
    if (action === 'prepare') {
      await prepareComposer(s)
      requirePresent(id,s.record)
      return json(res, 200, {capabilities:sessionCapabilities(s)})
    }
    if (action === 'clear-handoff') {
      if (s.record.pendingHandoff) {
        delete s.record.pendingHandoff
        save(s)
        broadcast(s, 'snapshot', snapshot(s))
      }
      return json(res, 200, responseSnapshot(s))
    }
    if (action === 'configure' && (s.busy || s.forking || s.cancelling || s.askingSideQuestion)) throw reject(409, 'Session is busy')
    if (action === 'parallel') {
      if (s.configuring) throw reject(409,'Session is busy')
      if (s.record.imported) await open(s)
      requireWritable(s)
      parallel(s,data)
      return json(res,202,responseSnapshot(s))
    }
    if (action === 'approve') {
      if (typeof data.id !== 'string' || !s.permissions.has(data.id) || !s.adapter?.approve) throw reject(409, 'Permission request expired')
      await s.adapter.approve(data.id, textField(data.option, 'option'))
      s.permissions.delete(data.id)
      syncTurnWait(s)
      if(s.record.requestId && !s.permissions.size && !s.elicitations.size) taskState(s,'running')
      broadcast(s,'permission_resolved',{id:data.id})
      broadcastGlobalStatus()
    } else if (action === 'elicit') {
      const elicitId = textField(data.id, 'id')
      const request = s.elicitations.get(elicitId)
      if (!request || typeof s.adapter?.elicit !== 'function') throw reject(409, 'Elicitation request expired')
      const elicitAction = textField(data.action, 'action')
      if (!['accept', 'decline', 'cancel'].includes(elicitAction)) throw reject(400, 'Invalid elicitation action')
      if (elicitAction === 'accept' && (data.content === undefined || typeof data.content !== 'object' || data.content === null || Array.isArray(data.content))) {
        throw reject(400, 'Invalid elicitation content')
      }
      await s.adapter.elicit(elicitId, { action: elicitAction, ...(elicitAction === 'accept' ? { content: data.content } : {}) })
      // The adapter can resolve or replace this ID before elicit() returns.
      if (s.elicitations.get(elicitId) !== request) return json(res,200,responseSnapshot(s))
      s.elicitations.delete(elicitId)
      updateQuestionStep(s, elicitId, {
        status: elicitAction === 'accept' ? 'answered' : elicitAction === 'decline' ? 'declined' : 'cancelled',
        ...(elicitAction === 'accept' && isObject(data.content) ? { answer: data.content } : {}),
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
      s.configuring = dshOption ? 'dsh' : 'cli'
      if (!dshOption) s.turnStartedAt = Date.now()
      try {
        const a = await open(s)
        if (s.turn || s.adapter!==a) throw reject(409,'Session is busy')
        if (dshOption) {
          await configureDshOption(s,a,optId,optValue)
        } else {
          let options
          try { options = await a.configure(optId, optValue) }
          catch (error) {
            if (!isDeepStrictEqual(a.options,s.record.options)) await resetFailedConfiguration(s,a)
            throw error
          }
          requireWritable(s)
          if (s.adapter!==a) throw reject(409,'Engine disconnected during configuration')
          s.record.options = options
          s.record.capabilitiesMedia = a.capabilities || {}
          s.importViewOnly=false
          const configured = s.record.options?.find(item => item.id === optId)
          const prefKey = ['model','thought_level','mode'].includes(optId)
            ? optId
            : (configured?.category && ['model','thought_level','mode'].includes(configured.category) ? configured.category : null)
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
        s.configuring = undefined
        s.busy = Boolean(s.turn)
        if (!s.busy) s.turnStartedAt = null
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
        return json(res,202,responseSnapshot(s))
      }
      if (data.action === 'steer-all') {
        const entries = s.record.queue.map(item=>({text:item.text,item}))
        if (entries.length) await runSteer(s,entries,true)
      } else {
        if (typeof data.action !== 'string' || !['remove','edit','steer'].includes(data.action)) throw reject(400,'Unknown queue action')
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
      if (delivery!==undefined && delivery!=='queue' && delivery!=='steer') throw reject(400,'Unknown message delivery mode')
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
      if (delivery!==undefined) return json(res,202,responseSnapshot(s))
      return json(res,202,{accepted:true})
    }
    return json(res,200,responseSnapshot(s))
  }
  ctx.effect(() => {
    const stopObservingWorkspaces = ctx.on?.('domain/changed',change=>{
      if (change.domain==='workspace' && change.table==='workspaces' && change.operation==='put' &&
          isObject(change.value) && typeof change.value.path==='string') discovery.remember([change.value.path])
    })
    if (profilesReadable) void restored.then(ready => ready && scheduleHistoryUpgrade({
      store, signal: controller.signal, readProfiles, requireIdle: requireHistoryIdle,
      warn: message => ctx.logger?.warn?.(message),
      changed(engine) {
        if (engine === 'agy') reconcileAgyHistory()
        void catalog.refreshEngine(engine).catch(() => {}).then(() => {
          if (!controller.signal.aborted) broadcastEngineAccountSnapshots(engine)
        })
      },
    })).catch(() => ctx.logger?.warn?.('Could not schedule the Direct Chat history upgrade'))
    const disposeNativeHandoffs = nativeHandoffs.register(ctx)
    const disposeChatTool = registerDshChatTool(ctx,controller.signal,async (...args) => {
      if (!await restored) throw reject(503,'Direct Chat sessions are unavailable')
      await engines.ready
      return chatSend.callNative(...args)
    })
    const unregister = ctx.webServer.register({kind:'prefix',path:'/api/direct-chat',handler:(req,res) =>
      residency.reading(load => handle(req,res,load)).catch((error: unknown) => {
        const err = requestError(error)
        if (!res.headersSent) {
          const agyStartupCode = ['agy_unreachable', 'agy_cli_missing', 'agy_startup_failed'].includes(err.code ?? '')
          const exposeCode = typeof err.code === 'string' && /^[a-z][a-z0-9_]*$/.test(err.code) &&
            ((err.status !== undefined && err.status >= 400 && err.status < 500) || agyStartupCode)
          json(res, err.status || 500, {
            error: err.message,
            message: err.message,
            ...(exposeCode ? { code: err.code } : {}),
            ...(exposeCode && err.code === 'directory' && typeof err.path === 'string' ? { path: err.path } : {}),
          })
        } else res.end()
      })
    })
    const stopObservingPet = observePet(() => broadcastGlobalStatus())
    return () => {
      stopObservingPet()
      stopObservingWorkspaces?.()
      disposeChatTool?.()
      disposeNativeHandoffs()
      clearTimeout(startupCheckTimer)
      const closingLogins = disposeLogins()
      unregister()
      controller.abort()
      for (const [res, timer] of statusClients) {
        clearInterval(timer)
        res.end()
      }
      statusClients.clear()
      sessionGroups.close()
      const closing = []
      for (const s of sessions.values()) {
        for (const res of s.clients) res.end()
        for (const pending of s.terminalStarts?.values() ?? []) closing.push(pending.catch(() => {}))
        for (const term of s.terminals?.values() ?? []) closing.push(term.retention.dispose())
        cancelIdleRelease(s)
        clearTimeout(s.executionPreviewTimer)
        clearInterval(s.indexTimer)
        s.steering?.stopWaiting()
        if (s.turn?.settling) closing.push(s.turn.settling)
        else {
          // A stopped adapter need not settle its prompt. Its late callback no
          // longer owns the session after the last partial checkpoint.
          s.turn = null
          if (sessionStorage.pending(s.record.id)) {
            try { save(s) } catch (error) { closing.push(Promise.reject(error)) }
          }
        }
        if (s.closing) closing.push(s.closing)
        if (s.opening) closing.push(s.opening.catch(() => {}))
        const adapter=s.adapter
        if (adapter) closing.push(Promise.resolve().then(()=>adapter.close()))
      }
      closing.push(restored, closingLogins, discovery.drain(), sessionStorage.drain(), dshGateway.dispose(), chatTools.dispose())
      return Promise.allSettled(closing).then(async results=>{
        await sessionStorage.close()
        const failure=results.find(result=>result.status==='rejected')
        if (failure) throw failure.reason
      })
    }
  })
}
