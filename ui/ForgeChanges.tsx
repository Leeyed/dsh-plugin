import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ComponentProps, type CSSProperties, type KeyboardEvent } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconChevronsUpDownOutlineRegular, IconCompareSplitOutlineRegular,
  IconListPenOutlineRegular, IconNowrapFillRegular, IconWorkspaceTreeOutlineRegular, IconWrapFillRegular,
  Menu, PathLabel, StateDot, Tooltip, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { ForgeDiffFile, ForgeLocalDiff } from '@deepseek-ai/dsh-experimental-client-ui-forge/types'
import { ChangedFilesMenu, type ChangedFilesProps, type ChangedFilesState } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/ChangedFiles.tsx'
import { Counts, DiffFile, type DiffFileAction, type DiffFileHandlers, type DiffFileText } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/DiffFile.tsx'
import { FileTreePane, type FileTreePosition } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/FileTreePane.tsx'
import { RefreshGlyph } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/RefreshGlyph.tsx'
import { HideTestsSwitch, LensControl, LensMenu, ViewedProgress, type LensProps } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/ReviewControls.tsx'
import type { ReviewActions } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/ReviewComposer.tsx'
import { ReviewThread, useFileReview } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/ReviewThread.tsx'
import { ViewOptionsMenu } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/ViewOptionsMenu.tsx'
import { drawnLines, matchesHunks, textLines } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/diff-rows.ts'
import { changedFileTree, filesInTreeOrder } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/file-tree.ts'
import { en, zh } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/locales.ts'
import { formatReviewComment, type ReviewSource } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/review.ts'
import { SectionReach } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/section-reach.ts'
import { observeToolbarFold } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/toolbar-fold.ts'
import { ViewedFiles, viewedStateOf } from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/viewed-files.ts'
import css from '@deepseek-ai/dsh-experimental-client-ui-forge/src/client/ChangesTab.module.css'
import { changesStatus, readForgeDiff, readForgeDiffText, type LocalDiffScope } from './forge-changes-data.mts'
import { ForgeChangesReview } from './forge-changes-review.mts'
import { createForgeReviewDrafts, localDiffScopes } from './forge-review-drafts.mts'
import type { createWorkspaceDiffController } from './workspace-diff-view.mts'

type WorkspaceController = ReturnType<typeof createWorkspaceDiffController>
type ForgeKey = Parameters<ChangedFilesProps['t']>[0] | keyof typeof forgeCopy.en
export type ForgeChangesTranslate = Translate<ForgeKey>
export type ForgeChangesProps = {
  target: Pick<NonNullable<ReturnType<WorkspaceController['getSnapshot']>['target']>, 'id' | 'cwd'> | null
  controller: Pick<WorkspaceController, 'openFile'>
  onQuote: (format: Parameters<WorkspaceController['addReviewToInput']>[1]) => boolean
  t: ForgeChangesTranslate
}
type LoadedDiff = { scope: LocalDiffScope; revision: number; value: ForgeLocalDiff | null; error: ForgeKey | null }
type Gap = { text: DiffFileText; open: ReadonlySet<number> }
type Drafts = ReturnType<typeof createForgeReviewDrafts>
type ChangesBodyProps = Pick<ForgeChangesProps, 'onQuote' | 't'> & {
  id?: string; scope: LocalDiffScope; setScope: (scope: LocalDiffScope) => void; current: LoadedDiff | null
  reading: boolean; refresh: () => void; available: boolean; viewedFiles: ViewedFiles; drafts: Drafts | null; openFile: (path: string) => void
}

const emptyFiles: readonly ForgeDiffFile[] = []
const noGaps: ReadonlySet<number> = new Set()
const noContext: ReadonlyMap<string, Gap> = new Map()
const emptyDraftState: Pick<ReturnType<Drafts['getSnapshot']>, 'threads' | 'error'> = { threads: [], error: null }
const noDraftSubscription = () => () => {}
const readEmptyDrafts = () => emptyDraftState
const initialTree: ChangedFilesState = { query: '', collapsed: {}, selected: null }
const largeFileLines = 1000
const initiallyOpenLines = 5000

