import { useEffect, useSyncExternalStore } from 'react'
import { FishLogo } from '@deepseek-ai/dsh-client-ui-primitives'
import { DocumentModulesContext, documentCopy } from './DocumentPreview.jsx'
import { spreadsheetCopy } from './SpreadsheetPreview.jsx'
import { ArchiveSettings, archiveSettingsCopy } from './ArchiveSettings.jsx'
import { EngineSettings } from './EngineSettings.jsx'
import { forgeCopy } from './ForgeChanges.jsx'
import { WorkspaceDiffPane, createWorkspaceSidebar, diffCopy } from './WorkspaceDiff.jsx'
import { createWorkspaceViewStore } from '@deepseek-ai/dsh-client-ui-workspace/src/client/stores.ts'
import { createWorkspaceShortcutControls } from '@deepseek-ai/dsh-client-ui-workspace/src/client/shortcuts.ts'
import { connectSidebarDirectoryFlow, sidebarDirectorySlot } from './sidebar-directory-flow.mjs'
import { MergedWorkspaceBrowser } from './MergedWorkspaceBrowser.jsx'
import { sessionStatusCopy } from './SessionStatus.jsx'
import statusStyles from './session-status.css'
import { createQueueDockSource } from './MessageQueue.jsx'
import { createQuestionComposerSource } from './NativeQuestion.jsx'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { workspaceEntryMenu } from './workspace-entry-menu.mjs'
import { DirectChat } from './DirectChat.jsx'
import { EngineDropdown } from './EngineHero.jsx'
import { clearNativeHandoff, createEngineCatalog, createDirectStatusStore } from './chat-state.mjs'
import { createNavigation } from './navigation.mjs'
import { openNativeBlankSession, startDirectFromNative, startNativeFromDirect } from './native-draft.mjs'
import { AgentSwitchControl, createInstantHandoffController, HandoffHistorySection, HandoffModalHost, HandoffOriginBadge } from './HandoffModal.jsx'
import { SessionPet } from './SessionPet.jsx'
import { createNativeApprovalBridge } from './attention-sounds.mjs'
import { createNativeFailures, clearFailuresOnNativeNavigation } from './pet-failures.mjs'
import petStyles from './session-pet.css'
import { en, zh } from './copy.mjs'
import { createSidebarHistory, sidebarRowsForCwd } from './sidebar-history.mjs'
import { createWorkspaceDiffController } from './workspace-diff-view.mjs'
import { sidebarCopy } from './sidebar.jsx'
import { worktreeCopy } from './WorktreeToggle.jsx'
import archiveStyles from './archive-settings.css'
import engineStyles from './engine-hero.css'
import sidebarStyles from './sidebar.css'
import styles from './styles.css'
import workspaceStyles from './workspace-picker.css'
import diffStyles from './workspace-diff.css'

const panelId = 'direct-chat'
const forgeLocale = 'direct-chat-forge'
export const inject = ['slots', 'layout', 'locale', 'uiWorkspace', 'workspaces', 'contextMenus']

