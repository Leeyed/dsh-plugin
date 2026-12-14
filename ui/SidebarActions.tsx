import { useEffect, useRef, useState, type ComponentProps, type MouseEventHandler } from 'react'
import {
  Button, FishLogo, HoverCard, IconArchiveOutlineRegular, IconBranchOutlineRegular, IconCopyOutlineRegular,
  IconEditOutlineRegular, IconEllipsisOutlineRegular, IconNewChatOutlineRegular, IconPinFillRegular, IconPinOutlineRegular,
  IconProjectAddOutlineRegular, IconRightUpOutlineRegular, IconTrashOutlineRegular, IconUnarchiveOutlineRegular,
  Menu, Modal, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { useTitleMarquee } from '@deepseek-ai/dsh-client-ui-workspace/src/client/rows/Rows.tsx'
import { EngineLogo } from './EngineHero.tsx'
import { sidebarTime, type DirectNode } from './sidebar-history.mts'
import type { SessionSummary } from './chat-api.mts'
import type { HandoffRequest } from './handoff-controller.mts'
import type { DirectStatus } from './direct-status-store.mts'

export type Translate = (key: string, params?: Record<string, string | number>) => string
export type SessionMutation = (row: SessionSummary, action: 'pin' | 'archive' | 'fork' | 'rename', data: object) => Promise<void>
type Css = Readonly<Record<string, string>>
type Point = { x: number; y: number }
type Dialog = { close(): void; t: Translate }
type Items = NonNullable<ComponentProps<typeof Menu>['items']>
type Actions = { css: Css; t: Translate; copy(text: string): Promise<void> }

function MoreMenu({ name, css, open, setOpen, point, setPoint, items, select, t }: {
  name: string; css: Css; open: boolean; setOpen(open: boolean): void; point?: Point | null; setPoint?(point: Point | null): void
  items: Items; select(id: string): void; t: Translate
}) {
  const label = t('sidebar.moreActions', { name })
  return <Menu open={open} portal dense autoFocus align={point ? 'start' : 'end'} items={items}
    anchorPoint={point ?? undefined} contextual={!!point}
    onClose={() => { setOpen(false); setPoint?.(null) }}
    onSelect={id => { setOpen(false); setPoint?.(null); select(id) }}
    anchor={point ? null : <button type="button" className={css.iconButton} aria-label={label} title={label}
      data-direct-menu-trigger="" aria-haspopup="menu" aria-expanded={open} onClick={event => {
        event.stopPropagation()
        setPoint?.(null)
        setOpen(!open)
      }}>
      <IconEllipsisOutlineRegular size={16} />
    </button>} />
}

const icon = (Icon: typeof IconCopyOutlineRegular) => <Icon size={16} />

export function SessionRename({ row, save, close, t }: Dialog & { row: SessionSummary; save(title: string): Promise<void> }) {
  const [draft, setDraft] = useState(row.title || '')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const composing = useRef(false)
  const title = draft.trim()
  const confirm = async () => {
    if (!title || pending) return
    setPending(true)
    setError('')
    try {
      await save(title)
      close()
    } catch (reason) {
      setError(reason instanceof Error && reason.message || t('sidebar.actionFailed'))
      setPending(false)
    }
  }
  const dismiss = () => { if (!pending) close() }
  return <Modal open title={t('sidebar.renameTitle')} closeLabel={t('close')} onClose={dismiss}
    footer={<>
      <Button variant="outline" disabled={pending} onClick={dismiss}>{t('cancel')}</Button>
      <Button variant="primary" disabled={!title || pending} onClick={() => { void confirm() }}>{t('sidebar.rename')}</Button>
    </>}>
    <input aria-label={t('sidebar.sessionName')} className="dchat-sidebar-rename-input" data-modal-autofocus maxLength={256}
      value={draft} onFocus={event => event.currentTarget.select()} disabled={pending}
      onChange={event => { setDraft(event.currentTarget.value); setError('') }}
      onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
      onKeyDown={event => {
        if (event.key !== 'Enter' || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.preventDefault()
        void confirm()
      }} />
    {error && <div className="dchat-sidebar-dialog-error" role="alert">{error}</div>}
  </Modal>
}

function ActionConfirmModal({ title, description, confirmLabel, pendingLabel, failedLabel, actionClassName, run, close, t }: Dialog & {
  title: string; description: string; confirmLabel: string; pendingLabel: string; failedLabel: string; actionClassName?: string; run(): Promise<void>
}) {
  const running = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const dismiss = () => { if (!running.current) close() }
  const confirm = async () => {
    if (running.current) return
    running.current = true
    setPending(true)
    setError('')
    try {
      await run()
      close()
    } catch (reason) {
      setError(reason instanceof Error && reason.message || failedLabel)
      running.current = false
      setPending(false)
    }
  }
  return <Modal open title={title} description={description}
    className="dchat-sidebar-delete-dialog" contentClassName="dchat-sidebar-delete-content"
    closeLabel={t('close')} onClose={dismiss} footer={<div className="dchat-sidebar-delete-actions">
      <Button variant="outline" data-modal-autofocus disabled={pending} onClick={dismiss}>{t('cancel')}</Button>
      <Button variant="outline" className={actionClassName} disabled={pending}
        onClick={() => void confirm()}>{confirmLabel}</Button>
    </div>}>
    {pending && <div className="dchat-sidebar-delete-status" role="status">{pendingLabel}</div>}
    {error && <div className="dchat-sidebar-dialog-error" role="alert">{error}</div>}
  </Modal>
}

export function SessionDelete({ name, remove, close, t }: Dialog & { name: string; remove(): Promise<void> }) {
  return <ActionConfirmModal
    title={t('sidebar.deleteTitle')}
    description={t('sidebar.deleteDescription', { name })}
    confirmLabel={t('sidebar.confirmDelete')}
    pendingLabel={t('sidebar.deleting')}
    failedLabel={t('sidebar.deleteFailed')}
    actionClassName="dchat-sidebar-delete-action"
    run={remove} close={close} t={t} />
}

export function WorkspaceArchive({ name, count, hasLocalArchive, archive, close, t }: Dialog & {
  name: string; count: number; hasLocalArchive: boolean; archive(): Promise<void>
}) {
  return <ActionConfirmModal
    title={t('sidebar.archiveFolderTitle')}
    description={t(hasLocalArchive ? 'sidebar.archiveFolderDescriptionLocal' : 'sidebar.archiveFolderDescription', { name, count })}
    confirmLabel={t('sidebar.confirmArchiveFolder')}
    pendingLabel={t('sidebar.archivingFolder')}
    failedLabel={t('sidebar.archiveFolderFailed')}
    run={archive} close={close} t={t} />
}

export function FolderActions({ path, name, css, archivableCount, canStartDirect, canStartNative, newDirect, newNative, register, archiveAll, copy, createGroup, t }: Actions & {
  path: string; name: string; archivableCount: number; canStartDirect: boolean; canStartNative: boolean
  newDirect(): void; newNative(): Promise<void>; register(): Promise<void>; archiveAll(): void; createGroup?(): void
}) {
  const [open, setOpen] = useState(false)
  const [pending, setPending] = useState(false)
  const items: Items = [
    ...(path && (canStartDirect || canStartNative) ? [
      ...(canStartDirect ? [{ id: 'newDirect', label: t('sidebar.newDirectSession'), icon: icon(IconNewChatOutlineRegular), disabled: pending }] : []),
      ...(canStartNative ? [{ id: 'newNative', label: t('sidebar.newNativeSession'), icon: <FishLogo size={16} />, disabled: pending }] : []),
      { type: 'separator' as const, id: 'new-session-separator' },
    ] : []),
    ...(path ? [
      ...(createGroup ? [{ id: 'createGroup', label: t('sidebar.group.create'), icon: icon(IconProjectAddOutlineRegular) }] : []),
      { id: 'register', label: t('sidebar.register'), icon: icon(IconProjectAddOutlineRegular), disabled: pending },
      { id: 'path', label: t('sidebar.copyPath'), icon: icon(IconCopyOutlineRegular) },
      { type: 'separator' as const, id: 'archive-separator' },
    ] : []),
    { id: 'archiveAll', label: t('sidebar.archiveFolder'), icon: icon(IconArchiveOutlineRegular), disabled: pending || archivableCount === 0 },
  ]
  return <>
    <MoreMenu name={name} css={css} open={open} setOpen={setOpen} t={t}
      items={items}
      select={async id => {
        if (id === 'newDirect') return newDirect?.()
        if (id === 'newNative') {
          if (pending) return
          setPending(true)
          try { await newNative?.() } finally { setPending(false) }
          return
        }
        if (id === 'path') return copy(path)
        if (id === 'createGroup') return createGroup?.()
        if (id === 'archiveAll') {
          if (!pending && archivableCount > 0) archiveAll()
          return
        }
        if (pending) return
        setPending(true)
        try { await register() } finally { setPending(false) }
      }} />
    {path && (canStartDirect || canStartNative) && <QuickAction css={css} label={t('sidebar.newSession')} Icon={IconNewChatOutlineRegular}
      disabled={pending} onClick={event => {
        event.stopPropagation()
        newDirect?.()
      }} />}
  </>
}

function QuickAction({ css, label, Icon, disabled, onClick, pinned = false }: {
  css: Css; label: string; Icon: typeof IconCopyOutlineRegular; disabled: boolean; onClick: MouseEventHandler<HTMLButtonElement>; pinned?: boolean
}) {
  return <Tooltip label={label} side="bottom" align="end" delayMs={500} portal>
    <button type="button" className={pinned ? `${css.iconButton} ${css.pinnedAction}` : css.iconButton}
      aria-label={label} disabled={disabled} data-direct-pinned-action={pinned || undefined} onClick={onClick}>
      <Icon size={14} />
    </button>
  </Tooltip>
}

export function ExternalSessionRow({ node, css, label, compactTime, formatTime, active, liveState, openDirect, updateSession, handoff, rename, confirmDelete, copy, report, moveGroup, t }: Actions & {
  node: DirectNode<SessionSummary>; label: string; compactTime: string; formatTime(at: number): string | undefined
  active: boolean; liveState?: DirectStatus['state']; openDirect(id: string): void; updateSession: SessionMutation
  handoff?(request: HandoffRequest): void; rename(row: SessionSummary): void; confirmDelete(row: SessionSummary): void
  report(text: string, success: boolean): void; moveGroup?(): void
}) {
  const row = node.directChat
  const [open, setOpen] = useState(false)
  const [point, setPoint] = useState<Point | null>(null)
  const [pending, setPending] = useState(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLSpanElement>(null)
  const marquee = useTitleMarquee(titleRef)
  useEffect(() => {
    if (open || rowRef.current?.matches(':hover')) marquee.enter()
    else marquee.leave()
  }, [open, marquee])
  const title = row.title || label
  const origin = row.origin === 'terminal' ? t('sidebar.terminal') : undefined
  const created = sidebarTime(row.createdAt)
  const fullTime = node.updatedAt ? formatTime(node.updatedAt) : undefined
  const canArchive = row.archiveMode !== 'unsupported'
  const isLocalArchive = row.archiveMode === 'local'
  const canDelete = row.actions?.delete === true
  const canRename = row.actions?.rename === true || row.renameMode === 'local'
  const archiveLabel = t(node.archived
    ? (row.archiveMode === 'legacy' ? 'sidebar.restoreLegacy' : isLocalArchive ? 'sidebar.restoreLocal' : 'sidebar.restore')
    : (isLocalArchive ? 'sidebar.archiveLocal' : 'sidebar.archive'))
  const pinLabel = t(node.pinned ? 'sidebar.unpin' : 'sidebar.pin')
  const ArchiveIcon = node.archived ? IconUnarchiveOutlineRegular : IconArchiveOutlineRegular
  const PinIcon = node.pinned ? IconPinFillRegular : IconPinOutlineRegular
  const canFork = row.canFork === true && !node.archived
  const forkReason = t(node.archived ? 'sidebar.forkArchived'
    : row.forkUnavailableReason === 'agy-acp' ? 'sidebar.agyForkUnavailable' : 'sidebar.forkUnavailable')
  const items: Items = [
    ...(!node.archived ? [{ id: 'pin', label: pinLabel, icon: icon(PinIcon), disabled: pending }] : []),
    { id: 'rename', label: t(row.renameMode === 'local' ? 'sidebar.localRename' : 'sidebar.rename'), icon: icon(IconEditOutlineRegular), disabled: pending || !canRename },
    { id: 'fork', label: t('sidebar.fork'), icon: icon(IconBranchOutlineRegular), disabled: pending || !canFork },
    ...(!canFork ? [{ type: 'label' as const, id: 'fork-unavailable', text: forkReason }] : []),
    ...(moveGroup ? [{ id: 'moveGroup', label: t('sidebar.group.move'), icon: icon(IconProjectAddOutlineRegular), disabled: pending }] : []),
    ...(handoff && !node.archived && !row.isChild ? [
      { id: 'handoff', label: t('handoff.menuTitle'), icon: icon(IconRightUpOutlineRegular), disabled: pending },
    ] : []),
    { type: 'separator' as const, id: 'copy-separator' },
    ...(row.resumeCommand ? [{ id: 'resume-command', label: t('sidebar.resumeCommand'), icon: icon(IconCopyOutlineRegular) }] : []),
    { id: 'id', label: t('sidebar.copyId'), icon: icon(IconCopyOutlineRegular) },
    ...(row.cwd ? [{ id: 'path', label: t('sidebar.copyPath'), icon: icon(IconCopyOutlineRegular) }] : []),
    { type: 'separator' as const, id: 'archive-separator' },
    { id: 'archive', label: archiveLabel, disabled: pending || !canArchive, icon: icon(ArchiveIcon) },
    ...(isLocalArchive && !node.archived ? [{ type: 'label' as const, id: 'archive-local-hint', text: t('sidebar.archiveLocalHint') }] : []),
    ...(!canArchive ? [{ type: 'label' as const, id: 'archive-unavailable', text: t('sidebar.archiveUnavailable') }] : []),
    ...(canDelete ? [
      { type: 'separator' as const, id: 'delete-separator' },
      { id: 'delete', label: t('sidebar.delete'), icon: icon(IconTrashOutlineRegular), danger: true, disabled: pending },
    ] : []),
  ]
  const mutate = async (action: Parameters<SessionMutation>[1], data: object, notice?: string) => {
    if (pending) return
    setPending(true)
    try {
      await updateSession(row, action, data)
      if (notice) report(t(notice), true)
    } catch (error) {
      report(error instanceof Error && error.message || t('sidebar.actionFailed'), false)
    } finally {
      setPending(false)
    }
  }
  const select = async (id: string) => {
    if (id === 'resume-command' && row.resumeCommand) return copy(row.resumeCommand)
    if (id === 'id' || id === 'path') return copy(id === 'id' ? row.id : row.cwd)
    if (pending) return
    if (id === 'rename' && canRename) rename(row)
    else if (id === 'moveGroup') moveGroup?.()
    else if (id === 'handoff' && handoff && !node.archived) handoff({
      sourceEngine: row.engine,
      sourceSessionId: row.id,
      sourceTitle: title,
      cwd: row.cwd,
    })
    else if (id === 'delete' && canDelete) confirmDelete(row)
    else if (id === 'archive') await mutate('archive', { archived: !node.archived },
      node.archived ? 'sidebar.restored' : (isLocalArchive ? 'sidebar.archivedLocal' : 'sidebar.archived'))
    else if (id === 'pin' && !node.archived) await mutate('pin', { pinned: !node.pinned })
    else if (id === 'fork' && canFork) await mutate('fork', {}, 'sidebar.forked')
  }
  const activate = () => node.archived ? report(t('sidebar.restoreToOpen'), false) : openDirect(row.id)
  const anchor = <div ref={rowRef} onPointerEnter={marquee.enter} onPointerLeave={() => { if (!open) marquee.leave() }} role="treeitem" tabIndex={0} data-row-key={`session:${node.id}`} data-direct-row=""
    data-dchat-row-state={liveState || undefined}
    className={[css.sessionRow, active && css.selected, node.archived && css.archived, open && css.menuOpen].filter(Boolean).join(' ')}
    aria-selected={active} aria-description={node.archived ? t('sidebar.restoreToOpen') : undefined}
    onClick={activate} onKeyDown={event => {
      if (event.currentTarget !== event.target || (event.key !== 'Enter' && event.key !== ' ')
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      event.preventDefault()
      activate()
    }} onContextMenu={event => {
      event.preventDefault()
      event.stopPropagation()
      setPoint({ x: event.clientX, y: event.clientY })
      setOpen(true)
    }}>
    <span className={`${css.slot} dchat-sidebar-slot`} aria-hidden="true">
      <EngineLogo engine={row.engine} label={label} size={14} />
    </span>
    <span ref={titleRef} className={css.title} onDoubleClick={event => {
      event.stopPropagation()
      if (!pending && canRename) rename(row)
    }}>{title}</span>
    <span className={css.rowResting}>
      {fullTime && <time className={`${css.time} ${css.timestamp}`} dateTime={new Date(node.updatedAt).toISOString()} title={fullTime}>
        {compactTime}
      </time>}
      {node.pinned && <span className={css.pinIndicator} role="img" title={t('sidebar.pinned')} aria-label={t('sidebar.pinned')}>
        <IconPinFillRegular size={14} />
      </span>}
    </span>
    <span className={css.rowActions} onClick={event => event.stopPropagation()}>
      <MoreMenu name={title} css={css} open={open} setOpen={setOpen} point={point} setPoint={setPoint} items={items}
        select={id => { void select(id) }} t={t} />
      <span className={css.rowQuickActions} data-direct-quick-actions="">
        {canArchive && <QuickAction css={css} label={archiveLabel} Icon={ArchiveIcon} disabled={pending} onClick={() => { void select('archive') }} />}
        {!node.archived && <QuickAction css={css} label={pinLabel} Icon={PinIcon} disabled={pending} pinned={node.pinned}
          onClick={() => { void select('pin') }} />}
      </span>
    </span>
  </div>
  return <HoverCard anchor={anchor} openDelayMs={800} grouped disabled={open} copyText={title} copyLabel={t('copy')}
    copiedLabel={t('sidebar.copied')} content={<div className={css.hoverContent}>
      <div className={css.hoverTitle}>{title}</div>
      {row.cwd && <div className={css.hoverPath}>{row.cwd}</div>}
      <div className={css.hoverTime}>{origin ? `${label} · ${origin}` : label}</div>
      {fullTime && <div className={css.hoverTime}>{t('sidebar.updatedAt', { date: fullTime })}</div>}
      {created > 0 && <div className={css.hoverTime}>{t('sidebar.createdAt', { date: formatTime(created) ?? '' })}</div>}
      {liveState && <div className={css.hoverStatus}>
        <StateDot state={liveState === 'running' ? 'ongoing' : liveState === 'attention' ? 'warning' : liveState === 'error' ? 'error' : 'done'} />
        <span>{t(`sidebar.status.${liveState}`)}</span>
      </div>}
    </div>} />
}
