import mime from 'mime'
import type {} from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { SessionOpenWorkspacePathRequest, SessionWorkspacePathApplication } from '@deepseek-ai/dsh-api-session-controller/types'

type RemoteResult<T> = { ok: true; value: T } | { ok: false }
type OpenRequest = SessionOpenWorkspacePathRequest
type Desktop = {
  openWorkspacePath(request: OpenRequest): Promise<{ ok: boolean }>
  canOpenWorkspacePath(): Promise<RemoteResult<boolean>>
  workspacePathApplications(request: { path: string }, signal: AbortSignal): Promise<RemoteResult<readonly SessionWorkspacePathApplication[]>>
}
type SaveMode = 'download' | 'saveAs'
type Source = { url: string; name: string; mediaType: string; read?(signal: AbortSignal): Promise<Blob> }
type SaveResult = { status: 'cancelled' | 'requested' } | { status: 'saved'; path: string }
type Downloads = { canSaveAs: boolean; save(source: Source, mode: SaveMode): Promise<SaveResult> }
type Notifications = {
  fileLabel(key: string): string
  notify(message: string, success: boolean, action?: { label: string; failureLabel: string; run(): Promise<void> }): void
}
type NativeMenu = Notifications & {
  session?: Pick<Desktop, 'openWorkspacePath'>
  fileActions?: Downloads | { canSaveAs: false }
}
type EntryMenu = Notifications & {
  session: Desktop
  fileActions: Downloads & { copyImage(source: Source): Promise<void> }
  pathLabel(key: string, params?: { app: string }): string
  writeClipboard(path: string): Promise<boolean>
}
type EntryTarget = {
  sessionId: string; absolutePath: string; entry: { directory: boolean; path: string; name: string }
  openIn(path: string, destination: 'sidebar' | 'float'): void
}
type MenuItem = {
  id: string; label: string; icon: { key: string; src?: string }; separatorBefore?: boolean
  disabled?: boolean; failureLabel?: string; run(): void | Promise<void>
}

export const workspaceEntryTarget = 'direct-chat.workspace-entry'

declare module '@deepseek-ai/dsh-client-ui-context-menu/client' {
  interface ContextMenuTargetMap {
    [workspaceEntryTarget]: EntryTarget
  }
}

function directoryBaseName(path?: string, fallbackName?: string) {
  if (typeof fallbackName === 'string' && fallbackName.trim()) return fallbackName.trim()
  if (typeof path === 'string' && path.trim()) {
    const cleaned = path.replaceAll('\\', '/').replace(/\/+$/, '')
    const base = cleaned.split('/').pop()
    if (base) return base
  }
  return 'workspace'
}

function triggerStreamingDownload(url: URL, filename: string) {
  const anchor = document.createElement('a')
  anchor.href = url.href
  anchor.download = filename
  document.body?.append(anchor)
  anchor.click()
  anchor.remove()
}

function buildDirectoryDownloadAction({ url, zipName, available, fileActions, fileLabel, openPath, manager, notify, separatorBefore = true }:
  Omit<NativeMenu, 'session'> & { url: URL; zipName: string; available: boolean; manager: string; separatorBefore?: boolean;
    openPath?: (request: OpenRequest) => Promise<void> }): MenuItem {
  const save = async (mode: SaveMode) => {
    if (fileActions?.canSaveAs && mode === 'saveAs') {
      const result = await fileActions.save({ url: url.href, name: zipName, mediaType: 'application/zip' }, 'saveAs')
      if (result.status === 'cancelled') return
      const message = result.status === 'requested' ? 'menu.downloadStarted' : 'menu.saved'
      notify(fileLabel(message), true, result.status !== 'saved' || !openPath ? undefined : {
        label: fileLabel(manager), failureLabel: fileLabel('path.revealError'),
        run: () => openPath({ path: result.path, action: 'reveal' }),
      })
      return
    }
    const check = await fetch(url, { method: 'HEAD', credentials: 'same-origin' })
    if (!check.ok) throw new Error('Directory archive unavailable')
    triggerStreamingDownload(url, zipName)
    notify(fileLabel('menu.downloadStarted'), true)
  }

  if (fileActions?.canSaveAs) {
    return {
      id: 'saveAs',
      icon: { key: 'file-actions.save' },
      separatorBefore,
      label: fileLabel('menu.saveAs'),
      disabled: !available,
      failureLabel: fileLabel('menu.saveFailed'),
      run: () => save('saveAs'),
    }
  }
  return {
    id: 'download',
    icon: { key: 'file-actions.download' },
    separatorBefore,
    label: fileLabel('menu.download'),
    disabled: !available,
    failureLabel: fileLabel('menu.saveFailed'),
    run: () => save('download'),
  }
}

