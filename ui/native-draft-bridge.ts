import type { Context } from '@deepseek-ai/cordis'
import type { ISessions, SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import { brandString } from '@deepseek-ai/dsh-brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'

type Scope = NonNullable<ReturnType<ISessions['scope']>>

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
          return conversation.input.for(native)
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
