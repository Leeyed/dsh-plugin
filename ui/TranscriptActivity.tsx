import { useEffect, useMemo, useState } from 'react'
import {
  DiffBlock, DisclosureRow, IconApiOutlineRegular, IconBrowseOutlineRegular, IconChecklistOutlineRegular,
  IconChevronDownOutlineRegular, IconEditOutlineRegular, IconFolderOpenRegular, IconGlobeOutlineRegular, IconSearchOutlineRegular, IconSparkleRegular, IconThinkOutlineRegular,
  IconTrashOutlineRegular, languageForPath, MarkdownText, ReadBlock, SearchBlock, Tag, TerminalBlock, diffTotals,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { elicitationQuestions, type Question } from './elicitation.mts'
import type { commandExecution } from '../server/command-execution.mjs'
import type { toolRead, toolDiffs, toolSearch } from '../server/tool-preview.mjs'
import { fileUriReference, normalizeMarkdownFileUrls } from './file-references.mts'
import { loadActivity, type SavedActivity } from './chat-api.mts'
import type { Message, MessageStep } from './session-events.mts'

type Translate = (key: string, params?: Record<string, string | number>) => string
type Labels = { t: Translate }
type Execution = NonNullable<ReturnType<typeof commandExecution>>
type Location = { path?: string; uri?: string; line?: number }
type Tool = {
  kind?: string | null; status?: string | null; title?: string | null; toolCallId?: string | null
  locations?: readonly Location[]; execution?: Execution; error?: string
  diffs?: ReturnType<typeof toolDiffs>; read?: ReturnType<typeof toolRead>; search?: ReturnType<typeof toolSearch>
}
type Plan = readonly { content: string; status: string }[]
type Asked = { id?: string; status?: string; requestedSchema?: unknown; message?: string; answer?: Record<string, unknown> }
type Step = { kind: 'tool'; tool: Tool } | { kind: 'thought'; text: string } |
  { kind: 'plan'; entries: Plan } | { kind: 'question'; question: Asked }
type ToolActions = {
  openFile(path: string, target: { line?: number }): void
  expandedTools?: ReadonlySet<string>; toggleExecution?(id: string): void
}
type ReasoningProps = Labels & {
  streaming?: boolean; markdown: Omit<React.ComponentProps<typeof MarkdownText>, 'text'>; settledReasoningPreview?: boolean
}
type ActivityProps = ToolActions & ReasoningProps & {
  activity: { thought?: string; plan: Plan; tools: readonly Tool[]; steps?: readonly Step[] }
}

export const toolIcons: Readonly<Record<string, typeof IconBrowseOutlineRegular>> = {
  read: IconBrowseOutlineRegular,
  edit: IconEditOutlineRegular,
  write: IconEditOutlineRegular,
  delete: IconTrashOutlineRegular,
  search: IconSearchOutlineRegular,
  webSearch: IconGlobeOutlineRegular,
  move: IconFolderOpenRegular,
  fetch: IconGlobeOutlineRegular,
  execute: IconApiOutlineRegular,
}

export function codeToolbarLabels(t: Translate) {
  return { codeLabel: t('codeBlock.title'), wrapLabel: t('codeBlock.wrap'), unwrapLabel: t('codeBlock.unwrap') }
}

export function diffBlockLabels(t: Translate) {
  return {
    ...codeToolbarLabels(t),
    copy: t('copy'),
    copied: t('copied'),
    collapseAria: t('diff.collapseAria'),
    expandAria: (count: number) => t('diff.expandAria', { count }),
    collapse: t('collapse'),
    expand: (count: number) => t('diff.expandRest', { count }),
  }
}

export function readBlockLabels(t: Translate) {
  return {
    ...codeToolbarLabels(t),
    window: (shown: number, total: number) => t('read.window', { shown, total }),
    copy: t('copy'),
    copied: t('copied'),
    collapseAria: t('read.collapseAria'),
    expandAria: (count: number) => t('read.expandAria', { count }),
    collapse: t('collapse'),
    expand: (count: number) => t('read.expandRest', { count }),
  }
}

export function searchBlockLabels(t: Translate) {
  return {
    pathsSummary: (shown: number, total: number, truncated: boolean) => t(truncated ? 'search.paths.truncated' : 'search.paths', { shown, total }),
    matchesSummary: (shown: number, total: number, files: number, truncated: boolean) => t(truncated ? 'search.matches.truncated' : 'search.matches', { shown, total, files }),
    copy: t('copy'),
    copied: t('copied'),
    noResults: t('search.noResults'),
    collapseAria: t('search.collapseAria'),
    expandAria: (count: number) => t('search.expandAria', { count }),
    collapse: t('collapse'),
    expand: (count: number) => t('search.expandRest', { count }),
  }
}

export function describeTool(tool: Tool, t: Translate) {
  const execution = tool.execution
  const locations: readonly Location[] = Array.isArray(tool.locations) ? tool.locations : []
  const rawTitle = typeof tool.title === 'string' ? tool.title.trim() : ''
  const webSearch = tool.kind === 'search' ? /^(?:Web search|WebSearch)(?::\s*(.*))?$/.exec(rawTitle) : null
  const kind = webSearch ? 'webSearch' : tool.kind
  const knownKind = kind != null && Object.hasOwn(toolIcons, kind)
  const Icon = knownKind ? toolIcons[kind] : IconSparkleRegular
  const title = knownKind ? t(`activity.${kind}`) : tool.title || t('permission.tool')
  const legacyCommand = !execution && tool.kind === 'execute' && !locations.length && typeof tool.title === 'string'
  const command = legacyCommand ? tool.title?.trim() ?? '' : execution?.command?.trim() ?? ''
  const shell = /^(?:\/[^\s]+\/)?(bash|sh|zsh|fish)\s+-[a-z]*c\s+/.exec(command)
  const script = shell ? command.slice(shell[0].length).replace(/^(['"])([\s\S]*)\1$/, '$2') : command
  const lines = script.split('\n').map(line => line.trim()).filter(Boolean)
  const preview = lines.find(line => !/^(?:cd\s|[A-Za-z_][A-Za-z0-9_]*=)/.test(line)) || lines[0] || ''
  const detailedCommand = Boolean(command && (shell || lines.length > 1 || command.length > 88))
  const prefixedDetail = webSearch ? webSearch[1] : knownKind ? /^[A-Za-z_][A-Za-z0-9_]*:\s+(.+)$/.exec(rawTitle)?.[1] : undefined
  const summary = detailedCommand
    ? preview.slice(0, 84) + (preview.length > 84 || lines.length > 1 ? '…' : '')
    : command || prefixedDetail || (knownKind ? '' : rawTitle)
  return { execution, locations, Icon, title, command, detailedCommand, summary }
}

function FileLocation({ location, openFile, t }: Labels & Pick<ToolActions, 'openFile'> & { location: Location }) {
  const raw = location?.path ?? location?.uri
  if (typeof raw !== 'string' || !raw) return null
  const uri = fileUriReference(raw)
  const path = uri?.path ?? raw
  const line = Number.isSafeInteger(location.line) && (location.line ?? 0) > 0 ? location.line : uri?.line
  const label = line ? `${path}:${line}` : path
  return <button type="button" className="dchat-tool-path" title={label}
    aria-label={t('file.open', { path: label })}
    onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation() }}
    onClick={event => { event.stopPropagation(); openFile(path, { line }) }}>{label}</button>
}

function withOutputTail(head: string | undefined, tail: string | undefined, omission: string) {
  if (tail === undefined) return head
  const before = head && !head.endsWith('\n') ? '\n' : ''
  const after = tail.startsWith('\n') ? '' : '\n'
  return `${head ?? ''}${before}${omission}${after}${tail}`
}

export function CommandDetails({ execution, exitCode, running, failed, stopped, t }: Labels & {
  execution: Execution; exitCode?: number; running: boolean; failed: boolean; stopped: boolean
}) {
  const { command, input, commandTruncated, inputTruncated, outputTruncated } = execution
  const omitted = t('activity.outputOmitted')
  const combined = withOutputTail(execution.output, execution.outputTail, omitted)
  const stdout = withOutputTail(execution.stdout, execution.stdoutTail, omitted)
  const stderr = withOutputTail(execution.stderr, execution.stderrTail, omitted)
  const splitOutput = combined === undefined && Boolean(stderr)
  const separator = stdout && !stdout.endsWith('\n') ? '\n' : ''
  const output = splitOutput
    ? `${stdout ? `${t('activity.stdout')}\n${stdout}${separator}` : ''}${t('activity.stderr')}\n${stderr}`
    : combined ?? stdout ?? stderr
  const labels = {
    commandLine: (n: number) => t('activity.commandLine', { n }),
    signal: (signal: string) => signal,
    exitCode: (code: number) => t('activity.exitCode', { code }),
    noExitCode: t('activity.noExitCode'),
    running: t('in_progress'),
    failed: t('failed'),
    done: t('completed'),
    copy: t('copy'),
    copied: t('copied'),
    noOutput: t(output === undefined ? 'activity.outputUnavailable' : 'activity.noOutput'),
    collapseAria: t('activity.collapseOutput'),
    collapse: t('activity.collapseOutput'),
    expandAria: (n: number) => t('activity.expandOutput', { n }),
    expand: (n: number) => t('activity.expandOutput', { n }),
  }
  return <>
    <TerminalBlock command={command ?? t('activity.commandUnavailable')} output={output}
      copyText={splitOutput && !running ? `${stdout ?? ''}${separator}${stderr}` : undefined}
      exitCode={exitCode} running={running} runStateDot={!stopped && (!failed || Boolean(exitCode))}
      maxLines={Infinity} labels={labels} className="dchat-flow-terminal" />
    {input && <div className="dchat-flow-input">
      <span>{t('activity.input')}</span>
      <pre>{input}</pre>
    </div>}
    {(commandTruncated || inputTruncated || outputTruncated) && <small className="dchat-flow-truncated">
      {[
        commandTruncated && t('activity.commandTruncated'),
        inputTruncated && t('activity.inputTruncated'),
        outputTruncated && t('activity.outputTruncated'),
      ].filter(Boolean).join(' · ')}
    </small>}
  </>
}

function ToolActivityRow({ tool, openFile, expandedTools, toggleExecution, t }: ToolActions & Labels & { tool: Tool }) {
  const [localOpen, setLocalOpen] = useState(false)
  const { execution, locations, Icon, title, command, detailedCommand, summary } = describeTool(tool, t)
  const running = tool.status === 'in_progress' || tool.status === 'pending'
  const stopped = tool.status === 'cancelled' || tool.status === 'interrupted'
  const exitCode = !running && Number.isSafeInteger(execution?.exitCode) ? execution?.exitCode : undefined
  const failed = tool.status === 'failed' || (exitCode !== undefined && exitCode !== 0)
  const diffs = !failed && Array.isArray(tool.diffs) && tool.diffs.length ? tool.diffs : null
  const read = !failed && tool.read ? tool.read : null
  const search = !failed && tool.search ? tool.search : null
  const errorText = failed && typeof tool.error === 'string' && tool.error ? tool.error : null
  const diffStat = useMemo(() => {
    if (!diffs) return null
    const { added, removed } = diffTotals(diffs)
    return `+${added} -${removed}`
  }, [diffs])
  const diffLabels = useMemo(() => diffBlockLabels(t), [t])
  const readLabels = useMemo(() => readBlockLabels(t), [t])
  const searchLabels = useMemo(() => searchBlockLabels(t), [t])
  const { toolCallId } = tool
  const sharedDisclosure = execution && toolCallId && toggleExecution
  const open = sharedDisclosure ? expandedTools?.has(toolCallId) ?? false : localOpen
  const expandable = Boolean(execution || detailedCommand || diffs || read || search || errorText) || locations.length > 1
  const status = running ? tool.status
    : stopped && execution ? 'activity.stopped'
    : failed ? 'failed'
    : execution && tool.status === 'completed' ? 'completed' : undefined
  const firstErrorLine = errorText ? errorText.split('\n', 1)[0].trim() : ''
  return <DisclosureRow icon={<Icon size={14} />} title={title} running={running}
    open={open && expandable} expandable={expandable} expandOnRowClick={!locations.length || Boolean(diffs || read || search || errorText)}
    keepContentWhenOpen onToggle={() => sharedDisclosure ? sharedDisclosure(toolCallId) : setLocalOpen(value => !value)}
    collapsedContent={<>
      {locations.length ? <>
        <span className="dchat-flow-separator" aria-hidden="true" data-shimmer-decoration>·</span>
        <FileLocation location={locations[0]} openFile={openFile} t={t} />
        {diffStat && <span className="dchat-flow-diff-stat">{diffStat}</span>}
      </>
        : (firstErrorLine ? <span className="dchat-flow-summary dchat-flow-error-summary" title={firstErrorLine}>{firstErrorLine}</span>
          : summary && summary !== title && <span className="dchat-flow-summary" title={summary}>{summary}</span>)}
      {locations.length > 1 && <small className="dchat-flow-count">+{locations.length - 1}</small>}
      {exitCode !== undefined ? <Tag tone="neutral" className="dchat-flow-exit">
        {failed && <span className="dchat-flow-exit-dot" aria-hidden="true" />}
        {t('activity.exitCode', { code: exitCode })}
      </Tag> : status && <small className="dchat-flow-status" data-failed={failed || undefined}>{t(status)}</small>}
    </>}>
    {open && (execution
      ? <CommandDetails execution={execution} exitCode={exitCode} running={running} failed={failed} stopped={stopped} t={t} />
      : errorText
        ? <pre className="dchat-flow-error">{errorText}</pre>
        : diffs
          ? <DiffBlock diffs={diffs} maxLines={9} labels={diffLabels} className="dchat-flow-diff" />
          : read
            ? <ReadBlock label={read.label} lines={read.lines} totalLines={read.totalLines}
                lang={read.lang ?? (read.label ? languageForPath(read.label) : undefined)}
                maxLines={8} labels={readLabels} className="dchat-flow-read" />
            : search
              ? <SearchBlock {...search} maxLines={8} labels={searchLabels} className="dchat-flow-search" />
              : detailedCommand && <pre className="dchat-flow-command">{command}</pre>)}
    {locations.length > 1 && <ul className="dchat-flow-files">{locations.slice(1).map((location, index) =>
      <li key={index}><FileLocation location={location} openFile={openFile} t={t} /></li>)}</ul>}
  </DisclosureRow>
}

function ReasoningRow({ text, streaming, markdown, settledReasoningPreview = true, t }: ReasoningProps & { text: string }) {
  const [open, setOpen] = useState(false)
  const summary = text.trim().split('\n', 1)[0].replaceAll('**', '')
  return <DisclosureRow icon={<IconThinkOutlineRegular size={14} />} title={t('thought')} running={streaming}
    open={open} expandable expandOnRowClick onToggle={() => setOpen(value => !value)}
    collapsedContent={summary && (streaming || settledReasoningPreview) ? <span className="dchat-flow-summary">{summary}</span> : null}>
    {open && <div className="dchat-flow-body">
      <MarkdownText {...markdown} text={normalizeMarkdownFileUrls(text)} streaming={streaming} variant="compact" />
    </div>}
  </DisclosureRow>
}

function PlanRow({ plan, t }: Labels & { plan: Plan }) {
  const [open, setOpen] = useState(false)
  return <DisclosureRow icon={<IconChecklistOutlineRegular size={14} />} title={t('plan')}
    open={open} expandable expandOnRowClick onToggle={() => setOpen(value => !value)}>
    <ul className="dchat-flow-files">{plan.map((entry, index) =>
      <li key={index}>{entry.content} <small>{['pending','in_progress','completed','failed'].includes(entry.status) ? t(entry.status) : entry.status}</small></li>)}</ul>
  </DisclosureRow>
}

function questionAnswerText(q: Question, answer: Asked['answer']) {
  if (!answer || typeof answer !== 'object') return ''
  const parts = []
  const raw = answer[q.key]
  if (q.kind === 'multi' && Array.isArray(raw)) {
    for (const v of raw) {
      parts.push(q.choices.find(c => c.value === v)?.label ?? String(v))
    }
  } else if (q.kind === 'single' && raw !== undefined && raw !== '') {
    parts.push(q.choices.find(c => c.value === raw)?.label ?? String(raw))
  } else if (q.kind === 'boolean' && typeof raw === 'boolean') {
    parts.push(raw ? 'true' : 'false')
  } else if (raw !== undefined && raw !== '') {
    parts.push(q.secret ? '••••••' : String(raw))
  }
  const other = q.otherKey ? answer[q.otherKey] : undefined
  if (typeof other === 'string' && other.trim()) parts.push(other.trim())
  return parts.join(', ')
}

function QuestionStepRow({ question, t }: Labels & { question: Asked }) {
  const stopped = question.status === 'interrupted' || question.status === 'cancelled'
  const shouldAutoExpand = stopped || question.status === 'declined'
  const [open, setOpen] = useState(shouldAutoExpand)
  useEffect(() => {
    if (shouldAutoExpand) setOpen(true)
  }, [shouldAutoExpand])
  const questions = elicitationQuestions(question.requestedSchema)
  const running = question.status === 'pending'
  const statusKey = question.status === 'answered' ? 'question.answered'
    : question.status === 'declined' ? 'question.declined'
    : question.status === 'cancelled' ? 'question.cancelled'
    : question.status === 'interrupted' ? 'activity.stopped'
    : 'pending'
  const summary = questions[0]?.title || question.message || ''
  return <DisclosureRow icon={<IconChecklistOutlineRegular size={14} />} title={t('question.stepTitle')} running={running}
    open={open} expandable expandOnRowClick onToggle={() => setOpen(value => !value)}
    collapsedContent={<>
      {summary && <span className="dchat-flow-summary" title={summary}>{summary}</span>}
      <small className="dchat-flow-status" data-failed={stopped || undefined}>{t(statusKey)}</small>
    </>}>
    <div className="dchat-flow-body dchat-flow-questions">
      {questions.length > 0 ? questions.map((q, index) => {
        const answered = questionAnswerText(q, question.answer)
        const raw = question.answer?.[q.key]
        const selectedSet = new Set<unknown>(q.kind === 'multi' ? (Array.isArray(raw) ? raw : []) : (raw !== undefined ? [raw] : []))
        return <div key={q.key} className="dchat-flow-question">
          <div className="dchat-flow-question-title">
            {questions.length > 1 ? `${index + 1}. ` : ''}{q.title}
          </div>
          {q.description && <div className="dchat-flow-question-desc">{q.description}</div>}
          {q.choices.length > 0 && <ul className="dchat-flow-question-options">
            {q.choices.map(choice => <li key={choice.value} data-selected={selectedSet.has(choice.value) || undefined}>
              <span className="dchat-flow-question-option-label">{choice.label}</span>
              {choice.description && <span className="dchat-flow-question-option-desc"> — {choice.description}</span>}
              {choice.preview && <pre className="dchat-flow-command">{choice.preview}</pre>}
            </li>)}
          </ul>}
          {answered && <div className="dchat-flow-question-answer">{t('question.yourAnswer', { answer: answered })}</div>}
        </div>
      }) : (question.message && <div className="dchat-flow-question-desc">{question.message}</div>)}
    </div>
  </DisclosureRow>
}

type Disclosure = Labels & { open: boolean; onToggle(): void }
export function TurnProcessRow({ open, collapsible, withoutReply, onToggle, t }: Disclosure & { collapsible: boolean; withoutReply: boolean }) {
  return <button type="button" className="dchat-turn-process" data-open={open || undefined}
    disabled={!collapsible} aria-expanded={collapsible ? open : undefined}
    onClick={event => {
      event.currentTarget.focus()
      if (collapsible) onToggle()
    }}>
    <span className="dchat-turn-process-label">{t(withoutReply ? 'activity.noReply' : 'activity.worked')}</span>
    {collapsible && <IconChevronDownOutlineRegular size={14} className="dchat-turn-process-chevron" />}
  </button>
}

export function WorkStepsHeader({ open, summary, onToggle, t }: Disclosure & { summary?: string }) {
  return <button type="button" className="dchat-work-steps" aria-expanded={open}
    aria-label={t(open ? 'activity.collapseWorkSteps' : 'activity.expandWorkSteps')}
    onClick={onToggle}>
    <IconChecklistOutlineRegular size={14} />
    <span className="dchat-work-steps-title">{t('activity.workSteps')}</span>
    {summary && <span className="dchat-flow-summary">{summary}</span>}
    <IconChevronDownOutlineRegular size={12} className="dchat-work-steps-chevron" />
  </button>
}

type SavedProps = Omit<ActivityProps, 'activity'> & { busy: boolean }

function SavedRows({ activity, busy, ...props }: SavedProps & { activity: SavedActivity }) {
  const settleTool = (tool: Tool) => !busy && (tool?.status === 'in_progress' || tool?.status === 'pending')
    ? { ...tool, status: 'interrupted' } : tool
  const settleStep = (step: MessageStep): Step => {
    if (step?.kind === 'tool') return { ...step, tool: settleTool(step.tool) }
    if (!busy && step?.kind === 'question' && step.question?.status === 'pending') {
      return { ...step, question: { ...step.question, status: 'interrupted' } }
    }
    return step
  }
  return <TranscriptActivity {...props} activity={{ thought:activity.thought, plan:activity.plan ?? [],
    tools:activity.tools?.map(settleTool) ?? [], steps:activity.steps?.map(settleStep) }} />
}

function DeferredRows({ id, index, revision, ...props }: SavedProps & { id: string; index: number; revision: string }) {
  const [result, setResult] = useState<SavedActivity | null>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    loadActivity(id, index, revision, controller.signal).then(activity => {
      if (!controller.signal.aborted) setResult(activity)
    }, () => {
      if (!controller.signal.aborted) setResult(null)
    })
    return () => controller.abort()
  }, [id, index, revision, attempt])
  if (result === undefined) return <span className="dchat-status" role="status">{props.t('history.loading')}</span>
  if (!result) return <button type="button" className="dchat-turn-process" onClick={() => {
    setResult(undefined)
    setAttempt(value => value + 1)
  }}>{props.t('history.retry')}</button>
  return <SavedRows {...props} activity={result} />
}

