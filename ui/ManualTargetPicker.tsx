import { useId, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconFolderCloseRegular, IconFolderOpenRegular,
  IconSearchOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { engineLabel } from './engine-catalog.mts'
import { EngineLogo } from './EngineHero.tsx'
import type { ManualHandoffTranslate } from './ManualHandoffMessageControls.tsx'
import { isManualTargetGroupExpanded, manualTargetGroups, searchManualTargetGroups } from './manual-target-picker.mts'
import styles from './manual-target-picker.css'

type Target = Parameters<typeof manualTargetGroups>[0][number] & { native?: boolean }
export type ManualWorkspaceSource = {
  subscribe(listener: () => void): () => void
  getSnapshot(): { items: Parameters<typeof manualTargetGroups>[1] }
}
type PickerProps = {
  targets?: readonly Target[]
  selectedId: string
  select: (id: string) => void
  disabled: boolean
  engines?: Parameters<typeof engineLabel>[0]
  workspaceSource?: ManualWorkspaceSource
  sourceCwd?: string
  t: ManualHandoffTranslate
}

const empty = [] as const
const emptyWorkspaceSnapshot = { items: empty }
const getEmptyWorkspaces = () => emptyWorkspaceSnapshot
const subscribeEmpty = () => () => {}

function TargetBranch({ title, path, nested, expanded, disabled, toggle, children }: {
  title: string; path?: string; nested?: boolean; expanded: boolean; disabled: boolean; toggle: () => void; children: ReactNode
}) {
  const id = useId()
  const Chevron = expanded ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular
  const Folder = expanded ? IconFolderOpenRegular : IconFolderCloseRegular
  return <div className={nested ? 'dchat-manual-picker-session-group' : 'dchat-manual-picker-group'} role="group" aria-labelledby={id}>
    <button type="button" className="dchat-manual-picker-heading" id={id} title={path || title}
      aria-expanded={expanded} aria-controls={`${id}-sessions`} disabled={disabled} onClick={toggle}>
      <Chevron size={12} aria-hidden="true" />
      <Folder size={14} aria-hidden="true" />
      <span>{title}</span>
    </button>
    <div id={`${id}-sessions`} className={nested ? 'dchat-manual-picker-session-group-targets' : undefined} hidden={!expanded}>
      {expanded && children}
    </div>
  </div>
}

export function ManualTargetPicker({ targets = empty, selectedId, select, disabled, engines = empty, workspaceSource, sourceCwd, t }: PickerProps) {
  const [query, setQuery] = useState('')
  const [relatedOnly, setRelatedOnly] = useState(false)
  const [browseOverrides, setBrowseOverrides] = useState(() => new Map<string, boolean>())
  const [filterOverrides, setFilterOverrides] = useState(() => new Map<string, boolean>())
  const id = useId()
  const { items } = useSyncExternalStore(workspaceSource?.subscribe ?? subscribeEmpty,
    workspaceSource?.getSnapshot ?? getEmptyWorkspaces, getEmptyWorkspaces)
  const defaultName = t('cwd.default')
  const allGroups = useMemo(() => manualTargetGroups(targets, items, defaultName, sourceCwd), [targets, items, defaultName, sourceCwd])
  const { groups, hasMatches, outsideSearchId } = searchManualTargetGroups(allGroups, query, engines, selectedId, relatedOnly)
  const containsSelection = (rows: readonly Target[]) => rows.some(row => row.id === selectedId)
  const selectedWorkspace = groups.find(group => containsSelection(group.targets) ||
    group.sessionGroups.some(sessionGroup => containsSelection(sessionGroup.targets)))
  const selectedSessionGroup = selectedWorkspace?.sessionGroups.find(group => containsSelection(group.targets))
  const filtering = relatedOnly || Boolean(query.trim())

  useLayoutEffect(() => {
    if (selectedId && !selectedWorkspace) select('')
  }, [select, selectedWorkspace, selectedId])

  const branchProps = (path: readonly string[], containsSelected: boolean) => {
    const key = JSON.stringify(path)
    const expanded = isManualTargetGroupExpanded(key, {
      selectedGroupKey: containsSelected ? key : undefined,
      filtering, overrides: filtering ? filterOverrides : browseOverrides,
    })
    return { expanded, disabled, toggle: () => {
      if (expanded && containsSelected) select('')
      const setOverrides = filtering ? setFilterOverrides : setBrowseOverrides
      setOverrides(current => new Map(current).set(key, !expanded))
    } }
  }

  if (!allGroups.length) return <p className="dchat-handoff-error" role="status">{t('manualHandoff.noTargets')}</p>

  const renderTarget = (row: Target, showPath: boolean) => {
    const checked = selectedId === row.id
    const label = engineLabel(engines, row.engine)
    return <label className="dchat-manual-picker-target" data-selected={checked || undefined} key={row.id} title={row.cwd || row.title || row.id}>
      <input type="radio" name={`${id}-manual-handoff-target`} value={row.id} checked={checked}
        disabled={disabled} onChange={() => select(row.id)} />
      <span className="dchat-manual-picker-identity">
        <span className="dchat-manual-picker-title">
          <EngineLogo engine={row.native === true ? null : row.engine} label={label} size={14} />
          <strong title={row.title || row.id}>{row.title || row.id}</strong>
          <span className="dchat-manual-picker-engine" title={label}>{label}</span>
        </span>
        {showPath && row.cwd && <span className="dchat-manual-picker-cwd" title={row.cwd}>{row.cwd}</span>}
        {row.id === outsideSearchId && <span className="dchat-manual-picker-status">
          {t('manualHandoff.selectedOutsideSearch')}
        </span>}
      </span>
      {checked && <IconCheckOutlineRegular size={14} className="dchat-manual-picker-check" aria-hidden="true" />}
    </label>
  }

  return <div className="dchat-manual-picker">
    <style>{styles}</style>
    <div className="dchat-manual-picker-toolbar">
      <div className="dchat-manual-picker-search">
        <IconSearchOutlineRegular size={14} aria-hidden="true" />
        <input type="search" aria-label={t('manualHandoff.searchTargets')}
          placeholder={t('manualHandoff.searchTargets')} aria-controls={`${id}-results`}
          value={query} onChange={event => {
            setQuery(event.target.value)
            setFilterOverrides(new Map<string, boolean>())
          }} disabled={disabled}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault()
          }} />
      </div>
      <label className="dchat-manual-picker-related" data-checked={relatedOnly || undefined}>
        <input type="checkbox" checked={relatedOnly} disabled={disabled} aria-controls={`${id}-results`}
          onChange={event => {
            const checked = event.target.checked
            if (checked && selectedId && !targets.some(row => row.id === selectedId && row.related === true)) select('')
            setRelatedOnly(checked)
            setFilterOverrides(new Map<string, boolean>())
          }} />
        <span>{t('manualHandoff.relatedSessions')}</span>
      </label>
    </div>
    <div className="dchat-manual-picker-results" id={`${id}-results`}>
      {!hasMatches && <p className="dchat-manual-picker-status" role="status">
        {t(relatedOnly && !query.trim() ? 'manualHandoff.noRelatedTargets' : 'manualHandoff.noMatchingTargets')}
      </p>}
      {groups.length > 0 && <div role="group" aria-label={t('manualHandoff.targetLabel')}>
        {groups.map(group => {
          const showRowPath = !group.cwd
          return <TargetBranch key={group.key} title={group.title} path={group.cwd}
            {...branchProps([group.key], group === selectedWorkspace)}>
            {group.sessionGroups.map(sessionGroup => <TargetBranch key={sessionGroup.id} title={sessionGroup.name} nested
              {...branchProps([group.key, sessionGroup.id], sessionGroup === selectedSessionGroup)}>
              {sessionGroup.targets.map(row => renderTarget(row, showRowPath))}
            </TargetBranch>)}
            {group.targets.map(row => renderTarget(row, showRowPath))}
          </TargetBranch>
        })}
      </div>}
    </div>
  </div>
}