export const forgeCopy = {
  en: { ...en, 'direct.chooseWorkspace': 'Choose a workspace or open a conversation to view local changes.',
    'direct.contextFailed': 'Could not load unchanged lines.', 'direct.contextTooLarge': 'The unchanged lines exceed the display limit.',
    'direct.copyFailed': 'Could not copy the path.', 'review.publish': 'Save draft', 'review.publishing': 'Saving draft…',
    'review.browserDraft': 'Local draft', 'review.unknown': 'Could not save the review draft.' },
  zh: { ...zh, 'direct.chooseWorkspace': '选择工作目录或打开会话后，可查看本地变更。',
    'direct.contextFailed': '无法读取未改动的行。', 'direct.contextTooLarge': '未改动的行超出显示上限。',
    'direct.copyFailed': '无法复制路径。', 'review.publish': '保存草稿', 'review.publishing': '正在保存草稿…',
    'review.browserDraft': '本地草稿', 'review.unknown': '无法保存评审草稿。' },
}

function ScopeMenu({ scope, choose, available, t }: {
  scope: LocalDiffScope; choose: (scope: LocalDiffScope) => void; available: boolean; t: ForgeChangesTranslate
}) {
  const [open, setOpen] = useState(false)
  return <Menu open={open} portal dense autoFocus selectedId={scope}
    items={localDiffScopes.map(id => ({ id, label: t(`diff.scope.${id}`) }))}
    onClose={() => setOpen(false)} onSelect={id => {
      setOpen(false)
      const selected = localDiffScopes.find(scope => scope === id)
      if (selected) choose(selected)
    }}
    anchor={<button type="button" className={css.select} disabled={!available} aria-haspopup="menu"
      aria-expanded={open} data-forge-scope={scope} onClick={() => setOpen(value => !value)}>
      {t(`diff.scope.${scope}`)}<IconChevronDownOutlineRegular size={12} />
    </button>} />
}

export function ForgeChanges({ target, controller, onQuote, t }: ForgeChangesProps) {
  const [scope, setScope] = useState<LocalDiffScope>('uncommitted')
  const [revision, setRevision] = useState(0)
  const [loaded, setLoaded] = useState<LoadedDiff | null>(null)
  const { id, cwd } = target ?? {}
  const available = Boolean(id && cwd)
  const current = loaded?.scope === scope ? loaded : null
  const reading = available && current?.revision !== revision
  const refresh = () => setRevision(value => value + 1)

  useEffect(() => {
    if (!available || id === undefined) return
    const request = new AbortController()
    readForgeDiff(id, scope, request.signal).then(value => {
      if (!request.signal.aborted) setLoaded({ scope, revision, value, error: null })
    }).catch(error => {
      if (request.signal.aborted) return
      const status = changesStatus(error)
      const notice = status === 422 ? 'checkout.none' : status === 413 ? 'diff.tooLarge' : 'diff.error'
      setLoaded(previous => ({ scope, revision, value: previous?.scope === scope ? previous.value : null, error: notice }))
    })
    return () => request.abort()
  }, [id, cwd, available, scope, revision])

  const [viewedFiles] = useState(() => new ViewedFiles(JSON.stringify([id, cwd])))
  const [drafts] = useState(() => target ? createForgeReviewDrafts(target.id, target.cwd) : null)
  return <div className={css.root} data-forge-changes="local" data-dchat-forge-changes="">
    <div className={css.header}>
      <IconListPenOutlineRegular size={16} className={css.headerIcon} />
      <span className={css.headerTitle}>{t('changes.local.title')}</span>
      {cwd && <PathLabel path={cwd} className="dchat-diff-workspace" />}
    </div>
    <ChangesBody key={scope} {...{ id, scope, setScope, current, reading, refresh, available, viewedFiles, drafts, onQuote, t }}
      openFile={path => { if (id !== undefined) controller.openFile(id, { path }) }} />
  </div>
}

function MissingFileDrafts({ path, review, t }: { path: string; review: ReviewActions; t: ForgeChangesTranslate }) {
  const { threads, locked } = useFileReview(review, path)
  return <section className={css.file}>
    <div className={css.fileHeader}><strong className={css.fileTitle}>{path}</strong></div>
    {threads.map(thread => <ReviewThread key={thread.key} thread={thread} actions={review} locked={locked} outdated t={t} />)}
  </section>
}

