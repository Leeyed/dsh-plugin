import type { EngineEvents } from '../engines/types.mjs'
import { messageTimestamp, type transcriptPolicy } from './transcript-policy.mts'

type FooterMessage = {
  timestamp?: number; completedAt?: number; updatedAt?: number
  turnUsage?: EngineEvents['turn_usage']; metrics?: unknown
}

export function assistantFooter(message?: FooterMessage | null, performanceUsage?: ReturnType<typeof transcriptPolicy>['performanceUsage']) {
  return {
    time: messageTimestamp({ timestamp: message?.completedAt }) ?? messageTimestamp(message),
    usage: performanceUsage === 'compact' ? undefined : message?.turnUsage,
  }
}
