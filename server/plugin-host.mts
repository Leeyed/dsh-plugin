import type { IncomingMessage, ServerResponse } from 'node:http'
import type { EngineRegistryConfig } from '../engines/registry-types.mjs'
import type { createDshGateway } from './dsh-gateway.mjs'
import type { resolveDshMessage } from './dsh-message-source.mjs'
import type { DshChatHost } from './dsh-chat-tool.mjs'
import type { deliverDshMessage } from './dsh-message-target.mjs'
import type { readNativeSessionForHandoff } from './handoff-messages.mjs'
import type { HandoffNativeHost } from './handoff-http.mjs'
import type { NativeHandoffHost } from './native-handoff-bridge.mjs'
import type { createSessionLaunch } from './session-launch.mjs'
import type { handleTerminal } from './session-terminal.mjs'
import type { sendDocument } from './workspace-file.mjs'

export type PluginConfig = EngineRegistryConfig & {
  nativeEndpoints?: unknown
  sessionConfigs?: Parameters<typeof createSessionLaunch>[0]['presets']
}

type Summary = {
  sessionId: string; cwd: string; blank?: boolean; origin?: string; formatStatus?: string; running?: boolean
  updatedAt: number; projections?: { values?: { title?: string } }
}
type Office = Parameters<typeof sendDocument>[4]['officeKit']
type Services = Pick<Parameters<typeof readNativeSessionForHandoff>[0], 'sessions' | 'sessionQuery'> & {
  officeKit?: Office; officeToPdf?: Office
  workspaceRegistry?: { list(): readonly { id: string; path: string; sessionIds: readonly string[] }[] }
  sessionController?: { list(options: object, signal: AbortSignal): Promise<{ items: readonly Summary[] }> }
} & HandoffNativeHost

export type PluginHost = Services & DshChatHost & Parameters<typeof createDshGateway>[0] & Parameters<typeof handleTerminal>[0]['ctx'] &
  Parameters<typeof deliverDshMessage>[0] & Parameters<typeof resolveDshMessage>[0] & NativeHandoffHost<string> & {
    get?<K extends keyof Services>(key: K): Services[K]
    root?: { get?<K extends keyof HandoffNativeHost>(key: K): HandoffNativeHost[K] }
    effect(start: () => () => Promise<void>): void
    on?(event: 'domain/changed', listener: (change: { domain:string; table:string; operation:string; value?:unknown }) => void): () => void
    connection: { admit(req: IncomingMessage): { rejection?: number; peer?: { principal: { kind: string } } } }
    webServer: { register(route: {
      kind: 'prefix'; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void>
    }): () => void }
  }

export function nativeHandoffHost(ctx: PluginHost): HandoffNativeHost {
  function service<K extends keyof HandoffNativeHost>(key: K): HandoffNativeHost[K] {
    try { return (ctx.root ? ctx.root.get?.(key) : ctx.get?.(key)) ?? ctx[key] } catch { return ctx[key] }
  }
  return { agents: service('agents'), workspaceRegistry: service('workspaceRegistry'), agentDefaultModel: service('agentDefaultModel') }
}
