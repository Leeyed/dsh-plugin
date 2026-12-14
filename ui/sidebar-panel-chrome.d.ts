import type { ReactNode } from 'react'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'

// ui/build.mts exposes this private component only in the plugin bundle.
export function PanelChrome(props: {
  sessionId: string
  fullscreen: boolean
  actions: { toggleExpanded(sessionId: string): void }
  toggleFullscreen(): void
  shortcuts: readonly ShortcutCatalogEntry[]
  t(key: string): string
}): ReactNode
