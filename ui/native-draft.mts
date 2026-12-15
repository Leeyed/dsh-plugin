import { sameCwd } from './sidebar-history.mts'
import type { createNavigation } from './navigation.mts'
import type { DraftContents } from './composer-draft.mts'

type Navigation = ReturnType<typeof createNavigation>
type Composer = ReturnType<Navigation['draftFor']>
type Snapshot<T> = { getSnapshot(): T }
type Store<T> = Snapshot<T> & { subscribe(listener: () => void): () => void }
type Services<S> = { get<K extends keyof S>(key: K): S[K] }
type Sessions = { byId: Readonly<Record<string, { blank?: boolean } | undefined>> }
type Current = { key: string } | undefined
type Scope = object | string
type NativeInput = {
  state: Snapshot<{ draft: string; draftRev?: number; phase?: string; attachmentIds?: readonly string[] }>
  setDraft(text: string): void
  readFiles?(): { files: File[]; clear(): void } | undefined
  addFiles?(files: readonly File[]): boolean
}
type DraftAccess<Input> = {
  sessions: { scope(id: string): Scope | undefined; list?: Snapshot<Sessions> } | undefined
  conversation: { input: { for(scope: Scope): Input | undefined } } | undefined
}
type ReadInput = Omit<NativeInput, 'setDraft'> & Partial<Pick<NativeInput, 'setDraft'>>
type DirectSource = Services<DraftAccess<ReadInput> & {
  uiSession: { adapter: { current: Snapshot<Current> } } | undefined
}>
type Workspace = { workspaceId: string; path: string }
type WorkspaceHost<Id extends string> = {
  layout: { beginNavigation(): Pick<AbortSignal, 'aborted'> }
  workspaces: {
    list?: Snapshot<{ items: readonly Workspace[] }>
    create(input: { path: string }): Promise<Pick<Workspace, 'workspaceId'>>
  }
  uiWorkspace: {
    connectWorkspace(workspaceId: string): Promise<Id>
    openSession(sessionId: NoInfer<Id>): void
    openWorkspace(workspaceId: string, beforeOpen: (sessionId: NoInfer<Id>) => void): Promise<void>
    startSession(): void
  }
}
type Prepare = (id: string) => void | boolean | Promise<void | boolean>
type OpenOptions = { prepare?: Prepare; afterOpen?(id: string): void; canOpen?(id: string): boolean }
type GroupHost<Id extends string> = Omit<WorkspaceHost<Id>, 'layout'> & Services<{
  sessions: { list: Store<Sessions> }
  uiSession: { adapter: { current: Store<Current> } }
}> & { layout: { panelInfo: Store<{ activePanelId: string | null }>; beginNavigation(): AbortSignal } }
type Group = { id: string; cwd: string | undefined }
type Placement = { sessionId: string; groupId: string; cwd: string | undefined }
type GroupHooks = {
  selectNative(): void
  clearPending: Prepare
  changeGroup(input: Placement & { action: 'move'; kind: 'native' }): Promise<unknown>
  onError(error: unknown): void
}
type GroupDraft = ReturnType<typeof createNativeGroupDraft>
type NativeOptions = { canOpen?(): boolean } & (
  { group?: Group; groupDraft: GroupDraft } | { group?: undefined; groupDraft?: undefined }
)
type HandoffHost = Services<{
  sessions: { scope(id: string): Scope | undefined; binding(id: string): Scope | undefined } | undefined
  conversation: { input: {
    for(scope: Scope): ReadInput
    requestDraftInitialization(binding: Scope, options: { prompt: string; whenDraftExists: 'keep' }): void
  } } | undefined
}>

function readNativeDraft(input: ReadInput | undefined) {
  if (!input) return
  const {draft:text, draftRev, attachmentIds, phase} = input.state.getSnapshot()
  if (phase && phase !== 'plain' && phase !== 'claimed') return
  const files = attachmentIds?.length ? input.readFiles?.() : undefined
  if (attachmentIds?.length && files?.files.length !== attachmentIds.length) return
  const attachments = files?.files.map((file,id)=>({id,file})) ?? []
  return {
    text, command:null, attachments,
    clear() {
      if (!input.setDraft) return
      const current = input.state.getSnapshot()
      if (current.draft !== text || current.draftRev !== draftRev || current.phase !== phase || current.attachmentIds?.some((id,i)=>attachmentIds?.[i] !== id) ||
          current.attachmentIds?.length !== attachmentIds?.length) return
      files?.clear()
      if (text) input.setDraft('')
    },
  }
}

