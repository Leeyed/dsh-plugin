import { useEffect, useMemo, useState } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  buildElicitationContent, canSubmitElicitation, initialElicitationValues,
  parseElicitationQuestions, updateChoiceValue, updateOtherText,
} from './elicitation-form.mjs'

function ChoiceQuestion({ question, index, total, draft, setDraft, disabled, t }) {
  const value = draft[question.key]
  const selected = new Set(question.multiple ? (Array.isArray(value) ? value : []) : value ? [value] : [])
  const inputType = question.multiple ? 'checkbox' : 'radio'

  return <fieldset className="dchat-elicitation-question" disabled={disabled}>
    <legend className="dchat-elicitation-legend">
      {total > 1 && <span className="dchat-elicitation-index">{index + 1}.</span>}
      <span>{question.title}</span>
      {question.multiple && <small className="dchat-elicitation-hint">{t('elicitation.multiHint')}</small>}
    </legend>
    {question.description && <p className="dchat-elicitation-desc">{question.description}</p>}
    <div className="dchat-elicitation-options">
      {question.options.map(option => {
        const checked = selected.has(option.value)
        return <label key={option.value} className="dchat-elicitation-option" data-selected={checked || undefined}>
          <input type={inputType} name={`elicit-${question.key}`} checked={checked}
            onChange={() => setDraft(prev => updateChoiceValue(question, prev, option.value))} />
          <span className="dchat-elicitation-option-text">{option.label}</span>
          {option.recommended && <Tag tone="neutral" className="dchat-elicitation-recommended">{t('elicitation.recommended')}</Tag>}
        </label>
      })}
    </div>
    {question.otherKey && <label className="dchat-elicitation-other">
      <span>{question.otherLabel || t('elicitation.other')}</span>
      <input type="text" value={draft[question.otherKey] ?? ''}
        placeholder={question.otherPlaceholder || t('elicitation.otherPlaceholder')}
        onChange={event => {
          const text = event.target.value
          setDraft(prev => updateOtherText(question, prev, text))
        }} />
    </label>}
  </fieldset>
}

function ScalarQuestion({ question, index, total, draft, setDraft, disabled, t }) {
  const value = draft[question.key]
  return <div className="dchat-elicitation-question">
    <label className="dchat-elicitation-legend">
      {total > 1 && <span className="dchat-elicitation-index">{index + 1}.</span>}
      <span>{question.title}</span>
    </label>
    {question.description && <p className="dchat-elicitation-desc">{question.description}</p>}
    {question.kind === 'boolean' ? <div className="dchat-approval-actions">
      {[true, false].map(flag => <Button key={String(flag)} type="button" size="sm"
        variant={value === flag ? 'primary' : 'outline'} disabled={disabled}
        onClick={() => setDraft(prev => ({ ...prev, [question.key]: prev[question.key] === flag ? undefined : flag }))}>
        {t(flag ? 'elicitation.yes' : 'elicitation.no')}
      </Button>)}
    </div> : <input className="dchat-elicitation-input" type={question.kind === 'number' ? 'number' : 'text'}
      step={question.kind === 'number' ? 'any' : undefined}
      disabled={disabled} value={value ?? ''}
      onChange={event => setDraft(prev => ({ ...prev, [question.key]: event.target.value }))} />}
  </div>
}

export function ElicitationCard({ request, submit, disabled, t }) {
  const questions = useMemo(() => parseElicitationQuestions(request?.requestedSchema), [request?.requestedSchema])
  const [draft, setDraft] = useState(() => initialElicitationValues(questions))

  useEffect(() => {
    setDraft(initialElicitationValues(questions))
  }, [request?.elicitationId, questions])

  const valid = canSubmitElicitation(questions, draft)

  return <section className="dchat-approval dchat-elicitation" aria-label={t('elicitation.title')}>
    <form className="dchat-elicitation-form" onSubmit={event => {
      event.preventDefault()
      if (!disabled && valid) submit({ action: 'accept', content: buildElicitationContent(questions, draft) })
    }}>
      <h3>{t('elicitation.title')}</h3>
      {request?.message && <p className="dchat-elicitation-message">{request.message}</p>}
      <div className="dchat-elicitation-list">
        {questions.map((question, index) => question.kind === 'choice'
          ? <ChoiceQuestion key={question.key} question={question} index={index} total={questions.length}
            draft={draft} setDraft={setDraft} disabled={disabled} t={t} />
          : <ScalarQuestion key={question.key} question={question} index={index} total={questions.length}
            draft={draft} setDraft={setDraft} disabled={disabled} t={t} />)}
      </div>
      <div className="dchat-approval-actions">
        <Button type="submit" size="sm" variant="primary" disabled={disabled || !valid}>
          {t('elicitation.submit')}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={disabled}
          onClick={() => submit({ action: 'decline' })}>
          {t('elicitation.decline')}
        </Button>
      </div>
    </form>
  </section>
}
