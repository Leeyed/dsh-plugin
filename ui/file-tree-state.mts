// Outlives WorkspaceFiles mounts, like DSH's per-tab files store: switching to a
// file tab unmounts the tree, and returning restores its expansion and scroll.
type Level = { entries:{name:string;path:string;directory:boolean}[];truncated:boolean }
const states = new Map<string,{expanded:string[];scrollTop:number}>()
const levels = new Map<string,Level>()

const levelKey = (key:string, path:string) => `${key}\u0000${path}`

export function fileTreeKey(target?:{id?:string;cwd?:string} | null) {
  if (!target?.id) return ''
  return `${target.id}\u0000${target.cwd ?? ''}`
}

export function readFileTreeState(key:string) {
  return states.get(key) ?? { expanded: [], scrollTop: 0 }
}

export function saveFileTreeExpanded(key:string, expanded:Iterable<string>) {
  if (!key) return
  const state = readFileTreeState(key)
  state.expanded = [...expanded]
  states.set(key, state)
}

export function saveFileTreeScroll(key:string, scrollTop:number) {
  if (!key) return
  const state = readFileTreeState(key)
  state.scrollTop = Number.isFinite(scrollTop) ? scrollTop : 0
  states.set(key, state)
}

// Cache each successfully listed directory so a remount can draw expanded
// levels immediately instead of flashing loading rows while refetching.
export function readFileTreeLevel(key:string, path:string) {
  return key ? levels.get(levelKey(key, path)) : undefined
}

export function saveFileTreeLevel(key:string, path:string, value:Level | {error:string}) {
  if (!key || 'error' in value) return
  levels.set(levelKey(key, path), value)
}

export function clearFileTreeState(key:string) {
  states.delete(key)
  const prefix = `${key}\u0000`
  for (const entry of levels.keys()) if (entry.startsWith(prefix)) levels.delete(entry)
}