export function startDirectFromNative(ctx: DirectSource, navigation: Navigation, engine: string, cwd?: string,
  { groupDraft, sessionId }: { groupDraft?: GroupDraft; sessionId?: string } = {}) {
  const activeId = ctx.get('uiSession')?.adapter.current.getSnapshot()?.key
  const sessions = activeId === undefined ? undefined : ctx.get('sessions')
  // A composer event may arrive after navigation or the native blank's first send.
  if (sessionId !== undefined && (activeId !== sessionId || sessions?.list?.getSnapshot().byId[sessionId]?.blank !== true)) return false
  const group = sessionId === undefined ? undefined : groupDraft?.groupFor(sessionId, cwd)
  const leavingGroup = activeId !== undefined && groupDraft?.getSnapshot()?.sessionId === activeId && !group
  const scope = activeId === undefined || leavingGroup ? undefined : sessions?.scope(activeId)
  const nativeInput = scope ? ctx.get('conversation')?.input.for(scope) : undefined
  const draft = readNativeDraft(nativeInput)

  groupDraft?.cancel()
  cwd = group?.cwd ?? cwd
  if (cwd) navigation.rememberCwd(cwd)
  navigation.start(engine, cwd, group?.id)
  if (draft && navigation.draftFor(navigation.getSnapshot(), engine).acceptDraft(draft)) draft.clear()
  return true
}

export async function openNativeBlankSession<Id extends string>(ctx: WorkspaceHost<Id>, workspaceId?: string, cwd?: string,
  onBeforeOpen?: (id: string) => void, { prepare, afterOpen, canOpen }: OpenOptions = {}) {
  if (!workspaceId && cwd) {
    const existing = ctx.workspaces?.list?.getSnapshot?.()?.items?.find(item => sameCwd(item.path, cwd))
    if (existing?.workspaceId) {
      workspaceId = existing.workspaceId
    } else {
      const navigationSignal = ctx.layout.beginNavigation()
      workspaceId = (await ctx.workspaces.create({ path: cwd })).workspaceId
      if (navigationSignal.aborted) return undefined
    }
  }
  if (workspaceId && prepare) {
    const navigation = ctx.layout.beginNavigation()
    const sessionId = await ctx.uiWorkspace.connectWorkspace(workspaceId)
    if (navigation.aborted || canOpen?.(sessionId) === false) return undefined
    if (await prepare(sessionId) === false || navigation.aborted || canOpen?.(sessionId) === false) return undefined
    onBeforeOpen?.(sessionId)
    ctx.uiWorkspace.openSession(sessionId)
    afterOpen?.(sessionId)
    return sessionId
  }
  let capturedSessionId: Id | undefined
  if (workspaceId) {
    await ctx.uiWorkspace.openWorkspace(workspaceId, sessionId => {
      capturedSessionId = sessionId
      onBeforeOpen?.(sessionId)
    })
  } else {
    ctx.uiWorkspace.startSession()
  }
  return capturedSessionId
}

export function createNativeGroupDraft<Id extends string>(ctx: GroupHost<Id>, { selectNative, clearPending, changeGroup, onError }: GroupHooks) {
  const listeners = new Set<() => void>()
  let pending: AbortController | undefined
  let snapshot: Placement | null = null
  const publish = (next: Placement | null) => {
    if (next === snapshot) return
    snapshot = next
    for (const listener of listeners) listener()
  }
  const cancel = () => {
    const previous = pending
    pending = undefined
    previous?.abort()
    publish(null)
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    cancel,
    groupFor(sessionId: string, cwd?: string) {
      if (snapshot && snapshot.sessionId === sessionId && sameCwd(snapshot.cwd, cwd)) {
        return { id: snapshot.groupId, cwd: snapshot.cwd }
      }
    },
    async start({ id: groupId, cwd }: Group, { canOpen, afterOpen }: { canOpen?(): boolean; afterOpen?(id: string): void } = {}) {
      cancel()
      const request = new AbortController()
      pending = request
      const cancelRequest = () => { if (pending === request) cancel() }
      try {
        const list = ctx.get('sessions').list
        const current = ctx.get('uiSession').adapter.current
        const panel = ctx.layout.panelInfo
        const sessionId = await openNativeBlankSession(ctx, undefined, cwd, selectNative, {
          canOpen: id => !request.signal.aborted && canOpen?.() !== false && list.getSnapshot().byId[id]?.blank !== false,
          prepare: clearPending,
          afterOpen(id) {
            if (request.signal.aborted) return
            // Opening selects the panel and aborts its own signal. Watch later navigation instead,
            // including a regular New Session that reuses the same blank without changing selection.
            const navigation = ctx.layout.beginNavigation()
            let selected = false
            let assigning = false
            const sync = () => {
              const active = current.getSnapshot()?.key === id
              if (panel.getSnapshot()?.activePanelId != null || (selected && !active)) return cancelRequest()
              if (!active) return
              selected = true
              if (assigning || list.getSnapshot().byId[id]?.blank !== false) return
              assigning = true
              void changeGroup({ action: 'move', kind: 'native', cwd, sessionId: id, groupId })
                .catch(onError).finally(cancelRequest)
            }
            navigation.addEventListener('abort', cancelRequest, { once: true })
            const cleanup = [list.subscribe(sync), current.subscribe(sync), panel.subscribe(sync)]
            request.signal.addEventListener('abort', () => {
              navigation.removeEventListener('abort', cancelRequest)
              for (const unsubscribe of cleanup) unsubscribe()
            }, { once: true })
            publish({ sessionId: id, groupId, cwd })
            sync()
            if (!request.signal.aborted) afterOpen?.(id)
          },
        })
        if (!sessionId) cancelRequest()
        return Boolean(sessionId)
      } catch (error) {
        if (request.signal.aborted) return false
        cancelRequest()
        throw error
      }
    },
  }
}