export function apply(ctx) {
  const getModules = () => ctx.get?.('modules') ?? ctx.modules
  const forgeT = ctx.locale.bind(forgeLocale)
  const DocumentWorkspacePane = props => <DocumentModulesContext.Provider value={getModules}>
    <WorkspaceDiffPane {...props} forgeT={forgeT} />
  </DocumentModulesContext.Provider>
  const history = createSidebarHistory()
  const statusStore = createDirectStatusStore()
  const engineSource = createEngineCatalog()
  const queueDock = createQueueDockSource(ctx)
  const questionComposer = createQuestionComposerSource(ctx)
  // Other utilities in this session-scoped slot act on the native DSH session.
  const utilitiesSlot = 'conversation.session.header.utilities'
  const bloomSwitcher = {
    subscribe: listener => ctx.slots.subscribe(utilitiesSlot, listener),
    getSnapshot: () => ctx.slots.entries(utilitiesSlot).find(entry => entry.options.id === 'dsh-bloom-theme.switcher')?.component ?? null,
  }
  const navigation = createNavigation(history.refresh)
  const archiveListeners = new Set()
  let archiveSnapshot = null
  const archiveRequest = {
    getSnapshot: () => archiveSnapshot,
    subscribe: listener => {
      archiveListeners.add(listener)
      return () => archiveListeners.delete(listener)
    },
    set: next => {
      archiveSnapshot = next
      for (const listener of archiveListeners) listener()
    },
  }
  const diffController = createWorkspaceDiffController()
  const workspaceSidebar = createWorkspaceSidebar()
  ctx.effect(workspaceSidebar.start, 'direct-chat: retain sidebar terminals')
  const panelSource = {
    getSnapshot: () => ctx.layout.panelInfo.getSnapshot(),
    subscribe: listener => ctx.layout.panelInfo.subscribe(listener),
  }
  const activePanelKey = 'dsh-direct-chat.active-panel'
  ctx.effect(() => {
    let restored = false
    const sync = () => {
      const current = ctx.layout.panelInfo.getSnapshot()?.activePanelId
      if (!restored) {
        restored = true
        try {
          if (localStorage.getItem(activePanelKey) === '1' && navigation.getSnapshot()?.id && current !== panelId) {
            ctx.layout.selectPanel(panelId)
            return
          }
        } catch {}
      }
      if (current) {
        try { localStorage.setItem(activePanelKey, current === panelId ? '1' : '0') } catch {}
      }
    }
    queueMicrotask(sync)
    return ctx.layout.panelInfo.subscribe(sync)
  }, 'direct-chat: restore-active-panel')
  ctx.effect(() => ctx.locale.register(panelId, {
    en: { ...en, ...sidebarCopy.en, ...archiveSettingsCopy.en, ...sessionStatusCopy.en, ...diffCopy.en, ...documentCopy.en, ...spreadsheetCopy.en, ...worktreeCopy.en },
    zh: { ...zh, ...sidebarCopy.zh, ...archiveSettingsCopy.zh, ...sessionStatusCopy.zh, ...diffCopy.zh, ...documentCopy.zh, ...spreadsheetCopy.zh, ...worktreeCopy.zh },
  }), 'direct-chat: locale')
  ctx.effect(() => ctx.locale.register(forgeLocale, forgeCopy), 'direct-chat: Forge locale')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.plugin = 'dsh-direct-chat'
    style.textContent = compiledNativeStyles + styles + workspaceStyles + sidebarStyles + archiveStyles + engineStyles + statusStyles + diffStyles + petStyles
    document.head.append(style)
    return () => style.remove()
  }, 'direct-chat: styles')
  const t = ctx.locale.bind(panelId)
  ctx.inject(['fileActions', 'remote', 'remote.session'], child => {
    child.effect(() => child.contextMenus.register(workspaceEntryMenu({
      session: child.remote.session, fileActions: child.fileActions, writeClipboard,
      pathLabel: child.locale.bind('open-in-app'), fileLabel: child.locale.bind('fileActions'),
      notify: (...args) => child.contextMenus.notify(...args),
    })), 'direct-chat: workspace file menu')
  })
  const workspaceList = ctx.workspaces.list
  const workspaceSource = {
    getSnapshot: () => workspaceList.getSnapshot(),
    subscribe: listener => workspaceList.subscribe(listener),
  }
  const terminalHost = {
    getTheme: () => {
      try { return ctx.theme?.getTheme?.() ?? ctx.get?.('theme')?.getTheme?.() } catch { return undefined }
    },
    subscribeTheme: listener => {
      const cleanups = []
      try {
        const off = ctx.on?.('theme/change', listener)
        if (typeof off === 'function') cleanups.push(off)
      } catch {}
      if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
        const observer = new MutationObserver(listener)
        observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
        cleanups.push(() => observer.disconnect())
      }
      return () => {
        for (const stop of cleanups) {
          try { stop() } catch {}
        }
      }
    },
    getModules: () => {
      try { return ctx.modules?.manifest?.modules ?? ctx.get?.('modules')?.manifest?.modules } catch { return undefined }
    },
  }
  const clearPending = async sessionId => {
    await clearNativeHandoff(sessionId)
    statusStore.setNativePending(sessionId, null)
  }
  const startNative = (workspaceId, cwd, draft) => startNativeFromDirect(ctx, workspaceId, cwd, draft, clearPending)
  const openNativeBlank = (workspaceId, cwd, onBeforeOpen) => openNativeBlankSession(ctx, workspaceId, cwd, onBeforeOpen)
  const openNative = id => { try { ctx.uiWorkspace.openSession(id) } catch {} }
  const startDirect = (engine, cwd) => {
    startDirectFromNative(ctx, navigation, engine, cwd)
    ctx.layout.selectPanel(panelId)
  }
  const openDirect = id => {
    ctx.layout.selectPanel(panelId)
    navigation.open(id)
  }
  const handoffRequest = (() => {
    let current = null
    const listeners = new Set()
    return {
      getSnapshot: () => current,
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      set(next) {
        current = next
        for (const listener of listeners) listener()
      },
    }
  })()
  const requestHandoff = payload => handoffRequest.set(payload)
  const instantHandoff = createInstantHandoffController({
    navigation,
    history,
    statusStore,
    openDirect,
    openNative,
    openNativeBlank,
  })
  const nativeFailures = createNativeFailures()
  ctx.inject(['remote'], child => {
    child.remote.$on('llm/adapters-updated', engineSource.invalidate)
    child.remote.$on('settings/document-updated', engineSource.invalidate)
    child.remote.$on('api-session/error', (id, message) => nativeFailures.fail(id, message))
    child.remote.$on('api-session/status', (id, running) => { if (running) nativeFailures.clear(id) })
    child.remote.$on('api-session/removed', id => nativeFailures.clear(id))
  })
  ctx.inject(['sessions'], child => {
    child.effect(() => clearFailuresOnNativeNavigation(child.sessions.list, ctx.layout.panelInfo, nativeFailures))
  })
  let nativeApprovalBridgeActive = false
  ctx.inject(['uiSession'], child => {
    if (typeof child.uiSession?.registerPendingInteraction !== 'function') return
    child.effect(() => {
      const publish = child.uiSession.registerPendingInteraction(() => 0)
      const bridge = createNativeApprovalBridge(publish)
      nativeApprovalBridgeActive = true
      const sync = () => bridge.sync(statusStore.getSnapshot().list)
      const unsubscribe = statusStore.subscribe(sync)
      sync()
      return () => {
        unsubscribe()
        bridge.dispose()
        nativeApprovalBridgeActive = false
      }
    }, 'direct-chat: native pending approvals')
  })
  const sessionPetProps = () => ({
    nativeFailures,
    statusStore,
    nativeApprovalBridge: () => nativeApprovalBridgeActive,
    nativeSessions: (() => { try { return ctx.get?.('sessions')?.list } catch { return undefined } })(),
    engineSource,
    navigation,
    panelInfo: ctx.layout.panelInfo,
    panelId,
    openDirect,
    openNative,
  })

  ctx.effect(() => {
    const sync = () => {
      if (ctx.layout.panelInfo.getSnapshot()?.activePanelId === panelId) {
        ctx.layout.closeRightbar()
      }
    }
    sync()
    return ctx.layout.panelInfo.subscribe(sync)
  }, 'direct-chat: close-native-rightbar')

  const renderRightbar = props => <DocumentWorkspacePane {...props}
    controller={diffController} workspaceSidebar={workspaceSidebar} contextMenus={ctx.contextMenus} panelSource={panelSource} panelId={panelId} terminalHost={terminalHost} t={t} />

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: panelId, locale: panelId,
    inject: () => ({ ...sessionPetProps(), navigation, startNative, instantHandoff, workspaceSource, diffController, renderRightbar, queueDock, questionComposer, bloomSwitcher,
      performanceSettings: ctx.get('configForms')?.get('ui-chat'),
      submissionSettings: ctx.get('configForms')?.get('ui-conversation') }),
  }, DirectChat))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'direct-chat-handoff-modal', locale: panelId,
    inject: () => ({ handoffRequest, instantHandoff, engineSource, navigation, history, statusStore, openDirect, openNative, openNativeBlank }),
  }, HandoffModalHost))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'direct-chat-workspace-diff', locale: panelId,
    inject: () => ({ controller: diffController, workspaceSidebar, contextMenus: ctx.contextMenus, panelSource, panelId, terminalHost }),
  }, DocumentWorkspacePane))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'direct-cli-engines', order: 45, locale: panelId,
    label: () => t('engineSettings.title'),
    inject: () => ({ engineSource }),
  }, EngineSettings))
  ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item', id: 'direct-chat-engines', locale: panelId,
    label: () => t('engineSettings.pluginLabel'),
    inject: () => ({ engineSource }),
  }, ({ view, ...props }) => view === 'page' ? <EngineSettings {...props} /> : t('engineSettings.pluginSummary')))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'archived-sessions', order: 46, locale: panelId,
    label: () => t('archiveSettings.title'),
    inject: () => ({ history, engineSource }),
  }, ArchiveSettings))
  ctx.slots.inject('conversation.hero.agentPreset', () => ctx.slots.register({
    name: 'conversation.hero.agentPreset', priority: -10, locale: panelId,
    inject: sessionId => ({ sessionId, engineSource, statusStore, startDirect, navigation }),
  }, NativeInputDockHero))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'direct-chat-agent-switch', order: 10, locale: panelId,
    inject: sessionId => ({ sessionId, engineSource, statusStore, startDirect, instantHandoff }),
  }, NativeComposerAgentSwitch))
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'direct-chat-pending-handoff', order: 10, locale: panelId,
    inject: sessionId => ({ sessionId, statusStore, engineSource, openDirect, openNative }),
  }, NativePendingHandoffDock))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'direct-chat-handoff-origin', order: 120, locale: panelId,
    inject: sessionId => ({ sessionId, statusStore, engineSource, openDirect, openNative }),
  }, NativeHandoffOrigin))
  ctx.inject(['uiConversation'], child => {
    if (typeof child.uiConversation?.events?.register !== 'function') return
    child.effect(() => child.uiConversation.events.register({
      kind: 'direct-chat-handoff',
      target: 'chat',
      match(event) {
        if (event?.type === 'user/message' && event.data?.source?.kind === 'direct-chat:handoff') {
          return { id: String(event.data.id), role: 'start' }
        }
        return null
      },
      start(_context, match) {
        const src = match.event.data?.source || {}
        return {
          seq: match.event.seq,
          handoffId: src.handoffId,
          source: {
            id: src.handoffId,
            engine: src.sourceEngine,
            sessionId: src.sourceSessionId,
            title: src.sourceTitle,
          },
        }
      },
      update: context => context.state,
      buildViewNode(context) {
        if (!context.state) return null
        return {
          key: context.key,
          kind: 'direct-chat-handoff',
          id: context.id,
          target: 'chat',
          anchorSeq: context.state.seq,
          location: { kind: 'session' },
          visibility: 'visible',
          groupTree: undefined,
          data: context.state,
        }
      },
    }), 'direct-chat: native handoff chat node')
  })
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node', key: 'direct-chat-handoff', locale: panelId,
    inject: () => ({ engineSource, openDirect, openNative }),
  }, NativeHandoffChatNode))

  const viewHandle = createWorkspaceViewStore()
  const viewInstance = viewHandle.create()
  const viewStore = { ...viewHandle, create: () => viewInstance }
  const shortcutControls = createWorkspaceShortcutControls()
  const getShortcutsCatalog = () => {
    try { return ctx.get?.('shortcuts')?.catalog } catch { return undefined }
  }
  const directoryFlowSource = {
    getSnapshot: () => ctx.slots.entriesOfSlot(sidebarDirectorySlot).length > 0,
    subscribe: listener => ctx.slots.subscribe(sidebarDirectorySlot, listener),
  }
  ctx.slots.inject(sidebarDirectorySlot, () => connectSidebarDirectoryFlow(ctx.slots))
  const hostInfoSource = {
    getSnapshot: () => {
      try { return ctx.get?.('remote')?.$host ?? {} } catch { return {} }
    },
    subscribe: listener => {
      try { return ctx.on?.('connection/reset', listener) ?? (() => {}) } catch { return () => {} }
    },
  }
  ctx.slots.inject('sidebar.workspaces', () => ctx.slots.register({
    name: 'sidebar.workspaces',
    children: { [sidebarDirectorySlot]: { kind: 'single', scope: 'root' } },
    priority: -10,
    store: viewStore,
    locale: 'workspace',
    inject: () => {
      const sessionsApi = (() => { try { return ctx.get?.('sessions') } catch { return undefined } })()
      const remoteAccess = (() => { try { return ctx.get?.('remoteAccess') } catch { return undefined } })()
      return {
        history, statusStore, nativeFailures, navigation, openDirect, startDirect, startNative, requestHandoff, panelId, engineSource, archiveRequest,
        registerWorkspace: path => ctx.workspaces.create({ path }),
        uiWorkspace: ctx.uiWorkspace, sessionsApi, workspacesApi: ctx.workspaces, remoteAccess,
        directT: t,
        startSession: (workspaceId, options) => {
          if (!workspaceId || options?.agentPreset || options?.prompt !== undefined || options?.clearPreviousDraft || options?.whenDraftExists) {
            return ctx.uiWorkspace.startSession(workspaceId, options)
          }
          void startNative(workspaceId).catch(error => console.warn('Could not start native session:', error))
        },
        open: sessionId => ctx.uiWorkspace.openSession(sessionId),
        searchSessions: async (query, signal) => {
          const result = await sessionsApi?.search(query, signal)
          if (result && !result.ok) throw new Error(result.error?.message || 'Search failed')
          return result?.value ?? { items: [], truncated: false }
        },
        searchResultLimit: sessionsApi?.searchResultLimit ?? 50,
        requestSessionRename: shortcutControls.rename,
        notifyArchivedNotOpenable: () => {},
        renameWorkspace: async (workspaceId, title) => { await ctx.workspaces.rename(workspaceId, title) },
        deleteWorkspace: async workspaceId => { await ctx.workspaces.delete(workspaceId) },
        insertWorkspaceBefore: async (workspaceId, beforeWorkspaceId) => {
          await ctx.workspaces.insertBefore(workspaceId, beforeWorkspaceId)
        },
        unarchiveSession: async sessionId => { await ctx.uiWorkspace.unarchiveSession(sessionId) },
        createWorkspace: input => ctx.workspaces.create(input),
        requestSearch: shortcutControls.search,
        requestAddWorkspace: shortcutControls.add,
        closeAddWorkspace: shortcutControls.closeAdd,
        setDirectoryBusy: shortcutControls.directoryBusy,
        dismissForkError: shortcutControls.dismissForkError,
        hooks: {
          directoryFlow: directoryFlowSource,
          hostInfo: hostInfoSource,
          workspaceShortcuts: shortcutControls.state,
          shortcuts: getShortcutsCatalog() ?? { getSnapshot: () => [], subscribe: () => () => {} },
        },
      }
    },
  }, MergedWorkspaceBrowser))
  ctx.effect(() => ctx.contextMenus.register({
    id: 'direct-chat.workspace.archive', target: 'workspace', order: 290,
    resolve: ({ path, displayTitle }) => {
      const cwd = path || ''
      const rows = sidebarRowsForCwd(history.getSnapshot().byCwd, cwd)
      const count = rows.filter(row => !row.archived && row.archiveMode !== 'unsupported').length
      return count > 0 ? [{
        id: 'direct-chat.archive-workspace',
        label: t('sidebar.archiveFolder'),
        icon: { key: 'workspace.archive' },
        separatorBefore: true,
        run: () => archiveRequest.set({ cwd, name: displayTitle, count }),
      }] : []
    },
  }), 'direct-chat: workspace archive menu')
  ctx.effect(() => ctx.contextMenus.register({
    id: 'direct-chat.session.handoff', target: 'session', order: 350,
    resolve: ({ sessionId, displayTitle }) => {
      const archived = ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds?.includes(sessionId)
      if (archived) return []
      const sessionsList = (() => { try { return ctx.get?.('sessions')?.list?.getSnapshot?.() } catch { return undefined } })()
      const session = sessionsList?.byId?.[sessionId]
      if (session?.blank) return []
      const installed = engineSource.getSnapshot().engines.some(item => item.status?.installed !== false)
      if (!installed) return []
      const workspacePath = ctx.workspaces?.list?.getSnapshot?.()?.items?.find(ws => ws.sessionIds?.includes(sessionId))?.path || session?.cwd
      return [{
        id: 'direct-chat.handoff-session',
        label: t('handoff.menuTitle'),
        icon: { key: 'workspace.fork' },
        run: () => requestHandoff({
          sourceEngine: 'native',
          sourceSessionId: sessionId,
          sourceTitle: displayTitle || session?.title,
          cwd: workspacePath,
        }),
      }]
    },
  }), 'direct-chat: native session handoff menu')
  ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
    name: 'sidebar.session.row.leading', id: 'direct-chat-native-logo', order: 100, locale: panelId,
  }, () => <span className="dchat-sidebar-native-logo" aria-hidden="true"><FishLogo size={14} /></span>))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'direct-chat-session-pet', locale: panelId,
    inject: sessionPetProps,
  }, SessionPet))
  ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({
    name: 'conversation.header.leading', id: 'direct-chat-session-pet', locale: panelId,
    inject: () => ({ ...sessionPetProps(), variant: 'header' }),
  }, SessionPet))
}

