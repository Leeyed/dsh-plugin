import type { IncomingMessage, ServerResponse } from 'node:http'
import { body, json, reject, textField } from './http.mjs'
import { sendDirectoryDownload } from './workspace-archive.mjs'
import { workspaceDiff, workspaceDiffText } from './workspace-diff.mjs'
import {
  inspectWorkspaceEntry, listWorkspaceDirectory, openMediaFile, previewFile, sendDocument, sendDownload, sendMedia,
} from './workspace-file.mjs'
import { createWorkspaceWorktree, gitBranchInfo } from './workspace-worktree.mjs'

type Services<R> = {
  signal: AbortSignal
  mediaRoot: string
  cachedRecord(id: string): R | undefined
  indexedRecord(id: string): Promise<R | undefined>
  requirePresent(id: string, record: R | undefined): void
  workspaceScope(record: R, path: string | null): { requestedPath: string | null; allowedRoots?: readonly string[] }
  mediaDirectory(id: string): string | undefined
  storedAttachment(record: R | undefined, key: string | null): {
    attachment: { name?: string }; directory: string; filename: string
  }
  officeKit(): Parameters<typeof sendDocument>[4]['officeKit']
}

const reads = new Set(['attachment', 'file', 'files', 'entry-kind', 'diff', 'diff-text', 'media', 'document'])

export function createSessionWorkspaceHttp<R extends { id: string; cwd: string }>(services: Services<R>) {
  const { mediaRoot, mediaDirectory, storedAttachment, requirePresent } = services

  async function withSignal(res: ServerResponse, run: (signal: AbortSignal) => Promise<void>) {
    const closed = new AbortController()
    const onClose = () => closed.abort()
    res.once('close', onClose)
    try {
      await run(AbortSignal.any([services.signal, closed.signal]))
    } finally { res.off('close', onClose) }
  }

  async function worktree(req: IncomingMessage, res: ServerResponse) {
    const data = await body(req)
    const cwd = data.cwd
    if (typeof cwd !== 'string' || !cwd) throw reject(400, 'Expected a workspace path')
    const from = data.from == null ? null : textField(data.from, 'from')
    return withSignal(res, async signal => {
      const created = await createWorkspaceWorktree(cwd, from, signal)
      if (!res.destroyed) json(res, 201, created)
    })
  }

  // Return undefined synchronously for unrelated routes, including unsupported methods.
  function handleWorkspaceGit(req: IncomingMessage, res: ServerResponse, url: URL) {
    if (url.pathname === '/api/direct-chat/workspaces/git-branches' && req.method === 'GET') {
      return withSignal(res, async signal => {
        const info = await gitBranchInfo(url.searchParams.get('cwd') || '', signal)
        if (!res.destroyed) json(res, 200, info)
      })
    }
    if (url.pathname === '/api/direct-chat/workspaces/worktree' && req.method === 'POST') return worktree(req, res)
  }

  function handleSessionWorkspace(req: IncomingMessage, res: ServerResponse, url: URL, id: string, action: string | undefined) {
    if (!action) return
    const download = action === 'download' || action === 'download-dir'
    if (req.method === 'GET' ? download || reads.has(action) : req.method === 'HEAD' && download) {
      return serve(req, res, url.searchParams, id, action)
    }
  }

  async function serve(req: IncomingMessage, res: ServerResponse, query: URLSearchParams, id: string, action: string) {
    const cached = services.cachedRecord(id)
    if (action === 'attachment') {
      requirePresent(id, cached)
      const { attachment, directory, filename } = storedAttachment(cached, query.get('key'))
      const preview = await previewFile(directory, filename, { privateRoot: mediaRoot, privateDirectory: directory })
      return json(res, 200, { ...preview, path: attachment.name })
    }

    const record = cached ?? await services.indexedRecord(id)
    if (!record) throw reject(404, 'Unknown session')
    requirePresent(id, record)
    const path = query.get('path')
    const headersOnly = req.method === 'HEAD'
    const range = req.headers.range
    // Downloads never inherit the session's extra readable roots or attachment directory.
    if (action === 'download') return sendDownload(res, record.cwd, path, { privateRoot: mediaRoot, range, headersOnly })
    if (action === 'download-dir') {
      return withSignal(res, signal => sendDirectoryDownload(res, record.cwd, path ?? '', {
        privateRoot: mediaRoot, headersOnly, signal,
      }))
    }
    if (action === 'diff' || action === 'diff-text') {
      return withSignal(res, async signal => {
        try {
          const scope = query.get('scope') ?? 'uncommitted'
          const options = { privateRoot: mediaRoot }
          const changes = action === 'diff' ? await workspaceDiff(record.cwd, signal, scope, options)
            : await workspaceDiffText(record.cwd, signal, scope, path, query.get('digest'), options)
          if (!res.destroyed) json(res, 200, changes)
        } catch (error) {
          if (!res.destroyed) throw error
        }
      })
    }

    const key = query.get('attachment')
    const stored = key !== null && (action === 'media' || action === 'document') ? storedAttachment(record, key) : undefined
    const cwd = stored?.directory ?? record.cwd
    const { requestedPath, allowedRoots } = stored ? { requestedPath: stored.filename } : services.workspaceScope(record, path)
    const scope = { allowedRoots, privateRoot: mediaRoot, privateDirectory: stored?.directory ?? mediaDirectory(record.id) }
    if (action === 'entry-kind') return json(res, 200, await inspectWorkspaceEntry(cwd, requestedPath, scope))
    if (action === 'files') return json(res, 200, await listWorkspaceDirectory(cwd, requestedPath ?? '', scope))
    if (action === 'document') {
      return withSignal(res, async signal => {
        try {
          await sendDocument(res, cwd, requestedPath, scope, {
            officeKit: services.officeKit(), sessionId: record.id, range, signal,
          })
        } catch (error) {
          if (!res.destroyed) throw error
        }
      })
    }
    if (action === 'media') return sendMedia(res, await openMediaFile(cwd, requestedPath, scope), range)
    return json(res, 200, await previewFile(cwd, requestedPath, scope))
  }

  return { handleWorkspaceGit, handleSessionWorkspace }
}
