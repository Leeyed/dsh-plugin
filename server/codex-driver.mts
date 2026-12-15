import { randomUUID } from 'node:crypto'
import type { EngineEmit, EngineMedia } from '../engines/types.mjs'
import { connect } from './cli-wire.mjs'
import { startDriverSession } from './cli-driver-session.mjs'
import { prepareCodexLaunch, codexDshProvider } from './cli-launch.mjs'
import type { approvalPrompt, elicitationPrompt, NativePromptId, CliPromptEmit } from './cli-prompts.mjs'
import { CANCELLED, type CliTurn } from './cli-turn-session.mjs'
import { initializeCodex } from './cli-control.mjs'
import { cliDefaultMode, effortChoice, MODELS, MODE } from './cli-options.mjs'
import { codexAgentEvents } from './cli-agent-events.mjs'
import { codexStream } from './codex-stream.mjs'
import { codexSideQuestion } from './codex-side-question.mjs'
import { codexResult } from './codex-result.mjs'
import { codexSubagentItems } from './codex-subagent-items.mjs'
import { codexControlRequests } from './codex-control-requests.mjs'
import { codexLiveUsage } from './codex-live-usage.mjs'
import { codexRateLimits } from './codex-usage.mjs'
import { parseCodexCommand } from './codex-commands.mjs'
import { codexGoalStatus, listCodexMcp, type GoalCommand } from './codex-status.mjs'
import { codexCommandList, codexOptions, codexPermissionMode, defaultCodexModel, codexImageTypes, codexModes, codexCapabilities, readCodexGoals, readCodexModels, readCodexSkills, refreshCodexModels } from './codex-catalog.mjs'

type Wire = ReturnType<typeof connect>
type PendingStart = {
  controller: AbortController
  timer?: NodeJS.Timeout
  completed?: Parameters<ReturnType<typeof codexResult>>[0]
}
type Turn = Parameters<ReturnType<typeof codexResult>>[1] & Pick<CliTurn, 'startTimer'> & {
  interrupted?: boolean; starting?: PendingStart
}
type StreamParams = Parameters<ReturnType<typeof codexStream>['content']>[1]
type Permission = Parameters<typeof codexPermissionMode>[0]
type ThreadResponse = Permission & { thread?: { id: string; cwd?: string; ephemeral?: boolean }; model?: string; modelProvider?: string; reasoningEffort?: string }
type Frame = { method: string; id?: NativePromptId; params?: StreamParams & {
  threadId: string; threadName: string | null; turnId?: string; turn?: { id: string; status?: string; error?: unknown }
  item?: NonNullable<StreamParams['item']> & { changes?: { path: string }[] }
  requestId: NativePromptId; threadSettings?: Permission & { sandboxPolicy?: Permission['sandbox'] }
  tokenUsage?: Parameters<ReturnType<typeof codexLiveUsage>['observe']>[0]; willRetry?: boolean; error?: unknown
} }
type Dsh = NonNullable<Parameters<typeof codexOptions>[4]> & {
  model: string; routeMode?: string; imageMimeTypes: readonly string[]; setModel(value: string): Promise<unknown>; setEffort(value: string): void
}
type Options = Parameters<typeof codexStream>[0] & {
  chatToolEnabled?: boolean
  cwd: string; resumeId?: string; forkFrom?: string; modelProvider?: string; codexDsh?: Dsh; switchingAccount?: boolean
  approvals: ReturnType<typeof approvalPrompt>; elicitations: ReturnType<typeof elicitationPrompt>
  getTurn(): CliTurn | undefined; emit: EngineEmit<'agent' | 'update' | 'usage' | 'turn_usage'>
}
type InputItem = { type: 'image'; url: string } | { type: 'text'; text: string; text_elements: [] } | { type: 'skill'; name: string; path: string }

type CodexLaunch = Pick<Parameters<typeof prepareCodexLaunch>[0], 'extraArgs' | 'signal' | 'chatTool'> &
  Pick<Options, 'cwd' | 'resumeId' | 'forkFrom' | 'modelProvider' | 'codexDsh' | 'switchingAccount'> & {
    env?: NodeJS.ProcessEnv; emit(...event: Parameters<Options['emit']> | Parameters<CliPromptEmit> | ['codexLoginWarning', Record<string, never>]): void
  }

