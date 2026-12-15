import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { FishLogo, IconFolderOpenOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocaleNamespaceMap, PropsRenderSlots, SlotComponent, SlotMap, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { createWorkspaceViewStore } from '@deepseek-ai/dsh-client-ui-workspace/src/client/stores.ts'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { DirectoryFlowOwnerProps, SessionRowOwnerProps, WorkspaceBrowserInjected, WorkspaceBrowserProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { WorkspaceBrowser } from '@deepseek-ai/dsh-client-ui-workspace/src/client/rows/WorkspaceBrowser.tsx'
import RowsCss from '@deepseek-ai/dsh-client-ui-workspace/src/client/rows/Rows.module.css'
import { connectSidebarChildren, nativeDirectorySlot, sidebarActionsSlot, sidebarDirectorySlot, type DirectorySlots } from './sidebar-directory-flow.mts'
import { SidebarRefresh, useSidebarProjection, type SidebarServices } from './SidebarProjection.tsx'
import { normalizeCwdKey, sidebarNativeGroupTarget } from './sidebar-history.mts'
import { SessionGroupAction } from './SidebarSessionGroups.tsx'
import type { Translate } from './SidebarActions.tsx'
import type { createNativeGroupDraft } from './native-draft.mts'

type Services = SidebarServices & { directT: Translate; nativeGroupDraftSource: ReturnType<typeof createNativeGroupDraft> }
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    [sidebarDirectorySlot]: SlotMap[typeof nativeDirectorySlot]
    [sidebarActionsSlot]: SlotMap['sidebar.workspaces.session.row.action']
  }
}

function workspaceStore(store: StoredEntry['store']): store is ReturnType<typeof createWorkspaceViewStore> {
  return !!store && typeof store !== 'function' && typeof store.create === 'function' &&
    typeof store.spec?.actions?.setGroupBy === 'function'
}

function browserServices(value: Record<string, unknown>): value is WorkspaceBrowserInjected {
  return typeof value.startSession === 'function' && typeof value.open === 'function' &&
    typeof value.searchSessions === 'function' && !!value.hooks && typeof value.hooks === 'object' && 'directoryFlow' in value.hooks
}

// StoredEntry erases the registered component and locale. Only forward the
// elected entry unchanged to a slot with the exact same owner contract.
function mirrorChildren(slots: SlotRegistry): DirectorySlots {
  return {
    entriesOfSlot: name => slots.entriesOfSlot(name),
    subscribe: (name, notify) => slots.subscribe(name, notify),
    register({name, id, order, locale, inject}, component) {
      const options = { locale: locale as keyof LocaleNamespaceMap | undefined, inject: inject ?? (() => ({})) }
      const render = component as SlotComponent<object>
      if (name === sidebarDirectorySlot) return slots.register({name, ...options}, render)
      if (!id) throw new Error('Missing native workspace action id')
      return slots.register({name, id, order, ...options}, render)
    },
  }
}

export function registerMergedWorkspace(slots: SlotRegistry, services: Services) {
  const children = mirrorChildren(slots)
  for (const child of [sidebarDirectorySlot, sidebarActionsSlot] as const) {
    slots.inject(child, () => connectSidebarChildren(children, child))
  }
  // The directory slot belongs to the native browser. Its declaration tracks
  // the owner's lifetime, including a late load or an unload/reload of DSH UI.
  slots.inject(nativeDirectorySlot, () => {
    const owner = slots.entries('sidebar.workspaces').find(entry => entry.children?.[nativeDirectorySlot])
    if (!owner?.inject || !workspaceStore(owner.store)) return []
    const injected = owner.inject()
    if (!browserServices(injected)) return []
    return slots.register({
      name: 'sidebar.workspaces', priority: -10, locale: 'workspace', store: owner.store,
      children: {
        [sidebarDirectorySlot]: { kind: 'single', scope: 'root' },
        [sidebarActionsSlot]: { kind: 'list', scope: 'root' },
      },
      inject: () => ({ ...injected, ...services }),
    }, MergedWorkspaceBrowser)
  })
}

