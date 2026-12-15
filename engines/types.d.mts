/** Metadata for a terminal in the session workspace, using its own credentials. */
export interface TerminalResumeContext {
  readonly remoteId: string
  readonly profileId: string
  readonly historyProfileId: string
  readonly modelProvider?: string
  hasLaunchOverrides(profileId: string): boolean
}

/** A synchronous, side-effect-free capability. Return argv, never a shell script. */
export type TerminalResumeArgs = (context: TerminalResumeContext) => readonly [string, ...string[]] | undefined

type Result<T> = T | Promise<T>

export interface EngineMedia {
  type: 'image' | 'audio'
  name: string
  mimeType: string
  /** Base64, not a data: URL. Generic files are represented in the prompt. */
  data: string
}

interface Choice { value: string; name: string; description?: string }
export interface EngineOption {
  id: string
  name: string
  category?: string
  description?: string
  type: 'select'
  currentValue: string
  options: readonly (Choice | { group: string; name: string; options: readonly Choice[] })[]
}

export interface EngineUsage {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  contextUsed?: number
  contextSize?: number
}

interface ToolCall {
  toolCallId: string
  title?: string
  kind?: string
  status?: 'pending' | 'in_progress' | 'completed' | 'failed'
  rawInput?: unknown
  rawOutput?: unknown
}

