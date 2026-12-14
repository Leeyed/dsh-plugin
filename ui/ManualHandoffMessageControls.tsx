import { IconShareOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import messageActions from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/MessageIconActions.module.css'
import { EngineLogo } from './EngineHero.tsx'

export type ManualHandoffTranslate = (key: string, values?: Record<string, string>) => string

export function ManualHandoffActionButton({ label, blockedReason, onClick }: {
  label: string; blockedReason?: string | undefined; onClick: () => void
}) {
  return <Tooltip label={blockedReason || label} side="bottom" portal openOnClick={Boolean(blockedReason)}>
    <button type="button" className={messageActions.action} aria-label={label}
      aria-disabled={Boolean(blockedReason) || undefined} data-unavailable={Boolean(blockedReason) || undefined}
      title={blockedReason || undefined} aria-description={blockedReason || undefined}
      onClick={blockedReason ? undefined : onClick}>
      <IconShareOutlineRegular />
    </button>
  </Tooltip>
}

export interface ManualHandoffSource {
  id: string
  engine: string
  title?: string
}

export function ManualHandoffSourceBadge({ source, t }: { source?: ManualHandoffSource; t: ManualHandoffTranslate }) {
  const label = source?.title || source?.id
  if (!source || !label) return null
  return <div className="dchat-manual-message-meta">
    <EngineLogo engine={source.engine === 'native' ? null : source.engine} icon={undefined} size={12} />
    <span title={label}>{t('manualHandoff.messageFrom', { source: label })}</span>
  </div>
}
