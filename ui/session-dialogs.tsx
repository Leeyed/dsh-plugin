import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import {
  Button, IconCloseOutlineRegular, IconPlusOutlineRegular, MarkdownText, Modal, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { askSideQuestion, sessionAction } from './chat-api.mts'
import { canCreateRequestId, createRequestId } from './request-id.mts'
import type { Translate } from './SidebarActions.tsx'

type DialogProps = { id?: string; close(): void; t: Translate }
type SideState = { question: string; text?: string; failed?: true }

export function useSideQuestion(id: string | undefined, t: Translate) {
  const active = useRef<AbortController | null>(null)
  const [state, setState] = useState<SideState | null>(null)
  const close = () => {
    active.current?.abort()
    active.current = null
    setState(null)
  }
  useLayoutEffect(() => {
    setState(null)
    return () => { active.current?.abort(); active.current = null }
  }, [id])
  async function ask(question: string, accepted: () => void) {
    if (!id || active.current) return
    const controller = active.current = new AbortController()
    setState({ question })
    try {
      const { text } = await askSideQuestion(id, question, controller.signal)
      if (controller.signal.aborted) return
      setState({ question, text })
      accepted()
    } catch {
      if (!controller.signal.aborted) setState({ question, failed: true })
    } finally {
      if (active.current === controller) active.current = null
    }
  }
  const label = t(state?.text || state?.failed ? 'close' : 'cancel')
  const labels = { footnotes: t('footnotes'), code: { copyLabel: t('copy'), copiedLabel: t('copied') } }
  const dialog = state && <Modal open title={t('cmd.btw')} closeLabel={label} onClose={close}
    contentClassName="dchat-side-answer" footer={<Button variant="outline" data-modal-autofocus onClick={close}>{label}</Button>}>
    <p className="dchat-side-question">{state.question}</p>
    {state.failed ? <p role="alert" className="dchat-error">{t('btw.failed')}</p>
      : state.text ? <MarkdownText text={state.text} labels={labels} />
      : <p className="dchat-status" role="status"><StateDot state="ongoing" />{t('btw.pending')}</p>}
  </Modal>
  return { ask, dialog }
}
type McpState = { loading: true } | { loading: false; error?: string; status?: string; text?: string }

function errorMessage(error: unknown) {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : ''
}

export function McpStatusDialog({ id, close, t }: DialogProps) {
  const [state, setState] = useState<McpState>({ loading: true })
  const labels = { footnotes: t('footnotes'), code: { copyLabel: t('copy'), copiedLabel: t('copied') } }
  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    fetch(`/api/direct-chat/sessions/${encodeURIComponent(id)}/mcp`, { signal: controller.signal, credentials: 'same-origin' })
      .then(async response => {
        const data: unknown = await response.json().catch(() => undefined)
        if (!response.ok || !data) throw new Error(errorMessage(data) || `HTTP ${response.status}`)
        return {
          status: typeof data === 'object' && 'status' in data && typeof data.status === 'string' ? data.status : undefined,
          text: typeof data === 'object' && 'text' in data && typeof data.text === 'string' ? data.text : undefined,
        }
      })
      .then(data => { if (!controller.signal.aborted) setState({ loading: false, ...data }) },
        (error: unknown) => { if (!controller.signal.aborted) setState({ loading: false, error: errorMessage(error) }) })
    return () => controller.abort()
  }, [id])
  return <Modal open title={t('composer.mcpTitle')} closeLabel={t('close')} onClose={close}
    footer={<Button variant="primary" data-modal-autofocus onClick={close}>{t('close')}</Button>}>
    {state.loading ? <p className="dchat-status" role="status"><StateDot state="ongoing" />{t('composer.mcpLoading')}</p>
      : state.error ? <p className="dchat-error" role="alert">{state.error}</p>
      : state.status !== 'available' || !state.text ? <p className="dchat-status">{t('composer.mcpUnavailable')}</p>
      : <div className="dchat-mcp-body"><MarkdownText text={state.text} labels={labels} /></div>}
  </Modal>
}

