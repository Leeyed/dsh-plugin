import { useCallback, useMemo } from 'react'
import { fileUriReference, inlineFileReference, markdownFileReference } from './file-references.mts'
import { inspectWorkspaceEntry } from './chat-api.mts'
import { openExternalLink } from './host-integration.mts'
import type { WorkspaceController } from './workspace-diff-view.mts'

type Position = { line?: number }
export function useWorkspaceMarkdown(controller: WorkspaceController, id: string | undefined, t: (key: string, params?: Record<string, string>) => string) {
  const openFile = useCallback((path: string, { line }: Position = {}) => {
    if (id) void controller.openPath(id, path, line, inspectWorkspaceEntry)
  }, [controller, id])
  const openMarkdownFile = useCallback((path: string, { line }: Position = {}) => {
    const location = markdownFileReference(path, line)
    openFile(location.path, location)
  }, [openFile])
  const openMarkdownExternalLink = useCallback((href: string) => {
    const file = fileUriReference(href)
    if (file) {
      openFile(file.path, { line: file.line })
      return
    }
    openExternalLink(href)
  }, [openFile])
  const fileMentions = useMemo(() => ({
    resolve(value: string) {
      const file = inlineFileReference(value)
      if (!file) return
      return { open: () => openFile(file.path, { line: file.line }), label: t('file.open', { path: value }), title: value }
    },
  }), [openFile, t])
  return { openFile, openMarkdownFile, openMarkdownExternalLink, fileMentions }
}