export function workspaceEntryMenu({ session, fileActions, pathLabel, fileLabel, writeClipboard, notify }: EntryMenu) {
  async function openPath(request: OpenRequest) {
    const result = await session.openWorkspacePath(request)
    if (!result.ok) throw new Error('Host could not open path')
  }

  return {
    id: workspaceEntryTarget,
    target: workspaceEntryTarget,
    order: 100,
    async resolve({ sessionId, entry, absolutePath, openIn }: EntryTarget, signal: AbortSignal): Promise<MenuItem[]> {
      const endpoint = entry.directory ? '/download-dir' : '/download'
      const url = new URL('/api/direct-chat/sessions/' + encodeURIComponent(sessionId) + endpoint, document.baseURI)
      url.searchParams.set('path', entry.path)
      const [desktop, available] = await Promise.all([
        session.canOpenWorkspacePath().then(result => result.ok && result.value).catch(() => false),
        fetch(url, { method: 'HEAD', signal, credentials: 'same-origin' }).then(res => res.ok).catch(() => false),
      ])
      signal.throwIfAborted()
      const manager = document.documentElement.dataset.platform === 'darwin' ? 'menu.finder' : 'menu.reveal'
      const reveal = {
        id: 'reveal', icon: { key: 'open-in-app.reveal' }, label: pathLabel(manager), disabled: !desktop || !available,
        failureLabel: pathLabel('path.revealError'), run: () => openPath({ path: absolutePath, action: 'reveal' }),
      }
      const copyPath = {
        id: 'copyPath', icon: { key: 'open-in-app.copy' },
        label: pathLabel(entry.directory ? 'menu.copyDirectoryPath' : 'menu.copyPath'), failureLabel: pathLabel('menu.copyFailed'),
        run: async () => {
          if (!await writeClipboard(absolutePath)) throw new Error('Clipboard unavailable')
          notify(pathLabel('menu.copied'), true)
        },
      }
      if (entry.directory) {
        const zipName = directoryBaseName(absolutePath, entry.name) + '.zip'
        const downloadDir = buildDirectoryDownloadAction({
          url, zipName, available, fileActions, fileLabel, openPath, manager, notify, separatorBefore: true,
        })
        return [reveal, copyPath, downloadDir]
      }

      const apps = desktop && available
        ? await session.workspacePathApplications({ path: absolutePath }, signal).catch(() => null) : null
      signal.throwIfAborted()
      const application = apps?.ok ? apps.value.find(app => app.default) : undefined
      const mediaType = mime.getType(entry.name) ?? 'application/octet-stream'
      const image = mediaType.startsWith('image/')
      const source = {
        url: url.href, name: entry.name, mediaType,
        async read(signal: AbortSignal) {
          const response = await fetch(url, { signal, credentials: 'same-origin' })
          if (!response.ok) throw new Error('Original file unavailable')
          const blob = await response.blob()
          return blob.slice(0, blob.size, mediaType)
        },
      }
      async function save(mode: SaveMode) {
        const result = await fileActions.save(source, mode)
        if (result.status === 'cancelled') return
        const message = result.status === 'requested' ? 'menu.downloadStarted' : mode === 'download' ? 'menu.downloaded' : 'menu.saved'
        notify(fileLabel(message), true, result.status !== 'saved' ? undefined : {
          label: fileLabel(manager), failureLabel: fileLabel('path.revealError'),
          run: () => openPath({ path: result.path, action: 'reveal' }),
        })
      }
      return [
        { id: 'sidebar', icon: { key: 'open-in-app.sidebar' }, label: pathLabel('menu.openInSidebar'), disabled: !available, run: () => openIn(entry.path, 'sidebar') },
        { id: 'float', icon: { key: 'open-in-app.float' }, label: pathLabel('menu.openInFloat'), disabled: !available, run: () => openIn(entry.path, 'float') },
        reveal,
        { id: 'open', label: application ? pathLabel('open.title', { app: application.name }) : pathLabel('menu.defaultApp'),
          icon: { key: 'open-in-app.application', ...(application?.icon && { src: application.icon }) }, disabled: !application,
          run: () => { if (application) return openPath({ path: absolutePath, application: application.id }) }, failureLabel: pathLabel('path.openError') },
        copyPath,
        ...(image ? [{ id: 'copyImage', icon: { key: 'file-actions.copy' }, separatorBefore: true, label: fileLabel('menu.copyImage'),
          disabled: !available, failureLabel: fileLabel('menu.copyFailed'), run: async () => {
            await fileActions.copyImage(source)
            notify(fileLabel('menu.copied'), true)
          } }] : []),
        ...(image || !fileActions.canSaveAs ? [{ id: 'download', icon: { key: 'file-actions.download' }, label: fileLabel('menu.download'),
          disabled: !available, failureLabel: fileLabel('menu.saveFailed'), run: () => save('download') }] : []),
        ...(fileActions.canSaveAs ? [{ id: 'saveAs', icon: { key: 'file-actions.save' }, label: fileLabel('menu.saveAs'),
          disabled: !available, failureLabel: fileLabel('menu.saveFailed'), run: () => save('saveAs') }] : []),
      ]
    },
  } as const
}

