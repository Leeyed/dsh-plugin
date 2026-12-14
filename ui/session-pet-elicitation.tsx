import { useMemo, useState } from 'react'
import { Button, Checkbox, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { buildElicitationContent, elicitationQuestions, resolvePreviewChoice, initialElicitationValues } from './elicitation.mts'
import { openExternalLink } from './host-integration.mts'
import type { DirectStatus } from './direct-status-store.mts'
import type { QuestionTranslate } from './NativeQuestion.tsx'

export type FormContent = ReturnType<typeof buildElicitationContent>['content']
type Props = {
  elicit: Omit<NonNullable<DirectStatus['elicitations']>[number], 'kind'>
  submitting: boolean
  failed: boolean
  onAnswer(content: FormContent): void
  onDecline(): void
  onOpen(): void
  showOpen?: boolean
  t: QuestionTranslate
}

function inputValue(value: unknown) {
  return typeof value === 'number' ? value : String(value ?? '')
}

export function PetElicitationCard({ elicit, submitting, failed, onAnswer, onDecline, onOpen, showOpen = true, t }: Props) {
  const questions = useMemo(() => elicitationQuestions(elicit.requestedSchema), [elicit.requestedSchema])
  const [index, setIndex] = useState(0)
  const [hoveredByKey, setHoveredByKey] = useState<Record<string, string | undefined>>({})
  const [focusedByKey, setFocusedByKey] = useState<Record<string, string | undefined>>({})
  const [values, setValues] = useState(() => initialElicitationValues(questions))
  const { content, valid } = useMemo(() => buildElicitationContent(questions, values), [questions, values])
  const safeIndex = Math.min(index, Math.max(0, questions.length - 1))
  const q = questions[safeIndex] ?? null
  const urlTarget = useMemo(() => {
    if (elicit.mode !== 'url' || typeof elicit.url !== 'string' || !elicit.url) return null
    try {
      const parsed = new URL(elicit.url)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
    } catch { return null }
  }, [elicit.mode, elicit.url])

  const setField = (key: string, value: string | boolean) => setValues(prev => ({ ...prev, [key]: value }))
  const setHoverPreview = (key: string, value?: string) => setHoveredByKey(prev => (prev[key] === value ? prev : { ...prev, [key]: value }))
  const setFocusPreview = (key: string, value?: string) => setFocusedByKey(prev => (prev[key] === value ? prev : { ...prev, [key]: value }))
  const toggleSingle = (key: string, value: string) => setValues(prev => ({ ...prev, [key]: prev[key] === value ? '' : value }))
  const toggleMulti = (key: string, value: string) => setValues(prev => {
    const current: readonly unknown[] = Array.isArray(prev[key]) ? prev[key] : []
    const next = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
    return { ...prev, [key]: next }
  })
  const previewChoice = resolvePreviewChoice(
    q,
    q ? values[q.key] : undefined,
    q ? (hoveredByKey[q.key] ?? focusedByKey[q.key]) : undefined,
  )
  const hasPreviews = Boolean(previewChoice)
  const oneClickSingle = questions.length === 1 && q?.kind === 'single' && q.choices.length > 0 && !q.otherKey && !hasPreviews
  const hasNext = safeIndex < questions.length - 1
  const count = questions.length || elicit.questionCount || 0
  const otherKey = q?.otherKey
  const selectedValues = q ? values[q.key] : undefined

  const choiceControls = q ? <>
    {q.kind === 'single' && q.choices.length > 0 && <div className="dchat-pet-elicit-choices" role="radiogroup" aria-label={q.title}
      onMouseLeave={hasPreviews ? () => setHoverPreview(q.key, undefined) : undefined}
      onBlur={hasPreviews ? event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusPreview(q.key, undefined)
      } : undefined}>
      {q.choices.map(choice => {
        const selected = values[q.key] === choice.value
        const previewing = Boolean(previewChoice && previewChoice.value === choice.value)
        return <button key={choice.value} type="button" role="radio" aria-checked={selected}
          className="dchat-pet-elicit-choice"
          data-selected={selected || undefined}
          data-previewing={previewing || undefined}
          title={choice.description || undefined} disabled={submitting}
          onMouseEnter={hasPreviews ? () => setHoverPreview(q.key, choice.preview ? choice.value : undefined) : undefined}
          onFocus={choice.preview ? event => {
            if (event.currentTarget.matches?.(':focus-visible')) setFocusPreview(q.key, choice.value)
          } : undefined}
          onClick={() => {
            setFocusPreview(q.key, undefined)
            if (oneClickSingle) onAnswer({ [q.key]: choice.value })
            else toggleSingle(q.key, choice.value)
          }}>
          <span className="dchat-pet-elicit-choice-label">{choice.label}</span>
          {choice.description && <span className="dchat-pet-elicit-choice-desc">{choice.description}</span>}
        </button>
      })}
    </div>}
    {q.kind === 'multi' && q.choices.length > 0 && <div className="dchat-pet-elicit-choices" role="group" aria-label={q.title}
      onMouseLeave={hasPreviews ? () => setHoverPreview(q.key, undefined) : undefined}
      onBlur={hasPreviews ? event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusPreview(q.key, undefined)
      } : undefined}>
      {q.choices.map(choice => {
        const selected = Array.isArray(selectedValues) && selectedValues.includes(choice.value)
        const previewing = Boolean(previewChoice && previewChoice.value === choice.value)
        return <button key={choice.value} type="button" aria-pressed={selected}
          className="dchat-pet-elicit-choice"
          data-selected={selected || undefined}
          data-previewing={previewing || undefined}
          title={choice.description || undefined} disabled={submitting}
          onMouseEnter={hasPreviews ? () => setHoverPreview(q.key, choice.preview ? choice.value : undefined) : undefined}
          onFocus={choice.preview ? event => {
            if (event.currentTarget.matches?.(':focus-visible')) setFocusPreview(q.key, choice.value)
          } : undefined}
          onClick={() => {
            setFocusPreview(q.key, undefined)
            toggleMulti(q.key, choice.value)
          }}>
          <span className="dchat-pet-elicit-choice-label">{choice.label}</span>
          {choice.description && <span className="dchat-pet-elicit-choice-desc">{choice.description}</span>}
        </button>
      })}
    </div>}
    {q.kind === 'boolean' && <Checkbox label={q.title} checked={Boolean(values[q.key])} disabled={submitting}
      onChange={checked => setField(q.key, checked)} />}
    {(q.kind === 'text' || q.kind === 'number') && <input
      type={q.secret ? 'password' : q.kind === 'number' ? 'number' : 'text'}
      step={q.integer ? '1' : 'any'}
      className="dchat-pet-elicit-input"
      value={inputValue(values[q.key])} disabled={submitting}
      placeholder={t('question.textPlaceholder')}
      aria-label={q.title}
      onChange={event => setField(q.key, event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || submitting) return
        event.preventDefault()
        if (hasNext) setIndex(i => i + 1)
        else if (valid) onAnswer(content)
      }} />}
    {otherKey && <input type={q.secret ? 'password' : 'text'} className="dchat-pet-elicit-input"
      value={inputValue(values[otherKey])} disabled={submitting}
      placeholder={t('question.otherPlaceholder')}
      aria-label={`${q.title} - ${q.otherTitle || t('question.other')}`}
      onChange={event => setField(otherKey, event.target.value)}
      onKeyDown={event => {
        if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || submitting) return
        event.preventDefault()
        if (hasNext) setIndex(i => i + 1)
        else if (valid) onAnswer(content)
      }} />}
  </> : null

  return <div className="dchat-pet-approval-card">
    {questions.length > 1 && <div className="dchat-pet-elicit-pager">
      <button type="button" className="dchat-pet-elicit-nav" aria-label={t('pet.questionPrev')}
        disabled={submitting || safeIndex === 0} onClick={() => setIndex(i => Math.max(0, i - 1))}>
        <IconChevronLeftOutlineRegular size={14} />
      </button>
      <span>{safeIndex + 1} / {questions.length}</span>
      <button type="button" className="dchat-pet-elicit-nav" aria-label={t('pet.questionNext')}
        disabled={submitting || !hasNext} onClick={() => setIndex(i => Math.min(questions.length - 1, i + 1))}>
        <IconChevronRightOutlineRegular size={14} />
      </button>
    </div>}
    {q ? <>
      {q.header && <div className="dchat-pet-elicit-eyebrow">{q.header}</div>}
      <div className="dchat-pet-approval-title">
        {q.title}
        {q.kind === 'multi' && <span className="dchat-pet-elicit-hint"> · {t('question.multiHint')}</span>}
      </div>
      {q.description && <div className="dchat-pet-elicit-desc">{q.description}</div>}
      {previewChoice ? <div className="dchat-pet-elicit-split">
        <div className="dchat-pet-elicit-controls">{choiceControls}</div>
        <div className="dchat-pet-elicit-preview-box" aria-live="polite">
          <div className="dchat-pet-elicit-preview-head">
            <span className="dchat-pet-elicit-preview-tag">{t('question.preview')}</span>
            <strong className="dchat-pet-elicit-preview-title">{previewChoice.label}</strong>
          </div>
          <pre className="dchat-pet-elicit-preview-body">{previewChoice.preview}</pre>
        </div>
      </div> : choiceControls}
    </> : <>
      <div className="dchat-pet-approval-title">{elicit.message || t('question.title')}</div>
      {urlTarget && <div className="dchat-pet-elicit-desc">
        <a href={urlTarget} target="_blank" rel="noreferrer"
          onClick={event => { event.preventDefault(); openExternalLink(urlTarget) }}>{urlTarget}</a>
      </div>}
      {count > 0 && <div className="dchat-pet-approval-detail">{t('pet.questionPrompt', { count })}</div>}
    </>}
    {failed && <div role="alert">{t('request.failed')}</div>}
    <div className="dchat-pet-approval-actions">
      {showOpen && <Button size="sm" variant="outline" disabled={submitting} onClick={onOpen}>{t('pet.questionGo')}</Button>}
      <Button size="sm" variant="outline" disabled={submitting} onClick={onDecline}>{t('question.cancel')}</Button>
      {hasNext && <Button size="sm" variant={valid ? 'outline' : 'primary'} disabled={submitting}
        onClick={() => setIndex(i => Math.min(questions.length - 1, i + 1))}>{t('pet.questionNext')}</Button>}
      {!oneClickSingle && (!hasNext || valid) && <Button size="sm" variant="primary"
        disabled={submitting || !valid} onClick={() => onAnswer(content)}>{t('question.submit')}</Button>}
    </div>
  </div>
}
