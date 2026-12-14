import { GUIDE_KIND } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/contract/seed.ts'
import { createSidebarRightStore } from '@deepseek-ai/dsh-client-ui-sidebar-right/src/client/stores.ts'
import { createWorkspaceTabDetails, workspaceTerminalIds } from './workspace-sidebar-storage.mts'
import { createTerminalClosures, createTerminalRetention } from './terminal-session.mts'

type SidebarSession = {
  key: string
  sessionId?: string
  dock: ReturnType<ReturnType<typeof createSidebarRightStore>['create']>
  details: ReturnType<typeof createWorkspaceTabDetails>
  closing: ReturnType<typeof createTerminalClosures>
  creating: Map<string, string>
  unsubscribe?: () => void
}

export function createWorkspaceSidebar() {
  const dockStore = createSidebarRightStore(() => ({ kind: GUIDE_KIND, title: '' }))
  const retention = createTerminalRetention()
  const sessions = new Map<string, SidebarSession>()
  return {
    get(key: string, sessionId?: string) {
      let session = sessions.get(key)
      if (!session) {
        const scope = sessionId ? key : undefined
        session = {
          key, sessionId, dock: dockStore.create(scope), details: createWorkspaceTabDetails(scope),
          closing: createTerminalClosures(sessionId), creating: new Map(),
        }
        sessions.set(key, session)
      }
      return session
    },
    track(session: SidebarSession) {
      const { sessionId } = session
      if (!sessionId || session.unsubscribe) return
      const sync = () => {
        const tabs = session.dock.getSnapshot().bySession[session.key]?.layout.tabs
        if (tabs) session.details.prune(tabs)
        const ids: string[] = []
        for (const other of sessions.values()) {
          if (other.sessionId === session.sessionId) {
            ids.push(...workspaceTerminalIds(other.dock.getSnapshot().bySession[other.key]?.layout.tabs))
          }
        }
        retention.set(sessionId, ids)
      }
      session.unsubscribe = session.dock.subscribe(sync)
      sync()
    },
    start() {
      retention.start()
      return () => {
        for (const session of sessions.values()) {
          session.unsubscribe?.()
          session.unsubscribe = undefined
        }
        retention.dispose()
      }
    },
  }
}