function ChangesBody({ id, scope, setScope, current, reading, refresh, available, viewedFiles, drafts, onQuote, openFile, t }: ChangesBodyProps) {
  const data = current?.value ?? null
  const [lens, setLens] = useState<LensProps['lens']>('all')
  const [hideTests, setHideTests] = useState(false)
  const [split, setSplit] = useState(true)
  const [wrap, setWrap] = useState(true)
  const [treeState, setTreeState] = useState(initialTree)
  const [treePosition, setTreePosition] = useState<FileTreePosition>('left')
  const [treeWidth, setTreeWidth] = useState(240)
  const [chosen, setChosen] = useState(() => new Map<string, boolean>())
  const [revealed, setRevealed] = useState(() => new Set<string>())
  const [wanted, setWanted] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ key: ForgeKey } | null>(null)
  const [expandedContext, setExpandedContext] = useState<{ owner: ForgeLocalDiff | null; entries: Map<string, Gap> } | null>(null)
  const treeId = useId()
  const toolbar = useRef<HTMLDivElement>(null)
  const viewport = useRef<HTMLDivElement | null>(null)
  const sections = useRef(new Map<string, HTMLElement>())
  const contextRequests = useRef(new Map<string, AbortController>())
  const [reach] = useState(() => new SectionReach())
  const attachViewport = useCallback((node: HTMLDivElement | null) => { viewport.current = node; reach.attach(node) }, [reach])

  const source = useMemo<ReviewSource>(() => ({ kind: 'local', scope, base: null, baseRef: null, commits: null }), [scope])
  const marksKey = JSON.stringify(['local', scope, null, null])
  const marks = useSyncExternalStore(viewedFiles.subscribe, () => viewedFiles.marksOf(marksKey))
  const draftState = useSyncExternalStore(drafts?.subscribe ?? noDraftSubscription, drafts?.getSnapshot ?? readEmptyDrafts)
  const records = useMemo(() => drafts ? new ForgeChangesReview(drafts) : undefined, [drafts])
  const allFiles = useMemo(() => filesInTreeOrder(changedFileTree(data?.files ?? emptyFiles)), [data])
  const scopedFiles = useMemo(() => hideTests ? allFiles.filter(file => file.layer !== 'test') : allFiles, [allFiles, hideTests])
  const files = useMemo(() => lens === 'all' ? scopedFiles : scopedFiles.filter(file => file.layer === lens), [scopedFiles, lens])
  const filePaths = useMemo(() => new Set(allFiles.map(file => file.path)), [allFiles])
  const orphanPaths = [...new Set(draftState.threads.filter(({ selection }) => selection.source.scope === scope &&
    !filePaths.has(selection.comment.path)).map(({ selection }) => selection.comment.path))]
  const counts = useMemo(() => {
    const totals: Record<LensProps['lens'], number> = { all: scopedFiles.length, interface: 0, implementation: 0, test: 0 }
    for (const file of scopedFiles) totals[file.layer]++
    return totals
  }, [scopedFiles])
  const initial = useMemo(() => {
    const paths = new Set<string>()
    let lines = 0
    for (const file of allFiles) {
      if (lines > initiallyOpenLines) break
      if (viewedStateOf(marks, file.path, file.digest) === 'viewed') continue
      paths.add(file.path)
      lines += drawnLines(file)
    }
    return paths
  }, [allFiles, marks])
  const isExpanded = (file: ForgeDiffFile) => chosen.get(file.path) ?? initial.has(file.path)
  const anyExpanded = files.some(isExpanded)

  useLayoutEffect(() => { if (toolbar.current) return observeToolbarFold(toolbar.current) }, [])
  useLayoutEffect(() => {
    if (wanted === null) return
    const section = sections.current.get(wanted)
    const scrollport = viewport.current
    if (section && scrollport) scrollport.scrollTop += section.getBoundingClientRect().top - scrollport.getBoundingClientRect().top
    setWanted(null)
  }, [wanted])
  useLayoutEffect(() => () => {
    for (const request of contextRequests.current.values()) request.abort()
    contextRequests.current.clear()
  }, [data])

  const context = expandedContext?.owner === data ? expandedContext.entries : noContext
  const setGap = (path: string, update: Gap | null | ((latest: Gap | undefined) => Gap | undefined)) => setExpandedContext(previous => {
    const entries = new Map(previous && previous.owner === data ? previous.entries : undefined)
    const entry = typeof update === 'function' ? update(entries.get(path)) : update
    if (entry) entries.set(path, entry)
    else entries.delete(path)
    return { owner: data, entries }
  })
  const expandGap = (file: ForgeDiffFile, index: number) => {
    if (id === undefined) return
    if (context.has(file.path) || contextRequests.current.has(file.path)) {
      setGap(file.path, latest => latest && { ...latest, open: new Set([...latest.open, index]) })
      return
    }
    const request = new AbortController()
    contextRequests.current.set(file.path, request)
    setGap(file.path, { text: 'loading', open: new Set([index]) })
    setNotice(null)
    void readForgeDiffText(id, scope, file, request.signal)
      .then(text => {
        if (request.signal.aborted) return
        const lines = typeof text === 'string' ? textLines(text) : undefined
        if (!lines || !matchesHunks(lines, file.hunks)) {
          setGap(file.path, null)
          setNotice({ key: 'toast.expandStale' })
          return
        }
        setGap(file.path, latest => latest && { ...latest, text: lines })
      }).catch(error => {
        if (request.signal.aborted) return
        setGap(file.path, null)
        const status = changesStatus(error)
        setNotice({ key: status === 409 ? 'toast.expandStale' : status === 413 ? 'direct.contextTooLarge' : 'direct.contextFailed' })
      }).finally(() => {
        if (contextRequests.current.get(file.path) === request) contextRequests.current.delete(file.path)
      })
  }
  const choose = (path: string, expand: boolean) => setChosen(current => new Map(current).set(path, expand))
  const jump = (path: string) => {
    setTreeState(value => ({ ...value, selected: path }))
    choose(path, true)
    setWanted(path)
  }
  const markViewed = (file: ForgeDiffFile, viewed: boolean) => {
    if (!viewedFiles.mark(marksKey, allFiles, file.path, viewed)) {
      setNotice({ key: 'viewed.saveFailed' })
      return
    }
    setChosen(current => {
      const next = new Map(current)
      if (viewed) next.delete(file.path)
      else next.set(file.path, true)
      return next
    })
    const section = sections.current.get(file.path)
    if (viewed && section && viewport.current && section.getBoundingClientRect().top < viewport.current.getBoundingClientRect().top) {
      setWanted(file.path)
    }
  }
  const fileActions = (file: ForgeDiffFile): readonly DiffFileAction[] => {
    const copy: DiffFileAction = { label: 'diff.copyPath', run: async () => {
      const copied = await writeClipboard(file.path).catch(() => false)
      setNotice({ key: copied ? 'toast.pathCopied' : 'direct.copyFailed' })
    } }
    return file.status === 'deleted' ? [copy] : [copy, { label: 'diff.openFileInSidebar', run: () => openFile(file.path) }]
  }
  // Native file sections keep their reach observer and ref callback stable across panel changes.
  const live = useRef({ isExpanded, expandGap, fileActions, markViewed })
  live.current = { isExpanded, expandGap, fileActions, markViewed }
  const handlers = useMemo<DiffFileHandlers>(() => ({
    toggle: file => choose(file.path, !live.current.isExpanded(file)),
    reveal: path => setRevealed(previous => new Set([...previous, path])),
    expand: (file, index) => live.current.expandGap(file, index),
    view: (file, viewed) => live.current.markViewed(file, viewed),
    actions: file => live.current.fileActions(file),
    section: (path, element) => { if (element) sections.current.set(path, element); else sections.current.delete(path) },
    nextThread: () => {}, // Local changes have no host review threads.
    reach,
  }), [reach])
  const review = useMemo<ReviewActions>(() => ({
    source,
    records,
    addToInput: selection => onQuote(index => formatReviewComment(selection, index)),
    // This destination is rendered by the native editor. The local copy labels it as a draft save.
    publish: async selection => drafts?.save(selection) ? undefined : t('review.saveFailed'),
  }), [source, drafts, records, onQuote, t])

  const keyboard = (event: KeyboardEvent<HTMLDivElement>) => {
    const element = event.target
    const port = viewport.current
    if (!port || !(element instanceof Element) || event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
      element.closest('input, textarea, select, [contenteditable], [data-forge-comment], [role="menu"]') ||
      window.getSelection()?.isCollapsed === false) return
    const currentPath = element.closest('[data-forge-diff-file]')?.getAttribute('data-forge-diff-file')
    const top = port.getBoundingClientRect().top
    const selected = files.findIndex(file => file.path === currentPath)
    const atTop = files.findIndex(file => (sections.current.get(file.path)?.getBoundingClientRect().bottom ?? -Infinity) > top + 1)
    const index = selected >= 0 ? selected : atTop >= 0 ? atTop : files.length - 1
    if (event.key.toLowerCase() === 'v' && files[index]) {
      event.preventDefault()
      const file = files[index]
      markViewed(file, viewedStateOf(marks, file.path, file.digest) !== 'viewed')
    } else if (!event.shiftKey && port.contains(element) && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      const next = files[index + (event.key === 'ArrowRight' ? 1 : -1)]
      if (next) { event.preventDefault(); port.focus({ preventScroll: true }); jump(next.path) }
    }
  }
  const navigatorProps: ChangedFilesProps = { files, state: treeState, t, jump,
    filter: query => setTreeState(value => ({ ...value, query })),
    toggle: path => setTreeState(value => ({ ...value, collapsed: { ...value.collapsed, [path]: value.collapsed[path] !== true } })),
  }
  const lensProps: LensProps = { lens, counts, hideTests, choose: setLens, t }
  const toggleExpansion = () => setChosen(previous => {
    const next = new Map(previous)
    for (const file of files) next.set(file.path, !anyExpanded)
    return next
  })
  const toggleSplit = () => setSplit(value => !value)
  const toggleWrap = () => setWrap(value => !value)
  const toggleTests = () => setHideTests(value => !value)
  const expansionLabel = t(anyExpanded ? 'diff.collapseAll' : 'diff.expandAll')
  const treeAction = treePosition === 'left' ? 'diff.moveFileTreeRight' : treePosition === 'right' ? 'diff.hideFileTree' : 'diff.showFileTreeLeft'
  const total = files.reduce((sum, file) => {
    sum.additions += file.additions
    sum.deletions += file.deletions
    return sum
  }, { additions: 0, deletions: 0, binary: false })
  const viewedCount = files.filter(file => viewedStateOf(marks, file.path, file.digest) === 'viewed').length
  const tree = allFiles.length ? treePosition : 'hidden'
  const toolbarStyle: CSSProperties & { '--forge-tree-width': string } = { '--forge-tree-width': `${treeWidth}px` }
  const message = !available ? 'direct.chooseWorkspace' : current?.error && !reading ? current.error :
    data && !files.length ? (!allFiles.length ? 'diff.empty' : 'lens.empty') : null

  return <div className="dchat-forge-body" onKeyDown={keyboard}>
    <div className={css.toolbar} data-tree={tree} style={toolbarStyle}>
      {tree !== 'hidden' && <div className={css.lensCell}><LensControl {...lensProps} /></div>}
      <div ref={toolbar} className={css.toolbarMain}>
        <ScopeMenu scope={scope} choose={setScope} available={available} t={t} />
        <span className={css.filesSlot}><ChangedFilesMenu {...navigatorProps} visible /></span>
        {allFiles.length > 0 && <span className={css.lensMenu}><LensMenu {...lensProps} visible /></span>}
        {allFiles.length > 0 && <span className={css.foldTests}><HideTestsSwitch hidden={hideTests} toggle={toggleTests} t={t} /></span>}
        <span className={css.spacer} data-fold-spacer="" />
        <span className={css.progressSlot}><ViewedProgress viewed={viewedCount} total={files.length} t={t} /></span>
        {files.length > 0 && <span className={`${css.totals} ${css.foldViews}`}><Counts file={total} t={t} /></span>}
        <span className={css.tools}>
          <Tool className={css.foldRefresh} label={t('diff.refresh')} disabled={!available} onClick={refresh}>
            <RefreshGlyph busy={reading} size={16} />
          </Tool>
          <Tool className={css.foldViews} label={expansionLabel} disabled={!files.length} data-expanded={anyExpanded ? '' : undefined}
            onClick={toggleExpansion}><IconChevronsUpDownOutlineRegular /></Tool>
          <Tool className={css.foldViews} label={t('diff.splitAria')} aria-pressed={split} onClick={toggleSplit}>
            <IconCompareSplitOutlineRegular className={css.compareIcon} />
          </Tool>
          <Tool className={css.foldViews} label={t('diff.wrapAria')} aria-pressed={wrap} onClick={toggleWrap}>
            {wrap ? <IconNowrapFillRegular /> : <IconWrapFillRegular />}
          </Tool>
          {allFiles.length > 0 && <span className={css.treeToggle}>
            <Tool label={t(treeAction)} aria-expanded={treePosition !== 'hidden'} aria-controls={treeId}
              onClick={() => setTreePosition(value => value === 'left' ? 'right' : value === 'right' ? 'hidden' : 'left')}>
              <IconWorkspaceTreeOutlineRegular />
            </Tool>
          </span>}
          <ViewOptionsMenu visible options={{ anyExpanded, hasFiles: Boolean(files.length), toggleExpansion, split, toggleSplit, wrap,
            toggleWrap, hideTests: allFiles.length ? hideTests : undefined, toggleTests, refresh }} t={t} />
        </span>
      </div>
    </div>
    {draftState.error && <div className={css.notice} role="alert">{t(draftState.error === 'load' ? 'review.loadFailed' : 'review.saveFailed')}</div>}
    {notice && <div className={css.notice} role="status">{t(notice.key)}
      <Button className={css.noticeAction} size="sm" onClick={() => setNotice(null)}>{t('review.close')}</Button>
    </div>}
    {data && data.omitted > 0 && <div className={css.notice} role="status">{t('diff.omitted', { count: data.omitted })}</div>}
    <div className={css.body}>
      <div className={css.files} ref={attachViewport} role="region" aria-busy={reading} aria-keyshortcuts="ArrowLeft ArrowRight V"
        aria-label={t('diff.allFiles', { count: files.length })} data-forge-changes-scroll="" tabIndex={0}>
        {message && <div className={css.centered} role="status">{t(message)}</div>}
        {!data && reading && <div className={css.centered}><StateDot state="ongoing" /></div>}
        {files.map(file => {
          const { path, digest, previousPath } = file
          const state = context.get(path)
          const renamed = file.status === 'renamed' && previousPath !== null
          const badge = file.status === 'added' ? t('diff.newFile') : file.status === 'deleted' ? t('diff.deletedFile') :
            renamed ? t('diff.renamed', { from: previousPath }) : ''
          return <DiffFile key={JSON.stringify([path, digest])} {...{ file, t, handlers, review, split, wrap, badge }} visible
            expanded={isExpanded(file)} large={drawnLines(file) > largeFileLines} revealed={revealed.has(path)}
            text={state?.text} open={state?.open ?? noGaps} tooltip={renamed ? t('diff.renamedPath', { from: previousPath, path }) : path}
            viewed={viewedStateOf(marks, path, digest)} viewedNote={t('viewed.hint')} viewedDisabled={false} />
        })}
        {orphanPaths.map(path => <MissingFileDrafts key={path} {...{ path, review, t }} />)}
      </div>
      {allFiles.length > 0 && <FileTreePane {...navigatorProps} id={treeId} position={treePosition} onWidth={setTreeWidth} />}
    </div>
  </div>
}

function Tool({ label, className = '', children, ...props }: ComponentProps<'button'> & { label: string }) {
  return <Tooltip label={label} side="bottom"><button type="button" className={`${css.tool} ${className}`} aria-label={label} {...props}>
    {children}
  </button></Tooltip>
}
