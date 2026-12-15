import { useEffect, useId, useRef, useState } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { getNativeChatSend, postChatSend } from './chat-api.mts'
import { chatSendTarget, type ChatSendAction, type ChatSendGrant, type ChatSendRequest } from './chat-send.mts'
import { engineLabel } from './engine-catalog.mts'
import { EngineLogo } from './EngineHero.tsx'
import type { Translate } from './SidebarActions.tsx'

type Controls = { sourceSessionId: string; engines: Parameters<typeof engineLabel>[0]; ready: boolean; t: Translate }

function useChatSendAction(t: Translate) {
  const submitting = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  const submit = async (action: ChatSendAction) => {
    if (submitting.current) return
    submitting.current = true
    setPending(true)
    setError('')
    try {
      // Leave the action locked after success until the snapshot replaces it.
      await postChatSend(action)
    } catch (reason) {
      const code = reason instanceof Error && 'code' in reason && typeof reason.code === 'string' ? reason.code : ''
      const message = code ? t(code) : ''
      setError(message && message !== code ? message : t('request.failed'))
      submitting.current = false
      setPending(false)
    }
  }
  return { pending, error, submit }
}

export function NativeChatSendApproval({requestId,...controls}:Controls & {requestId:string}) {
  const [request,setRequest] = useState<ChatSendRequest>()
  const [failed,setFailed] = useState(false)
  const {sourceSessionId,t}=controls
  useEffect(()=>{
    const controller=new AbortController()
    void getNativeChatSend(sourceSessionId,requestId,controller.signal).then(value=>{
      if (!controller.signal.aborted && value.id === requestId) setRequest(value)
    }).catch(()=>{ if (!controller.signal.aborted) setFailed(true) })
    return ()=>controller.abort()
  },[sourceSessionId,requestId])
  if (failed) return <p role="alert" className="dchat-error">{t('request.failed')}</p>
  if (!request || request.id !== requestId) return null
  return <div className="dchat-approvals dchat-chat-send-approvals dchat-native-chat-send">
    <ChatSendApproval {...controls} request={request} allowRemember={false} />
  </div>
}

export function ChatSendApproval({ sourceSessionId, request, engines, ready, t, allowRemember=true }: Controls & { request: ChatSendRequest; allowRemember?:boolean }) {
  const id = useId()
  const [text, setText] = useState(request.text)
  const [selectedId, setSelectedId] = useState('')
  const [rememberedId, setRememberedId] = useState('')
  const { pending, error, submit } = useChatSendAction(t)
  const target = chatSendTarget(request.targets, selectedId)
  const blocked = !ready || pending

  return <section className="dchat-approval dchat-chat-send" data-chat-send="request" aria-labelledby={`${id}-heading`} aria-busy={pending}>
    <h3 id={`${id}-heading`}>{t('chatSend.confirmTitle')}</h3>
    <p className="dchat-chat-send-detail">{t('chatSend.requestedTarget', {
      target: [request.title, request.engine && engineLabel(engines, request.engine)].filter(Boolean).join(' / ') || request.targets[0]?.id,
    })}</p>
    {request.targets.length > 0 ? <div className="dchat-review-targets dchat-chat-send-targets" role="radiogroup"
      aria-label={t('manualHandoff.targetLabel')}>
      {request.targets.map(row => {
        const checked = target?.id === row.id
        const label = engineLabel(engines, row.engine)
        return <label key={row.id} className="dchat-chat-send-target" data-selected={checked || undefined} data-busy={row.busy || undefined}>
          <input type="radio" name={`${id}-chat-send-target`} value={row.id} data-chat-send-target=""
            checked={checked} disabled={blocked || row.busy} onChange={() => {
              setSelectedId(row.id)
              setRememberedId('')
            }} />
          <span className="dchat-chat-send-target-body">
            <span className="dchat-chat-send-target-head">
              <EngineLogo engine={row.engine === 'native' ? null : row.engine} label={label} size={14} />
              <strong className="dchat-chat-send-target-title" title={row.title || row.id}>{row.title || row.id}</strong>
              <span className="dchat-chat-send-target-engine">{label}</span>
              {row.busy && <Tag tone="warning">{t('chatSend.busy')}</Tag>}
            </span>
            <span className="dchat-chat-send-target-meta">
              {row.cwd && <code title={row.cwd}>{row.cwd}</code>}
              <code className="dchat-chat-send-id" title={row.id}>ID: {row.id}</code>
            </span>
          </span>
        </label>
      })}
    </div> : <p className="dchat-chat-send-detail" role="status">{t('manualHandoff.noTargets')}</p>}
    <label className="dchat-review-argument">
      {t('manualHandoff.outgoing')}
      <textarea rows={3} data-chat-send-draft="" value={text} disabled={blocked} onChange={event => setText(event.target.value)} />
    </label>
    {allowRemember && <><label className="dchat-chat-send-remember">
      <input type="checkbox" data-chat-send-remember="" aria-describedby={`${id}-scope`}
        disabled={blocked || !target} checked={Boolean(target && rememberedId === target.id)}
        onChange={event => setRememberedId(event.target.checked ? target?.id ?? '' : '')} />
      {t('chatSend.remember')}
    </label>
    <p id={`${id}-scope`} className="dchat-chat-send-detail">{t('chatSend.rememberScope')}</p></>}
    {error && <p className="dchat-error" role="alert">{error}</p>}
    <div className="dchat-approval-actions">
      <Button size="sm" variant="outline" data-chat-send-action="cancel" disabled={blocked}
        onClick={() => void submit({ sourceSessionId, requestId: request.id, action: 'cancel' })}>{t('cancel')}</Button>
      <Button size="sm" variant="primary" data-chat-send-action="send" disabled={blocked || !target || !text.trim()}
        onClick={() => {
          if (!target || !text.trim()) return
          void submit({ sourceSessionId, requestId: request.id, action: 'send', targetSessionId: target.id, text,
            remember: rememberedId === target.id })
        }}>{t('manualHandoff.confirm')}</Button>
    </div>
  </section>
}

export function ChatSendGrantNotice({ sourceSessionId, grant, engines, ready, t }: Controls & { grant: ChatSendGrant }) {
  const id = useId()
  const { pending, error, submit } = useChatSendAction(t)
  return <section className="dchat-approval dchat-chat-send" data-chat-send="grant" aria-labelledby={`${id}-heading`} aria-busy={pending}>
    <div className="dchat-chat-send-grant-row">
      <div>
        <h3 id={`${id}-heading`}>{t('chatSend.allowedTarget', { title: grant.title || grant.id, engine: engineLabel(engines, grant.engine) })}</h3>
        {grant.cwd && <p className="dchat-chat-send-detail">{grant.cwd}</p>}
      </div>
      <Button size="sm" variant="outline" data-chat-send-action="revoke" disabled={!ready || pending}
        onClick={() => void submit({ sourceSessionId, action: 'revoke', grantId: grant.id })}>{t('chatSend.revoke')}</Button>
    </div>
    {error && <p className="dchat-error" role="alert">{error}</p>}
  </section>
}