export async function startCodex({ cwd, env: customEnv, extraArgs, modelProvider, codexDsh, resumeId, forkFrom, switchingAccount, emit, signal, chatTool }: CodexLaunch) {
  const { args, env } = prepareCodexLaunch({ customEnv, extraArgs, codexDsh: Boolean(codexDsh), resumeId, forkFrom, signal, chatTool })
  return startDriverSession(emit, signal,
    (message, failure) => connect('codex', args, { cwd, env, onAuthWarning: () => emit('codexLoginWarning', {}) }, message, failure),
    (wire, events) => codexAdapter(wire, { ...events, emit, cwd, resumeId, forkFrom, switchingAccount, codexDsh,
      chatToolEnabled: Boolean(chatTool), modelProvider: codexDsh ? codexDshProvider : modelProvider }),
    driver => ({ context: () => driver.context(), mcpStatus: driver.mcpStatus, accountUsage: driver.accountUsage,
      refreshModels: driver.refreshModels,
      sideQuestion: driver.sideQuestion, rename: driver.rename, ...(driver.modelProvider ? { modelProvider: driver.modelProvider } : {}) }))
}

export function codexAdapter(wire: Wire, { cwd, resumeId, forkFrom, modelProvider, codexDsh, switchingAccount, chatToolEnabled, update, publish, approvals, elicitations, getTurn, emit }: Options) {
  let catalog: Awaited<ReturnType<typeof readCodexModels>> = new Map()
  const subagents = codexSubagentItems(() => threadId, id => wire.request('thread/read', { threadId: id, includeTurns: false }) as ReturnType<Parameters<typeof codexSubagentItems>[1]>)
  const stream = codexStream({ publish, update })
  const agents = codexAgentEvents(emit, subagents.remember)
  let skills: Awaited<ReturnType<typeof readCodexSkills>> = new Map()
  let skillsRevision = 0
  let skillsCwd = cwd
  let threadId: string
  let goals = false
  const usage = codexLiveUsage(Boolean(resumeId || forkFrom), emit)
  let model: string
  let activeProvider: string | undefined
  let effort: string | undefined
  const side = codexSideQuestion(wire, () => ({ threadId, cwd, model, modelProvider: activeProvider, effort, chatTool: chatToolEnabled }))
  let mode: ReturnType<typeof codexPermissionMode> = cliDefaultMode
  let defaultMode = mode
  let previousTurnId: string | undefined
  const openingTokenNotes = new Map<string, Frame>()

  const effortOptions = () => catalog.get(model)?.efforts ?? []
  const options = () => codexOptions(catalog, codexDsh?.model ?? model, effort, mode, codexDsh)
  const allowsCompact = () => !codexDsh || codexDsh.routeMode !== 'converted'
  const publishCommands = () => publish({ sessionUpdate: 'available_commands_update', availableCommands: codexCommandList(skills, goals, allowsCompact()) })

  async function refreshSkills() {
    const revision = ++skillsRevision
    const next = await readCodexSkills(wire, skillsCwd)
    if (revision !== skillsRevision) return
    skills = next
    publishCommands()
  }

  const listMcp = () => listCodexMcp(wire, threadId)
  const goalStatus = (command: GoalCommand) => codexGoalStatus(wire, threadId, goals, command)

  const onRequest = codexControlRequests({
    send: frame => wire.send(frame), getTurn, getThreadId: () => threadId,
    ownsSubagent: subagents.owns, getSubagentItems: subagents.get, approvals, elicitations,
  })
  const finishResult = codexResult<Turn>({
    usage, publish, update, elicitations, isPlanMode: () => mode.collaborationMode === 'plan', startTurn, interrupt,
    async switchToDefault() {
      await wire.request('thread/settings/update', { threadId, collaborationMode: collaboration('default') })
      mode = defaultMode
      publish({ sessionUpdate: 'config_option_update', configOptions: options() })
    },
  })

  function onMessage(raw: unknown) {
    const message = raw as Frame
    const { method, params = {} as NonNullable<Frame['params']> } = message
    const turn = getTurn() as Turn | undefined
    const id = params.turnId ?? params.turn?.id
    if (params.threadId === threadId && (method === 'turn/started' || method === 'turn/completed') &&
        (typeof id !== 'string' || !id || params.turn?.id !== id)) return
    if (turn && !turn.id && params.threadId === threadId && typeof id === 'string' && id !== previousTurnId &&
        (method === 'turn/started' || (turn.command === 'compact' && params.item?.type === 'contextCompaction'))) {
      turn.id = id
      clearTimeout(turn.startTimer)
      if (turn.cancelled) void interrupt(turn).catch(() => {
        if (getTurn() === turn && !turn.finished) return wire.close()
      })
    }
    if (message.id !== undefined) {
      void onRequest({ ...message, id: message.id }, turn).catch(() => wire.close())
      return
    }
    if (method === 'serverRequest/resolved') {
      approvals.forget(params.requestId)
      elicitations.forget(params.requestId)
      return
    }
    if (method === 'skills/changed') {
      if (threadId) void refreshSkills()
      return
    }
    if (!threadId) {
      // Resume replay can arrive in the same read as the RPC reply, before start() knows the thread ID.
      if (method === 'thread/tokenUsage/updated' && typeof params.threadId === 'string' && params.tokenUsage?.total) {
        openingTokenNotes.set(params.threadId, message)
        if (openingTokenNotes.size > 8) openingTokenNotes.delete(openingTokenNotes.keys().next().value!)
      }
      return
    }
    if (method === 'thread/name/updated' && params.threadId === threadId) {
      publish({ sessionUpdate: 'session_info_update', title: params.threadName })
      return
    }
    if (params.threadId !== threadId) {
      if (side.observe(method, params)) return
      if (params.turn && subagents.get(params.threadId)) agents.onChildTurn(params.threadId, method, params.turn)
      subagents.observe(params.threadId, method, params.item)
      return
    }
    if (method === 'thread/settings/updated' && params.threadSettings) {
      const { sandboxPolicy, collaborationMode, ...settings } = params.threadSettings
      if (sandboxPolicy) defaultMode = codexPermissionMode({ ...settings, sandbox: sandboxPolicy })
      if (collaborationMode?.mode === 'plan') mode = codexPermissionMode({ collaborationMode })
      else if (collaborationMode?.mode === 'default' || !mode.collaborationMode) mode = defaultMode
      publish({ sessionUpdate: 'config_option_update', configOptions: options() })
      return
    }
    if (method === 'thread/tokenUsage/updated') {
      usage.observe(params.tokenUsage, model, id, turn)
      return
    }
    const item = params.item
    if (method === 'item/completed' && agents.onItem(item)) return
    if (stream.command(method, params, id, turn)) return
    if (!turn || turn.finished || turn.awaitingPlanDecision || turn.starting?.completed || !id || id !== turn.id) return
    if (turn.command && method === 'error' && params.willRetry === false) turn.commandError = params.error
    if (method === 'turn/completed') {
      const result = params.turn
      if (!result || !['completed','interrupted','failed'].includes(result.status ?? '')) return
      previousTurnId = turn.id
      stream.finishTurn(id,!turn.cancelled && result.status === 'completed')
      const starting = turn.starting
      if (starting) {
        // A matching started/completed pair can outlive its RPC. Give the reply
        // time to validate the ID before releasing the result or a plan decision.
        starting.completed = result
        starting.timer = setTimeout(() => starting.controller.abort(), 250)
      } else finishResult(result, turn)
      return
    }
    if (turn.cancelled) return
    stream.content(method, params, turn)
  }

  async function interrupt(turn: Turn) {
    if (turn.finished || turn.starting?.completed) return
    if (turn.awaitingPlanDecision) {
      turn.awaitingPlanDecision = false
      turn.finished = true
      turn.result.resolve(CANCELLED)
      return
    }
    if (turn.id && !turn.interrupted) {
      turn.interrupted = true
      await wire.request('turn/interrupt', { threadId, turnId: turn.id })
    }
  }

  function collaboration(mode: 'default' | 'plan') {
    return { mode, settings: { model, reasoning_effort: effort ?? null, developer_instructions: null } }
  }

  async function applyModeChoice(choice: typeof codexModes[number]) {
    const previous = mode
    if (choice.collaborationMode === 'plan') {
      await wire.request('thread/settings/update', {
        threadId,
        collaborationMode: collaboration('plan'),
      })
    } else {
      const { approvalPolicy, approvalsReviewer } = choice
      const sandboxPolicy = defaultMode.sandbox === choice.sandbox ? undefined : { type: choice.sandbox }
      await wire.request('thread/settings/update', {
        threadId, approvalPolicy, approvalsReviewer, sandboxPolicy,
        ...(mode.collaborationMode === 'plan'
          ? { collaborationMode: collaboration('default') }
          : {}),
      })
    }
    if (mode === previous) {
      mode = choice
      if (choice.collaborationMode !== 'plan') defaultMode = choice
    }
  }

  function inputItems(text: string, attachments: readonly EngineMedia[]) {
    const input: InputItem[] = attachments.map(({ mimeType, data }) => {
      if (!codexImageTypes.includes(mimeType)) throw new Error('Unsupported Codex image format')
      return { type: 'image', url: `data:${mimeType};base64,${data}` }
    })
    const leading = text.trimStart()
    const command = /^\/(\S+)/.exec(leading)
    const skill = command ? skills.get(command[1]) : undefined
    const prompt = skill && command ? `$${skill.name}${leading.slice(command[0].length)}` : text
    if (prompt.trim()) input.push({ type: 'text', text: prompt, text_elements: [] })
    if (skill) input.push({ type: 'skill', name: skill.name, path: skill.path })
    return input
  }

  async function startTurn(turn: Turn, input: InputItem[]) {
    const starting: PendingStart = turn.starting = { controller: new AbortController() }
    const { signal } = starting.controller
    const previous = previousTurnId
    try {
      const response = await wire.request('turn/start', {
        threadId, input, model, effort,
        ...(mode.collaborationMode === 'plan' ? { collaborationMode: collaboration('plan') } : {}),
      }, undefined, signal) as { turn?: { id?: string } }
      const id = response?.turn?.id
      if (typeof id !== 'string' || !id || id === previous || (turn.id && turn.id !== id)) {
        void wire.close()
        throw new Error('Codex returned an invalid turn')
      }
      turn.id = id
    } catch (error) {
      if (!signal.aborted || error !== signal.reason) throw error
    } finally {
      clearTimeout(starting.timer)
      turn.starting = undefined
    }
    if (starting.completed) finishResult(starting.completed, turn)
  }

  return {
    onMessage,
    close() { side.close(); stream.close() },
    sideQuestion: side.ask,
    options,
    refreshModels: codexDsh ? undefined : async (signal?: AbortSignal) => {
      const next = await refreshCodexModels(wire, activeProvider, signal)
      signal?.throwIfAborted()
      // Read the selection after I/O: the user may have switched models while the menu was open.
      const selected = next.get(model)
      if (!selected) next.set(model, catalog.get(model) ?? { choice: { value: model, name: model } })
      else if (effort && !selected.efforts?.some(choice => choice.value === effort)) {
        selected.efforts = [...(selected.efforts ?? []), effortChoice(effort)]
      }
      catalog = next
    },
    refreshCommands: publishCommands,
    get capabilities() {
      if (codexDsh) {
        const imageMimeTypes = codexImageTypes.filter(type => codexDsh.imageMimeTypes.includes(type))
        return { steer:true, image:imageMimeTypes.length > 0, ...(imageMimeTypes.length ? {imageMimeTypes} : {}),
          ...(goals ? {goal:true} : {}),
          ...(!allowsCompact() ? { commandDialogs: ['review'] } : {}) }
      }
      return codexCapabilities(catalog, model, goals)
    },
    get modelProvider() { return activeProvider },
    context: usage.context,
    mcpStatus: () => listMcp(),
    accountUsage: async () => codexRateLimits(await wire.request('account/rateLimits/read', undefined, 5_000)),
    async rename(title: string) {
      if (typeof title !== 'string' || !title.trim() || title.length > 256 || !title.isWellFormed()) return
      if (!threadId) return
      await wire.request('thread/name/set', { threadId, name: title.trim() }, 5_000)
    },
    async start() {
      await initializeCodex(wire, true)
      const sourceId = forkFrom ?? resumeId
      const method = forkFrom ? 'thread/fork' : resumeId ? 'thread/resume' : 'thread/start'
      const thread = await wire.request(method, {
        cwd,
        ...sourceId ? { threadId: sourceId } : {},
        ...forkFrom ? { ephemeral: false } : {},
        ...modelProvider ? {modelProvider} : {},
        ...codexDsh ? {model:codexDsh.model} : {},
      }) as ThreadResponse
      const opened = thread?.thread
      if (!opened?.id || !thread.model) throw new Error('Codex returned an invalid session')
      threadId = opened.id
      model = codexDsh?.model ?? thread.model
      activeProvider = thread?.modelProvider
      if (!model) throw new Error('Codex returned an invalid session')
      if (modelProvider && activeProvider!==modelProvider) throw new Error('Codex did not select the configured model provider')
      if (forkFrom && (threadId === forkFrom || opened.ephemeral === true)) {
        throw new Error('Codex did not return a durable fork')
      }
      const replay = openingTokenNotes.get(threadId)
      openingTokenNotes.clear()
      if (replay) onMessage(replay)
      defaultMode = codexPermissionMode({ ...thread, collaborationMode: undefined })
      mode = thread.collaborationMode?.mode === 'plan' ? codexPermissionMode(thread) : defaultMode
      skillsCwd = opened.cwd ?? cwd
      if (!codexDsh) {
        catalog = await readCodexModels(wire, thread.modelProvider)
        const useCatalog = switchingAccount || (resumeId && activeProvider === 'openai' && catalog.size > 0)
        if (!catalog.has(model)) {
          if (useCatalog) {
            const fallback = defaultCodexModel(catalog)
            if (!fallback) throw Object.assign(new Error('Codex did not report any available models for this account'), { status: 409 })
            model = fallback
          } else catalog.set(model, { choice: { value: model, name: model } })
        }
        const defaultEffort = catalog.get(model)!.defaultEffort ?? effortOptions()[0]?.value
        effort = thread.reasoningEffort ?? defaultEffort
        if (effort && !effortOptions().some(choice => choice.value === effort)) {
          if (useCatalog) effort = defaultEffort
          else catalog.get(model)!.efforts = [...effortOptions(), effortChoice(effort)]
        }
      }
      goals = await readCodexGoals(wire, threadId)
      await refreshSkills()
      return threadId
    },
    async configure(id: string, value: string) {
      if (id === MODELS) {
        if (codexDsh) await codexDsh.setModel(value)
        model = value
        if (codexDsh) publishCommands()
        if (!codexDsh && !effortOptions().some(choice => choice.value === effort)) {
          effort = catalog.get(model)!.defaultEffort ?? effortOptions()[0]?.value
        }
      } else if (id === MODE) {
        if (value === mode.value) return
        const choice = codexModes.find(choice => choice.value === value)
        if (!choice) throw new Error('Invalid Codex permission mode')
        await applyModeChoice(choice)
      } else if (codexDsh) {
        codexDsh.setEffort(value)
      } else {
        effort = value
      }
    },
    async prompt(text: string, turn: Turn, attachments: readonly EngineMedia[]) {
      const native = parseCodexCommand(text, attachments.length)
      turn.command = native?.name
      if (native?.name === 'mcp' || native?.name === 'goal') {
        const result = await (native.name === 'mcp' ? listMcp() : goalStatus(native))
        turn.finished = true
        if (!turn.cancelled) update('agent_message_chunk', result)
        turn.result.resolve(turn.cancelled ? CANCELLED : { stopReason: 'end_turn' })
        return
      }
      if (native?.name === 'compact') {
        if (!allowsCompact()) {
          throw Object.assign(new Error('Context compaction requires a direct Codex Responses route'), { status: 409 })
        }
        await wire.request('thread/compact/start', { threadId })
        if (!turn.id && !turn.finished) {
          turn.startTimer = setTimeout(() => {
            void wire.close(new Error('Codex did not start context compaction'))
          }, 10_000)
        }
        return
      }
      if (native?.name === 'review') {
        const response = await wire.request('review/start', { threadId, delivery: 'inline', target: native.target }) as { reviewThreadId?: string; turn?: { id?: string } }
        if (response?.reviewThreadId !== threadId || !response.turn?.id || (turn.id && turn.id !== response.turn.id)) {
          void wire.close()
          throw new Error('Codex returned an invalid review turn')
        }
        turn.id = response.turn.id
        return
      }
      await startTurn(turn, inputItems(text, attachments))
    },
    async steer(text: string, turn: Turn | undefined, attachments: readonly EngineMedia[], wait?: AbortSignal) {
      const expectedTurnId = turn?.id
      if (typeof expectedTurnId !== 'string' || !expectedTurnId || turn.command || turn.cancelled || turn.finished || turn.awaitingPlanDecision || turn.starting?.completed) {
        throw Object.assign(new Error('No active Codex turn can receive steering'), { status: 409 })
      }
      const response = await wire.request('turn/steer', {
        threadId, expectedTurnId, clientUserMessageId: randomUUID(), input: inputItems(text, attachments),
      }, 10_000, wait) as { turnId?: string }
      if (response?.turnId !== expectedTurnId) throw new Error('Codex returned an invalid steering acknowledgement')
    },
    interrupt,
  }
}