type ChildSlots = PropsRenderSlots<typeof sidebarDirectorySlot | typeof sidebarActionsSlot>
type Props = Services & Omit<WorkspaceBrowserProps, keyof ChildSlots> & ChildSlots

function isDirectoryOwner(owner: object): owner is DirectoryFlowOwnerProps {
  return 'open' in owner && 'busy' in owner && 'onPicked' in owner && 'onCancel' in owner && 'onError' in owner
}

function isRowOwner(owner: object): owner is SessionRowOwnerProps {
  return 'sessionId' in owner && typeof owner.sessionId === 'string' && 'displayTitle' in owner && typeof owner.displayTitle === 'string'
}

function MergedWorkspaceBrowser({
  history, statusStore, nativeFailures, navigation, openDirect, startNative, startGroupSession, nativeGroupDraftSource,
  requestHandoff, panelId, engineSource, archiveRequest, registerWorkspace, directT, renderSlot, __renders, ...browser
}: Props) {
  const workspaces = browser.useWorkspaces(state => state)
  const registeredCwds = useMemo(()=>new Set(workspaces.items.map(item=>normalizeCwdKey(item.path))),[workspaces.items])
  const nativeSessions = browser.useSessions(state => state.byId)
  const nativeGroupDraft = useSyncExternalStore(nativeGroupDraftSource.subscribe, nativeGroupDraftSource.getSnapshot)
  const nativeWorkspaces = useMemo(() => new Map(workspaces.items.flatMap(workspace => (
    workspace.sessionIds.map(id => [id, workspace] as const)
  ))), [workspaces.items])
  const archivedNativeIds = useMemo(() => new Set(workspaces.archivedSessionIds), [workspaces.archivedSessionIds])
  const { extension, dialogs } = useSidebarProjection({
    history, statusStore, nativeFailures, navigation, openDirect, registeredCwds, startNative, startGroupSession, requestHandoff,
    panelId, engineSource, archiveRequest, registerWorkspace, nativeGroupDraft, nativeSessions, nativeWorkspaces, archivedNativeIds,
    usePanelInfo: browser.usePanelInfo, useWorkspaceAccess: browser.useWorkspaceAccess, t: directT,
  })

  const renderChild: WorkspaceBrowserProps['renderSlot'] = (slot, owner) => {
    if (slot === nativeDirectorySlot && isDirectoryOwner(owner)) return renderSlot(sidebarDirectorySlot, owner)
    if (slot === 'sidebar.session.row.leading') return <span className="dchat-sidebar-native-logo" aria-hidden="true"><FishLogo size={14} /></span>
    if (slot !== 'sidebar.workspaces.session.row.action' || !isRowOwner(owner)) return null
    const { sessionId } = owner
    const target = sidebarNativeGroupTarget(nativeSessions[sessionId], nativeWorkspaces.get(sessionId), extension.definitionsByCwd)
    return <>
      {target && <SessionGroupAction Icon={IconFolderOpenOutlineRegular} label={directT('sidebar.group.move')}
        className={RowsCss.iconButton} onClick={() => extension.moveGroup(target)} />}
      {renderSlot(sidebarActionsSlot, owner)}
    </>
  }
  const props = {
    ...browser,
    renderSlot: renderChild,
    startSession(workspaceId, options) {
      nativeGroupDraftSource.cancel()
      if (!workspaceId || options?.agentPreset || options?.prompt !== undefined || options?.clearPreviousDraft || options?.whenDraftExists) {
        browser.startSession(workspaceId, options)
      } else {
        void startNative(workspaceId, undefined).catch(error => console.warn('Could not start native session:', error))
      }
    },
    open(sessionId) {
      nativeGroupDraftSource.cancel()
      browser.open(sessionId)
    },
    extension: { ...extension, renderToolbar: () => <SidebarRefresh history={history} t={directT} /> },
  } satisfies WorkspaceBrowserProps & { extension: typeof extension & { renderToolbar(): ReactNode } }
  return <><WorkspaceBrowser {...props} />{dialogs}</>
}
