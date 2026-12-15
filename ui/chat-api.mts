import type { CatalogEngine, EngineAdminStatus, EngineManagementProfile, EngineProfileChange } from './engine-catalog.mts'
import type { Message, Session } from './session-events.mts'
import type { ChatSendAction, ChatSendRequest } from './chat-send.mts'
export type { Session, ReviewArtifact } from './session-events.mts'
import type * as Assets from '../server/shared-assets.mjs'
import type * as Files from '../server/workspace-file.mjs'
import type * as Worktree from '../server/workspace-worktree.mjs'
import type { HandoffSource, HandoffStats, WorkspaceSnapshot, buildHandoffDisplayContext } from '../server/handoff.mjs'

type AssetScan = ReturnType<typeof Assets.scanSharedAssets>
type Instructions = ReturnType<typeof Assets.readGlobalInstructions>
export type SessionGroup = { id: string; name: string; cwd: string; nativeIds: readonly string[] }
export type GroupChange =
  | { action: 'create'; cwd: string; name: string }
  | { action: 'rename'; groupId: string; name: string }
  | { action: 'remove'; groupId: string }
  | { action: 'move'; groupId: string | null; cwd: string; kind: 'native' | 'direct'; sessionId: string }
type Login = { engineId: string; loginId: string; profileId: string; status: string; authUrl?: string; needsCode?: boolean;
  account?: string; error?: string; errorCode?: string; terminal?: true }
type LoginTerminalSize = { cols: number; rows: number }
export type LoginTerminalInput = { action: 'write'; data: string } | ({ action: 'resize' } & LoginTerminalSize)
export type LoginTerminalAccess = { engineId: string; loginId: string; terminalKey: string }
export type SessionSummary = { id: string; engine: string; title: string; cwd: string; updatedAt: number; createdAt?: number;
  origin?: 'terminal' | 'web'; readOnly?: boolean; canFork?: boolean; forkUnavailableReason?: string; resumeCommand?: string;
  actions?: { delete: boolean; rename: boolean }; renameMode?: string; archiveMode?: string; canNativeArchive?: boolean;
  native?: boolean; nativeSessionId?: string; related?: boolean; sessionGroup?: { id: string; name: string };
  archived?: boolean; busy?: boolean; parentId?: string; isChild?: boolean; pinned?: boolean; pinnedAt?: number }
type ActionResult = Record<'config' | 'configure' | 'cancel' | 'parallel' | 'queue' | 'account' | 'approve' | 'elicit' | 'clear-handoff', Session> & {
  prepare: { capabilities: NonNullable<Session['capabilities']> }
  'refresh-models': { ok: true }
  prompt: Session | { accepted: true }
  fork: { id: string }
  archive: { id: string; archived: boolean }
  pin: { id: string; pinned: boolean; pinnedAt?: number }
  rename: { id: string; title: string }
  'sync-native': { status: 'busy' | 'unavailable' | 'conflict' | 'synced' | 'current' }
  'native-preview': { messages: readonly NativePreviewMessage[] }
  'dismiss-review': { ok: true }
}
export type NativePreviewMessage = { role: string; text?: string; thought?: string; tools?: readonly { kind?: string; status?: string }[] }
type HandoffRequest = { sourceEngine: string; sourceSessionId: string; targetEngine: string; targetNativeSessionId?: string; summarize?: boolean }
type HandoffPreview = { source: HandoffSource; targetEngine: string; mode: string; workspace: WorkspaceSnapshot;
  stats: HandoffStats; previewPrompt: string; canSummarize: boolean }
type HandoffResult = { handoffId: string; targetEngine: string; stats: HandoffStats } & (
  | { session: Session }
  | { targetEngine: 'native'; source: HandoffSource & { id: string; mode: string }; cwd?: string; seeded?: boolean; targetSessionId?: string }
)

const sessionsUrl = '/api/direct-chat/sessions'

export function askSideQuestion(id: string, question: string, signal: AbortSignal) {
  return request<{ text: string }>(`${sessionsUrl}/${encodeURIComponent(id)}/side-question`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }), signal,
  })
}

export async function listSessions(signal?: AbortSignal, relatedTo?: string) {
  const result = await request<{ sessions: SessionSummary[] }>(relatedTo ? `${sessionsUrl}?relatedTo=${encodeURIComponent(relatedTo)}` : sessionsUrl, { signal })
  return result.sessions
}

