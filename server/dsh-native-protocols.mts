import type { DshProtocol } from '../engines/types.mjs'

export const nativeDshProtocols = Object.freeze({
  claude: 'anthropic-messages', codex: 'openai-responses', agy: 'google-generative-ai',
} as const satisfies Record<string, DshProtocol>)

type Wire = keyof typeof nativeDshProtocols
export type DshClient = Readonly<{ id: string; wire: Wire; external: boolean }>

const wires = Object.keys(nativeDshProtocols) as Wire[]
export function protocolWire(protocol: unknown) {
  return wires.find(wire => nativeDshProtocols[wire] === protocol)
}

export function builtInDshClient(id: string): DshClient | undefined {
  const wire = wires.find(wire => wire === id)
  if (wire) return Object.freeze({ id, wire, external: false })
}