function NativeInputDockHero({ sessionId, useSessions, useWorkspaces, engineSource, statusStore, startDirect, navigation, t }) {
  const session = useSessions(s => sessionId ? s.byId[sessionId] : undefined)
  const workspacePath = useWorkspaces(w => sessionId
    ? w.items.find(workspace => workspace.sessionIds.includes(sessionId))?.path
    : undefined) ?? (session?.cwd || undefined)
  const { engines, status } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const hasPendingHandoff = Boolean(sessionId && statusSnapshot.nativeHandoffs?.pending?.[sessionId])
  const preferred = status === 'ready' && session?.blank && !hasPendingHandoff ? navigation.preferredEngine(engines) : undefined
  useEffect(() => {
    if (preferred) startDirect(preferred, workspacePath)
  }, [preferred, sessionId, workspacePath, startDirect])
  return null
}

function NativeComposerAgentSwitch({ sessionId, useSessions, useWorkspaces, engineSource, statusStore, startDirect, instantHandoff, t }) {
  const session = useSessions(s => sessionId ? s.byId[sessionId] : undefined)
  const workspacePath = useWorkspaces(w => sessionId
    ? w.items.find(workspace => workspace.sessionIds.includes(sessionId))?.path
    : undefined) ?? (session?.cwd || undefined)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const instantState = useSyncExternalStore(instantHandoff.subscribe, instantHandoff.getSnapshot, instantHandoff.getSnapshot)
  if (!sessionId) return null
  const pendingHandoff = statusSnapshot.nativeHandoffs?.pending?.[sessionId]
  const hasMessages = Boolean(session && !session.blank) || Boolean(pendingHandoff)
  return (
    <AgentSwitchControl
      currentEngine="native"
      engines={engines}
      hasMessages={hasMessages}
      switching={Boolean(instantState.busy && instantState.sourceKey === `native:${sessionId}`)}
      summarizing={Boolean(instantState.summarizing)}
      onSelectTarget={(target, opts) => {
        if (!hasMessages) {
          startDirect(target, workspacePath)
          return
        }
        void instantHandoff.run({
          sourceEngine: 'native',
          sourceSessionId: sessionId,
          sourceTitle: session?.title || pendingHandoff?.source?.title,
          cwd: workspacePath || pendingHandoff?.source?.cwd,
          targetEngine: target,
          summarize: Boolean(opts?.summarize),
        })
      }}
      t={t}
    />
  )
}

