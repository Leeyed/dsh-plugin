import type { SidebarRightOpenResourceOptions, SidebarRightPlacement } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'

type TabOptions = Pick<SidebarRightPlacement, 'paneId'>
type ResourceOptions = SidebarRightOpenResourceOptions & { line?: number }
type SidebarRight = {
  openResource?(address: string, options?: ResourceOptions): void
  openResourceIn?(sessionId: SessionId, address: string, options?: ResourceOptions): void
  openTab?(kind: string, options: TabOptions): void
  openTabIn?(sessionId: SessionId, kind: string, options: TabOptions): void
  isExpanded?(): boolean
  toggleExpanded?(): void
}
type Probe<T> = (sessionId: string, path: string) => Promise<{ ok: true; value: T } | { ok: false; error: { code: string } }>
type FolderJump = {
  sidebarRight?: SidebarRight
  workspaceFiles?: { stat?: Probe<unknown>; list?: Probe<{ path: string }> }
  sessions?: { list: { getSnapshot(): { byId: Readonly<Record<string, { cwd?: string } | undefined>> } } }
  doc?: Document | null
}
type RevealOptions = { doc?: Document | null; cwd: string; relativePath: string; timeoutMs?: number; highlightMs?: number }

const FILE_ADDRESS_PREFIX = 'dsh-resource://file/'

export function parseNativeFileAddress(address: unknown) {
  if (typeof address !== 'string' || !address.startsWith(FILE_ADDRESS_PREFIX)) return null
  const rest = address.slice(FILE_ADDRESS_PREFIX.length)
  if (!rest.startsWith('session/')) return null
  const afterScope = rest.slice('session/'.length)
  const slash = afterScope.indexOf('/')
  if (slash <= 0) return null
  try {
    const sessionId = decodeURIComponent(afterScope.slice(0, slash))
    const rawPath = afterScope.slice(slash + 1)
    if (!sessionId) return null
    if (!rawPath) return { sessionId, path: '' }
    const path = rawPath.split('/').map(segment => decodeURIComponent(segment)).join('/')
    return { sessionId, path }
  } catch {
    return null
  }
}

export function normalizeDirectoryProbePath(path: unknown, cwd = '') {
  if (typeof path !== 'string') return ''
  const trimmed = path.trim()
  if (!trimmed || trimmed === '.') return cwd || '.'
  if (/^\/+$/.test(trimmed)) return '/'
  if (/^[a-z]:[\\/]+$/i.test(trimmed)) return trimmed.slice(0, 2) + '/'
  return trimmed.replace(/[/\\]+$/, '')
}

export function nativeFolderChain(cwd: unknown, relativePath: unknown) {
  if (typeof cwd !== 'string' || !cwd) return []
  const root = cwd.replace(/[/\\]+$/, '')
  if (typeof relativePath !== 'string' || !relativePath || relativePath === '.') return []
  const parts = relativePath.replaceAll('\\', '/').split('/').filter(part => part && part !== '.')
  const chain: string[] = []
  let current = root
  for (const part of parts) {
    current = `${current}/${part}`
    chain.push(current)
  }
  return chain
}

function isWindowsPath(path: string) {
  const normalized = path.replaceAll('\\', '/')
  return /^[a-z]:\//i.test(normalized) || normalized.startsWith('//')
}

function findFilesPage(doc: Document) {
  const pages = Array.from(doc?.querySelectorAll?.<HTMLElement>('[data-files-page]') ?? [])
  if (!pages.length) return null
  return pages.find(page => page.offsetParent !== null) ?? pages[0]
}

function readPageRoot(page: Element, fallbackCwd: string) {
  const rootEl = page?.querySelector?.('[data-files-root]')
  const attrRoot = rootEl?.getAttribute?.('data-files-root')
  if (attrRoot) return attrRoot
  const headerPath = page?.querySelector?.('[data-files-path]')
  const titlePath = headerPath?.getAttribute?.('title')
  if (titlePath && (titlePath.startsWith('/') || /^[a-z]:[\\/]/i.test(titlePath))) return titlePath
  return fallbackCwd || ''
}

function findDirectoryRow(page: Element, targetPath: string, caseless: boolean) {
  const rows = Array.from(page.querySelectorAll('li[data-files-entry="directory"][data-files-path]'))
  if (!caseless) return rows.find(row => row.getAttribute('data-files-path') === targetPath) ?? null
  const lower = targetPath.toLowerCase()
  return rows.find(row => row.getAttribute('data-files-path')?.toLowerCase() === lower) ?? null
}