export type EngineUpdate =
  | { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk'; content: { type: 'text'; text: string }; messageId?: string; phase?: 'commentary' | 'final_answer' }
  | { sessionUpdate: 'available_commands_update'; availableCommands: readonly { name: string; description: string; input?: { hint: string } }[] }
  | { sessionUpdate: 'config_option_update'; configOptions: readonly EngineOption[] }
  | { sessionUpdate: 'session_info_update'; title: string | null }
  | { sessionUpdate: 'usage_update'; used?: number; size?: number }
  | ({ sessionUpdate: 'tool_call' | 'tool_call_update' } & ToolCall)
  | { sessionUpdate: 'plan'; entries: readonly { content: string; priority?: string; status: 'pending' | 'in_progress' | 'completed' }[] }

interface HistoryMessage { role: 'user' | 'assistant'; text: string; timestamp?: number }
export interface EngineEvents {
  update: { update: EngineUpdate }
  usage: EngineUsage
  turn_usage: { totalTokens: number; uncachedInputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; reasoningTokens?: number }
  agent: { id: string; name: string; status: string; detail?: string; startedAt?: number }
  /** A native child may have been created before its identifier was reported. */
  agentIndexChanged: Record<string, never>
  history: { messages: readonly HistoryMessage[] }
  retry: { detail: string; attempt?: number; maxAttempts?: number }
  elicitation: { id: string } & Record<string, unknown>
  elicitation_resolved: { id: string }
  codexLoginWarning: Record<string, never>
  permission: { toolCall: ToolCall; options: readonly { optionId: string; name: string; kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }[] }
}

/** A discriminated tuple keeps the payload paired with its event name. */
export type EngineEmit<Names extends keyof EngineEvents = keyof EngineEvents> = (...event: { [K in Names]: [K, EngineEvents[K]] }[Names]) => void
type ChatEvents = 'agent' | 'agentIndexChanged' | 'update' | 'usage' | 'turn_usage' | 'history'

export type DshProtocol = 'anthropic-messages' | 'openai-responses' | 'google-generative-ai'
type DshRouteMode = 'direct' | 'auto' | 'converted'
/** A session-scoped loopback connection. Never log or persist the token. */
export interface DshConnection {
  readonly protocol: DshProtocol
  readonly baseUrl: string
  readonly token: string
  readonly controls: {
    readonly model: string
    readonly models: readonly { id: string; name: string; routeMode: DshRouteMode; routeBlocked?: boolean }[]
    readonly routeMode?: DshRouteMode
    readonly imageMimeTypes: readonly string[]
    readonly effort?: { currentValue: string; options: readonly Choice[] }
    readonly titleModel?: string
    setModel(value: string): Promise<void>
    setEffort(value: string): void
    setTitleModel(value: string): void
  }
}

interface LaunchContext {
  readonly cwd: string
  readonly signal: AbortSignal
  /** Optional account-specific launch overrides. Do not log or persist values. */
  readonly env?: Readonly<Record<string, string>>
  readonly modelProvider?: string
}

export interface EngineStartContext<Names extends keyof EngineEvents = ChatEvents> extends LaunchContext {
  readonly dsh?: DshConnection
  readonly engine: string
  readonly emit: EngineEmit<Names>
  readonly resumeId?: string
  readonly replayHistory: boolean
  readonly switchingAccount?: boolean
}

type ContextReport = { used?: number; size?: number } & (
  { categories: readonly { name: string; tokens: number }[] } |
  { source: 'lastRequest'; requestTokens: Readonly<Record<string, number>> } |
  { used: number; size: number }
)
export interface EngineSession {
  /** Native session ID. When resuming, preserve the supplied resumeId. */
  readonly id: string
  readonly options: readonly EngineOption[]
  readonly modelProvider?: string
  readonly capabilities?: { image?: boolean; audio?: boolean; imageMimeTypes?: readonly string[]; fork?: boolean }
  prompt(text: string, attachments: readonly EngineMedia[]): Result<void | { stopReason: string }>
  /** Independent, temporary answer. Never enqueue or interrupt the parent turn. */
  sideQuestion?(question: string, signal: AbortSignal): Promise<string>
  configure(id: string, value: string): Result<readonly EngineOption[]>
  cancel(): Result<void>
  close(): Result<void>
  /** Required only for engines that emit permission requests. */
  approve?(toolCallId: string, optionId: string): Result<void>
  /** Default: wait for acknowledgement. Deferred sessions can accept queued input while waiting. */
  readonly steeringConfirmation?: 'immediate' | 'deferred'
  /** Abort releases this acknowledgement wait only, never a subsequent turn. */
  steer?(text: string, attachments: readonly EngineMedia[], acknowledge: () => void, signal?: AbortSignal): Result<void>
  context?(): Result<ContextReport | undefined>
}

export interface EngineHistoryEntry {
  remoteId: string
  cwd: string
  /** Opt out when the resume directory is not an unambiguous project root. */
  workspaceDiscovery?: false
  title?: string
  createdAt?: number
  /** Unix milliseconds for the current run, not the conversation's creation time. */
  startedAt?: number
  updatedAt?: number
  nativeParent?: string
  archived?: boolean
  resumable?: boolean
  status?: string
}

type NativeSessionContext = LaunchContext & { readonly remoteId: string }

/** Public CLI extension points. DSH native chat is not a CLI engine. */
interface Definition<Entry extends EngineHistoryEntry, Names extends keyof EngineEvents, Session extends EngineSession> {
  readonly id: string
  readonly label: string
  /** Advertise only if start() supplies the corresponding independent operation. */
  readonly capabilities?: { readonly sideQuestion?: boolean; readonly [key: string]: unknown }
  /** Requires a matching administrator grant on this module. */
  readonly dshProtocol?: DshProtocol
  start(context: EngineStartContext<Names>): Result<Session>
  /** Opt in to switching default/env sources. Only list overrides that preserve access to the same native history. */
  readonly sharedHistoryEnv?: readonly string[]
  terminalResumeArgs?: TerminalResumeArgs
  resumeEmpty?: boolean
  replayHistory?: boolean
  localArchive?: boolean
  history?: {
    list(query: { home: string; directory?: string; remoteId?: string }): Result<readonly Entry[]>
    messages(entry: Entry): Result<readonly HistoryMessage[]>
    childActivity?(entry: Entry): Result<Pick<EngineHistoryEntry, 'status' | 'startedAt'>>
    metrics?(entry: Entry): Result<(EngineUsage & { turnMs?: number; tps?: number }) | undefined>
  }
  setArchived?(context: NativeSessionContext & { archived: boolean }): Result<void>
  deleteSession?(context: NativeSessionContext): Result<void>
  supportsDelete?(): Result<boolean>
  rename?(context: NativeSessionContext & { title: string }): Result<void>
  fork?(context: LaunchContext & { sourceId: string; emit: EngineEmit<Names>; readonly dsh?: DshConnection }): Result<Session>
  forkCapability?: 'negotiated'
  accountUsage?(context: LaunchContext): Result<{ status: 'available' | 'unavailable'; limits: readonly {
    label: string; poolId?: string; poolLabel?: string; windowLabel?: string; usedPercent?: number; resetsAt?: number
  }[] } | undefined>
}

export type EngineDefinition<Entry extends EngineHistoryEntry = EngineHistoryEntry> = Definition<Entry, ChatEvents, EngineSession>
/** Only sessions with an approval handler can request interactive permissions. */
export type PermissionEngineDefinition<Entry extends EngineHistoryEntry = EngineHistoryEntry> =
  Definition<Entry, keyof EngineEvents, EngineSession & Required<Pick<EngineSession, 'approve'>>>
