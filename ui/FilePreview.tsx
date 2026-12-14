import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Button, CodeBlock, FileTypeIcon, IconChevronRightOutlineRegular, IconFolderCloseRegular, IconFolderOpenRegular,
  IconNowrapFillRegular, IconRefreshOutlineRegular, IconWrapFillRegular, MarkdownDelegateProvider, MarkdownText, PathLabel, StateDot, Tooltip, languageForPath,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { AgySidebarReviewBar } from './AgyReview.tsx'
import { PdfPreview, TextDocumentPreview } from './DocumentPreview.tsx'
import { SpreadsheetPreview } from './SpreadsheetPreview.tsx'
import { resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import { workspaceEntryTarget, type workspaceEntryMenu } from './workspace-entry-menu.mts'
import { workspaceFileLocation, type createWorkspaceDiffController } from './workspace-diff-view.mts'
import { listWorkspaceFiles, previewAttachment, previewFile } from './chat-api.mts'
import { useDeveloperToolsEnabled, openExternalLink } from './host-integration.mts'
import { fileTreeKey, readFileTreeLevel, readFileTreeState, saveFileTreeExpanded, saveFileTreeLevel, saveFileTreeScroll } from './file-tree-state.mts'

const imageTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/bmp', 'image/x-icon']
const loadErrors: Readonly<Record<number, string | undefined>> = { 403: 'file.denied', 404: 'file.missing', 413: 'file.unsupported', 415: 'file.unsupported' }
const maxLines = 4000

type Translate = (key: string, params?: Record<string, unknown>) => string
type ReviewProps = Parameters<typeof AgySidebarReviewBar>[0]
export type FilePreviewTarget = {
  id: string; cwd: string
  reviewArtifacts?: readonly NonNullable<ReviewProps['artifact']>[]
  reviewControl?: ReviewProps['reviewControl']
}
type Controller = Pick<ReturnType<typeof createWorkspaceDiffController>, 'openFile' | 'browseFiles'> & { closeIfOverlay?(): void }
type FileRequest = Parameters<Controller['openFile']>[1]
type Location = ReturnType<typeof workspaceFileLocation>
type DirectoryLevel = NonNullable<ReturnType<typeof readFileTreeLevel>>
type DirectoryResult = (DirectoryLevel & { error?: never }) | { error: 'files.denied' | 'files.missing' | 'files.failed' }
type Entry = DirectoryLevel['entries'][number]
type OpenIn = Parameters<ReturnType<typeof workspaceEntryMenu>['resolve']>[0]['openIn']
type EntryTarget = {
  kind: typeof workspaceEntryTarget
  value: Parameters<ReturnType<typeof workspaceEntryMenu>['resolve']>[0]
}
type WorkspaceFilesProps = {
  target: FilePreviewTarget | null; selected: FileRequest | null; selectedPath?: string; location?: Location
  controller: Controller; t: Translate
  getTriggerProps?(target: EntryTarget): React.DOMAttributes<HTMLElement> | undefined
  openIn?: OpenIn
  onDirectory?(path: string): boolean
}
type FileTree = {
  id: string; revision: number; expanded: ReadonlySet<string>; location?: Location
  visible: boolean; t: Translate; stateKey: string; current?: string
  trigger(entry: Entry): React.DOMAttributes<HTMLElement> | undefined
  open(path: string): void
  toggle(path: string): void
}
type BoundaryProps = { fallbackMessage: string; browseLabel: string; onBrowse?: () => void; children: React.ReactNode }

class PreviewErrorBoundary extends React.Component<BoundaryProps, { error: unknown }> {
  constructor(props: BoundaryProps) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error: unknown) {
    return { error }
  }
  render() {
    if (this.state.error) {
      return <div className="dchat-preview-status" role="alert" style={{ flexDirection: 'column', gap: 8 }}>
        <span>{this.props.fallbackMessage}</span>
        {this.props.onBrowse && <Button size="sm" variant="outline" onClick={this.props.onBrowse}>{this.props.browseLabel}</Button>}
      </div>
    }
    return this.props.children
  }
}

