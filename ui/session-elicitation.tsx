import { useMemo, useState, type KeyboardEvent } from 'react'
import {
  Button, Checkbox, IconCheckOutlineRegular, IconChevronLeftOutlineRegular, IconChevronRightOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { EngineEvents } from '../engines/types.mjs'
import type { Translate } from './SidebarActions.tsx'
import { buildElicitationContent, elicitationQuestions, initialElicitationValues, resolvePreviewChoice, type Question } from './elicitation.mts'
import { openExternalLink } from './host-integration.mts'

type Preview = Record<string, string | undefined>
type FieldProps = {
  q: Question; index: number; total: number; stepped: boolean; values: Record<string, unknown>; disabled: boolean
  activePreviewValue?: string; toggleSingle(key: string, value: string): void; toggleMulti(key: string, value: string): void
  setField(key: string, value: string | boolean): void; setHoverPreview(key: string, value?: string): void
  setFocusPreview(key: string, value?: string): void; onInputKeyDown(event: KeyboardEvent<HTMLInputElement>): void; t: Translate
}

function inputValue(value: unknown) {
  return typeof value === 'number' ? value : String(value ?? '')
}

function ElicitationQuestionField({
  q, index, total, stepped, values, disabled, activePreviewValue,
  toggleSingle, toggleMulti, setField, setHoverPreview, setFocusPreview, onInputKeyDown, t,
}: FieldProps) {
  const hasChoices = q.kind === 'single' || q.kind === 'multi'
  const previews = useMemo(() => q.choices.filter(choice => choice.preview), [q.choices])
  const hasPreview = previews.length > 0
  const hasRichOptions = hasPreview || q.choices.some(choice => choice.description)
  const previewChoice = hasPreview
    ? (previews.find(choice => choice.value === activePreviewValue) || previews[0])
    : null
  const showLegendNumber = !stepped && total > 1
  const otherKey = q.otherKey
  const selectedValue = values[q.key]

  const controls = <>
    {hasChoices && <div
      className="dchat-elicitation-choices"
      data-stacked={hasRichOptions || undefined}
      role={q.kind === 'single' ? 'radiogroup' : 'group'}
      aria-label={q.title}
      onMouseLeave={hasPreview ? () => setHoverPreview(q.key, undefined) : undefined}
      onBlur={hasPreview ? event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusPreview(q.key, undefined)
      } : undefined}>
      {q.choices.map((choice, choiceIndex) => {
        const selected = q.kind === 'single'
          ? selectedValue === choice.value
          : Array.isArray(selectedValue) && selectedValue.includes(choice.value)
        const previewing = Boolean(previewChoice && previewChoice.value === choice.value)
        const selectChoice = () => {
          setFocusPreview(q.key, undefined)
          if (q.kind === 'single') toggleSingle(q.key, choice.value)
          else toggleMulti(q.key, choice.value)
        }
        return <button key={choice.value} type="button"
          role={q.kind === 'single' ? 'radio' : undefined}
          aria-checked={q.kind === 'single' ? selected : undefined}
          aria-pressed={q.kind === 'multi' ? selected : undefined}
          className="dchat-elicitation-choice"
          data-selected={selected || undefined}
          data-previewing={previewing || undefined}
          data-rich={hasRichOptions || undefined}
          disabled={disabled}
          onMouseEnter={hasPreview ? () => setHoverPreview(q.key, choice.preview ? choice.value : undefined) : undefined}
          onFocus={choice.preview ? event => {
            if (event.currentTarget.matches?.(':focus-visible')) setFocusPreview(q.key, choice.value)
          } : undefined}
          onClick={selectChoice}>
          {hasRichOptions ? <>
            <span className="dchat-elicitation-badge" data-multi={q.kind === 'multi' || undefined} aria-hidden="true">
              {q.kind === 'multi' ? (selected ? <IconCheckOutlineRegular /> : null) : choiceIndex + 1}
            </span>
            <span className="dchat-elicitation-choice-copy">
              <span className="dchat-elicitation-choice-label">{choice.label}</span>
              {choice.description && <span className="dchat-elicitation-choice-desc">{choice.description}</span>}
            </span>
          </> : choice.label}
        </button>
      })}
    </div>}
    {q.kind === 'boolean' && <Checkbox label={q.title} checked={Boolean(values[q.key])} disabled={disabled}
      onChange={checked => setField(q.key, checked)} />}
    {(q.kind === 'text' || q.kind === 'number') && <input className="dchat-elicitation-input"
      type={q.secret ? 'password' : q.kind === 'number' ? 'number' : 'text'}
      step={q.integer ? '1' : 'any'}
      value={inputValue(values[q.key])}
      placeholder={t('question.textPlaceholder')}
      disabled={disabled}
      onKeyDown={onInputKeyDown}
      onChange={event => setField(q.key, event.target.value)} />}
    {otherKey && <input className="dchat-elicitation-input"
      type={q.secret ? 'password' : 'text'}
      value={inputValue(values[otherKey])}
      placeholder={t('question.otherPlaceholder')}
      aria-label={`${q.title} - ${q.otherTitle || t('question.other')}`}
      disabled={disabled}
      onKeyDown={onInputKeyDown}
      onChange={event => setField(otherKey, event.target.value)} />}
  </>

  return <fieldset className="dchat-elicitation-question">
    <legend>
      {q.header && <span className="dchat-elicitation-chip">{q.header}</span>}
      <span>{showLegendNumber ? `${index + 1}. ` : ''}{q.title}</span>
      {q.kind === 'multi' && <span className="dchat-elicitation-hint"> · {t('question.multiHint')}</span>}
    </legend>
    {q.description && <p className="dchat-elicitation-desc">{q.description}</p>}
    {previewChoice ? <div className="dchat-elicitation-split">
      <div className="dchat-elicitation-controls">{controls}</div>
      <div className="dchat-elicitation-preview-pane" aria-live="polite">
        <div className="dchat-elicitation-preview-head">
          <span className="dchat-elicitation-preview-tag">{t('question.preview')}</span>
          <strong className="dchat-elicitation-preview-title">{previewChoice.label}</strong>
        </div>
        <pre className="dchat-elicitation-preview-body">{previewChoice.preview}</pre>
      </div>
    </div> : <div className="dchat-elicitation-controls">{controls}</div>}
  </fieldset>
}

