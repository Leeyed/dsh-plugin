import type { StreamChunk } from '@deepseek-ai/dsh-llm/types'

const prefix = 'dsh-deepseek-v1:'

export function readSignature(value: unknown, provider: string, model: string): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return
  try {
    const [savedProvider, savedModel, signature] = JSON.parse(Buffer.from(value.slice(prefix.length), 'base64url').toString('utf8'))
    if (savedProvider === provider && savedModel === model && typeof signature === 'string' && signature) return signature
  } catch { /* A foreign or damaged signature cannot be replayed on this route. */ }
}

type Replay = Extract<StreamChunk, { type: 'finish' }>['replayState']
export function reasoningSignature(replay: Replay, position: number, { provider, model }: { provider: string; model: string }): string {
  const item = replay?.blocks?.[position]
  const signature = item && typeof item === 'object' && 'signature' in item ? item.signature : undefined
  const response = replay?.response
  return response && typeof response === 'object' && 'kind' in response && response.kind === 'deepseek-messages' && typeof signature === 'string' && signature
    ? prefix + Buffer.from(JSON.stringify([provider, model, signature])).toString('base64url') : ''
}