export function WorkspaceFiles({ target, selected, selectedPath, location, controller, getTriggerProps, openIn, onDirectory, t }: WorkspaceFilesProps) {
  const stateKey = fileTreeKey(target)
  const [revision, refresh] = useState(0)
  const [expanded, setExpanded] = useState(() => new Set(readFileTreeState(stateKey).expanded))
  const contentRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(false)
  const restoreScrollRef = useRef(readFileTreeState(stateKey).scrollTop)
  useEffect(() => { restoreScrollRef.current = readFileTreeState(stateKey).scrollTop }, [stateKey])
  // Directory levels load asynchronously; retry until the saved offset fits.
  useLayoutEffect(() => {
    const node = contentRef.current
    if (!node || !restoreScrollRef.current) return
    node.scrollTop = restoreScrollRef.current
    if (node.scrollTop > 0) restoreScrollRef.current = 0
  })
  useLayoutEffect(() => {
    if (location) {
      if (location.folders?.length) setExpanded(previous => new Set([...previous, ...location.folders]))
      if (location.root && mountedRef.current && contentRef.current) {
        contentRef.current.scrollTop = 0
        saveFileTreeScroll(stateKey, 0)
      }
    }
    mountedRef.current = true
  }, [location, stateKey])
  useEffect(() => saveFileTreeExpanded(stateKey, expanded), [expanded, stateKey])
  const id = target?.id
  if (!id || !target.cwd) return <p className="dchat-preview-status" role="status">{t('files.noWorkspace')}</p>
  const files: FileTree = {
    id, revision, expanded, location, visible: !selected, t, stateKey,
    current: selectedPath ? workspaceFileLocation(target.cwd, selectedPath)?.path : undefined,
    trigger(entry) {
      if (!openIn) return
      return getTriggerProps?.({ kind: workspaceEntryTarget, value: {
        sessionId: id, entry, absolutePath: entry.path ? resolveWorkspacePath(target.cwd, entry.path) : target.cwd, openIn,
      } })
    },
    open: path => controller.openFile(id, { path }),
    toggle(path) {
      setExpanded(previous => {
        const next = new Set(previous)
        if (!next.delete(path)) next.add(path)
        saveFileTreeExpanded(stateKey, next)
        return next
      })
    },
  }
  return <>
    {selected && <PreviewErrorBoundary key={JSON.stringify([selected.path, selected.line, selected.attachmentId])}
      fallbackMessage={t('file.failed')} browseLabel={t('files.title')} onBrowse={controller.browseFiles}>
      <FilePreview id={id} requested={selected} browse={controller.browseFiles}
        onDirectory={onDirectory} target={target} onReviewDone={controller.closeIfOverlay} t={t} />
    </PreviewErrorBoundary>}
    <div className="dchat-files-pane" hidden={Boolean(selected)}>
      <div className="dchat-preview-toolbar">
        <PathLabel path={target.cwd} className="dchat-preview-path"
          aria-current={location?.root ? 'location' : undefined}
          {...files.trigger({ path: '', directory: true, name: '' })} />
        <Tooltip label={t('diff.refresh')} side="bottom">
          <Button size="sm" className="dchat-diff-icon" aria-label={t('diff.refresh')} onClick={() => refresh(value => value + 1)}>
            <IconRefreshOutlineRegular size={15} />
          </Button>
        </Tooltip>
      </div>
      <div ref={contentRef} className="dchat-files-content"
        onScroll={event => saveFileTreeScroll(stateKey, event.currentTarget.scrollTop)}>
        <WorkspaceDirectory files={files} path="" />
      </div>
    </div>
  </>
}