type CardProps = {
  request: EngineEvents['elicitation']; disabled: boolean; t: Translate
  submit(content: ReturnType<typeof buildElicitationContent>['content']): void; decline(): void
}

export function ElicitationCard({ request, submit, decline, disabled, t }: CardProps) {
  const questions = useMemo(() => elicitationQuestions(request.requestedSchema), [request.requestedSchema])
  const hasPreviews = useMemo(() => questions.some(q => q.choices.some(choice => choice.preview)), [questions])
  const [step, setStep] = useState(0)
  const [hoveredByKey, setHoveredByKey] = useState<Preview>({})
  const [focusedByKey, setFocusedByKey] = useState<Preview>({})
  const [values, setValues] = useState(() => initialElicitationValues(questions))
  const { content, valid } = useMemo(() => buildElicitationContent(questions, values), [questions, values])
  const stepped = hasPreviews && questions.length > 1
  const currentStep = stepped ? Math.min(step, questions.length - 1) : 0
  const visibleQuestions = stepped ? [questions[currentStep]] : questions
  const toggleSingle = (key: string, value: string) => setValues(prev => ({ ...prev, [key]: prev[key] === value ? '' : value }))
  const toggleMulti = (key: string, value: string) => setValues(prev => {
    const current: readonly unknown[] = Array.isArray(prev[key]) ? prev[key] : []
    const next = current.includes(value) ? current.filter(item => item !== value) : [...current, value]
    return { ...prev, [key]: next }
  })
  const setField = (key: string, value: string | boolean) => setValues(prev => ({ ...prev, [key]: value }))
  const setHoverPreview = (key: string, value?: string) => setHoveredByKey(prev => (prev[key] === value ? prev : { ...prev, [key]: value }))
  const setFocusPreview = (key: string, value?: string) => setFocusedByKey(prev => (prev[key] === value ? prev : { ...prev, [key]: value }))
  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && valid && !disabled) {
      event.preventDefault()
      submit(content)
    }
  }
  const urlTarget = useMemo(() => {
    if (request.mode !== 'url' || typeof request.url !== 'string' || !request.url) return null
    try {
      const parsed = new URL(request.url)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null
    } catch { return null }
  }, [request.mode, request.url])
  const message = typeof request.message === 'string' ? request.message : ''
  const showSummary = Boolean(message && !(questions.length === 1 && message === questions[0].title))
  return <section className="dchat-approval dchat-elicitation" data-has-previews={hasPreviews || undefined} aria-label={t('question.title')}>
    <div className="dchat-elicitation-head">
      <div className="dchat-elicitation-head-row">
        <h3>{t('question.title')}</h3>
        {stepped && <div className="dchat-elicitation-pager">
          <Button size="sm" variant="ghost" disabled={disabled || currentStep === 0}
            aria-label={t('pet.questionPrev')} onClick={() => setStep(Math.max(0, currentStep - 1))}>
            <IconChevronLeftOutlineRegular />
          </Button>
          <span>{currentStep + 1} / {questions.length}</span>
          <Button size="sm" variant="ghost" disabled={disabled || currentStep >= questions.length - 1}
            aria-label={t('pet.questionNext')} onClick={() => setStep(Math.min(questions.length - 1, currentStep + 1))}>
            <IconChevronRightOutlineRegular />
          </Button>
        </div>}
      </div>
      {showSummary && <p className="dchat-elicitation-summary">{message}</p>}
      {urlTarget && <p className="dchat-elicitation-desc">
        <a href={urlTarget} target="_blank" rel="noreferrer"
          onClick={event => { event.preventDefault(); openExternalLink(urlTarget) }}>{urlTarget}</a>
      </p>}
    </div>
    <div className="dchat-elicitation-questions">
      {visibleQuestions.map((q, index) => <ElicitationQuestionField key={q.key}
        q={q} index={stepped ? currentStep : index} total={questions.length} stepped={stepped}
        values={values} disabled={disabled}
        activePreviewValue={resolvePreviewChoice(q, values[q.key], hoveredByKey[q.key] ?? focusedByKey[q.key])?.value}
        toggleSingle={toggleSingle} toggleMulti={toggleMulti} setField={setField}
        setHoverPreview={setHoverPreview} setFocusPreview={setFocusPreview} onInputKeyDown={onInputKeyDown} t={t} />)}
    </div>
    <div className="dchat-elicitation-footer">
      <div className="dchat-approval-actions">
        {stepped && currentStep > 0 && <Button size="sm" variant="outline" disabled={disabled}
          onClick={() => setStep(Math.max(0, currentStep - 1))}>{t('pet.questionPrev')}</Button>}
        {stepped && currentStep < questions.length - 1 && <Button size="sm" variant="outline" disabled={disabled}
          onClick={() => setStep(Math.min(questions.length - 1, currentStep + 1))}>{t('pet.questionNext')}</Button>}
        <Button size="sm" variant="primary" disabled={disabled || !valid}
          onClick={() => submit(content)}>{t('question.submit')}</Button>
        <Button size="sm" variant="outline" disabled={disabled}
          onClick={decline}>{t('question.cancel')}</Button>
      </div>
    </div>
  </section>
}