type ParallelProps = DialogProps & { ready: boolean; launched(): void }

export function ParallelTasks({ id, ready, launched, close, t }: ParallelProps) {
  const formId = useId()
  const form = useRef<HTMLFormElement>(null)
  const submitting = useRef(false)
  const nextId = useRef(2)
  const focusTask = useRef<number | null>(null)
  const lastRequest = useRef<{ key: string; requestId: string } | null>(null)
  const [items, setItems] = useState([{ id: 0, text: '' }, { id: 1, text: '' }])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const tasks = items.map(item => item.text.trim()).filter(Boolean)
  const disabled = pending || !ready || tasks.length === 0

  useLayoutEffect(() => {
    if (focusTask.current === null) return
    form.current?.querySelector<HTMLTextAreaElement>(`[data-task-id="${focusTask.current}"]`)?.focus()
    focusTask.current = null
  }, [items.length])
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!id || disabled || submitting.current) return
    const key = JSON.stringify(tasks)
    if (lastRequest.current?.key !== key) {
      if (!canCreateRequestId()) {
        setError(t('request.randomUnavailable'))
        return
      }
      lastRequest.current = { key, requestId: createRequestId() }
    }
    submitting.current = true
    setPending(true)
    setError('')
    try {
      await sessionAction(id, 'parallel', { tasks, requestId: lastRequest.current.requestId })
      launched()
      close()
    } catch (error) {
      setError(errorMessage(error) || t('request.failed'))
    } finally {
      submitting.current = false
      setPending(false)
    }
  }
  const dismiss = () => { if (!pending) close() }

  return <Modal open onClose={dismiss} title={t('parallel.title')} closeLabel={t('close')}
    description={t('parallel.description')} className="dchat-parallel-dialog"
    contentClassName="dchat-parallel-content"
    footer={<>
      <Button size="sm" onClick={dismiss} disabled={pending}>{t('cancel')}</Button>
      <Button size="sm" variant="primary" type="submit" form={formId} disabled={disabled}>
        {t(pending ? 'parallel.starting' : 'parallel.start')}
      </Button>
    </>}>
    <form id={formId} ref={form} className="dchat-parallel-form" onSubmit={submit}>
      {items.map((item, index) => <div className="dchat-parallel-task" key={item.id}>
        <div className="dchat-parallel-task-header">
          <label htmlFor={`${formId}-task-${item.id}`} className="dchat-parallel-badge">{index + 1}</label>
          <span className="dchat-parallel-task-title">{t('parallel.task', { index: index + 1 })}</span>
          {items.length > 1 && <Button size="sm" className="dchat-parallel-remove" disabled={pending}
            aria-label={t('parallel.remove', { index: index + 1 })}
            onClick={() => {
              focusTask.current = items[index + 1]?.id ?? items[index - 1]?.id
              setItems(items.filter(task => task.id !== item.id))
            }}>
            <IconCloseOutlineRegular size={12} />
          </Button>}
        </div>
        <textarea id={`${formId}-task-${item.id}`} data-task-id={item.id} rows={2} maxLength={16000}
          data-modal-autofocus={index === 0 ? '' : undefined} value={item.text} readOnly={pending}
          onKeyDown={event => {
            if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            if (!event.repeat && !disabled && !submitting.current) form.current?.requestSubmit()
          }}
          onChange={event => setItems(items.map(task => task.id === item.id ? { ...task, text: event.target.value } : task))} />
      </div>)}
      {items.length < 4 && <Button size="sm" className="dchat-parallel-add" icon={<IconPlusOutlineRegular size={14} />}
        disabled={pending} onClick={() => {
          const task = { id: nextId.current++, text: '' }
          focusTask.current = task.id
          setItems([...items, task])
        }}>{t('parallel.add')}</Button>}
      {error && <p role="alert" className="dchat-error">{error}</p>}
      {!ready && !error && <p role="status" className="dchat-status">{t('disconnected')}</p>}
    </form>
  </Modal>
}