export async function refreshSidebar(signal: AbortSignal) {
  const result = await request<{sessions:SessionSummary[]}>('/api/direct-chat/sidebar/refresh', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:'{}', signal,
  })
  return result.sessions
}

const sessionGroupsUrl = '/api/direct-chat/session-groups'
export async function listSessionGroups(signal?: AbortSignal) {
  return (await request<{ groups: SessionGroup[] }>(sessionGroupsUrl,{signal})).groups
}
export async function changeSessionGroup(input: GroupChange) {
  return (await sendJson<{ groups: SessionGroup[] }>(sessionGroupsUrl,'POST',input)).groups
}

export async function listEngines() {
  const result = await request<{ engines: CatalogEngine[] }>('/api/direct-chat/engines')
  if (!Array.isArray(result.engines)) throw new Error('Invalid engine catalog')
  return result.engines
}

export function checkEngineUpdate(engineId = 'all') {
  return request(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/check`, { method: 'POST' })
}

export function updateEngineCli(engineId: string) {
  return request<{ status: EngineAdminStatus }>(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/update`, { method: 'POST' })
}

export function logoutEngineCli(engineId: string, profileId?: string) {
  return sendJson(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/logout`, 'POST', profileId ? { profileId } : {})
}

export async function listEngineProfiles(engineId: string) {
  const result = await request<{ profiles: EngineManagementProfile[] }>(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/profiles`)
  return Array.isArray(result.profiles) ? result.profiles : []
}

export async function mutateEngineProfile(engineId: string, payload: EngineProfileChange) {
  const result = await sendJson<{ profiles: EngineManagementProfile[] }>(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/profiles`, 'POST', payload)
  return Array.isArray(result.profiles) ? result.profiles : []
}

export function startEngineLogin(engineId: string, payload: object = {}) {
  return sendJson<Login & { terminalKey?: string }>(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/login/start`, 'POST', payload)
}

export function readActiveEngineLogin(signal?: AbortSignal) {
  return request<{ login: Login | null }>('/api/direct-chat/engines/all/login/active', { signal })
}

function engineLoginUrl(engineId: string, loginId: string) {
  return `/api/direct-chat/engines/${encodeURIComponent(engineId)}/login/${encodeURIComponent(loginId)}`
}

export function pollEngineLogin(engineId: string, loginId: string, signal?: AbortSignal) {
  return request<Login>(engineLoginUrl(engineId, loginId), { signal })
}

export function submitEngineLoginCode(engineId: string, loginId: string, code: string) {
  return sendJson(`/api/direct-chat/engines/${encodeURIComponent(engineId)}/login/${encodeURIComponent(loginId)}/code`, 'POST', { code })
}

export async function cancelEngineLogin(engineId: string, loginId: string, keepalive = false) {
  if (!keepalive) return sendJson(`${engineLoginUrl(engineId, loginId)}/cancel`, 'POST', {})
  const response = await postLoginTerminal(`${engineLoginUrl(engineId, loginId)}/cancel`, {}, { keepalive: true })
  void response.body?.cancel().catch(() => {})
  if (!response.ok) throw new Error('Terminal cancellation failed')
}

