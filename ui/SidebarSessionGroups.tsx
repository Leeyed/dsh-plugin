import { useId, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react'
import {
  Button, IconEditOutlineRegular, IconEllipsisOutlineRegular, IconFlatListOutlineRegular, IconNewChatOutlineRegular,
  IconChecklistOutlineRegular, IconTrashOutlineRegular, IconProjectAddOutlineRegular, IconTriangleRightFillRegular, Menu, Modal, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { createSidebarHistory, sessionGroupCandidates } from './sidebar-history.mts'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'

type Translate = (key: string, values?: Record<string, string>) => string
type GroupChange = Parameters<ReturnType<typeof createSidebarHistory>['changeGroup']>[0]
type Move = Extract<GroupChange, { action: 'move' }>
type GroupName = { id: string; name: string }
type Group = GroupName & { cwd: string }
type GroupAction = 'members' | 'rename' | 'remove'
type Candidate = ReturnType<typeof sessionGroupCandidates>[number]
type WorkspaceAccess = (workspaceId: WorkspaceId, action: 'session/create') => boolean
type Section = Group & { workspaceId?: WorkspaceId; liveState?: string; expanded: boolean; containsCurrent: boolean; count: number }
type RowCss = Record<'projectRow' | 'menuOpen' | 'slot' | 'folder' | 'folderActive' | 'chevron' | 'arrow' | 'arrowOpen' | 'title' | 'rowActions' | 'iconButton', string>
type DialogTarget =
  | { action: 'create'; cwd: string; workspaceName?: string; group?: never; currentId?: never }
  | { action: 'move'; cwd: string; kind: Move['kind']; sessionId: string; currentId?: string | null; group?: never }
  | { action: 'rename' | 'remove'; group: Group; currentId?: never }

function errorMessage(reason: unknown): string | undefined {
  return typeof reason === 'object' && reason !== null && 'message' in reason && typeof reason.message === 'string' ? reason.message : undefined
}

export const sessionGroupCopy = {
  en: {
    'sidebar.group.create': 'New session group',
    'sidebar.group.type': 'Group',
    'sidebar.group.workspace': 'Workspace: {name}',
    'sidebar.group.add': 'Add existing sessions',
    'sidebar.group.manage': 'Manage group sessions',
    'sidebar.group.search': 'Search sessions',
    'sidebar.group.noMatches': 'No matching sessions',
    'sidebar.group.done': 'Done',
    'sidebar.group.rename': 'Rename group',
    'sidebar.group.remove': 'Disband group',
    'sidebar.group.confirmRemove': 'Disband this group?',
    'sidebar.group.removeDescription': 'Sessions in “{name}” will return to the ungrouped list. No sessions will be deleted.',
    'sidebar.group.name': 'Group name',
    'sidebar.group.move': 'Move to group…',
    'sidebar.group.moveTitle': 'Move session to group',
    'sidebar.group.destination': 'Destination',
    'sidebar.group.ungrouped': 'Ungrouped',
    'sidebar.group.save': 'Save',
    'sidebar.group.saveMove': 'Move',
    'sidebar.group.saveCreate': 'Create',
    'sidebar.group.failed': 'Could not update the session group.',
    'sidebar.group.loadFailed': 'Could not load session groups. Refresh to try again.',
  },
  zh: {
    'sidebar.group.create': '新建会话组',
    'sidebar.group.type': '会话组',
    'sidebar.group.workspace': '工作区：{name}',
    'sidebar.group.add': '添加已有会话',
    'sidebar.group.manage': '管理组内会话',
    'sidebar.group.search': '搜索会话',
    'sidebar.group.noMatches': '没有匹配的会话',
    'sidebar.group.done': '完成',
    'sidebar.group.rename': '重命名会话组',
    'sidebar.group.remove': '解散会话组',
    'sidebar.group.confirmRemove': '解散这个会话组？',
    'sidebar.group.removeDescription': '「{name}」中的会话将回到未分组列表，不会删除任何会话。',
    'sidebar.group.name': '会话组名称',
    'sidebar.group.move': '移动到会话组…',
    'sidebar.group.moveTitle': '移动会话到组',
    'sidebar.group.destination': '目标会话组',
    'sidebar.group.ungrouped': '未分组',
    'sidebar.group.save': '保存',
    'sidebar.group.saveMove': '移动',
    'sidebar.group.saveCreate': '创建',
    'sidebar.group.failed': '无法更新会话组。',
    'sidebar.group.loadFailed': '无法加载会话组。点击刷新重试。',
  },
}

export function SessionGroupAction({ Icon, label, onClick, className, disabled }: {
  Icon: typeof IconNewChatOutlineRegular; label: string; onClick(): void; className?: string; disabled?: boolean
}) {
  return <Tooltip label={label} side="bottom" align="end" delayMs={500} portal>
    <button type="button" className={`${className} dchat-session-group-action`} aria-label={label} disabled={disabled}
      onClick={event => { event.stopPropagation(); onClick() }}>
      <Icon size={14} />
    </button>
  </Tooltip>
}

function WorkspaceCreateAccess({workspaceId, useWorkspaceAccess, children}: {
  workspaceId: WorkspaceId; useWorkspaceAccess: WorkspaceAccess; children: ReactNode
}) {
  return useWorkspaceAccess(workspaceId, 'session/create') ? children : null
}

export function SessionGroupSection({ group, css, children, toggle, edit, start, revealRef, useWorkspaceAccess, t }: {
  group: Section; css: RowCss; children: ReactNode; toggle(): void; edit(target: { action: GroupAction; group: Section }): void
  start(): unknown; revealRef?: Ref<HTMLButtonElement>; useWorkspaceAccess: WorkspaceAccess; t: Translate
}) {
  const [open, setOpen] = useState(false)
  const [starting, setStarting] = useState(false)
  const nameId = useId()
  const rowsId = useId()
  const label = t('sidebar.moreActions', { name: group.name })
  const select = (action: GroupAction) => { setOpen(false); edit({ action, group }) }
  const newSession = <SessionGroupAction Icon={IconNewChatOutlineRegular} className={css.iconButton}
    label={t('sidebar.newSession')} disabled={starting} onClick={async () => {
      setStarting(true)
      try { await start() } finally { setStarting(false) }
    }} />
  return <div role="treeitem" aria-labelledby={nameId} aria-expanded={group.expanded} aria-controls={group.expanded ? rowsId : undefined}
    className="dchat-session-group" data-session-group="">
    <div className={`${css.projectRow} dchat-session-group-heading${open ? ` ${css.menuOpen}` : ''}`} data-row-key={`session-group:${group.id}`}
      data-dchat-row-state={group.liveState} data-expanded={group.expanded}>
      <button ref={revealRef} type="button" className="dchat-session-group-toggle" onClick={toggle}
        aria-expanded={group.expanded} aria-controls={group.expanded ? rowsId : undefined}>
        <span className={`${css.slot} ${css.folder}${group.containsCurrent ? ` ${css.folderActive}` : ''}`} aria-hidden="true"><IconFlatListOutlineRegular /></span>
        <span className={`${css.slot} ${css.chevron}`} aria-hidden="true"><IconTriangleRightFillRegular className={`${css.arrow}${group.expanded ? ` ${css.arrowOpen}` : ''}`} /></span>
        <span id={nameId} className={css.title} title={group.name}>{group.name}</span>
        <span className="dchat-session-group-count" aria-hidden="true">{t('sidebar.group.type')} · {group.count}</span>
      </button>
      <span className={css.rowActions} data-dchat-group-actions="">
      <Menu open={open} portal dense autoFocus align="end" onClose={() => setOpen(false)}
        items={[
          { id: 'members', label: t('sidebar.group.manage'), icon: <IconChecklistOutlineRegular size={16} /> },
          { type: 'separator', id: 'settings' },
          { id: 'rename', label: t('sidebar.group.rename'), icon: <IconEditOutlineRegular size={16} /> },
          { id: 'remove', label: t('sidebar.group.remove'), icon: <IconTrashOutlineRegular size={16} /> },
        ]}
        onSelect={id => { if (id === 'members' || id === 'rename' || id === 'remove') select(id) }}
        anchor={<button type="button" className={css.iconButton} aria-label={label} title={label}
          aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(previous => !previous)}>
          <IconEllipsisOutlineRegular size={16} />
        </button>} />
      {group.workspaceId === undefined ? newSession : <WorkspaceCreateAccess workspaceId={group.workspaceId} useWorkspaceAccess={useWorkspaceAccess}>{newSession}</WorkspaceCreateAccess>}
      </span>
    </div>
    {group.expanded && <div id={rowsId} role="group" className="dchat-session-group-members">
      {group.count ? children : <div className="dchat-session-group-empty" data-row-key={`session-group-empty:${group.id}`}>
        <button type="button" onClick={() => select('members')}>{t('sidebar.group.add')}</button>
      </div>}
    </div>}
  </div>
}

export function SessionGroupDialog({ target, groups, save, close, t }: {
  target: DialogTarget; groups: readonly GroupName[]; save(change: GroupChange): unknown; close(): void; t: Translate
}) {
  const { action, group } = target
  const [name, setName] = useState(group?.name ?? '')
  const [destination, setDestination] = useState(target.currentId ?? '')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const busy = useRef(false)
  const composing = useRef(false)
  const naming = action === 'create' || action === 'rename'
  const moving = action === 'move'
  const unchanged = moving && destination === (target.currentId ?? '')
  const invalidDestination = moving && Boolean(destination) && !groups.some(item => item.id === destination)
  const disabled = pending || (naming && !name.trim()) || unchanged || invalidDestination
  const dismiss = () => { if (!busy.current) close() }
  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (disabled || busy.current || composing.current) return
    busy.current = true
    setPending(true)
    setError('')
    try {
      if (moving) await save({action, cwd:target.cwd, kind:target.kind, sessionId:target.sessionId, groupId:destination || null})
      else if (action === 'create') await save({action, cwd:target.cwd, name:name.trim()})
      else if (action === 'rename') await save({action, groupId:group.id, name:name.trim()})
      else await save({action, groupId:group.id})
      close()
    } catch (reason) {
      setError(errorMessage(reason) || t('sidebar.group.failed'))
      busy.current = false
      setPending(false)
    }
  }
  const keys = {
    create: ['create', 'saveCreate'], rename: ['rename', 'save'], remove: ['confirmRemove', 'remove'], move: ['moveTitle', 'saveMove'],
  }[action]
  const formId = useId()
  return <Modal open title={t(`sidebar.group.${keys[0]}`)} closeLabel={t('close')} onClose={dismiss}
    description={action === 'remove' ? t('sidebar.group.removeDescription', { name: group.name }) : action === 'create' ? t('sidebar.group.workspace', {name: target.workspaceName || target.cwd}) : undefined}
    className="dchat-sidebar-delete-dialog" footer={<>
      <Button variant="outline" data-modal-autofocus={action === 'remove' ? '' : undefined} disabled={pending} onClick={dismiss}>{t('cancel')}</Button>
      <Button type="submit" form={formId} variant="primary" disabled={disabled}>{t(`sidebar.group.${keys[1]}`)}</Button>
    </>}>
    <form id={formId} onSubmit={confirm}>
      {action === 'create' && target.workspaceName && target.workspaceName !== target.cwd && <div className="dchat-session-group-path" dir="auto">{target.cwd}</div>}
      {naming && <input type="text" className="dchat-sidebar-rename-input" data-modal-autofocus maxLength={80}
        aria-label={t('sidebar.group.name')} placeholder={t('sidebar.group.name')} value={name} disabled={pending}
        onChange={event => setName(event.currentTarget.value)} onFocus={event => event.currentTarget.select()}
        onCompositionStart={() => { composing.current = true }} onCompositionEnd={() => { composing.current = false }}
        onKeyDown={event => {
          if (event.key === 'Enter' && (composing.current || event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault()
        }} />}
      {moving && <select className="dchat-sidebar-rename-input dchat-session-group-select" data-modal-autofocus
        aria-label={t('sidebar.group.destination')} value={destination} disabled={pending} onChange={event => setDestination(event.currentTarget.value)}>
        <option value="">{t('sidebar.group.ungrouped')}</option>
        {groups.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>}
      {error && <div className="dchat-sidebar-dialog-error" role="alert">{error}</div>}
    </form>
  </Modal>
}

export function SessionGroupMembers({ group, candidates, change, close, t }: {
  group: Group; candidates: readonly Candidate[]; change(input: Move): unknown; close(): void; t: Translate
}) {
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState<(Pick<Candidate, 'id' | 'kind'> & { checked: boolean }) | null>(null)
  const [error, setError] = useState('')
  const busy = useRef(false)
  const rows = candidates.filter(row => [row.title, row.engine, row.groupName, row.id].some(value => value?.toLowerCase().includes(query.trim().toLowerCase())))
  const dismiss = () => { if (!busy.current) close() }
  async function toggle(row: Candidate) {
    if (busy.current) return
    const checked = row.groupId !== group.id
    busy.current = true; setPending({id:row.id, kind:row.kind, checked}); setError('')
    try { await change({action: 'move', cwd: group.cwd, kind: row.kind, sessionId: row.id, groupId: checked ? group.id : null}) }
    catch (reason) { setError(errorMessage(reason) || t('sidebar.group.failed')) }
    finally { busy.current = false; setPending(null) }
  }
  return <Modal open title={t('sidebar.group.manage')} description={group.name} closeLabel={t('close')} onClose={dismiss}
    footer={<Button variant="primary" disabled={!!pending} onClick={dismiss}>{t('sidebar.group.done')}</Button>}>
    <input type="search" className="dchat-sidebar-rename-input" data-modal-autofocus value={query} onChange={event => setQuery(event.target.value)}
      aria-label={t('sidebar.group.search')} placeholder={t('sidebar.group.search')} />
    <div className="dchat-session-group-picker" aria-busy={!!pending}>
      {rows.map(row => <label key={`${row.kind}:${row.id}`}>
        <input type="checkbox" checked={pending?.id === row.id && pending.kind === row.kind ? pending.checked : row.groupId === group.id} disabled={!!pending} onChange={() => void toggle(row)} />
        <span><span>{row.title || row.id}</span><small>{row.engine} · {row.groupName || t('sidebar.group.ungrouped')}</small></span>
      </label>)}
      {!rows.length && <p>{t('sidebar.group.noMatches')}</p>}
    </div>
    {error && <div className="dchat-sidebar-dialog-error" role="alert">{error}</div>}
  </Modal>
}

export function CreateSessionGroupAction({ className, onClick, t }: { className?: string; onClick(): void; t: Translate }) {
  return <SessionGroupAction Icon={IconProjectAddOutlineRegular} label={t('sidebar.group.create')} className={className} onClick={onClick} />
}
