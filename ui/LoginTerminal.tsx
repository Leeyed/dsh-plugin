import { Component, useContext, useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { TerminalHostContext, useNativeTerminalBody, useNativeTerminalTheme } from './RightbarTerminal.tsx'
import type { LoginTerminalModel } from './login-terminal.mts'
import { handleTerminalClipboardKeyDown } from './terminal-clipboard.mts'

type Props = {
  model?: LoginTerminalModel
  t(key: string): string
  onClose(): void
  onRendererError(): void
}

class LoginTerminalBoundary extends Component<{ onError(): void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch() { this.props.onError() }
  render() { return this.state.failed ? null : this.props.children }
}

function LoginTerminalScreen({ model, t, onRendererError }: Pick<Props, 't' | 'onRendererError'> & { model: LoginTerminalModel }) {
  const { NativeTerminalBody, loadError } = useNativeTerminalBody()
  const useTheme = useNativeTerminalTheme(useContext(TerminalHostContext))
  const status = useSyncExternalStore(model.subscribe, model.getStatus)
  useEffect(() => { if (loadError) onRendererError() }, [loadError, onRendererError])

  const message = !NativeTerminalBody || status === 'connecting' ? 'engineSettings.terminalConnecting'
    : status === 'awaiting-result' ? 'engineSettings.terminalFinishing'
    : status === 'disconnected' ? 'engineSettings.terminalDisconnected' : null
  return <>
    {message && <p className="dchat-login-terminal-status" role={status === 'disconnected' ? 'alert' : 'status'}>{t(message)}</p>}
    {NativeTerminalBody && (status === 'connecting' || status === 'connected') && <div
      className="dchat-native-terminal-host" onKeyDownCapture={handleTerminalClipboardKeyDown}>
      <NativeTerminalBody
        useTabInfo={() => ({ tab: { id: 'login', visible: true, actions: { openTab() {} } } })}
        useTerminal={() => useSyncExternalStore(model.subscribe, model.getSnapshot)}
        useTheme={useTheme}
        view={() => model}
        t={() => t('engineSettings.terminalTitle')}
      />
    </div>}
  </>
}

export function LoginTerminal({ model, t, onClose, onRendererError }: Props) {
  const title = t('engineSettings.terminalTitle')
  return <Modal open className="dchat-login-terminal" contentClassName="dchat-login-terminal-content"
    title={title} closeLabel={t('close')} onClose={onClose}>
    <div className="dchat-login-terminal-surface">
      {model ? <LoginTerminalBoundary onError={onRendererError}>
        <LoginTerminalScreen model={model} t={t} onRendererError={onRendererError} />
      </LoginTerminalBoundary> : <p className="dchat-login-terminal-status" role="status">{t('engineSettings.terminalConnecting')}</p>}
    </div>
  </Modal>
}
