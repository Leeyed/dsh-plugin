import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ComposerAttachment, DraftAttachmentId, SessionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'

type Scope = NonNullable<ReturnType<ISessions['scope']>>

// SessionInput exposes IDs only. Keep the host's runtime-owned File registry behind this guard.
type DraftRegistry = {
  createDrafts(id: SessionId, files: readonly File[], uploadImages: boolean): readonly ComposerAttachment[]
  resolveDraftAttachments(ids: readonly DraftAttachmentId[]): readonly ComposerAttachment[]
  releaseDraftAttachment(id: DraftAttachmentId): void
}

function hasRegistry(service: object): service is DraftRegistry {
  return 'createDrafts' in service && typeof service.createDrafts === 'function' &&
    'resolveDraftAttachments' in service && typeof service.resolveDraftAttachments === 'function' &&
    'releaseDraftAttachment' in service && typeof service.releaseDraftAttachment === 'function'
}

function draftInput(input: SessionInput, service: object, binding?: SessionBinding) {
  const base = { state: input.state, setDraft: (text: string) => input.setDraft(text) }
  if (!binding || !hasRegistry(service)) return base
  return {
    ...base,
    readFiles() {
      const ids = input.state.getSnapshot().attachmentIds
      const drafts = service.resolveDraftAttachments(ids)
      if (drafts.length !== ids.length || drafts.some((item,i)=>item.id !== ids[i] || !(item.file instanceof File))) return
      return {
        files: drafts.map(item=>item.file),
        clear() {
          for (const id of ids) if (input.removeAttachment(id)) service.releaseDraftAttachment(id)
        },
      }
    },
    addFiles(files: readonly File[]) {
      const ordinary = binding.session.getSnapshot().subagent === null
      const ids: DraftAttachmentId[] = []
      let accepted = false
      try {
        // Register individually so a rejected later file cannot orphan earlier uploads or preview URLs.
        for (const file of files) {
          const drafts = service.createDrafts(binding.sessionId,[file],ordinary)
          for (const draft of drafts) ids.push(draft.id)
          if (drafts.length !== 1) return false
        }
        accepted = input.addAttachments(ids)
        return accepted
      } finally {
        if (!accepted) for (const id of ids) service.releaseDraftAttachment(id)
      }
    },
  }
}

function currentSession(uiSession: Context['uiSession']) {
  const current = uiSession.adapter.current
  return { adapter: { current: {
    getSnapshot() {
      const key = current.getSnapshot()?.key
      return key === undefined ? undefined : { key }
    },
    subscribe: (listener: () => void) => current.subscribe(listener),
  } } }
}

export function createNativeDraftBridge(ctx: Context) {
  const scopes = new WeakMap<object, Scope>()
  const bindings = new WeakMap<object, SessionBinding>()
  const services = {
    get sessions() {
      const sessions = ctx.get('sessions')
      if (!sessions) return undefined
      return {
        list: sessions.list,
        scope(id: string) {
          const scope = sessions.scope(SessionId(id))
          if (scope) scopes.set(scope, scope)
          return scope
        },
        binding(id: string) {
          const binding = sessions.binding(SessionId(id))
          if (binding) bindings.set(binding, binding)
          return binding
        },
      }
    },
    get uiSession() {
      const uiSession = ctx.get('uiSession')
      return uiSession ? currentSession(uiSession) : undefined
    },
    get conversation() {
      const conversation = ctx.get('conversation')
      if (!conversation) return undefined
      return { input: {
        for(scope: object | string) {
          const native = typeof scope === 'object' ? scopes.get(scope) : undefined
          if (!native) throw new Error('Invalid native draft scope')
          const sessions = ctx.get('sessions')
          const session = sessions?.sessionOf(native)
          return draftInput(conversation.input.for(native), conversation, session && sessions?.binding(session.sessionId))
        },
        requestDraftInitialization(binding: object | string, options: { prompt: string; whenDraftExists: 'keep' }) {
          const native = typeof binding === 'object' ? bindings.get(binding) : undefined
          if (!native) throw new Error('Invalid native draft binding')
          conversation.input.requestDraftInitialization(native, options)
        },
      } }
    },
  }
  const groupServices = {
    get sessions() {
      const sessions = ctx.get('sessions')
      if (!sessions) throw new Error('Native session service unavailable')
      return sessions
    },
    get uiSession() {
      const uiSession = ctx.get('uiSession')
      if (!uiSession) throw new Error('Native session UI unavailable')
      return currentSession(uiSession)
    },
  }
  const workspace = {
    layout: ctx.layout,
    workspaces: ctx.workspaces,
    uiWorkspace: {
      connectWorkspace: (id: string) => ctx.uiWorkspace.connectWorkspace(brandString<WorkspaceId>(id)),
      openWorkspace: (id: string, beforeOpen: (id: SessionId) => void) => ctx.uiWorkspace.openWorkspace(brandString<WorkspaceId>(id), beforeOpen),
      openSession: (id: SessionId) => ctx.uiWorkspace.openSession(id),
      startSession: () => ctx.uiWorkspace.startSession(),
    },
  }
  return {
    draft: { ...workspace, get<K extends keyof typeof services>(name: K) { return services[name] } },
    group: { ...workspace, get<K extends keyof typeof groupServices>(name: K) { return groupServices[name] } },
  }
}
