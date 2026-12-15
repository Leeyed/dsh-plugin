import { useLayoutEffect } from 'react'
import type { InputTriggerSource } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { recipientCandidates, recipientDirectory, recipientQuery, type RecipientContext } from './recipient-candidates.mts'

export function createNativeSessionMentions() {
  const mounts = new Map<string, { context: RecipientContext; directory: ReturnType<typeof recipientDirectory> }>()
  const source: InputTriggerSource = {
    name: 'direct-chat-recipient', trigger: '@', order: 10, showGroupTitle: false,
    async candidates({sessionId}, {query, quoted, drilled, signal}) {
      const mount = mounts.get(sessionId)
      const search = recipientQuery(query, quoted)
      if (!mount || search === undefined || drilled || signal.aborted) return []
      const rows = await mount.directory.load()
      if (signal.aborted || mounts.get(sessionId) !== mount) return []
      return recipientCandidates(rows, `native:${sessionId}`, search, mount.context)
    },
    onPick({session, candidate}) {
      if (!mounts.has(session.sessionId) || !candidate.value) return 'handled'
      return { text: candidate.value + ' ' }
    },
  }
  return {source, mounts}
}

export function NativeSessionMention({sessionId, mentions, engines, t, sourceCwd, workspaceSource}:
  RecipientContext & {sessionId: string; mentions: ReturnType<typeof createNativeSessionMentions>}) {
  useLayoutEffect(() => {
    const directory = recipientDirectory(`native:${sessionId}`)
    const mount = { context: { engines, t, sourceCwd, workspaceSource }, directory }
    mentions.mounts.set(sessionId, mount)
    return () => {
      directory.dispose()
      if (mentions.mounts.get(sessionId) === mount) mentions.mounts.delete(sessionId)
    }
  }, [mentions, sessionId, engines, t, sourceCwd, workspaceSource])
  return null
}
