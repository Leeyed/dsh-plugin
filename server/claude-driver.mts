import { randomUUID } from 'node:crypto'
import type { EngineEmit, EngineMedia, EngineUpdate } from '../engines/types.mjs'
import { connect } from './cli-wire.mjs'
import { startDriverSession } from './cli-driver-session.mjs'
import { prepareClaudeLaunch } from './cli-launch.mjs'
import type { CliPromptEmit } from './cli-prompts.mjs'
import type { CliTurn } from './cli-turn-session.mjs'
import { MODELS, EFFORT, MODE, cliDefaultMode, select, effortChoice } from './cli-options.mjs'
import { claudeAgentEvents } from './cli-agent-events.mjs'
import { claudeLiveUsage } from './claude-live-usage.mjs'
import { claudeAccountUsage } from './claude-native.mjs'
import { sessionTranscript } from './claude-fork.mjs'
import { claudeControlRequests } from './claude-control-requests.mjs'
import { claudePlanPath, readClaudePlanText } from './claude-plan-file.mjs'
import { claudeRetryWatch } from './claude-retry.mjs'
import { settleClaudeResult } from './claude-result.mjs'
import { claudeShellTasks, claudeStream, type ClaudeStreamTurn } from './claude-stream.mjs'

const DEFAULT_EFFORT = 'default'
const claudeModes = [
  { value: 'manual', name: 'Ask before edits', description: 'Prompt for tool approvals.' },
  { value: 'acceptEdits', name: 'Accept edits', description: 'Automatically approve file edits.' },
  { value: 'plan', name: 'Plan mode', description: 'Plan changes without executing edits.' },
  { value: 'bypassPermissions', name: 'Bypass permissions', description: 'Run tools without approval prompts.' },
  { value: 'dontAsk', name: 'Don\u2019t ask', description: 'Deny operations that would require approval.' },
  { value: 'auto', name: 'Auto', description: 'Let Claude review tool permissions automatically.' },
]

type Wire = Pick<ReturnType<typeof connect>, 'request' | 'send'>
type Choice = { value: string; name: string; description?: string }
type ClaudeDsh = {
  readonly model: string
  readonly models: readonly { id: string; name: string; routeMode?: string }[]
  readonly effort?: { currentValue: string; options: readonly Choice[] }
  readonly imageMimeTypes: readonly string[]
  setModel(value: string): Promise<void>
  setEffort(value: string): void
}
type ControlOptions = Parameters<typeof claudeControlRequests>[0]
type RetryEmit = Parameters<typeof claudeRetryWatch>[0]['emit']
type Chunk = 'agent_message_chunk' | 'agent_thought_chunk'
type AdapterContext = Pick<ControlOptions, 'approvals' | 'elicitations'> & {
  id: string
  cwd: string
  env: NodeJS.ProcessEnv
  claudeModel?: string
  claudeDsh?: ClaudeDsh
  update(type: Chunk, text: unknown): void
  publish(update: EngineUpdate): void
  getTurn(): CliTurn | undefined
  beginContinuation(): CliTurn | undefined
  emit: (...event: Parameters<EngineEmit<'agent' | 'update' | 'usage' | 'turn_usage'>> | Parameters<RetryEmit>) => void
}
type ClaudeTurn = CliTurn & ClaudeStreamTurn & { seenRetries?: Set<string>; interrupted?: boolean }

type ClaudeLaunch = Pick<Parameters<typeof prepareClaudeLaunch>[0], 'resumeId' | 'claudeFork' | 'signal' | 'chatTool'> &
  Pick<AdapterContext, 'cwd' | 'claudeModel' | 'claudeDsh'> & {
    env?: NodeJS.ProcessEnv; emit(...event: Parameters<AdapterContext['emit']> | Parameters<CliPromptEmit>): void
  }