function NativePendingHandoffDock({ sessionId, statusStore, engineSource, openDirect, openNative, t }) {
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const pending = sessionId ? statusSnapshot.nativeHandoffs?.pending?.[sessionId] : null
  if (!pending) return null
  return (
    <HandoffHistorySection
      handoffId={pending.id || pending.source?.id}
      handoffFrom={pending.source}
      pendingPrompt={pending.prompt}
      pending
      nativePending
      targetEngine="native"
      engines={engines}
      openDirect={openDirect}
      openNative={openNative}
      onClearPending={async () => {
        await clearNativeHandoff(sessionId)
        await statusStore.refreshNativeHandoffs?.()
      }}
      t={t}
    />
  )
}

function NativeHandoffChatNode({ node, engineSource, openDirect, openNative, t }) {
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const data = node?.data
  if (!data?.handoffId && !data?.source) return null
  return (
    <HandoffHistorySection
      handoffId={data.handoffId}
      handoffFrom={data.source}
      targetEngine="native"
      engines={engines}
      openDirect={openDirect}
      openNative={openNative}
      t={t}
    />
  )
}

function NativeHandoffOrigin({ sessionId, statusStore, engineSource, openDirect, openNative, t }) {
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const link = sessionId ? statusSnapshot.nativeHandoffs?.links?.[sessionId] : null
  if (!link) return null
  return (
    <HandoffOriginBadge
      handoffFrom={link}
      engines={engines}
      openDirect={openDirect}
      openNative={openNative}
      t={t}
    />
  )
}

