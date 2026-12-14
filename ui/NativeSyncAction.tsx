import { useEffect, useRef, useState } from 'react'
import { Button, IconBranchOutlineRegular, IconRefreshOutlineRegular, Modal, StateDot, Toast, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { sessionAction, type NativePreviewMessage as Preview } from './chat-api.mts'
import { toolIcons } from './TranscriptActivity.tsx'
import type { Translate } from './SidebarActions.tsx'

type SyncProps = { id: string; t: Translate; refreshHistory(): void
  summary: { nativeConflict: boolean; busy: boolean; pending: string | null; ready: boolean } | null }
const nativeSyncStatuses = new Set(['synced', 'current', 'busy', 'conflict', 'unavailable'])

export function NativeSyncAction({ id, summary, refreshHistory, t }: SyncProps) {
  const [syncing, setSyncing] = useState(false)
  const [notice, setNotice] = useState<{ status: string; sequence: number } | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const request = useRef(false)
  const noticeSequence = useRef(0)
  const conflict = summary?.nativeConflict || notice?.status === 'conflict'
  const busy = Boolean(summary?.busy || summary?.pending)
  const disabled = syncing || (!conflict && (!summary?.ready || busy))
  const label = t(syncing ? 'nativeSync.syncing' : conflict ? 'nativeSync.view' : busy ? 'nativeSync.busy' : 'nativeSync.action')

  const activate = async () => {
    if (disabled || request.current) return
    if (conflict) {
      setPreviewOpen(true)
      return
    }
    request.current = true
    setSyncing(true)
    setNotice(null)
    let status = 'failed'
    try {
      const result = await sessionAction(id, 'sync-native', {})
      if (nativeSyncStatuses.has(result?.status)) status = result.status
    } catch {}
    request.current = false
    setSyncing(false)
    setNotice({ status, sequence: ++noticeSequence.current })
    if (status === 'synced') void refreshHistory?.()
  }

  return <>
    <Tooltip label={label} side="bottom" align="end" portal>
      <Button className="dchat-native-sync" size="sm" aria-label={label} aria-disabled={disabled || undefined}
        aria-haspopup={conflict ? 'dialog' : undefined} aria-busy={syncing || undefined} onClick={activate}>
        {syncing ? <StateDot state="ongoing" /> : conflict
          ? <IconBranchOutlineRegular size={16} />
          : <IconRefreshOutlineRegular size={16} />}
      </Button>
    </Tooltip>
    {notice && <Toast key={notice.sequence} text={t(`nativeSync.${notice.status}`)}
      tone={['synced', 'current'].includes(notice.status) ? 'success' : undefined} onDone={() => setNotice(null)} />}
    {previewOpen && <NativeHistoryPreview id={id} close={() => setPreviewOpen(false)} t={t} />}
  </>
}

function NativeHistoryPreview({ id, close, t }: Pick<SyncProps, 'id' | 't'> & { close(): void }) {
  const [messages, setMessages] = useState<readonly Preview[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    sessionAction(id, 'native-preview', {}).then(result => {
      if (!active) return
      if (Array.isArray(result?.messages)) {
        setMessages(result.messages.filter(message => message?.role === 'user' || message?.role === 'assistant'))
      } else {
        setFailed(true)
      }
    }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [id])

  return <Modal open title={t('nativeSync.previewTitle')} description={t('nativeSync.previewDescription')}
    closeLabel={t('close')} onClose={close} className="dchat-native-preview"
    footer={<Button variant="outline" data-modal-autofocus onClick={close}>{t('close')}</Button>}>
    {failed ? <p className="dchat-error" role="alert">{t('nativeSync.previewFailed')}</p>
      : messages === null ? <p className="dchat-status" role="status">{t('nativeSync.previewLoading')}</p>
      : !messages.length ? <p className="dchat-status" role="status">{t('nativeSync.previewEmpty')}</p>
      : <div className="dchat-native-preview-transcript" tabIndex={0} aria-label={t('transcript')}>
        {messages.map((message, index) => <NativePreviewMessage key={index} message={message} t={t} />)}
      </div>}
  </Modal>
}

function NativePreviewMessage({ message, t }: { message: Preview; t: Translate }) {
  const { text, role, thought, tools } = message
  return <article className="dchat-native-preview-message" aria-label={t(role === 'user' ? 'you' : 'nativeSync.assistant')}>
    <h3>{t(role === 'user' ? 'you' : 'nativeSync.assistant')}</h3>
    {typeof thought === 'string' && thought && <details>
      <summary>{t('thought')}</summary>
      <p>{thought}</p>
    </details>}
    {tools && tools.length > 0 && <details>
      <summary>{t('nativeSync.tools', { count: tools.length })}</summary>
      <ul>{tools.map((tool, index) => <li key={index}>
        {t(tool?.kind && Object.hasOwn(toolIcons, tool.kind) ? `activity.${tool.kind}` : 'permission.tool')}
        {tool?.status && ['pending', 'in_progress', 'completed', 'failed'].includes(tool?.status) && ` · ${t(tool.status)}`}
      </li>)}</ul>
    </details>}
    {typeof text === 'string' && text && <p>{text}</p>}
  </article>
}
