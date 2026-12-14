const prefix = 'dsh-direct-chat.sidebar.v1'

export type StorageSource = () => {getItem(key:string):string | null | undefined; setItem(key:string,value:string):void} | undefined
type Tabs = Record<string,{kind:string;contentId?:string}>
export type FileRequest = { path: string; line?: number; attachmentId?: string }
export type PlanRequest = { planKey: string; title: string; markdown: string }
export type TreeLocation = { path: string; folders: string[]; root?: boolean; token?: number }
export type TabDetails = {
  requested?: FileRequest | PlanRequest
  location?: TreeLocation | null
  url?: string
  title?: string
}
type Details = Record<string, TabDetails>

export function readSidebarValue(scope:string, type:string, storage:StorageSource = () => globalThis.localStorage):unknown {
  if (!scope) return undefined
  try {
    const value = storage()?.getItem(`${prefix}.${type}.${scope}`)
    if (value != null) return JSON.parse(value)
  } catch {}
}

export function writeSidebarValue(scope:string, type:string, value:unknown, storage:StorageSource = () => globalThis.localStorage) {
  if (!scope) return
  try { storage()?.setItem(`${prefix}.${type}.${scope}`, JSON.stringify(value)) } catch {}
}

export function workspaceTerminalIds(tabs:Tabs | undefined) {
  return Object.values(tabs ?? {}).flatMap(tab => tab.kind === 'terminal' && typeof tab.contentId === 'string' ? [tab.contentId] : [])
}

export function terminalsToRestore<T extends {id:string}>(terminals:T[], tabs:Tabs | undefined, alreadySeen:readonly string[] = []) {
  const known = new Set([...workspaceTerminalIds(tabs), ...alreadySeen])
  return terminals.filter(terminal => {
    if (typeof terminal?.id !== 'string' || !terminal.id || known.has(terminal.id)) return false
    known.add(terminal.id)
    return true
  })
}

function isRecord(value:unknown):value is Record<string,unknown> {
  return !!value && typeof value==='object' && !Array.isArray(value)
}

function restoreTab(value: unknown): TabDetails {
  const tab: TabDetails = {}
  if (!isRecord(value)) return tab
  const { requested, location, title, url } = value
  if (typeof title === 'string') tab.title = title
  if (typeof url === 'string' && /^https?:\/\//i.test(url)) tab.url = url
  if (isRecord(requested)) {
    const { path, line, attachmentId, planKey, title, markdown } = requested
    if (typeof planKey === 'string' && planKey && typeof title === 'string' && typeof markdown === 'string') {
      tab.requested = { planKey, title, markdown }
    } else if (typeof path === 'string' && path && planKey === undefined) {
      tab.requested = { path }
      if (typeof line === 'number' && Number.isSafeInteger(line) && line > 0) tab.requested.line = line
      if (typeof attachmentId === 'string' && attachmentId) tab.requested.attachmentId = attachmentId
    }
  }
  if (location === null) tab.location = null
  if (isRecord(location) && typeof location.path === 'string' && Array.isArray(location.folders)
    && location.folders.every(folder => typeof folder === 'string')) {
    tab.location = { path: location.path, folders: location.folders }
    if (typeof location.root === 'boolean') tab.location.root = location.root
    if (typeof location.token === 'number') tab.location.token = location.token
  }
  return tab
}

export function createWorkspaceTabDetails(scope:string | undefined, storage?:StorageSource) {
  const saved = scope && readSidebarValue(scope, 'details', storage)
  let details:Details = isRecord(saved) ? Object.fromEntries(Object.entries(saved).flatMap(([id, value]) => {
    const tab = restoreTab(value)
    return Object.keys(tab).length ? [[id, tab]] : []
  })) : {}
  const listeners = new Set<()=>void>()
  const publish = (next:Details) => {
    details = next
    if (scope) writeSidebarValue(scope, 'details', details, storage)
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => details,
    subscribe(listener:()=>void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    prune(tabs:Tabs) {
      const retained = Object.entries(details).filter(([id]) => tabs[id])
      if (retained.length !== Object.keys(details).length) publish(Object.fromEntries(retained))
    },
    update(tabId:string, patch:TabDetails) {
      const previous = details[tabId] ?? {}
      const keys: (keyof TabDetails)[] = ['title', 'url', 'requested', 'location']
      if (keys.every(key => !(key in patch) || previous[key] === patch[key])) return
      publish({ ...details, [tabId]: { ...previous, ...patch } })
    },
  }
}
