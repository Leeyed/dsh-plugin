import { handleAgyGemini } from './agy-dsh-gemini.mjs'
import { handleClaudeMessages } from './claude-dsh-messages.mjs'
import { handleCodexResponses } from './codex-dsh-responses.mjs'
import type { NativeProtocol } from './dsh-native-route-types.mjs'

type Endpoint = {
  handle?: typeof handleClaudeMessages | typeof handleCodexResponses | typeof handleAgyGemini
  auxiliaryPath?: 'count_tokens' | 'compact'
}

// Only the protocol selected at launch can authorize an endpoint, never the incoming URL alone.
const endpoints: Record<NativeProtocol, (path: string) => Endpoint | undefined> = {
  'anthropic-messages'(path) {
    if (path === '/v1/messages') return {handle: handleClaudeMessages}
    if (path === '/v1/messages/count_tokens') return {auxiliaryPath: 'count_tokens'}
  },
  'openai-responses'(path) {
    if (path === '/v1/responses') return {handle: handleCodexResponses}
    if (path === '/v1/responses/compact') return {auxiliaryPath: 'compact'}
  },
  'google-generative-ai'(path) {
    if (/^\/v1beta\/models\/[^/]+:(?:streamGenerateContent|generateContent)$/.test(path)) return {handle: handleAgyGemini}
  },
}

export function bridgeEndpoint(protocol: NativeProtocol, path: string) {
  return endpoints[protocol](path)
}