function WorkspaceDirectory({ files, path }: { files: FileTree; path: string }) {
  const { id, revision, expanded, visible, stateKey, t } = files
  const located = useRef<HTMLButtonElement>(null)
  const [read, setRead] = useState<{ revision: number; value: DirectoryResult } | null>(null)
  const cached = readFileTreeLevel(stateKey, path)
  const result: DirectoryResult | undefined = read?.revision === revision ? read.value : cached
  useEffect(() => {
    if (!visible) return
    const request = new AbortController()
    const settle = (value: DirectoryResult) => {
      if (request.signal.aborted) return
      if (value.error && cached) return
      setRead({ revision, value })
    }
    listWorkspaceFiles(id, path, request.signal).then(data => {
      if (request.signal.aborted) return
      saveFileTreeLevel(stateKey, path, data)
      settle(data)
    }, (error: unknown) => {
      const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
      settle({ error: status === 403 ? 'files.denied' : status === 404 ? 'files.missing' : 'files.failed' })
    })
    return () => request.abort()
  }, [id, path, revision, visible, stateKey])

  useLayoutEffect(() => {
    if (visible && files.location && located.current) located.current.scrollIntoView({ block: 'nearest' })
  }, [result, visible, files.location])

  if (!result) return <p className="dchat-files-note" role="status"><StateDot state="ongoing" />{t('files.loading')}</p>
  if (result.error) return <p className="dchat-files-note" role="alert">{t(result.error)}</p>
  if (!result.entries.length) return <p className="dchat-files-note" role="status">{t('files.empty')}</p>
  return <>
    <ul className="dchat-files-list">
      {result.entries.map(entry => {
        const normalized = entry.path.replaceAll('\\', '/')
        const open = entry.directory && expanded.has(normalized)
        const atLocation = normalized === files.location?.path
        const current = !entry.directory && files.current && normalized === String(files.current).replaceAll('\\', '/')
        const activate = () => entry.directory ? files.toggle(normalized) : files.open(entry.path)
        return <li key={entry.path} className="dchat-files-entry">
          <button type="button" className={current ? 'dchat-files-row dchat-files-row-current' : 'dchat-files-row'} title={entry.path}
            ref={atLocation ? located : undefined}
            aria-current={current ? 'true' : atLocation ? 'location' : undefined}
            aria-expanded={entry.directory ? open : undefined}
            {...files.trigger(entry)}
            onClick={activate}>
            <span className="dchat-files-chevron" aria-hidden="true">
              {entry.directory && <IconChevronRightOutlineRegular size={12} />}
            </span>
            {entry.directory ? (open ? <IconFolderOpenRegular size={16} /> : <IconFolderCloseRegular size={16} />)
              : <FileTypeIcon path={entry.path} size={16} />}
            <span className="dchat-files-name">{entry.name}</span>
          </button>
          {open && <WorkspaceDirectory files={files} path={entry.path} />}
        </li>
      })}
    </ul>
    {result.truncated && <p className="dchat-files-note" role="status">{t('files.truncated')}</p>}
  </>
}

type FilePreviewProps = Pick<WorkspaceFilesProps, 'onDirectory' | 't'> & {
  id: string; requested: FileRequest; target: FilePreviewTarget; browse(): void; onReviewDone?: () => void
}
type PreviewFile = Awaited<ReturnType<typeof previewFile>>
type NoPreview = { file?: never; image?: never; audio?: never; video?: never }
type PreviewState =
  | (NoPreview & { loading: true; error?: never })
  | (NoPreview & { loading?: never; error: string })
  | { loading?: never; error?: never; file: PreviewFile; image: boolean; audio: boolean; video: boolean }

