import type { EngineEmit, EngineUpdate } from '../engines/types.mjs'
import { approvalPrompt, elicitationPrompt, type CliPromptEmit } from './cli-prompts.mjs'
import { cliTurnSession, type CliDriver, type CliOption, type CliTurn } from './cli-turn-session.mjs'

type Emit = (...event: Parameters<EngineEmit<'update'>> | Parameters<CliPromptEmit>) => void

function sessionEvents(emit: Emit, getTurn: () => CliTurn | undefined, beginContinuation: () => CliTurn | undefined) {
  return {
    approvals: approvalPrompt(emit), elicitations: elicitationPrompt(emit), getTurn, beginContinuation,
    publish(update: EngineUpdate) { emit('update', { update }) },
    update(sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk', text: unknown, fields?: { messageId?: string; phase?: 'commentary' | 'final_answer' }) {
      if (typeof text === 'string' && text) emit('update', { update: { sessionUpdate, content: { type: 'text', text }, ...fields } })
    },
  }
}

export async function startDriverSession<W extends { close(): Promise<void> }, O extends CliOption, Item, D extends CliDriver<O, Item> & {
  onMessage(frame: unknown): void; start(): Promise<string>
}, Extra extends object>(emit: Emit, signal: AbortSignal | undefined,
  connect: (onMessage: (frame: unknown) => void, onFailure: (error: Error) => void) => W,
  createDriver: (wire: W, events: ReturnType<typeof sessionEvents>) => D & CliDriver<O, Item>,
  expose: (driver: D) => Extra) {
  const events = sessionEvents(emit, (): CliTurn | undefined => session.getTurn(), (): CliTurn | undefined => session.beginContinuation())
  const wire = connect(frame => driver.onMessage(frame), error => session.onFailure(error))
  const driver: D = createDriver(wire, events)
  const session = cliTurnSession(driver, wire.close, () => { events.approvals.clear(); events.elicitations.clear() }, signal)
  try {
    const id = await driver.start()
    return {
      id,
      get options() { return driver.options() },
      get capabilities(): D['capabilities'] { return driver.capabilities },
      ...expose(driver), ...session.commands,
      approve(id: string, option: string) { events.approvals.answer(id, option) },
      elicit(id: string, response: unknown) { events.elicitations.answer(id, response) },
    }
  } catch (error) {
    await session.commands.close()
    throw error
  }
}
