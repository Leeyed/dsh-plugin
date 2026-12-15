import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Modal, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { archivedSessions } from './archive-settings.mts'
import { deleteSession, sessionAction } from './chat-api.mts'
import { engineLabel } from './engine-catalog.mts'

type ArchiveRow = {
  id: string; engine: string; title?: string; cwd?: string; archived?: boolean
  updatedAt?: string | number; createdAt?: string | number; archiveMode?: string
  canNativeArchive?: boolean; actions?: { delete?: boolean }
}
type Store<Snapshot> = { subscribe(listener: () => void): () => void; getSnapshot(): Snapshot }
type Props = {
  embedded?: boolean
  history: Store<{ byCwd: ReadonlyMap<string, readonly ArchiveRow[]>; pending: boolean; error: boolean }> & {
    refresh(): unknown; remove?(ids: ReadonlySet<string>): void
  }
  engineSource: Store<{ engines: readonly { id: string; label?: string }[] }>
  navigation?: { forget?(ids: ReadonlySet<string>, row: ArchiveRow): void } | null
  t(key: string, values?: Record<string, string>): string
}
type ArchiveNotice = { name: string; success: boolean; key: keyof typeof archiveSettingsCopy.en }

export const archiveSettingsCopy = {
  en: {
    'archiveSettings.title': 'CLI session archive',
    'archiveSettings.note': 'Codex and Antigravity sync with their native CLI archive. Claude Code has no native archive, so archiving only hides those sessions locally in DSH without modifying local Claude CLI history.',
    'archiveSettings.convert': 'Archive in CLI',
    'archiveSettings.converted': 'Archived {name} in its CLI.',
    'archiveSettings.convertFailed': 'Could not archive {name} in its CLI.',
    'archiveSettings.loading': 'Loading archived CLI sessions…',
    'archiveSettings.empty': 'No archived CLI sessions.',
    'archiveSettings.loadFailed': 'Could not load the CLI session archive.',
    'archiveSettings.retry': 'Retry',
    'archiveSettings.restore': 'Restore',
    'archiveSettings.restoreNamed': 'Restore {name}',
    'archiveSettings.restoring': 'Restoring…',
    'archiveSettings.restored': 'Restored {name}.',
    'archiveSettings.restoreFailed': 'Could not restore {name}.',
    'archiveSettings.delete': 'Delete',
    'archiveSettings.deleteNamed': 'Delete {name}',
    'archiveSettings.deleteTitle': 'Delete conversation?',
    'archiveSettings.deleteDescription': 'Permanently delete "{name}" and its local CLI session data? This cannot be undone.',
    'archiveSettings.confirmDelete': 'Delete',
    'archiveSettings.deleting': 'Deleting…',
    'archiveSettings.deleted': 'Deleted {name}.',
    'archiveSettings.deleteFailed': 'Could not delete {name}.',
    'archiveSettings.local': 'DSH local only',
    'archiveSettings.legacy': 'Old DSH archive',
    'archiveSettings.unavailable': 'Restore unavailable',
  },
  zh: {
    'archiveSettings.title': 'CLI 会话归档',
    'archiveSettings.note': 'Codex 与 Antigravity 会同步写入各自的 CLI 原生归档；Claude Code 不支持原生归档，归档仅在 DSH 本地隐藏，不会修改本机 Claude CLI 历史。',
    'archiveSettings.convert': '转为原生归档',
    'archiveSettings.converted': '已将 {name} 转为原生归档。',
    'archiveSettings.convertFailed': '无法将 {name} 转为原生归档。',
    'archiveSettings.loading': '正在加载已归档的 CLI 会话…',
    'archiveSettings.empty': '暂无已归档的 CLI 会话。',
    'archiveSettings.loadFailed': '无法加载 CLI 会话归档。',
    'archiveSettings.retry': '重试',
    'archiveSettings.restore': '恢复',
    'archiveSettings.restoreNamed': '恢复 {name}',
    'archiveSettings.restoring': '正在恢复…',
    'archiveSettings.restored': '已恢复 {name}。',
    'archiveSettings.restoreFailed': '无法恢复 {name}。',
    'archiveSettings.delete': '删除',
    'archiveSettings.deleteNamed': '删除 {name}',
    'archiveSettings.deleteTitle': '删除会话？',
    'archiveSettings.deleteDescription': '确定永久删除“{name}”及其本机 CLI 会话数据吗？此操作无法撤销。',
    'archiveSettings.confirmDelete': '确认删除',
    'archiveSettings.deleting': '正在删除…',
    'archiveSettings.deleted': '已删除 {name}。',
    'archiveSettings.deleteFailed': '无法删除 {name}。',
    'archiveSettings.local': '仅 DSH 本地',
    'archiveSettings.legacy': '旧版 DSH 归档',
    'archiveSettings.unavailable': '无法恢复',
  },
}