export function SavedTranscriptActivity({ id, index, message, ...props }: SavedProps & { id: string; index: number; message: Message }) {
  return message.activityRef
    ? <DeferredRows key={`${id}:${index}:${message.activityRef}`} id={id} index={index} revision={message.activityRef} {...props} />
    : <SavedRows activity={message} {...props} />
}

export function TranscriptActivity({ activity, openFile, streaming, markdown, expandedTools, toggleExecution, settledReasoningPreview = true, t }: ActivityProps) {
  const { thought, plan, tools, steps } = activity
  const hasSteps = steps && steps.length > 0
  if (!thought && !plan.length && !tools.length && !hasSteps) return null
  return <div className="dchat-flow">
    {hasSteps ? steps.map((step, index) => {
      if (step.kind === 'thought') {
        const isTail = index === steps.length - 1
        return <ReasoningRow key={`thought-${index}`} text={step.text} streaming={streaming && isTail} markdown={markdown}
          settledReasoningPreview={settledReasoningPreview} t={t} />
      }
      if (step.kind === 'tool' && step.tool) {
        return <ToolActivityRow key={step.tool.toolCallId ?? `tool-${index}`} tool={step.tool} openFile={openFile}
          expandedTools={expandedTools} toggleExecution={toggleExecution} t={t} />
      }
      if (step.kind === 'plan' && step.entries?.length) {
        return <PlanRow key={`plan-${index}`} plan={step.entries} t={t} />
      }
      if (step.kind === 'question' && step.question) {
        return <QuestionStepRow key={step.question.id ?? `question-${index}`} question={step.question} t={t} />
      }
      return null
    }) : <>
      {thought && <ReasoningRow text={thought} streaming={streaming} markdown={markdown}
        settledReasoningPreview={settledReasoningPreview} t={t} />}
      {tools.map((tool, index) => <ToolActivityRow key={tool.toolCallId ?? index} tool={tool} openFile={openFile}
        expandedTools={expandedTools} toggleExecution={toggleExecution} t={t} />)}
    </>}
    {plan.length > 0 && !steps?.some(step => step.kind === 'plan') && <PlanRow plan={plan} t={t} />}
  </div>
}
