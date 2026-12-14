import { useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import { followSessionConfigMcp } from './chat-api.mts'
import type { createEngineCatalog } from './engine-catalog.mts'
import type { Translate } from './SidebarActions.tsx'

type Props = {
  conflict: Parameters<typeof followSessionConfigMcp>[0]
  originLabel: string; targetLabel: string; engineSource: ReturnType<typeof createEngineCatalog>
  chooseAnother(): void; t: Translate
}

export function McpBindingConflict({ conflict, originLabel, targetLabel, engineSource, chooseAnother, t }: Props) {
  const running = useRef(false)
  const [pending, setPending] = useState(false)
  const [refreshOnly, setRefreshOnly] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  const resolve = async () => {
    if (running.current) return
    running.current = true
    setPending(true)
    setError('')
    try {
      if (!refreshOnly) {
        try {
          await followSessionConfigMcp(conflict)
          setSaved(true)
          setRefreshOnly(true)
        } catch (reason) {
          const code = reason instanceof Error && 'code' in reason ? reason.code : undefined
          const stale = ['config_mcp_binding_changed', 'config_resources_unavailable'].includes(String(code)) || (reason instanceof Error && 'status' in reason && reason.status === 404)
          if (stale) setRefreshOnly(true)
          setError(stale ? 'composer.sessionConfigFollowStale' : code === 'config_active'
            ? 'composer.sessionConfigFollowActive' : 'composer.sessionConfigFollowRejected')
          return
        }
      }
      await engineSource.refreshAfterChange()
      if (engineSource.getSnapshot().status !== 'ready') {
        setError(saved || !refreshOnly ? 'composer.sessionConfigFollowRefreshFailed' : 'composer.sessionConfigFollowStale')
      }
    } finally {
      running.current = false
      setPending(false)
    }
  }

  return <div className="dchat-settings-stack" aria-busy={pending}>
    <p role="alert" className="dchat-error" style={{ margin: 0 }}>
      {t('composer.sessionConfigMcpConflict', { origin: originLabel, target: targetLabel, mcpName: conflict.mcpName })}
      {' '}{t('composer.sessionConfigKeepFixed')}
    </p>
    <div className="dchat-editor-actions" style={{ flexWrap: 'wrap' }}>
      <Button size="sm" variant="outline" type="button" onClick={chooseAnother}>{t('composer.sessionConfigChooseAnother')}</Button>
      <Button size="sm" variant="outline" type="button" disabled={pending} onClick={() => void resolve()}>
        {t(pending ? 'composer.sessionConfigFollowBusy' : refreshOnly ? 'composer.sessionConfigRefresh' : 'composer.sessionConfigFollow')}
      </Button>
    </div>
    {error && <p role="alert" className="dchat-error" style={{ margin: 0 }}>{t(error)}</p>}
  </div>
}
