import { Component, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import { DocumentModulesContext } from './DocumentPreview.tsx'
import { createPtyTerminalModel } from './terminal-session.mts'
import { handleTerminalClipboardKeyDown } from './terminal-clipboard.mts'

type Theme = { fontFamilies: { terminal: string }; fontSizes: { terminal: number } }
// Without a theme service, a body palette change still needs to invalidate xterm's computed colors.
const fallbackTheme = { fontFamilies: { terminal: '' }, fontSizes: { terminal: 13 } }
const darkFallbackTheme = { ...fallbackTheme }
type Model = ReturnType<typeof createPtyTerminalModel>
export type TerminalBodyProps = {
  useTabInfo(): { tab: { id: string; visible: boolean; actions: { openTab(): void } } }
  useTerminal(id: string): ReturnType<Model['getSnapshot']>
  useTheme<T>(selector: (theme: Theme) => T): T
  view(id: string): Model
  t(key: string, params?: Record<string, string>): string
}
export type TerminalHost = { getTheme(): Theme | undefined; subscribeTheme(listener: () => void): () => void }
export const TerminalHostContext = createContext<TerminalHost | null>(null)
type TerminalProps = {
  id: string; termId: string; initialCwd: string; onTitle(title: string): void; onReplaceTerminal(): void
  t(key: string, params?: Record<string, string>): string
  terminalHost: TerminalHost
}

function isTerminalBody(body: unknown): body is ComponentType<TerminalBodyProps> {
  return typeof body === 'function'
}

class TerminalErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
  render() {
    if (this.state.error) {
      const msg = String(this.state.error?.message || this.state.error)
      const stack = typeof this.state.error?.stack === 'string'
        ? this.state.error.stack.split('\n').slice(0, 5).join('\n')
        : ''
      return <div className="dchat-preview-status" role="alert" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
        <span>{msg}</span>
        {stack && <code style={{ fontSize: 11, opacity: 0.75 }}>{stack}</code>}
      </div>
    }
    return this.props.children
  }
}

export function useNativeTerminalBody() {
  const [NativeTerminalBody, setNativeTerminalBody] = useState<ComponentType<TerminalBodyProps> | null>(null)
  const [loadError, setLoadError] = useState('')
  const getModules = useContext(DocumentModulesContext)
  useEffect(() => {
    let active = true
    Promise.resolve().then(() => active && getModules?.()?.importChunk('@deepseek-ai/dsh-client-ui-sidebar-terminal', 'client.terminal.js'))
      .then(module => {
        const body = module && typeof module === 'object' && 'TerminalBody' in module ? module.TerminalBody : undefined
        if (!isTerminalBody(body)) throw new Error('Terminal renderer unavailable')
        if (active) setNativeTerminalBody(() => body)
      }).catch(error => { if (active) setLoadError(error instanceof Error && error.message || 'Failed to load terminal') })
    return () => { active = false }
  }, [getModules])
  return { NativeTerminalBody, loadError }
}

const subscribeWithoutTheme = () => () => {}
export function useNativeTerminalTheme(terminalHost: TerminalHost | null): TerminalBodyProps['useTheme'] {
  const readThemeSnapshot = useCallback(() => terminalHost?.getTheme() ??
    (typeof document !== 'undefined' && document.body?.hasAttribute('data-ds-dark-theme') ? darkFallbackTheme : fallbackTheme), [terminalHost])
  const subscribe = terminalHost?.subscribeTheme ?? subscribeWithoutTheme
  return selector => selector(useSyncExternalStore(subscribe, readThemeSnapshot, readThemeSnapshot))
}

export function RightbarTerminal({ id, termId, initialCwd, terminalHost, onTitle, onReplaceTerminal, t }: TerminalProps) {
  const terminalTitle = useRef(onTitle)
  terminalTitle.current = onTitle
  const model = useMemo(() => createPtyTerminalModel(id, termId, initialCwd, title => terminalTitle.current(title)), [id, termId, initialCwd])
  const { NativeTerminalBody, loadError } = useNativeTerminalBody()

  const useTabInfo = useMemo(() => () => ({
    tab: {
      id: termId,
      visible: true,
      actions: {
        openTab: () => onReplaceTerminal?.(),
      },
    },
  }), [termId, onReplaceTerminal])

  const useTerminal = useCallback(() => useSyncExternalStore(model.subscribe, model.getSnapshot), [model])
  const useTheme = useNativeTerminalTheme(terminalHost)

  const terminalT = useMemo<TerminalBodyProps['t']>(() => (key, params) => {
    switch (key) {
      case 'new': return t('guide.terminalTitle')
      case 'title': return t('guide.terminalTabTitle')
      case 'loading':
      case 'creating':
      case 'connecting': return t('connecting')
      case 'disconnected': return t('disconnected')
      case 'reconnect':
      case 'retry': return t('reconnect')
      case 'control': return t('guide.terminalControl')
      case 'readonly': return t('guide.terminalReadOnly')
      case 'closed': return t('guide.terminalClosed')
      case 'exited': return t('guide.terminalExited', { code: String(params?.code ?? '—') })
      case 'failed': return t('guide.terminalFailed', { message: String(params?.message ?? '') })
      case 'unavailable': return t('file.unsupported')
      case 'missingTerminal': return t('guide.terminalMissing')
      default: return key
    }
  }, [t])

  if (loadError) return <p className="dchat-preview-status" role="alert">{loadError}</p>
  if (!NativeTerminalBody) {
    return <p className="dchat-preview-status" role="status"><StateDot state="ongoing" />{t('connecting')}</p>
  }
  return <div className="dchat-files-pane dchat-native-terminal-host" onKeyDownCapture={handleTerminalClipboardKeyDown}>
    <TerminalErrorBoundary>
      <NativeTerminalBody
        useTabInfo={useTabInfo}
        useTerminal={useTerminal}
        useTheme={useTheme}
        view={() => model}
        t={terminalT}
      />
    </TerminalErrorBoundary>
  </div>
}
