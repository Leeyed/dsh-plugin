import type { EngineDefinition } from 'dsh-direct-chat/engine-types'

export const engine = {
  id: 'echo',
  label: 'Echo',
  async start({ resumeId, signal, emit }) {
    signal.throwIfAborted()
    return {
      id: resumeId ?? globalThis.crypto.randomUUID(),
      options: [],
      async prompt(text) {
        signal.throwIfAborted()
        emit('update', {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text },
          },
        })
        return { stopReason: 'end_turn' }
      },
      async configure() { return [] },
      async cancel() {},
      async close() {},
    }
  },
} satisfies EngineDefinition
