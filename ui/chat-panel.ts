import type { ComponentProps, ComponentType, ExoticComponent } from 'react'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ChatSettings } from '@deepseek-ai/dsh-client-ui-chat'
import type { ConversationSettings } from '@deepseek-ai/dsh-client-ui-conversation'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HostObservable, PropsRenderFactories, PropsRuntime, Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspacePaneProps } from './WorkspaceDiff.tsx'
import type { createQueueDockSource } from './MessageQueue.tsx'
import type { createQuestionComposerSource } from './NativeQuestion.tsx'
import type { createEngineCatalog } from './engine-catalog.mts'
import type { createDirectStatusStore } from './direct-status-store.mts'
import type { createNavigation } from './navigation.mts'
import type { createInstantHandoffController } from './handoff-controller.mts'
import type { SessionPet } from './SessionPet.tsx'
import type { createNativeFailures } from './pet-failures.mts'
import type { createWorkspaceDiffController } from './workspace-diff-view.mts'
import type { Session } from './chat-api.mts'
import type { AgentSummary } from './session-subagents.tsx'
import type { Tool } from './session-events.mts'
import type { RecipientContext } from './recipient-candidates.mts'

export type DirectChatRightbarInput = Omit<WorkspacePaneProps, 'controller' | 'workspaceSidebar' | 'contextMenus' | 'panelSource' | 'panelId' | 'terminalHost' | 't' | 'forgeT'>
export type Navigation = ReturnType<typeof createNavigation>
export type NavigationTarget = NonNullable<ReturnType<Navigation['getSnapshot']>>
export type BloomSwitcher = ComponentType | ExoticComponent
type ApplicableHostProps = Pick<PropsRuntime<'main'>, 'useSessions' | 'useSessionStatus' | 'useWorkspaces' | 'usePanelInfo' | 'useContextMenu'> & PropsRenderFactories
export type DirectChatProps = ApplicableHostProps & Pick<ComponentProps<typeof SessionPet>, 'nativeSessions' | 'openDirect' | 'openNative'> & {
  bloomSwitcher: HostObservable<BloomSwitcher | null>
  navigation: Navigation
  startNative(workspaceId?: string, cwd?: string, draft?: ReturnType<Navigation['draftFor']>, source?: NavigationTarget): Promise<boolean>
  instantHandoff: ReturnType<typeof createInstantHandoffController>
  workspaceSource: HostObservable<WorkspaceSnapshot> & RecipientContext['workspaceSource']
  engineSource: ReturnType<typeof createEngineCatalog>
  diffController: ReturnType<typeof createWorkspaceDiffController>
  renderRightbar(props: DirectChatRightbarInput): React.JSX.Element
  performanceSettings?: ConfigForm<ChatSettings>
  submissionSettings?: ConfigForm<ConversationSettings>
  queueDock: ReturnType<typeof createQueueDockSource>
  questionComposer: ReturnType<typeof createQuestionComposerSource>
  statusStore: ReturnType<typeof createDirectStatusStore>
  nativeFailures: ReturnType<typeof createNativeFailures>
  t: Translate
}

type Catalog = DirectChatProps['engineSource']
export type Metadata = Pick<Session, 'id' | 'engine' | 'cwd' | 'title' | 'parentId' | 'handoffFrom' | 'handoffContext'>
export type RuntimeSummary = {
  id: string; tools: readonly Tool[]; ready: boolean; busy: boolean; pending: string | null
  nativeConflict: boolean; stop: ((sessionId: string, jobId: string) => Promise<boolean>) | null
}
export type SessionPaneProps = Pick<DirectChatProps, 'navigation' | 'startNative' | 'instantHandoff' | 'openDirect' |
  'openNative' | 'performanceSettings' | 'submissionSettings' | 'renderFactorySlot' | 'workspaceSource' | 'engineSource' |
  'diffController' | 'queueDock' | 'questionComposer' | 't'> & {
    target: ReturnType<Navigation['getSnapshot']>
    engine?: string
    engines: ReturnType<Catalog['getSnapshot']>['engines']
    engineStatus: ReturnType<Catalog['getSnapshot']>['status']
    reloadEngines: Catalog['refresh']
    configId: string
    selectDraftConfig(engine: string | undefined, cwd: string, configId: string): void
    canAutoOpenPlan: boolean
    onAgentSummary(summary: AgentSummary): void
    onRuntimeSummary(summary: RuntimeSummary): void
    onSession(metadata: Metadata): void
  }