function FilePreview({ id, requested, browse, onDirectory, target, onReviewDone, t }: FilePreviewProps) {
  const [state, setState] = useState<PreviewState>({ loading: true })
  const [revision, refresh] = useState(0)
  const [wrap, setWrap] = useState(false)
  const [imageFailed, setImageFailed] = useState(false)
  const viewer = useRef<HTMLDivElement>(null)
  const previewContentRef = useRef<HTMLDivElement>(null)
  const { path, line, attachmentId } = requested
  const isMarkdown = typeof path === 'string' && /\.(?:md|markdown)$/i.test(path)
  const isTextDocument = /\.(?:html?|csv|tsv)$/i.test(path)
  const [viewMode, setViewMode] = useState<'preview' | 'code'>(() => ((isMarkdown || isTextDocument) && !line ? 'preview' : 'code'))
  const developerToolsEnabled = useDeveloperToolsEnabled()

  useEffect(() => {
    const request = new AbortController()
    const read = attachmentId ? previewAttachment(id, attachmentId, request.signal) : previewFile(id, path, request.signal)
    read.then(file => {
      if (request.signal.aborted) return
      const image = (file.mediaKind === 'image' || (file.mimeType !== undefined && imageTypes.includes(file.mimeType)))
        && typeof file.data === 'string' && /^[a-z\d+/]+=*$/i.test(file.data)
      const video = file.mediaKind === 'video'
      const audio = file.mediaKind === 'audio'
      const document = file.documentKind !== undefined && ['pdf', 'html', 'spreadsheet'].includes(file.documentKind)
      setState(image || video || audio || document || typeof file.text === 'string' ? { file, image, video, audio } : { error: 'file.unsupported' })
    }, (error: unknown) => {
      if (request.signal.aborted) return
      if (error && typeof error === 'object' && 'code' in error && error.code === 'directory') {
        const directory = 'path' in error && typeof error.path === 'string' ? error.path : undefined
        if (onDirectory?.(directory || path)) return
      }
      const message = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
        ? loadErrors[error.status] : undefined
      setState({ error: message ?? 'file.failed' })
    })
    return () => request.abort()
  }, [id, path, attachmentId, revision])

  const { file, image, video, audio, loading, error } = state
  const isMedia = Boolean(image || video || audio)
  const displayPath = file?.path ?? path
  const mediaUrl = useMemo(() => {
    if (!id || !displayPath || (!video && !audio)) return ''
    const query = new URLSearchParams(attachmentId ? { attachment: attachmentId } : { path: displayPath })
    query.set('v', String(revision))
    return `/api/direct-chat/sessions/${encodeURIComponent(id)}/media?${query}`
  }, [id, displayPath, attachmentId, video, audio, revision])
  const kind = file?.documentKind
  const htmlPreviewAllowed = kind !== 'html' || developerToolsEnabled
  const effectiveViewMode = htmlPreviewAllowed ? viewMode : 'code'
  useEffect(() => {
    if (!htmlPreviewAllowed && viewMode !== 'code') setViewMode('code')
  }, [htmlPreviewAllowed, viewMode])
  const documentUrl = useMemo(() => {
    if (!kind) return ''
    const query = new URLSearchParams(attachmentId ? { attachment: attachmentId } : { path })
    query.set('v', String(revision))
    return `/api/direct-chat/sessions/${encodeURIComponent(id)}/document?${query}`
  }, [kind, attachmentId, path, revision, id])
  const text = useMemo(() => file?.text?.replace(/\r\n?/g, '\n') ?? '', [file])
  const lines = useMemo(() => text ? text.replace(/\n$/, '').split('\n') : [], [text])
  const requestedLine = line !== undefined && Number.isSafeInteger(line) && line > 0 ? line : undefined
  const selectedLine = requestedLine !== undefined && requestedLine <= lines.length ? requestedLine : undefined
  const firstLine = Math.max(0, Math.min((selectedLine ?? 1) - 101, lines.length - maxLines))
  const cut = lines.length > maxLines
  const codeStyle: React.CSSProperties & { '--dchat-file-first-line': number; '--dchat-file-number-width': string } = {
    '--dchat-file-first-line': firstLine, '--dchat-file-number-width': `${Math.max(2, String(firstLine + Math.min(lines.length, maxLines)).length)}ch`,
  }
  const code = useMemo(() => cut ? `${lines.slice(firstLine, firstLine + maxLines).join('\n')}\n` : text, [cut, lines, firstLine, text])

  useLayoutEffect(() => {
    const container = viewer.current
    if (!container || selectedLine === undefined) return
    let positioned = false
    const reveal = () => {
      const row = container.querySelectorAll<HTMLElement>('pre code > .line')[selectedLine - firstLine - 1]
      if (!row) return
      row.dataset.dchatFileLine = ''
      if (!positioned) {
        container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - 48
        positioned = true
      }
    }
    reveal()
    const observer = new MutationObserver(reveal)
    observer.observe(container, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [code, firstLine, selectedLine])

  const reload = () => {
    setImageFailed(false)
    setState({ loading: true })
    refresh(value => value + 1)
  }
  const wrapLabel = t(wrap ? 'file.unwrap' : 'file.wrap')
  const refreshLabel = t('diff.refresh')
  const filesLabel = t('files.title')
  const markdownPreview = isMarkdown && viewMode === 'preview'
  const markdownLabels = useMemo(() => ({
    footnotes: t('footnotes'),
    code: { copyLabel: t('copy'), copiedLabel: t('copied') },
  }), [t])
  const reviewArtifact = useMemo(() => {
    if (attachmentId) return undefined
    const targetPath = displayPath || path
    return target?.reviewArtifacts?.find(item => item.path === path || item.path === targetPath)
  }, [attachmentId, displayPath, path, target?.reviewArtifacts])
  const getSelectedText = () => {
    const selection = typeof window !== 'undefined' ? window.getSelection() : null
    if (!selection || selection.isCollapsed) return ''
    const container = previewContentRef.current
    if (container && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0)
      if (!container.contains(range.commonAncestorContainer)) return ''
    }
    return selection.toString()
  }
  return <>
    <div className="dchat-preview-toolbar">
      <PathLabel path={displayPath} className="dchat-preview-path" />
      {file && !isMedia && (isMarkdown || (isTextDocument && htmlPreviewAllowed)) && <Button size="sm" className="dchat-diff-select"
        onClick={() => setViewMode(current => current === 'preview' ? 'code' : 'preview')}>
        {t(viewMode === 'preview' ? 'file.code' : 'files.preview')}
      </Button>}
      {file && !isMedia && !markdownPreview && lines.length > 0 && <Tooltip label={wrapLabel} side="bottom">
        <Button size="sm" className="dchat-diff-icon" aria-label={wrapLabel} aria-pressed={wrap} onClick={() => setWrap(value => !value)}>
          {wrap ? <IconNowrapFillRegular size={15} /> : <IconWrapFillRegular size={15} />}
        </Button>
      </Tooltip>}
      <Tooltip label={refreshLabel} side="bottom">
        <Button size="sm" className="dchat-diff-icon" disabled={loading} aria-label={refreshLabel} onClick={reload}>
          <IconRefreshOutlineRegular size={15} />
        </Button>
      </Tooltip>
      <Tooltip label={filesLabel} side="bottom">
        <Button size="sm" className="dchat-diff-icon" aria-label={filesLabel} onClick={browse}>
          <IconFolderCloseRegular size={15} />
        </Button>
      </Tooltip>
    </div>
    <div ref={previewContentRef} className="dchat-preview-content" aria-busy={loading || undefined}>
      {loading && <p className="dchat-preview-status" role="status"><StateDot state="ongoing" />{t('file.loading')}</p>}
      {(error || imageFailed) && <p className="dchat-preview-status" role="alert">{t(error ?? 'file.unsupported')}</p>}
      {file && image && !imageFailed && <div className="dchat-preview-image-scroll">
        <img src={`data:${file.mimeType};base64,${file.data}`} alt={displayPath} onError={() => setImageFailed(true)} />
      </div>}
      {file && video && !imageFailed && <div className="dchat-preview-media-scroll">
        <video key={mediaUrl} controls preload="metadata" className="dchat-preview-video" src={mediaUrl} onError={() => setImageFailed(true)} />
      </div>}
      {file && audio && !imageFailed && <div className="dchat-preview-media-scroll">
        <audio key={mediaUrl} controls preload="metadata" className="dchat-preview-audio" src={mediaUrl} onError={() => setImageFailed(true)} />
      </div>}
      {kind === 'pdf' && <PdfPreview key={documentUrl} url={documentUrl} t={t} />}
      {kind === 'spreadsheet' && !(isTextDocument && viewMode === 'code') &&
        <SpreadsheetPreview key={documentUrl} url={documentUrl} path={displayPath} t={t} />}
      {(kind === 'html' || (kind === 'spreadsheet' && isTextDocument && viewMode === 'code')) &&
        <>
          {kind === 'html' && !htmlPreviewAllowed && <p className="dchat-preview-notice" role="status">{t('files.previewDisabled')}</p>}
          <TextDocumentPreview url={documentUrl} path={displayPath} mode={effectiveViewMode} t={t} />
        </>}
      {file && !isMedia && !kind && <>
        {markdownPreview ? <MarkdownDelegateProvider openExternalLink={openExternalLink}><div className="dchat-preview-markdown"><MarkdownText text={text} labels={markdownLabels} /></div></MarkdownDelegateProvider>
          : lines.length ? <div className="dchat-preview-scroll" role="region" aria-label={t('file.code')}
          style={codeStyle}>
          <CodeBlock code={code} lang={languageForPath(displayPath)} lineNumbers contentRef={viewer} wrap={wrap}
            copyLabel={t('copy')} copiedLabel={t('copied')}
            toolbarLabels={{ codeLabel: t('file.code'), wrapLabel: t('file.wrap'), unwrapLabel: t('file.unwrap') }} />
        </div> : <p className="dchat-preview-status" role="status">{t('file.empty')}</p>}
        {(file.truncated || cut) && <p className="dchat-preview-notice" role="status">{t('file.truncated')}</p>}
        {requestedLine !== undefined && selectedLine === undefined && <p className="dchat-preview-notice" role="status">
          {t('file.lineMissing', { line: requestedLine })}
        </p>}
      </>}
    </div>
    {file && !loading && !error && reviewArtifact && target?.reviewControl && (
      <AgySidebarReviewBar
        artifact={reviewArtifact}
        reviewControl={target.reviewControl}
        getSelectedText={getSelectedText}
        onAfterAction={onReviewDone}
        t={t}
      />
    )}
  </>
}

export const filesCopy = {
  en: {
    'files.title': 'Workspace files', 'files.noWorkspace': 'Choose a workspace or open a conversation to browse files.',
    'files.loading': 'Reading files…', 'files.failed': 'Could not list workspace files.',
    'files.denied': 'The directory is outside the conversation’s workspace or cannot be accessed.',
    'files.missing': 'The directory could not be found.', 'files.empty': 'This directory is empty.',
    'files.truncated': 'Showing part of this directory.', 'files.preview': 'Preview', 'files.sidebar': 'Toggle right sidebar',
    'files.previewDisabled': 'Interactive HTML preview is disabled in Settings → General → Developer tools.',
    'files.openTab': 'Open file tab',
  },
  zh: {
    'files.title': '工作区文件', 'files.noWorkspace': '选择工作目录或打开会话后，可浏览文件。',
    'files.loading': '正在读取文件…', 'files.failed': '无法读取工作区文件。',
    'files.denied': '此目录不在会话工作区内，或无法访问。',
    'files.missing': '找不到此目录。', 'files.empty': '此目录为空。',
    'files.truncated': '当前仅显示此目录的一部分。', 'files.preview': '预览', 'files.sidebar': '切换右侧边栏',
    'files.previewDisabled': 'HTML 交互预览已在「设置 → 通用 → 开发者工具」中关闭。',
    'files.openTab': '打开文件标签页',
  },
}
