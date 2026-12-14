type Shortcut = {
  key:string; target:unknown; defaultPrevented?:boolean; nativeEvent?:{isComposing?:boolean}; isComposing?:boolean
  altKey?:boolean; metaKey?:boolean; ctrlKey?:boolean; shiftKey?:boolean
  stopPropagation():void; preventDefault():void
}

function isTerminalInput(target:unknown):target is HTMLTextAreaElement {
  return !!target && typeof target === 'object' && 'matches' in target && typeof target.matches === 'function' &&
    target.matches('textarea.xterm-helper-textarea')
}

function terminalSelection(terminal:Element, view:Window & typeof globalThis) {
  if (!view.DataTransfer || !view.ClipboardEvent) return ''
  // xterm's copy handler provides its selection, including wrapped and scrolled lines.
  const clipboardData = new view.DataTransfer()
  terminal.dispatchEvent(new view.ClipboardEvent('copy', { clipboardData, cancelable: true }))
  return clipboardData.getData('text/plain')
}

export function handleTerminalClipboardKeyDown(event:Shortcut) {
  if (event.defaultPrevented || event.altKey || event.nativeEvent?.isComposing || event.isComposing) return
  const target = event.target
  if (!isTerminalInput(target)) return
  const { ownerDocument } = target
  const view = ownerDocument.defaultView
  if (!view) return
  const mac = view.navigator.platform.startsWith('Mac')
  if (mac ? (!event.metaKey || event.ctrlKey) : (!event.ctrlKey || event.metaKey)) return

  const key = event.key.toLowerCase()
  if (key === 'v') {
    // Let the browser's paste event reach xterm so it applies bracketed paste mode.
    event.stopPropagation()
    return
  }
  if (key !== 'c') return
  const terminal = target.closest('.xterm')
  if (!terminal) return
  const selection = terminalSelection(terminal, view)
  if (!selection && !event.shiftKey) return
  event.stopPropagation()
  if (!event.shiftKey) return
  event.preventDefault()
  if (selection && !ownerDocument.execCommand?.('copy')) {
    void view.navigator.clipboard?.writeText(selection).catch(() => {})
  }
}
