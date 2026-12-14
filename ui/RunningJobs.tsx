import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ComponentProps } from 'react'
import type { JobsSnapshot, JobView, ObservedJob } from '@deepseek-ai/dsh-api-job-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-jobs/client'
import { JobListAction } from '@deepseek-ai/dsh-client-ui-jobs/src/client/JobListAction.tsx'
import { en as jobEn, zh as jobZh } from '@deepseek-ai/dsh-client-ui-jobs/src/client/locales.ts'
import { JobId } from '@deepseek-ai/dsh-jobs/brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describeTool } from './TranscriptActivity.tsx'
import type { RuntimeSummary } from './chat-panel.ts'

type Tool = Parameters<typeof describeTool>[0]
type Translate = Parameters<typeof describeTool>[1]
type Execution = ReturnType<typeof describeTool>['execution']
type Timing = { startedAt: number; finishedAt?: number }
type JobListProps = Pick<ComponentProps<typeof JobListAction>, 'sessionId' | 'useJobs' | 'watchRows' | 'observe' | 'killJob' | 't'>
// The pinned host component destructures only these props; the remaining props are slot-injected and unused here.
const DirectJobListAction = JobListAction as (props: JobListProps) => ReturnType<typeof JobListAction>
const noTools: readonly Tool[] = []

function withOutputTail(head: string | undefined, tail: string | undefined, omission: string) {
  if (tail === undefined) return head
  const before = head && !head.endsWith('\n') ? '\n' : ''
  const after = tail.startsWith('\n') ? '' : '\n'
  return `${head ?? ''}${before}${omission}${after}${tail}`
}

function toolOutputText(execution: Execution, command: string, detailedCommand: boolean, t: Translate) {
  if (!execution) return detailedCommand ? command : ''
  const omitted = t('activity.outputOmitted')
  const combined = withOutputTail(execution.output, execution.outputTail, omitted)
  const stdout = withOutputTail(execution.stdout, execution.stdoutTail, omitted)
  const stderr = withOutputTail(execution.stderr, execution.stderrTail, omitted)
  if (combined !== undefined) return combined
  if (stderr) {
    const separator = stdout && !stdout.endsWith('\n') ? '\n' : ''
    return `${stdout ? `${t('activity.stdout')}\n${stdout}${separator}` : ''}${t('activity.stderr')}\n${stderr}`
  }
  return stdout ?? ''
}

function toJobStatus(tool: Tool): JobView['status'] {
  if (tool.status === 'pending' || tool.status === 'in_progress') return 'running'
  if (tool.status === 'cancelled' || tool.status === 'interrupted') return 'killed'
  const exitCode = tool.execution?.exitCode
  if (tool.status === 'failed' || (Number.isSafeInteger(exitCode) && exitCode !== 0)) return 'failed'
  return 'completed'
}

function createJobTranslator(t: Translate) {
  const english: Readonly<Record<string, string | undefined>> = jobEn
  const dict: Readonly<Record<string, string | undefined>> = t('panel') === '直接对话' ? jobZh : english
  return (key: string, params?: Record<string, unknown>) => {
    let text = dict[key] ?? english[key] ?? key
    if (params) {
      for (const [name, value] of Object.entries(params)) {
        text = text.replaceAll(`{${name}}`, String(value))
      }
    }
    return text
  }
}

export function RunningJobsAction({ sessionId, summary, t }: {
  sessionId?: string | null; summary?: RuntimeSummary | null; t: Translate
}) {
  const tools = summary?.tools ?? noTools
  const timestampsRef = useRef(new Map<string, Timing>())
  const stopRef = useRef(summary?.stop)
  stopRef.current = summary?.stop
  const jobT = useMemo(() => createJobTranslator(t), [t])

  const snapshot = useMemo<JobsSnapshot>(() => {
    const now = Date.now()
    const timestamps = timestampsRef.current
    const rows: JobView[] = []
    const observed: Record<string, ObservedJob> = {}

    tools.forEach((tool, index) => {
      const id = JobId(String(tool.toolCallId ?? `tool-${index}`))
      const status = toJobStatus(tool)
      const isRunning = status === 'running'
      let timing = timestamps.get(id)
      if (!timing) {
        timing = { startedAt: now }
        timestamps.set(id, timing)
      }
      if (!isRunning && timing.finishedAt === undefined) timing.finishedAt = now
      else if (isRunning && timing.finishedAt !== undefined) delete timing.finishedAt

      const { execution, locations, title, command, detailedCommand, summary: toolSummary } = describeTool(tool, t)
      const label = command || toolSummary || title || t('permission.tool')
      const exitCode = execution?.exitCode
      const detail = isRunning
        ? (locations[0]?.path ?? locations[0]?.uri)
        : (typeof exitCode === 'number' && Number.isSafeInteger(exitCode) ? t('activity.exitCode', { code: exitCode }) : undefined)
      const text = toolOutputText(execution, command, detailedCommand, t)
      if (text || isRunning) observed[id] = { jobId: id, text, gapBefore: false, streaming: false }

      rows.push({
        id,
        kind: title,
        label,
        status,
        detail,
        startedAt: timing.startedAt,
        finishedAt: timing.finishedAt,
        output: { total: text.length, earliest: 0 },
      })
    })

    return {
      rows: sessionId ? { [sessionId]: rows } : {},
      observed,
    }
  }, [sessionId, tools, t])

  const storeRef = useRef({
    snapshot,
    listeners: new Set<() => void>(),
  })
  useEffect(() => {
    storeRef.current.snapshot = snapshot
    for (const listener of storeRef.current.listeners) listener()
  }, [snapshot])

  const useJobs = useCallback(<Selected,>(selector: (snapshot: JobsSnapshot) => Selected) => useSyncExternalStore(
    listener => {
      storeRef.current.listeners.add(listener)
      return () => { storeRef.current.listeners.delete(listener) }
    },
    () => selector(storeRef.current.snapshot),
  ), [])

  const watchRows = useCallback<JobListProps['watchRows']>(() => () => {}, [])
  const observe = useCallback<JobListProps['observe']>(() => () => {}, [])
  const killJob = useCallback<JobListProps['killJob']>(async (sessionId, jobId) =>
    stopRef.current?.(sessionId, jobId) ?? false, [])

  if (!sessionId) return null
  return <DirectJobListAction sessionId={SessionId(sessionId)} useJobs={useJobs} watchRows={watchRows} observe={observe} killJob={killJob} t={jobT} />
}