export function ArchiveSettings({ embedded = false, history, engineSource, navigation, t }: Props) {
  const { byCwd, pending, error } = useSyncExternalStore(history.subscribe, history.getSnapshot)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const rows = useMemo(() => archivedSessions(byCwd), [byCwd])
  const heading = useRef<HTMLHeadingElement>(null)
  const headingId = useId()
  const restoringId = useRef<string | null>(null)
  const deletingRef = useRef(false)
  const [restoring, setRestoring] = useState<{ id: string; archived: boolean } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<{ row: ArchiveRow; name: string } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [notice, setNotice] = useState<ArchiveNotice | null>(null)
  const busy = restoring !== null || deleting

  useEffect(() => {
    if (!history.getSnapshot().pending) void history.refresh()
  }, [history])

  async function changeArchive(row: ArchiveRow, name: string, button: HTMLButtonElement, archived: boolean) {
    if (restoringId.current !== null || deletingRef.current) return
    restoringId.current = row.id
    setRestoring({ id: row.id, archived })
    setNotice(null)
    const wasFocused = document.activeElement === button
    try {
      await sessionAction(row.id, 'archive', { archived })
      if (wasFocused && (document.activeElement === button || document.activeElement === document.body)) {
        heading.current?.focus({ preventScroll: true })
      }
      setNotice({ name, success: true, key: archived ? 'archiveSettings.converted' : 'archiveSettings.restored' })
      await history.refresh()
    } catch {
      setNotice({ name, success: false, key: archived ? 'archiveSettings.convertFailed' : 'archiveSettings.restoreFailed' })
    } finally {
      restoringId.current = null
      setRestoring(null)
    }
  }

  function dismissDelete() {
    if (deletingRef.current) return
    setPendingDelete(null)
    setDeleteError('')
  }

  async function confirmDelete() {
    if (!pendingDelete || deletingRef.current || restoringId.current !== null) return
    const target = pendingDelete
    deletingRef.current = true
    setDeleting(true)
    setDeleteError('')
    setNotice(null)
    try {
      const { deletedIds }: { deletedIds: readonly string[] } = await deleteSession(target.row.id)
      const removed = new Set(deletedIds)
      history.remove?.(removed)
      navigation?.forget?.(removed, target.row)
      setPendingDelete(null)
      setNotice({ name: target.name, success: true, key: 'archiveSettings.deleted' })
      void history.refresh()
    } catch (reason) {
      const message = typeof reason === 'object' && reason !== null && 'message' in reason && typeof reason.message === 'string' ? reason.message : undefined
      setDeleteError(message || t('archiveSettings.deleteFailed', { name: target.name }))
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
  }

  return <section className="dchat-archive-settings" aria-labelledby={embedded ? undefined : headingId}>
    {!embedded && <h2 ref={heading} id={headingId} tabIndex={-1}>{t('archiveSettings.title')}</h2>}
    <p className="dchat-archive-note">{t('archiveSettings.note')}</p>
    {error && <div className="dchat-archive-load-error">
      <span role="alert">{t('archiveSettings.loadFailed')}</span>
      <Button variant="outline" size="sm" onClick={() => void history.refresh()}>{t('archiveSettings.retry')}</Button>
    </div>}
    {notice && <p role={notice.success ? 'status' : 'alert'}
      className={notice.success ? 'dchat-settings-notice' : 'dchat-settings-notice dchat-archive-error'}
      data-tone={notice.success ? 'info' : 'error'}>
      {t(notice.key, { name: notice.name })}
    </p>}
    {rows.length > 0 ? <ul className="dchat-archive-rows">
      {rows.map(row => {
        const engine: string = engineLabel(engines, row.engine)
        const name = row.title || row.id
        const canRestore = row.archiveMode === 'native' || row.archiveMode === 'local' || row.archiveMode === 'legacy'
        const canDelete = row.actions?.delete === true
        return <li className="dchat-archive-row" key={row.id}>
          <div className="dchat-archive-detail">
            <span className="dchat-archive-title" title={name}>{name}</span>
            <div className="dchat-archive-meta">
              <span className="dchat-archive-engine">{engine}</span>
              {row.archiveMode === 'local' && <Tag tone="neutral">{t('archiveSettings.local')}</Tag>}
              {row.archiveMode === 'legacy' && <Tag tone="neutral">{t('archiveSettings.legacy')}</Tag>}
              {row.cwd && <span className="dchat-archive-path" title={row.cwd}>{row.cwd}</span>}
            </div>
          </div>
          <div className="dchat-archive-actions">
            {row.archiveMode === 'legacy' && row.canNativeArchive && <Button variant="outline" size="sm" disabled={busy}
              onClick={event => void changeArchive(row, name, event.currentTarget, true)}>{t('archiveSettings.convert')}</Button>}
            {canRestore ? <Button variant="outline" size="sm"
              aria-label={t('archiveSettings.restoreNamed', { name })} aria-disabled={busy || undefined}
              onClick={event => void changeArchive(row, name, event.currentTarget, false)}>
              {t(restoring?.id === row.id && !restoring.archived ? 'archiveSettings.restoring' : 'archiveSettings.restore')}
            </Button> : <span className="dchat-archive-unavailable">{t('archiveSettings.unavailable')}</span>}
            {canDelete && <Button variant="outline" size="sm" className="dchat-profile-danger"
              aria-label={t('archiveSettings.deleteNamed', { name })} disabled={busy}
              onClick={() => { setDeleteError(''); setPendingDelete({ row, name }) }}>
              {t('archiveSettings.delete')}
            </Button>}
          </div>
        </li>
      })}
    </ul> : !error && <p role="status">{t(pending ? 'archiveSettings.loading' : 'archiveSettings.empty')}</p>}
    {pendingDelete && <Modal open
      title={t('archiveSettings.deleteTitle')}
      description={t('archiveSettings.deleteDescription', { name: pendingDelete.name })}
      className="dchat-sidebar-delete-dialog"
      contentClassName="dchat-sidebar-delete-content"
      closeLabel={t('close')}
      onClose={dismissDelete}
      footer={<div className="dchat-sidebar-delete-actions">
        <Button variant="outline" data-modal-autofocus disabled={deleting} onClick={dismissDelete}>{t('cancel')}</Button>
        <Button variant="outline" className="dchat-sidebar-delete-action" disabled={deleting}
          onClick={() => void confirmDelete()}>{t('archiveSettings.confirmDelete')}</Button>
      </div>}>
      {deleting && <div className="dchat-sidebar-delete-status" role="status">{t('archiveSettings.deleting')}</div>}
      {deleteError && <div className="dchat-sidebar-dialog-error" role="alert">{deleteError}</div>}
    </Modal>}
  </section>
}
