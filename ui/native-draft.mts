import { sameCwd } from './sidebar-history.mts'
import type { createNavigation } from './navigation.mts'

type Navigation = ReturnType<typeof createNavigation>
type Composer = ReturnType<Navigation['draftFor']>
type Snapshot<T> = { getSnapshot(): T }
type Store<T> = Snapshot<T> & { subscribe(listener: () => void): () => void }
type Services<S> = { get<K extends keyof S>(key: K): S[K] }
type Sessions = { byId: Readonly<Record<string, { blank?: boolean } | undefined>> }
type Current = { key: string } | undefined
type Scope = object | string
type NativeInput = { state: Snapshot<{ draft: string }>; setDraft(text: string): void }
type DraftAccess<Input> = {
  sessions: { scope(id: string): Scope | undefined; list?: Snapshot<Sessions> } | undefined
  conversation: { input: { for(scope: Scope): Input | undefined } } | undefined
}
type ReadInput = Pick<NativeInput, 'state'> & Partial<Pick<NativeInput, 'setDraft'>>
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
  const text = nativeInput?.state.getSnapshot().draft

  groupDraft?.cancel()
  cwd = group?.cwd ?? cwd
  if (cwd) navigation.rememberCwd(cwd)
  navigation.start(engine, cwd, group?.id)
  if (!text) return true

  const composer = navigation.draftFor(navigation.getSnapshot(), engine)
  const target = composer.getSnapshot()
  if (!target.sending && !target.text && !target.command && !target.attachments.length) {
    composer.setText(text)
    nativeInput?.setDraft?.('')
  }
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

function transferNativeDraft(ctx: Services<DraftAccess<NativeInput>>, sessionId: string | undefined, draft?: string) {
  if (!sessionId || !draft) return false
  const scope = ctx.get('sessions')?.scope(sessionId)
  const nativeInput = scope && ctx.get('conversation')?.input.for(scope)
  if (!nativeInput || nativeInput.state.getSnapshot().draft) return false
  nativeInput.setDraft(draft)
  return true
}

export async function startNativeFromDirect<Id extends string>(ctx: WorkspaceHost<Id> & Services<DraftAccess<NativeInput>>,
  workspaceId: string | undefined, cwd: string | undefined, draft: string | undefined, clearPending: Prepare,
  { groupDraft, group, canOpen }: NativeOptions = {}) {
  if (group) {
    let transferred = false
    await groupDraft.start(group, { canOpen, afterOpen: id => { transferred = transferNativeDraft(ctx, id, draft) } })
    return transferred
  }
  groupDraft?.cancel()
  const sessionId = await openNativeBlankSession(ctx, workspaceId, cwd, undefined, { prepare: clearPending, canOpen })
  return transferNativeDraft(ctx, sessionId, draft)
}

export function openHandoffWithDraft(ctx: HandoffHost, navigation: Navigation, source: { sourceEngine: string; sourceSessionId: string },
  targetEngine: string, targetId: string, openTarget?: (id: string) => void) {
  let text: string | undefined
  let command: string | null | undefined
  let attachments: ReturnType<Composer['getSnapshot']>['attachments'] | undefined
  if (source.sourceEngine === 'native') {
    const scope = ctx.get('sessions')?.scope(source.sourceSessionId)
    if (scope) text = ctx.get('conversation')?.input.for(scope).state.getSnapshot().draft
  } else {
    const draft = navigation.draftFor({ id: source.sourceSessionId }).getSnapshot()
    if (!draft.sending) ({ text, command, attachments } = draft)
  }
  if (targetEngine === 'native') {
    openTarget?.(targetId)
    const prompt = command ? `/${command}${text ? ' ' + text : ''}` : text
    if (prompt) {
      const binding = ctx.get('sessions')?.binding(targetId)
      if (binding) ctx.get('conversation')?.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'keep' })
    }
    return
  }
  const destination = navigation.draftFor({ id: targetId })
  const existing = destination.getSnapshot()
  if (!existing.sending && !existing.text && !existing.command && !existing.attachments.length) {
    if (text) destination.setText(text)
    if (command) destination.setCommand(command)
    if (attachments?.length) destination.setAttachments(attachments)
  }
  openTarget?.(targetId)
}
