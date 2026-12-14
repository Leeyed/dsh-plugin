import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps } from 'react'
import {
  Button, extractMarkdownPlainText, MarkdownDelegateProvider, MarkdownText, Modal, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { NativeQuestionBoundary, planReviewActionsSlot, type NativeQuestionAnswer, type QuestionComposerSource, type QuestionTranslate } from './NativeQuestion.tsx'
import { normalizeMarkdownFileUrls } from './file-references.mts'
import { planReviewQuestion } from './plan-review.mts'

const noopSubscribe = () => () => {}
const noopSnapshot = () => undefined
const planCardSnapshot = (): { channel: 'waterfall' } => ({ channel: 'waterfall' })
const openedSidebarPlans = new Set<string>()
type Preview = Pick<ComponentProps<typeof MarkdownDelegateProvider>, 'openFile' | 'openExternalLink'> &
  Pick<ComponentProps<typeof MarkdownText>, 'labels' | 'fileMentions'>

export function DirectPlanReview({ source, sessionId, requestKey, plan, disabled, submit, preview, openSidebar, autoOpen = false, t }: {
  source?: QuestionComposerSource | null; sessionId?: string | null; requestKey: string
  plan: Parameters<typeof planReviewQuestion>[0]; disabled?: boolean; submit(decision: string, note?: string): unknown
  preview: Preview; openSidebar?(): void; autoOpen?: boolean; t: QuestionTranslate
}) {
  const Composer = useSyncExternalStore(source?.subscribe ?? noopSubscribe, source?.getPlanSnapshot ?? noopSnapshot, noopSnapshot)
  const [dialog, setDialog] = useState<'preview' | 'revise' | null>(null)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [presentation, setPresentation] = useState(0)
  const submission = useRef(false)
  const heading = plan.title || t('planReview.title')
  const reviseLabel = plan.supportsFeedback ? t('planReview.requestChanges') : plan.revise.label
  const approveLabel = plan.supportsFeedback ? t('planReview.approve') : plan.approve.label
  const blocked = disabled || submitting
  const key = [requestKey, presentation].join(':')
  const question = useMemo(() => planReviewQuestion(plan, heading), [plan, heading])

  const commit = async (decision: string, note?: string) => {
    if (disabled || submission.current) throw new Error(t('request.failed'))
    submission.current = true
    setSubmitting(true)
    setError('')
    try {
      await submit(decision, note)
    } catch (error) {
      submission.current = false
      setSubmitting(false)
      throw error
    }
  }
  const showError = (error: unknown) => {
    const message = typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' ? error.message : undefined
    setError(message || t('request.failed'))
  }
  const requestChanges = async () => {
    if (!plan.supportsFeedback) return commit(plan.revise.value)
    setError('')
    setDialog('revise')
  }
  const closeDialog = () => {
    if (dialog === 'revise') {
      if (submission.current) return
      setPresentation(value => value + 1)
      setError('')
    }
    setDialog(null)
  }
  const sendFeedback = () => {
    void commit(plan.revise.value, feedback).then(() => setDialog(null), showError)
  }
  const answerNative = async (response: NativeQuestionAnswer) => {
    const answer = response?.answers?.[0]
    if (answer?.id !== question.id || answer.selected?.length !== 1 || answer.selected[0] !== plan.approve.value) {
      throw new Error(t('request.failed'))
    }
    return commit(plan.approve.value)
  }
  useEffect(() => {
    if (!autoOpen || !openSidebar || !plan.markdown) return
    const identity = `${sessionId || ''}:${requestKey}`
    if (openedSidebarPlans.has(identity)) return
    openedSidebarPlans.add(identity)
    openSidebar()
  }, [autoOpen, openSidebar, plan.markdown, sessionId, requestKey])
  const previewButton = plan.markdown && <Button size="sm" variant="outline" onClick={() => openSidebar ? openSidebar() : setDialog('preview')}>
    {t('planReview.preview')}
  </Button>
  const fallback = () => {
    const summary = plan.markdown && extractMarkdownPlainText?.(plan.markdown, { mode: 'first-line' })
    return <section className="dchat-approval dchat-plan-review" aria-label={heading} aria-busy={submitting}>
      <div className="dchat-plan-review-heading">
        <h3><StateDot state={submitting ? 'ongoing' : 'warning'} />{summary || heading}</h3>
        {previewButton}
      </div>
      {plan.description && <p>{plan.description}</p>}
      {error && dialog !== 'revise' && <p className="dchat-error" role="alert">{error}</p>}
      <div className="dchat-approval-actions">
        <Button size="sm" variant="outline" disabled={blocked} onClick={() => void requestChanges().catch(showError)}>
          {reviseLabel}
        </Button>
        <Button size="sm" variant="primary" disabled={blocked} onClick={() => void commit(plan.approve.value).catch(showError)}>
          {approveLabel}
        </Button>
      </div>
    </section>
  }

  return <>
    {source && Composer && plan.markdown ? <NativeQuestionBoundary resetKey={key} composer={Composer} fallback={fallback}>
      <fieldset className="dchat-native-question dchat-plan-review-host" disabled={blocked}>
        <Composer key={key}
          matched={{
            key, kind: 'plan-review', questions: [question], snapshot: planCardSnapshot,
            answer: answerNative, cancel: requestChanges, dismiss: requestChanges,
          }}
          t={(name, params) => {
            if (name === 'plan.approve') return approveLabel
            if (name === 'plan.discuss') return reviseLabel
            return source.t(name, params)
          }}
          renderSlot={name => name === planReviewActionsSlot ? previewButton : null} />
      </fieldset>
    </NativeQuestionBoundary> : fallback()}
    <Modal open={dialog === 'preview'} title={t('planReview.preview')} onClose={closeDialog} closeLabel={t('close')}
      className="dchat-plan-preview-dialog" contentClassName="dchat-command-dialog-content">
      <MarkdownDelegateProvider openFile={preview.openFile} openExternalLink={preview.openExternalLink}>
        <MarkdownText text={normalizeMarkdownFileUrls(plan.markdown)} labels={preview.labels} fileMentions={preview.fileMentions} />
      </MarkdownDelegateProvider>
    </Modal>
    <Modal open={dialog === 'revise'} title={t('planReview.requestChanges')} onClose={closeDialog} closeLabel={t('close')}
      className="dchat-command-dialog" contentClassName="dchat-command-dialog-content"
      footer={<>
        <Button variant="outline" disabled={submitting} onClick={closeDialog}>{t('cancel')}</Button>
        <Button variant="primary" disabled={blocked} onClick={sendFeedback}>{reviseLabel}</Button>
      </>}>
      <label className="dchat-review-argument">
        {t('planReview.feedback')}
        <textarea data-modal-autofocus="" rows={4} disabled={submitting} value={feedback}
          onChange={event => setFeedback(event.target.value)} />
      </label>
      {error && <p className="dchat-error" role="alert">{error}</p>}
    </Modal>
  </>
}
