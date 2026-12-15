import type { InputTriggerCandidate } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { sessionMention } from '../shared/session-mention.mts'
import { listSessions, type SessionSummary } from './chat-api.mts'
import { engineLabel } from './engine-catalog.mts'
import { sessionMentionTargets } from './manual-handoff.mts'
import { normalizeCwdKey } from '../shared/workspace-path.mts'
import { manualTargetGroups, searchManualTargetGroups } from './manual-target-picker.mts'
import type { ManualWorkspaceSource } from './ManualTargetPicker.tsx'

export type RecipientContext = {
  engines: Parameters<typeof engineLabel>[0]; sourceCwd: string; t(key: string): string
  workspaceSource: ManualWorkspaceSource & {
    mentionDetails(cwd: string | undefined, updatedAt: number, now: number): (string | undefined)[]
  }
}

export function recipientQuery(query: string, quoted = false) {
  if (quoted || /[/\\「」]/.test(query)) return undefined
  return /^(会话|session)$/i.test(query) ? '' : query
}

export function recipientCandidates(rows: readonly SessionSummary[], source: string, query: string,
  { engines, sourceCwd, workspaceSource, t }: RecipientContext) {
  const targets = sessionMentionTargets(rows, source).filter(row => row.cwd)
  const now = Date.now(), current = normalizeCwdKey(sourceCwd)
  const catalog = [...engines, { id: 'native', label: t('engine.native') }]
  const all = manualTargetGroups(targets, workspaceSource.getSnapshot().items, t('cwd.default'), sourceCwd)
  const { groups } = searchManualTargetGroups(all, query, catalog, '')
  const alias = t('mention.alias') === '会话' ? '会话' : 'session'
  const items: InputTriggerCandidate[] = []
  for (const group of groups) {
    const members = [...group.targets, ...group.sessionGroups.flatMap(section => section.targets)]
    members.sort((a,b) => Number(Boolean(b.related)) - Number(Boolean(a.related)) || b.updatedAt - a.updatedAt)
    for (const row of members) {
      const label = engineLabel(catalog, row.engine)
      const details = workspaceSource.mentionDetails(group.key === current ? undefined : row.cwd, row.updatedAt, now)
      items.push({ name: row.title || row.id, icon: 'session', section: t('mention.sessions'),
        description: [label, row.readOnly && t('mention.readOnly'), row.sessionGroup?.name, ...details].filter(Boolean).join(' · '),
        value: sessionMention(row.id, label, alias) })
      if (items.length >= 30) return items
    }
  }
  return items
}

// Reuse only the current composer's in-flight directory and short-lived results while filtering.
export function recipientDirectory(source: string) {
  const controller = new AbortController()
  let pending: Promise<SessionSummary[]> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  return {
    dispose() {
      controller.abort()
      clearTimeout(expiry)
      pending = undefined
    },
    load() {
      if (!pending) {
        pending = listSessions(controller.signal, source).then(rows => {
          if (!controller.signal.aborted) expiry = setTimeout(() => { pending = undefined }, 5_000)
          return rows
        }, () => { pending = undefined; return [] })
      }
      return pending
    },
  }
}