export async function startClaude({ cwd, env: customEnv, claudeModel, claudeDsh, resumeId, claudeFork, emit, signal, chatTool }: ClaudeLaunch) {
  const { args, env, claudeId } = prepareClaudeLaunch({ customEnv, claudeModel, resumeId, claudeFork, signal, chatTool })
  return startDriverSession(emit, signal,
    (message, failure) => connect('claude', args, { cwd, env }, message, failure),
    (wire, events) => claudeAdapter(wire, { ...events, emit, id: claudeId, cwd, env, claudeModel, claudeDsh }),
    driver => ({ context: () => driver.context(), mcpStatus: driver.mcpStatus, accountUsage: driver.accountUsage,
      sideQuestion: driver.sideQuestion }))
}
type Command = { name?: unknown; description?: string | null; argumentHint?: string }
type Commands = (Command | null | undefined)[]
type McpServer = { name?: string; status?: string }
type InitializeResponse = {
  current_permission_mode?: unknown
  claude_code_version?: string
  commands?: Commands
  models?: { value?: unknown; displayName?: string; description?: string; supportedEffortLevels?: string[]; supportsEffort?: boolean }[]
}
type TaskHandler = ReturnType<typeof claudeAgentEvents>['onTask']
type ClaudeMessage = Parameters<ReturnType<typeof claudeControlRequests>>[0]
  & Parameters<ReturnType<typeof claudeStream>>[0] & Parameters<TaskHandler>[0]
  & Parameters<ReturnType<typeof claudeLiveUsage>['finish']>[0] & Parameters<typeof settleClaudeResult>[0]
  & {
    session_id?: string; parent_tool_use_id?: string | null; permissionMode?: unknown; claude_code_version?: string
    commands?: Commands; mcp_servers?: McpServer[]; terminal_slash_commands?: string[]
    retryAttempt?: unknown; maxRetries?: unknown; uuid?: unknown
  }
type UserContent = { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } }

export function claudeAdapter(wire: Wire, { id, cwd, env, claudeModel, claudeDsh, update, publish, approvals, elicitations, getTurn, beginContinuation, emit }: AdapterContext) {
  const models = new Map<string, { choice: Choice; efforts?: string[] }>()
  const agentEvents = claudeAgentEvents(emit)
  const shellTasks = claudeShellTasks(publish)
  const stream = claudeStream({ update, publish, registerShell: shellTasks.register,
    isPlanPath: path => Boolean(claudePlanPath(cwd, env, path)), onToolResult: agentEvents.onToolResult })
  const terminalCommands = new Set(claudeModel ? ['model', 'effort'] : [])
  const retry = claudeRetryWatch({ id, locateTranscript: () => sessionTranscript(cwd, id, env), update, emit })
  const handleControl = claudeControlRequests({ approvals, elicitations, send: frame => wire.send(frame),
    readPlan: (input, fallback) => readClaudePlanText(cwd, env, input, fallback),
  })
  let commands: Commands | undefined
  let awaitingWake = false
  let model = claudeModel ?? 'default'
  let effort = DEFAULT_EFFORT
  let permissionMode: string = cliDefaultMode.value
  let mcpServers: McpServer[] = []
  const usage = claudeLiveUsage(() => wire.request('get_context_usage', { detail: 'summary' }, 1_000), emit)
  const effortLevels = () => models.get(model)?.efforts ?? []
  function options() {
    const reasoning = claudeDsh ? claudeDsh.effort : effortLevels().length ? {
      currentValue: effort, options: [effortChoice(DEFAULT_EFFORT), ...effortLevels().map(value => effortChoice(value))],
    } : undefined
    const modelChoices = claudeDsh ? claudeDsh.models.map(({ id, name, routeMode }) => ({ value: id, name, ...(routeMode ? {routeMode} : {}) }))
      : [...models.values()].map(entry => entry.choice)
    return [
      select(MODELS, 'Model', 'model', claudeDsh?.model ?? model, modelChoices),
      ...(reasoning ? [select(EFFORT, 'Reasoning effort', 'thought_level', reasoning.currentValue, reasoning.options)] : []),
      select(MODE, 'Permission', 'mode', permissionMode,
        permissionMode === cliDefaultMode.value ? [cliDefaultMode, ...claudeModes] : claudeModes),
    ]
  }

  function nativePermissionMode(value: unknown) {
    const mode = value === 'default' ? 'manual' : value
    return claudeModes.find(choice => choice.value === mode)?.value
  }

  function publishCommands(entries = commands) {
    if (!Array.isArray(entries)) return
    commands = entries
    const availableCommands = entries.flatMap(entry => {
      const { name, description, argumentHint } = entry ?? {}
      if (typeof name !== 'string' || !name || terminalCommands.has(name)) return []
      return [{ name, description: description ?? '', ...argumentHint ? { input: { hint: argumentHint } } : {} }]
    })
    publish({ sessionUpdate: 'available_commands_update', availableCommands })
  }

  function onMessage(frame: unknown) {
    // The wire decodes JSON without imposing Claude's notification schema.
    const message = frame as ClaudeMessage
    const turn: ClaudeTurn | undefined = getTurn()
    if (handleControl(message, turn)) return
    if (message.session_id && message.session_id !== id) return
    if (message.type === 'system') {
      if (message.subtype === 'api_error' && !message.parent_tool_use_id) retry.record(message, turn)
      if (message.subtype === 'commands_changed') publishCommands(message.commands)
      if (!message.parent_tool_use_id && (message.subtype === 'init' || message.subtype === 'status')) {
        const mode = nativePermissionMode(message.permissionMode)
        if (mode && mode !== permissionMode) {
          permissionMode = mode
          publish({ sessionUpdate: 'config_option_update', configOptions: options() })
        }
      }
      if (message.subtype === 'init') {
        usage.enableSummary(message.claude_code_version ?? '')
        if (Array.isArray(message.mcp_servers)) mcpServers = message.mcp_servers
        if (Array.isArray(message.terminal_slash_commands)) {
          for (const name of message.terminal_slash_commands) terminalCommands.add(name)
          publishCommands()
        }
      }
      const shellFinished = !message.parent_tool_use_id && shellTasks.onTask(message, turn)
      const agentFinished = agentEvents.onTask(message, turn?.items as Parameters<TaskHandler>[1])
      if (!message.parent_tool_use_id && message.session_id === id) {
        if (shellFinished || agentFinished) awaitingWake = true
        if (message.subtype === 'init' && awaitingWake) {
          awaitingWake = false
          if (!turn || turn.finished) {
            const continuation = beginContinuation()
            if (continuation) {
              usage.invalidate()
              retry.start(continuation)
            }
          }
        }
      }
      return
    }
    if (!turn || turn.finished || message.parent_tool_use_id) return
    if (message.type === 'result') {
      retry.poll(turn)
      retry.stop()
      turn.finished = true
      usage.finish(message, turn.cancelled, turn.contextRequest)
      settleClaudeResult(message, turn, text => update('agent_message_chunk', text))
      return
    }
    if (turn.cancelled) return
    stream(message, turn)
  }

  function sendUserFrame(text: string, files: readonly EngineMedia[] = [], imageMimeTypes: readonly string[] = []) {
    const content: UserContent[] = files.map(file => {
      if (file.type !== 'image' || !imageMimeTypes.includes(file.mimeType)) {
        throw new Error('Claude Code accepts PNG, JPEG, GIF and WebP images')
      }
      return { type: 'image', source: { type: 'base64', media_type: file.mimeType, data: file.data } }
    })
    if (text) content.unshift({ type: 'text', text })
    usage.invalidate()
    wire.send({
      type: 'user', session_id: id, parent_tool_use_id: null, uuid: randomUUID(),
      message: { role: 'user', content },
    })
  }

  async function setEffort(value: string) {
    await wire.request('apply_flag_settings', { settings: { effortLevel: value === DEFAULT_EFFORT ? null : value } })
    effort = value
  }

  return {
    onMessage,
    context: usage.context,
    async sideQuestion(question: string, signal: AbortSignal) {
      signal.throwIfAborted()
      const result = await wire.request('side_question', { question }, 125_000, signal) as { response?: string }
      signal.throwIfAborted()
      if (typeof result?.response !== 'string' || !result.response.trim()) throw new Error('Claude returned no side answer')
      return result.response
    },
    options,
    accountUsage: async () => claudeAccountUsage(await wire.request('get_usage', { skip_behaviors: true }, 8_000)),
    mcpStatus() {
      if (!mcpServers.length) return 'No MCP servers configured.'
      return mcpServers.map(s => `- **${s.name || 'server'}**: ${s.status || 'unknown'}`).join('\n')
    },
    get capabilities() {
      const imageMimeTypes = claudeDsh ? claudeDsh.imageMimeTypes : claudeModel ? [] : ['image/png', 'image/jpeg', 'image/gif', 'image/webp']
      return { steer: true, image: imageMimeTypes.length > 0, ...(imageMimeTypes.length ? { imageMimeTypes } : {}) }
    },
    async start() {
      const response = await wire.request('initialize') as InitializeResponse | undefined
      permissionMode = nativePermissionMode(response?.current_permission_mode) ?? permissionMode
      usage.enableSummary(response?.claude_code_version ?? '')
      publishCommands(response?.commands)
      if (!claudeDsh) {
        for (const entry of response?.models ?? []) {
          if (typeof entry.value !== 'string') continue
          models.set(entry.value, {
            choice: { value: entry.value, name: entry.displayName ?? entry.value, description: entry.description },
            efforts: entry.supportedEffortLevels ?? (entry.supportsEffort ? ['low', 'medium', 'high'] : []),
          })
        }
        if (!models.has(model)) models.set(model, { choice: { value: model, name: 'Default' } })
      }
      return id
    },
    async configure(id: string, value: string) {
      if (id === EFFORT) {
        if (claudeDsh) claudeDsh.setEffort(value)
        else await setEffort(value)
        usage.invalidate()
      } else if (id === MODE) {
        if (value === permissionMode) return
        const wireMode = value === 'manual' ? 'default' : value
        const result = await wire.request('set_permission_mode', { mode: wireMode }) as { mode?: unknown } | undefined
        permissionMode = result?.mode === undefined ? value : nativePermissionMode(result.mode) ?? cliDefaultMode.value
        if (permissionMode !== value) throw new Error('Claude did not confirm the permission mode')
      } else if (model !== value) {
        usage.invalidate()
        if (claudeDsh) {
          // The bridge owns the upstream route; Claude's native model catalog can reject dsh IDs.
          await claudeDsh.setModel(value)
        } else {
          if (effort !== DEFAULT_EFFORT && !models.get(value)!.efforts?.includes(effort)) await setEffort(DEFAULT_EFFORT)
          await wire.request('set_model', { model: value })
        }
        model = value
      }
    },
    prompt(text: string, turn: ClaudeTurn, files: readonly EngineMedia[] = []) {
      awaitingWake = false
      if (claudeModel && /^\s*\/(?:model|effort)(?:\s|$)/i.test(text)) throw new Error('Change dsh models and reasoning effort from the session model menu')
      retry.start(turn)
      try { sendUserFrame(text, files, this.capabilities.imageMimeTypes) }
      catch (error) {
        retry.stop()
        throw error
      }
    },
    steer(text: string, turn: ClaudeTurn | undefined, files: readonly EngineMedia[] = []) {
      if (claudeModel && /^\s*\/(?:model|effort)(?:\s|$)/i.test(text)) throw new Error('Change dsh models and reasoning effort from the session model menu')
      if (!turn || turn.finished || turn.interrupted) {
        throw Object.assign(new Error('No active Claude turn can receive steering'), { status: 409 })
      }
      sendUserFrame(text, files, this.capabilities.imageMimeTypes)
    },
    async interrupt(turn: ClaudeTurn) {
      retry.stop()
      if (turn.interrupted) return
      turn.interrupted = true
      await wire.request('interrupt', { cancel_queued: true })
    },
    close() {
      retry.stop()
      shellTasks.close()
    },
  }
}