function nativePrompt({command,text}: DraftContents) {
  return command ? `/${command}${text ? ' ' + text : ''}` : text
}

function transferNativeDraft(ctx: Services<DraftAccess<ReadInput>>, sessionId: string, draft: DraftContents) {
  const prompt = nativePrompt(draft)
  if (!prompt && !draft.attachments.length) return false
  const scope = ctx.get('sessions')?.scope(sessionId)
  const nativeInput = scope ? ctx.get('conversation')?.input.for(scope) : undefined
  if (!nativeInput?.setDraft) return false
  const current = nativeInput.state.getSnapshot()
  if (current.draft || current.attachmentIds?.length || (current.phase && current.phase !== 'plain')) return false
  if (draft.attachments.length && !nativeInput.addFiles?.(draft.attachments.map(item=>item.file))) return false
  if (prompt) nativeInput.setDraft(prompt)
  return true
}

export async function startNativeFromDirect<Id extends string>(ctx: WorkspaceHost<Id> & Services<DraftAccess<NativeInput>>,
  workspaceId: string | undefined, cwd: string | undefined, composer: Composer | undefined, clearPending: Prepare,
  { groupDraft, group, canOpen }: NativeOptions = {}) {
  const draft = composer?.getSnapshot()
  const unchanged = () => !draft?.sending && composer?.getSnapshot() === draft && canOpen?.() !== false
  let transferred = false
  const afterOpen = (id: string) => {
    if (!composer || !draft || !unchanged()) return
    transferred = transferNativeDraft(ctx,id,draft)
    if (transferred) composer.clearTransferred(draft)
  }
  if (group) {
    await groupDraft.start(group, { canOpen:unchanged, afterOpen })
  } else {
    groupDraft?.cancel()
    await openNativeBlankSession(ctx, workspaceId, cwd, undefined, { prepare:clearPending, canOpen:unchanged, afterOpen })
  }
  return transferred
}

export function openHandoffWithDraft(ctx: HandoffHost, navigation: Navigation, source: { sourceEngine: string; sourceSessionId: string },
  targetEngine: string, targetId: string, openTarget?: (id: string) => void) {
  let draft: DraftContents | undefined
  if (source.sourceEngine === 'native') {
    const scope = ctx.get('sessions')?.scope(source.sourceSessionId)
    if (scope) draft = readNativeDraft(ctx.get('conversation')?.input.for(scope))
  } else {
    const current = navigation.draftFor({ id: source.sourceSessionId }).getSnapshot()
    if (!current.sending) draft = current
  }
  if (targetEngine === 'native') {
    openTarget?.(targetId)
    if (!draft) return
    if (draft.attachments.length) {
      transferNativeDraft(ctx,targetId,draft)
      return
    }
    const prompt = nativePrompt(draft)
    if (prompt) {
      const binding = ctx.get('sessions')?.binding(targetId)
      if (binding) ctx.get('conversation')?.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'keep' })
    }
    return
  }
  if (draft) navigation.draftFor({ id: targetId }).acceptDraft(draft)
  openTarget?.(targetId)
}
