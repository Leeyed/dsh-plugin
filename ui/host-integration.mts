import { useCallback, useSyncExternalStore } from 'react'

type Services = {
  configForms: {
    get?(namespace: 'ui-chat'): { getSnapshot(): { value?: { linkOpening?: string } } } | undefined
    developerTools?: { enabled?: { getSnapshot(): boolean; subscribe(listener: () => void): () => void } }
  }
  sidebarRightTabs: { get(id: 'browser'): unknown }
  sidebarRight: { openTab(id: 'browser', options: { params: { url: string } }): void }
}
type Host = { get?(name: keyof Services): unknown }
let host: Host | undefined

export function configureHostIntegration(ctx: Host) {
  host = ctx
}

function service<K extends keyof Services>(name: K) {
  try { return host?.get?.(name) as Services[K] | undefined } catch { return undefined }
}

function chatSettings() {
  try { return service('configForms')?.get?.('ui-chat') } catch { return undefined }
}

export function openExternalLink(url: unknown) {
  if (typeof url !== 'string' || !url) return
  const tabs = service('sidebarRightTabs')
  const right = service('sidebarRight')
  let opening = 'sidebar'
  try { opening = chatSettings()?.getSnapshot?.()?.value?.linkOpening ?? 'sidebar' } catch {}
  if (opening !== 'new-tab' && tabs?.get?.('browser') !== undefined && typeof right?.openTab === 'function') {
    right.openTab('browser', { params: { url } })
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

// Mirrors DSH's own document preview: interactive HTML stays off until the
// accepted developer-tools preference arrives, and stays available when the
// host does not expose the preference at all.
export function useDeveloperToolsEnabled() {
  const store = (() => {
    try { return service('configForms')?.developerTools?.enabled } catch { return undefined }
  })()
  const subscribe = useCallback((listener: () => void) => store ? store.subscribe(listener) : () => {}, [store])
  const read = useCallback(() => store ? store.getSnapshot() === true : true, [store])
  return useSyncExternalStore(subscribe, read, read)
}
