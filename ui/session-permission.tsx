import { useMemo } from 'react'
import { Button, DiffBlock } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionState } from './session-events.mts'
import type { Translate } from './SidebarActions.tsx'
import { diffBlockLabels, type TranscriptActivity } from './TranscriptActivity.tsx'
import { fileUriReference } from './file-references.mts'

type Activity = Parameters<typeof TranscriptActivity>[0]
type Permission = NonNullable<SessionState['permissions']>[number]
type Tool = Permission['toolCall'] & Pick<Activity['activity']['tools'][number], 'locations' | 'diffs'> & {
  content?: readonly { type: string; path?: string; content?: { type: string; text?: string } }[]
}
type Actions = { openFile: Activity['openFile']; t: Translate }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function ToolLocations({ tool, openFile, t }: Actions & { tool: Tool }) {
  const locations = new Map<string, number | undefined>()
  const add = (rawPath: unknown, line?: number) => {
    if (typeof rawPath !== 'string' || !rawPath) return
    const uri = fileUriReference(rawPath)
    const path = uri ? uri.path : rawPath
    const sourceLine = line !== undefined && Number.isSafeInteger(line) && line > 0 ? line : uri?.line
    if (!locations.has(path) || sourceLine !== undefined) locations.set(path, sourceLine)
  }
  for (const location of tool.locations ?? []) add(location?.path ?? location?.uri, location?.line)
  for (const content of tool.content ?? []) {
    if (content?.type === 'diff') add(content.path)
  }
  const raw = isRecord(tool.rawInput) ? tool.rawInput : {}
  const input = isRecord(raw.input) ? raw.input : {}
  if (Array.isArray(raw.paths)) raw.paths.forEach((path: unknown) => add(path))
  for (const candidate of [
    input.file_path, input.notebook_path, raw.file_path, raw.path, raw.TargetFile, raw.AbsolutePath, raw.Path, raw.uri,
  ]) add(candidate)
  if (locations.size === 0) return null
  return <ul className="dchat-tool-paths">
    {[...locations].map(([path, line]) => {
      const label = line === undefined ? path : `${path}:${line}`
      return <li key={path}><button className="dchat-tool-path" type="button" title={label}
        aria-label={t('file.open', { path: label })} onClick={() => openFile(path, { line })}>{label}</button></li>
    })}
  </ul>
}

type PermissionProps = Actions & {
  request: Permission & { toolCall: Tool }; select(option: string): void; disabled: boolean
}

export function PermissionCard({ request, select, disabled, openFile, t }: PermissionProps) {
  const { toolCall, options } = request
  const diffLabels = useMemo(() => diffBlockLabels(t), [t])
  const diffs = Array.isArray(toolCall.diffs) && toolCall.diffs.length ? toolCall.diffs : null
  const text = toolCall.content?.flatMap(item => {
    if (item.type === 'content' && item.content?.type === 'text') return [item.content.text]
    return []
  }).join('\n')
  const reason = isRecord(toolCall.rawInput) && typeof toolCall.rawInput.reason === 'string' && toolCall.rawInput.reason.trim()
    ? toolCall.rawInput.reason.trim() : ''
  const detail = !diffs ? (text || (toolCall.rawInput != null ? JSON.stringify(toolCall.rawInput, null, 2) : '')) : ''
  return <section className="dchat-approval" aria-label={t('permission.title')}>
    <h3>{t('permission.title')}</h3>
    <p>{toolCall.title || t('permission.tool')}</p>
    <ToolLocations tool={toolCall} openFile={openFile} t={t} />
    {reason && <p className="dchat-approval-reason">{reason}</p>}
    {diffs && <DiffBlock diffs={diffs} maxLines={12} labels={diffLabels} className="dchat-flow-diff" />}
    {detail && <pre>{detail}</pre>}
    <div className="dchat-approval-actions">
      {options?.map(option => <Button key={option.optionId} size="sm" variant="outline" disabled={disabled}
        onClick={() => select(option.optionId)}>{option.name}</Button>)}
    </div>
  </section>
}