export function revealNativeDirectory({ doc, cwd, relativePath, timeoutMs = 5_000, highlightMs = 2_600 }: RevealOptions) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return () => {}
  let active = true
  let observer: MutationObserver | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let highlightTimer: ReturnType<typeof setTimeout> | null = null
  let highlighted: Element | null = null

  const clearHighlight = () => {
    if (highlightTimer) {
      clearTimeout(highlightTimer)
      highlightTimer = null
    }
    if (highlighted) {
      highlighted.removeAttribute('data-dchat-located')
      highlighted = null
    }
    for (const stale of doc.querySelectorAll('[data-dchat-located="true"]')) {
      stale.removeAttribute('data-dchat-located')
    }
  }

  const stop = () => {
    active = false
    if (observer) {
      observer.disconnect()
      observer = null
    }
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }

  const markTarget = (element: Element) => {
    if (!element) return
    clearHighlight()
    element.setAttribute('data-dchat-located', 'true')
    highlighted = element
    element.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    highlightTimer = setTimeout(clearHighlight, highlightMs)
  }

  const step = () => {
    if (!active) return
    const page = findFilesPage(doc)
    if (!page) return
    const effectiveRoot = readPageRoot(page, cwd)
    const chain = nativeFolderChain(effectiveRoot, relativePath)
    const caseless = isWindowsPath(effectiveRoot)
    if (chain.length === 0) {
      const rootHeader = page.querySelector('[data-files-path]')
      if (rootHeader) {
        markTarget(rootHeader)
        stop()
      }
      return
    }
    for (let index = 0; index < chain.length; index++) {
      const dirPath = chain[index]
      const row = findDirectoryRow(page, dirPath, caseless)
      if (!row) return
      const button = row.querySelector<HTMLButtonElement>(':scope > div > button[aria-expanded]') ?? row.querySelector<HTMLButtonElement>('button[aria-expanded]')
      if (!button) return
      if (button.getAttribute('aria-expanded') === 'false') {
        button.click()
        if (index < chain.length - 1) return
      }
      if (index === chain.length - 1) {
        markTarget(button)
        stop()
        return
      }
    }
  }

  const MutationObs = doc.defaultView?.MutationObserver ?? globalThis.MutationObserver
  const root = doc.body ?? doc.documentElement
  if (MutationObs && root) {
    observer = new MutationObs(() => step())
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded', 'data-files-path'] })
  }
  timer = setTimeout(stop, timeoutMs)
  queueMicrotask(step)

  return () => {
    stop()
    clearHighlight()
  }
}

export function installNativeFolderJump({ sidebarRight, workspaceFiles, sessions, doc = globalThis.document }: FolderJump) {
  if (!sidebarRight || !workspaceFiles) return () => {}
  if (typeof sidebarRight.openResource !== 'function' && typeof sidebarRight.openResourceIn !== 'function') return () => {}

  const hasOwnOpenResource = Object.prototype.hasOwnProperty.call(sidebarRight, 'openResource')
  const hasOwnOpenResourceIn = Object.prototype.hasOwnProperty.call(sidebarRight, 'openResourceIn')
  const origOpenResource = sidebarRight.openResource
  const origOpenResourceIn = sidebarRight.openResourceIn
  let cancelReveal: (() => void) | null = null
  let sequence = 0
  let disposed = false

  const openFilesTab = (sessionId: string, options?: ResourceOptions) => {
    const tabOptions = options?.paneId !== undefined ? { paneId: options.paneId } : {}
    if (typeof sidebarRight.openTabIn === 'function') {
      sidebarRight.openTabIn(SessionId(sessionId), 'files', tabOptions)
    } else if (typeof sidebarRight.openTab === 'function') {
      sidebarRight.openTab('files', tabOptions)
    }
    if (typeof sidebarRight.isExpanded === 'function' && !sidebarRight.isExpanded() && typeof sidebarRight.toggleExpanded === 'function') {
      sidebarRight.toggleExpanded()
    }
  }

  const intercept = (explicitSessionId: string | undefined, address: string, options: ResourceOptions | undefined, fallback: () => void) => {
    if (disposed) return fallback()
    const token = ++sequence
    cancelReveal?.()
    cancelReveal = null
    if (options?.line !== undefined || (options?.params && 'line' in options.params && options.params.line !== undefined)) return fallback()
    const parsed = parseNativeFileAddress(address)
    if (!parsed) return fallback()
    const targetSessionId = explicitSessionId ?? parsed.sessionId
    const cwd = sessions?.list?.getSnapshot?.()?.byId?.[targetSessionId]?.cwd || ''
    const probePath = normalizeDirectoryProbePath(parsed.path, cwd)
    if (!probePath) return fallback()

    const run = async () => {
      try {
        const statResult = typeof workspaceFiles.stat === 'function'
          ? await workspaceFiles.stat(targetSessionId, probePath)
          : null
        if (disposed || token !== sequence) return
        if (statResult?.ok === true) {
          fallback()
          return
        }
        if (statResult && statResult.error?.code !== 'workspace-file/not-regular-file') {
          fallback()
          return
        }
        const listResult = typeof workspaceFiles.list === 'function'
          ? await workspaceFiles.list(targetSessionId, probePath)
          : null
        if (disposed || token !== sequence) return
        if (listResult?.ok === true) {
          openFilesTab(targetSessionId, options)
          cancelReveal = revealNativeDirectory({ doc, cwd, relativePath: listResult.value?.path ?? '' })
          return
        }
      } catch {}
      if (!disposed && token === sequence) fallback()
    }
    void run()
  }

  if (typeof origOpenResource === 'function') {
    sidebarRight.openResource = function openResourceWithFolderJump(address, options) {
      return intercept(undefined, address, options, () => origOpenResource.call(this, address, options))
    }
  }
  if (typeof origOpenResourceIn === 'function') {
    sidebarRight.openResourceIn = function openResourceInWithFolderJump(sessionId, address, options) {
      return intercept(sessionId, address, options, () => origOpenResourceIn.call(this, sessionId, address, options))
    }
  }

  const installedOpenResource = sidebarRight.openResource
  const installedOpenResourceIn = sidebarRight.openResourceIn
  return () => {
    disposed = true
    cancelReveal?.()
    cancelReveal = null
    if (typeof origOpenResource === 'function' && sidebarRight.openResource === installedOpenResource) {
      if (hasOwnOpenResource) sidebarRight.openResource = origOpenResource
      else delete sidebarRight.openResource
    }
    if (typeof origOpenResourceIn === 'function' && sidebarRight.openResourceIn === installedOpenResourceIn) {
      if (hasOwnOpenResourceIn) sidebarRight.openResourceIn = origOpenResourceIn
      else delete sidebarRight.openResourceIn
    }
  }
}