function postLoginTerminal(url: string, payload: object, options: Pick<RequestInit, 'signal' | 'keepalive'>) {
  return fetch(url, {
    ...options,
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

export function openLoginTerminal({ engineId, loginId, terminalKey }: LoginTerminalAccess, size: LoginTerminalSize, signal: AbortSignal) {
  return postLoginTerminal(`${engineLoginUrl(engineId, loginId)}/terminal`, { terminalKey, ...size }, { signal })
}

export function sendLoginTerminalInput({ engineId, loginId, terminalKey }: LoginTerminalAccess, input: LoginTerminalInput, signal: AbortSignal) {
  return postLoginTerminal(`${engineLoginUrl(engineId, loginId)}/input`, { terminalKey, ...input }, { signal })
}

export function scanSharedAssetsApi(signal?: AbortSignal) {
  return request<AssetScan>('/api/direct-chat/shared-assets/scan', { signal })
}

export function migrateSharedHistoryApi(payload: object = {}) {
  return sendJson<ReturnType<typeof Assets.migrateProfileHistories> & { scan: AssetScan }>('/api/direct-chat/shared-assets/migrate-history', 'POST', payload)
}

export function syncSharedSkillsApi(payload: object = {}) {
  return sendJson<ReturnType<typeof Assets.syncSharedSkills> & { scan: AssetScan }>('/api/direct-chat/shared-assets/sync-skills', 'POST', payload)
}

export function cleanOrphanProfilesApi(payload: object = {}) {
  return sendJson<ReturnType<typeof Assets.cleanCacheOnlyOrphans> & { scan: AssetScan }>('/api/direct-chat/shared-assets/clean-orphans', 'POST', payload)
}

export function linkGlobalInstructionsApi(payload: object = {}) {
  return sendJson<ReturnType<typeof Assets.linkGlobalInstructions> & { scan: AssetScan }>('/api/direct-chat/shared-assets/link-instructions', 'POST', payload)
}

export function readSkillApi(name: string, sourceEngine?: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ name, ...(sourceEngine ? { source: sourceEngine } : {}) })
  return request<ReturnType<typeof Assets.readSkillContent>>(`/api/direct-chat/shared-assets/skill?${query}`, { signal })
}

export function saveSkillApi(payload: object) {
  return sendJson<ReturnType<typeof Assets.saveSkill> & { scan: AssetScan }>('/api/direct-chat/shared-assets/skill', 'POST', payload)
}

export function deleteSkillApi(name: string) {
  return sendJson<ReturnType<typeof Assets.deleteSkill> & { scan: AssetScan }>('/api/direct-chat/shared-assets/skill', 'DELETE', { name })
}

export function readGlobalInstructionsApi(signal?: AbortSignal) {
  return request<Instructions>('/api/direct-chat/shared-assets/instructions', { signal })
}

export function saveSharedInstructionApi(content: string) {
  return sendJson<ReturnType<typeof Assets.saveSharedInstruction> & { scan: AssetScan; instructions: Instructions }>('/api/direct-chat/shared-assets/instructions/shared', 'POST', { content })
}

export function saveEngineInstructionApi(payload: object) {
  return sendJson<ReturnType<typeof Assets.saveEngineInstruction> & { scan: AssetScan; instructions: Instructions }>('/api/direct-chat/shared-assets/instructions/engine', 'POST', payload)
}

export function previewFile(id: string, path: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ path })
  return request<Awaited<ReturnType<typeof Files.previewFile>>>(`${sessionsUrl}/${encodeURIComponent(id)}/file?${query}`, { signal })
}

export async function listWorkspaceFiles(id: string, path: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ path })
  const data = await request<Awaited<ReturnType<typeof Files.listWorkspaceDirectory>>>(
    `${sessionsUrl}/${encodeURIComponent(id)}/files?${query}`, { signal })
  if (!Array.isArray(data.entries)) throw new Error('Invalid workspace file listing')
  return data
}

export function inspectWorkspaceEntry(id: string, path: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ path })
  return request<Awaited<ReturnType<typeof Files.inspectWorkspaceEntry>>>(`${sessionsUrl}/${encodeURIComponent(id)}/entry-kind?${query}`, { signal })
}

export function previewAttachment(id: string, key: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ key })
  return request<Awaited<ReturnType<typeof Files.previewFile>>>(`${sessionsUrl}/${encodeURIComponent(id)}/attachment?${query}`, { signal })
}

export function createSession(engine: string, cwd?: string, profileId?: string, dshModel?: string, configId?: string, groupId?: string) {
  return sendJson<Session>(sessionsUrl, 'POST', { engine, cwd: cwd || undefined, profileId: profileId || undefined, dshModel, configId, draft: true, groupId })
}

export function followSessionConfigMcp({ id, mcpName, origin }: { id: string; mcpName: string; origin: string }) {
  return sendJson('/api/direct-chat/session-configs', 'POST', { action: 'follow-mcp', id, mcpName, origin })
}

export function sessionAction<A extends keyof ActionResult>(id: string, action: A,
  ...[data]: A extends 'config' ? [data: { configId: string }] : [data?: object]) {
  return sendJson<ActionResult[A]>(`${sessionsUrl}/${encodeURIComponent(id)}/${action}`, 'POST', data ?? {},
    { 'X-Direct-Chat-Activity': 'deferred' })
}

