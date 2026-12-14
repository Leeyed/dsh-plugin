import type { StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'

export const nativeDirectorySlot = 'sidebar.workspaces.directoryFlow'
export const sidebarDirectorySlot = 'direct-chat.sidebar.directoryFlow'
export const sidebarActionsSlot = 'direct-chat.sidebar.row.action'
type NativeSlot = typeof nativeDirectorySlot | 'sidebar.workspaces.session.row.action'
type ChildSlot = typeof sidebarDirectorySlot | typeof sidebarActionsSlot

type Options = Pick<StoredEntry,'select'|'inject'|'locale'>
type Entry = Options & Pick<StoredEntry,'component'> & Partial<Pick<StoredEntry,'options'>>
type Dispose = () => void
export type DirectorySlots = {
  entriesOfSlot(name:NativeSlot):readonly Entry[]
  register(options:Options & {name:ChildSlot; id?:string; order?:number}, component:unknown):Dispose
  subscribe(name:NativeSlot, notify:()=>void):Dispose
}

// The merged browser can only render its own child slots. Keep the host's
// elected components and injection factories, including permission checks.
export function connectSidebarChildren(slots: DirectorySlots, target: ChildSlot) {
  const list = target === sidebarActionsSlot
  const nativeSlot = list ? 'sidebar.workspaces.session.row.action' : nativeDirectorySlot
  const mounted = new Map<Entry, Dispose>()
  const sync = () => {
    const entries = slots.entriesOfSlot(nativeSlot)
    for (const [entry, dispose] of mounted) {
      if (entries.includes(entry)) continue
      dispose()
      mounted.delete(entry)
    }
    for (const entry of entries) {
      if (mounted.has(entry)) continue
      const { select, inject, locale } = entry
      const row = list ? { id: entry.options?.id, order: entry.options?.order } : {}
      mounted.set(entry, slots.register({ name: target, select, inject, locale, ...row }, entry.component))
    }
  }
  sync()
  const unsubscribe = slots.subscribe(nativeSlot, sync)
  return () => {
    unsubscribe()
    for (const dispose of mounted.values()) dispose()
    mounted.clear()
  }
}
