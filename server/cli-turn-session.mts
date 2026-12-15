import type { EngineMedia, EngineUsage } from '../engines/types.mjs'

export const CANCELLED = { stopReason: 'cancelled' } as const
type TurnResult = { stopReason: string }
export type AcceptContinuation = (result: Promise<TurnResult>) => boolean

// Protocol-specific fields are maintained by the driver, not the session lifecycle.
export interface CliTurn<Item = unknown> {
  result: PromiseWithResolvers<TurnResult>
  items: Map<string, Item>
  streamed: Set<string | number>
  usage: EngineUsage & { sessionTokens?: Partial<Record<'input' | 'output' | 'cacheRead' | 'reasoning' | 'total', number>> }
  cancelled?: boolean
  finished?: boolean
  startTimer?: NodeJS.Timeout
  cancelTimer?: NodeJS.Timeout
}

export type CliOption = { id: string; options: readonly { value: string }[] }
export interface CliDriver<O extends CliOption, Item> {
  readonly capabilities?: { image?: boolean; audio?: boolean }
  options(): O[]
  configure(id: string, value: string): Promise<void>
  prompt(text: string, turn: CliTurn<Item>, attachments: readonly EngineMedia[]): void | Promise<void>
  steer?(text: string, turn: CliTurn<Item> | undefined, attachments: readonly EngineMedia[], wait?: AbortSignal): void | Promise<void>
  interrupt(turn: CliTurn<Item>): Promise<void>
  close?(): void
}

export function cliTurnSession<O extends CliOption, Item = unknown>(driver: CliDriver<O, Item>, closeWire: () => Promise<void>, clearPrompts: () => void, signal?: AbortSignal) {
  let active: CliTurn<Item> | undefined
  let closed = false
  let configuring = false
  let acceptContinuation: AcceptContinuation | undefined
  const disconnected = Promise.withResolvers<void>()

  function requireIdle() {
    if (closed) throw new Error('Chat session is closed')
    if (active || configuring) throw new Error('Chat session is busy')
  }

  function validateInput(text: string, attachments: readonly EngineMedia[]) {
    const capabilities = driver.capabilities
    if (!Array.isArray(attachments) || attachments.some((file: EngineMedia | null) =>
      !file || (file.type !== 'image' && file.type !== 'audio') || !capabilities?.[file.type])) throw new Error('Unsupported attachment type')
    if (typeof text !== 'string' || (!text.trim() && !attachments.length)) throw new Error('Enter a message or attach a file')
  }

  function onFailure(error: Error) {
    closed = true
    disconnected.resolve()
    driver.close?.()
    signal?.removeEventListener('abort', close)
    if (active?.cancelled) active.result.resolve(CANCELLED)
    else active?.result.reject(error)
  }

  function close() {
    // Cleanup after a transport failure must not reclassify it as a user cancellation.
    if (!closed && active) active.cancelled = true
    closed = true
    driver.close?.()
    clearPrompts()
    return closeWire()
  }
  signal?.addEventListener('abort', close, { once: true })

  async function interrupt(turn: CliTurn<Item>) {
    if (turn.finished) return
    try { await driver.interrupt(turn) }
    catch { if (active === turn && !turn.finished) await close() }
  }

  function newTurn() {
    const turn: CliTurn<Item> = { result: Promise.withResolvers(), items: new Map(), streamed: new Set(), usage: {} }
    // A disconnect can reject the result while the driver's start request is still pending.
    void turn.result.promise.catch(() => {})
    active = turn
    return turn
  }

  function finish(turn: CliTurn<Item>) {
    clearTimeout(turn.startTimer)
    clearTimeout(turn.cancelTimer)
    if (active !== turn) return
    clearPrompts()
    active = undefined
  }

  // The CLI has already initiated this turn. Never send a second user frame.
  function beginContinuation() {
    if (!acceptContinuation || closed || (active && !active.finished)) return
    if (active) finish(active)
    const turn = newTurn()
    const result = turn.result.promise.finally(() => finish(turn))
    void result.catch(() => {})
    if (acceptContinuation(result)) return turn
    turn.result.resolve(CANCELLED)
    finish(turn)
  }

  async function prompt(text: string, attachments: readonly EngineMedia[] = []) {
    requireIdle()
    validateInput(text, attachments)
    const turn = newTurn()
    try {
      await driver.prompt(text, turn, attachments)
      if (turn.cancelled) await interrupt(turn)
      return await turn.result.promise
    } catch (error) {
      if (turn.cancelled) return CANCELLED
      throw error
    } finally {
      finish(turn)
    }
  }

  async function configure(id: string, value: string) {
    requireIdle()
    const option = driver.options().find(option => option.id === id)
    if (!option?.options.some(choice => choice.value === value)) throw new Error('Invalid chat configuration')
    configuring = true
    try {
      await driver.configure(id, value)
      return driver.options()
    } finally { configuring = false }
  }

  async function cancel() {
    const turn = active
    if (!turn || turn.cancelled || turn.finished) return
    turn.cancelled = true
    clearPrompts()
    turn.cancelTimer = setTimeout(() => { void close() }, 5_000)
    await interrupt(turn)
  }

  const steerTurn = driver.steer?.bind(driver)
  const steer = steerTurn && (async (text: string, attachments: readonly EngineMedia[] = [], _acknowledge?: () => void, wait?: AbortSignal) => {
    wait?.throwIfAborted()
    validateInput(text, attachments)
    await steerTurn(text, active, attachments, wait)
  })
  return { getTurn: () => active, beginContinuation, onFailure, commands: {
    disconnected: disconnected.promise,
    onContinuation(accept: AcceptContinuation) { acceptContinuation = accept },
    prompt, configure, cancel, close, ...(steer && { steer }),
  } }
}