function nativeOpener(session: NativeMenu['session']) {
  if (!session) return undefined
  return async (request: OpenRequest) => {
    const result = await session.openWorkspacePath(request)
    if (!result?.ok) throw new Error('Host could not open path')
  }
}

export function nativeDirectoryDownloadMenu({ session, fileActions, fileLabel, notify }: NativeMenu) {
  return {
    id: 'direct-chat.native.directory.download',
    target: 'directory' as const,
    order: 200,
    async resolve({ sessionId, path }: { sessionId?: string; path?: string }, signal: AbortSignal) {
      if (!sessionId || typeof path !== 'string' || !path) return []
      const url = new URL('/api/direct-chat/native/download-dir', document.baseURI)
      url.searchParams.set('sessionId', sessionId)
      url.searchParams.set('path', path)
      const available = await fetch(url, { method: 'HEAD', signal, credentials: 'same-origin' }).then(res => res.ok).catch(() => false)
      signal.throwIfAborted()
      const manager = document.documentElement.dataset.platform === 'darwin' ? 'menu.finder' : 'menu.reveal'
      const zipName = directoryBaseName(path) + '.zip'
      return [buildDirectoryDownloadAction({
        url, zipName, available, fileActions, fileLabel, openPath: nativeOpener(session), manager, notify, separatorBefore: true,
      })]
    },
  }
}

export function nativeWorkspaceDownloadMenu({ session, fileActions, fileLabel, notify }: NativeMenu) {
  return {
    id: 'direct-chat.native.workspace.download',
    target: 'workspace' as const,
    order: 250,
    async resolve({ workspaceId, path, displayTitle }: { workspaceId?: string; path?: string; displayTitle?: string }, signal: AbortSignal) {
      if (!workspaceId) return []
      const url = new URL('/api/direct-chat/native/download-dir', document.baseURI)
      url.searchParams.set('workspaceId', workspaceId)
      if (path) url.searchParams.set('path', path)
      const available = await fetch(url, { method: 'HEAD', signal, credentials: 'same-origin' }).then(res => res.ok).catch(() => false)
      signal.throwIfAborted()
      const manager = document.documentElement.dataset.platform === 'darwin' ? 'menu.finder' : 'menu.reveal'
      const zipName = directoryBaseName(path, displayTitle) + '.zip'
      return [buildDirectoryDownloadAction({
        url, zipName, available, fileActions, fileLabel, openPath: nativeOpener(session), manager, notify, separatorBefore: true,
      })]
    },
  }
}