export function archiveWorkspace(cwd: string) {
  return sendJson<{ cwd: string; archivedIds: string[]; skippedActive: number; skippedUnsupported: number }>('/api/direct-chat/workspaces/archive', 'POST', { cwd })
}

export function getGitBranches(cwd: string, signal?: AbortSignal) {
  return request<Awaited<ReturnType<typeof Worktree.gitBranchInfo>>>(`/api/direct-chat/workspaces/git-branches?cwd=${encodeURIComponent(cwd || '')}`, { signal })
}

export function createWorktree(cwd: string, from?: string | null) {
  return sendJson<Awaited<ReturnType<typeof Worktree.createWorkspaceWorktree>>>('/api/direct-chat/workspaces/worktree', 'POST', { cwd, from: from ?? null })
}

export function deleteSession(id: string) {
  return sendJson<{ deletedIds: string[] }>(`${sessionsUrl}/${encodeURIComponent(id)}`, 'DELETE', { confirmId: id })
}

export function openEvents(id: string) {
  return new EventSource(`${sessionsUrl}/${encodeURIComponent(id)}/events?activity=deferred`)
}

export type SavedActivity = Pick<Message, 'thought' | 'tools' | 'steps' | 'plan'>

export function loadActivity(id: string, index: number, ref: string, signal: AbortSignal) {
  const query = new URLSearchParams({ index: String(index), ref })
  return request<SavedActivity>(`${sessionsUrl}/${encodeURIComponent(id)}/activity?${query}`, { signal })
}

function sendJson<T = unknown>(url: string, method: 'POST' | 'DELETE', data: object, headers?: Record<string, string>): Promise<T> {
  return request<T>(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(data),
  })
}

async function request<T = unknown>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, { ...options, credentials: 'same-origin' })
  const result = await response.json().catch(() => undefined)
  if (!response.ok || !result) {
    const message = result?.message ?? result?.error
    throw Object.assign(
      new Error(typeof message === 'string' ? message : `HTTP ${response.status}`),
      { status: response.status, code: result?.code, ...(typeof result?.path === 'string' ? { path: result.path } : {}) },
    )
  }
  return result
}

async function handoffJson<T = unknown>(url: string, payload: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = Object.assign(new Error(data.error || data.message || `Request failed (${response.status})`), { status: response.status })
    if (typeof data.code === 'string') Object.assign(error, { code: data.code })
    throw error
  }
  return data
}

export function previewHandoff(payload: HandoffRequest, signal?: AbortSignal) {
  return handoffJson<HandoffPreview>('/api/direct-chat/handoff/preview', payload, signal)
}

export function createHandoff(payload: HandoffRequest, signal?: AbortSignal) {
  return handoffJson<HandoffResult>('/api/direct-chat/handoff/create', payload, signal)
}

export function getNativeChatSend(source:string,id:string,signal:AbortSignal) {
  return request<ChatSendRequest>(`/api/direct-chat/handoff/chat-send?${new URLSearchParams({source,request:id})}`,{signal})
}

export async function postChatSend(payload: ChatSendAction) {
  const result = await sendJson<{ ok?: boolean }>('/api/direct-chat/handoff/chat-send', 'POST', payload)
  if (result.ok !== true) throw new Error('Invalid chat-send response')
}

export function attachNativeHandoff(payload: { handoffId: string; targetSessionId: string }, signal?: AbortSignal) {
  return handoffJson('/api/direct-chat/handoff/native/attach', payload, signal)
}

export function clearNativeHandoff(sessionId: string) {
  return handoffJson<{ cleared: boolean }>('/api/direct-chat/handoff/native/clear', { sessionId })
}


export async function getHandoffContext(handoffId: string, signal?: AbortSignal): Promise<ReturnType<typeof buildHandoffDisplayContext>> {
  const response = await fetch(`/api/direct-chat/handoff/context/${encodeURIComponent(handoffId)}`, {
    credentials: 'same-origin',
    ...(signal ? { signal } : {}),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = Object.assign(new Error(data.error || data.message || `Request failed (${response.status})`), { status: response.status })
    throw error
  }
  return data
}
