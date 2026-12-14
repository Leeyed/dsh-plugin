import { readSidebarValue, writeSidebarValue, type StorageSource, type FileRequest, type PlanRequest, type TreeLocation } from './workspace-sidebar-storage.mts'
import type { inspectWorkspaceEntry } from './chat-api.mts'
import type { FilePreviewTarget } from './FilePreview.tsx'

type FormatQuote = (index:number)=>string
type Target = FilePreviewTarget & {addReviewToInput?:(format:FormatQuote)=>boolean}
type View = 'changes' | 'guide' | 'files' | 'plan'
type Preview = Pick<Target,'id'|'cwd'> & {requested:FileRequest | PlanRequest}
type Snapshot = {open:boolean;view:View;target:Target | null;file:Preview | null;layoutSeat:boolean}
type DirectoryRequest = Pick<Target,'id'|'cwd'> & {location:TreeLocation & {token:number}}
type Surface<Tab extends string> = {layout:{nodes:Readonly<Record<string,{tabs:readonly Tab[]} | {kind:'split'}>>}}
export type WorkspaceController = ReturnType<typeof createWorkspaceDiffController>

export function createWorkspaceDiffController(storage?:StorageSource) {
  const visibility = new Map<string,boolean>()
  const listeners = new Set<()=>void>()
  const workspaces = new Map<string,string>()
  const views = new Map<string,View>()
  let snapshot:Snapshot = { open: false, view: 'changes', target: null, file: null, layoutSeat: false }
  let directoryRequest:DirectoryRequest | null = null
  let lookup: AbortController | undefined
  const cancelLookup = () => {
    lookup?.abort()
    lookup = undefined
  }
  const publish = (next:Snapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const readVisibility = (target:Target | null) => {
    if (!target?.id) return undefined
    const key = workspaceSessionKey(target)
    return visibility.get(key) ?? readSidebarValue(key, 'open', storage)
  }
  const setVisibility = (next:Snapshot) => {
    cancelLookup()
    if (next.target?.id) {
      const key = workspaceSessionKey(next.target)
      views.set(key, next.view)
      visibility.set(key, next.open)
      writeSidebarValue(key, 'open', next.open, storage)
    }
    publish(next)
  }
  const toggle = (view:View) => setVisibility({ ...snapshot, view, open: !snapshot.open || snapshot.view !== view })
  return {
    getSnapshot: () => snapshot,
    getDirectoryRequest: () => directoryRequest,
    knownCwd: (id:string) => workspaces.get(id),
    subscribe(listener:()=>void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    toggle() { toggle('changes') },
    openGuide() { setVisibility({ ...snapshot, view: 'guide', open: true, file: null }) },
    toggleFiles() {
      directoryRequest = null
      const open = !snapshot.open || snapshot.view !== 'files' || Boolean(snapshot.file)
      setVisibility({ ...snapshot, view: 'files', open, file: null })
    },
    browseFiles() {
      directoryRequest = null
      setVisibility({ ...snapshot, view: 'files', open: true, file: null })
    },
    openDirectory(id:string, path:string) {
      const target = snapshot.target
      if (!id || target?.id !== id || typeof path !== 'string' || !path) return false
      const location = workspaceFileLocation(target.cwd, path, { expandSelf: true })
      if (!location) return false
      directoryRequest = { id, cwd: target.cwd, location: { ...location, token: Date.now() + Math.random() } }
      setVisibility({ ...snapshot, view: 'files', open: true, file: null })
      return true
    },
    openFile(id:string, requested:FileRequest) {
      const target = snapshot.target
      if (!id || target?.id !== id || typeof requested?.path !== 'string' || !requested.path) return
      directoryRequest = null
      setVisibility({ ...snapshot, view: 'files', open: true, file: { id, cwd: target.cwd, requested } })
    },
    async openPath(id:string, path:string, line:number | undefined, inspect:typeof inspectWorkspaceEntry) {
      if (!id || snapshot.target?.id !== id || typeof path !== 'string' || !path) return
      if (line !== undefined) return this.openFile(id, { path, line })
      cancelLookup()
      const pending = new AbortController()
      lookup = pending
      const entry = await inspect(id, path, pending.signal).catch(() => undefined)
      if (pending.signal.aborted) return
      lookup = undefined
      if (entry?.kind === 'directory' && this.openDirectory(id, entry.path || path)) return
      this.openFile(id, { path })
    },
    openPlan(id:string, plan:{key?:string;title?:string;markdown:string}) {
      const target = snapshot.target
      if (!id || target?.id !== id || typeof plan?.markdown !== 'string' || !plan.markdown.trim()) return
      directoryRequest = null
      setVisibility({
        ...snapshot,
        view: 'plan',
        open: true,
        file: {
          id,
          cwd: target.cwd,
          requested: {
            planKey: String(plan.key || 'plan'),
            title: typeof plan.title === 'string' ? plan.title : '',
            markdown: plan.markdown,
          },
        },
      })
    },
    close() {
      cancelLookup()
      if (snapshot.open) setVisibility({ ...snapshot, open: false })
    },
    revealRestoredTerminals(key:string) {
      const target = snapshot.target
      if (snapshot.open || !target?.id || workspaceSessionKey(target) !== key || readVisibility(target) === false) return
      setVisibility({ ...snapshot, open: true, view: 'guide', file: null })
    },
    addReviewToInput(target:Target | null, format:FormatQuote) {
      return target === snapshot.target && target?.addReviewToInput?.(format) === true
    },
    useLayoutSeat(layoutSeat:boolean) { publish({ ...snapshot, layoutSeat }) },
    bindTarget(target:Target | null) {
      cancelLookup()
      const file = snapshot.file
      if (directoryRequest && (directoryRequest.id !== target?.id || directoryRequest.cwd !== target?.cwd)) {
        directoryRequest = null
      }
      const savedVisibility = readVisibility(target)
      const scope = target?.id ? workspaceSessionKey(target) : undefined
      if (target?.id) workspaces.set(target.id, target.cwd)
      publish({
        ...snapshot,
        open: savedVisibility === true,
        view: (scope && views.get(scope)) || 'changes',
        target,
        file: file?.id === target?.id && file?.cwd === target?.cwd ? file : null,
      })
      return () => {
        if (snapshot.target === target) {
          cancelLookup()
          publish({ ...snapshot, open: false, target: null })
        }
      }
    },
  }
}

export function appendReviewQuote(draft:string, format:FormatQuote) {
  const indices = Array.from(draft.matchAll(/(?:^|\n)(?:> )?## User Comment (\d+)/g), match => Number(match[1]))
  const last = indices.reduce((latest, index) => Number.isSafeInteger(index) ? Math.max(latest, index) : latest, 0)
  const separator = !draft || draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n'
  return draft + separator + format(last + 1)
}

export function workspaceSessionKey(target:Target | null) {
  return 'direct-chat:' + JSON.stringify([target?.id, target?.cwd])
}

export function workspaceTabMenuGroup<Tab extends string>(surface:Surface<Tab> | undefined, paneId:string, tabId:Tab) {
  const node = surface?.layout.nodes[paneId]
  const tabs = node && 'tabs' in node ? node.tabs : undefined
  const index = tabs?.indexOf(tabId) ?? -1
  if (!tabs || index < 0) return null
  return { others: tabs.filter(id => id !== tabId), right: tabs.slice(index + 1) }
}

export function workspaceFileLocation(cwd:string, path:string, { expandSelf = false } = {}):TreeLocation | null {
  if (!cwd || typeof path !== 'string' || !path) return null
  const root = cwd.replaceAll('\\', '/').replace(/\/+$/, '')
  let relative = path.replaceAll('\\', '/').replace(/\/+$/, '')
  if (/^(?:\/|[a-z]:(?:\/|$))/i.test(relative)) {
    const windows = /^[a-z]:|^\/\//i.test(root)
    const same = windows ? relative.toLowerCase() === root.toLowerCase() : relative === root
    if (same) return { path: '', folders: [], root: true }
    const prefix = root + '/'
    if (!(windows ? relative.toLowerCase().startsWith(prefix.toLowerCase()) : relative.startsWith(prefix))) return null
    relative = relative.slice(prefix.length)
  }
  const parts:string[] = []
  for (const part of relative.split('/')) {
    if (part === '..') {
      if (!parts.length) return null
      parts.pop()
    } else if (part && part !== '.') parts.push(part)
  }
  if (!parts.length) return { path: '', folders: [], root: true }
  const target = parts.join('/')
  const ancestors = parts.slice(1).map((_, index) => parts.slice(0, index + 1).join('/'))
  return { path: target, folders: expandSelf ? [...ancestors, target] : ancestors }
}
