import { sidebarTime } from './sidebar-history.mts'

type Entry = {archived?:boolean; updatedAt?:number|string; createdAt?:number|string}

export function archivedSessions<T extends Entry>(byCwd: ReadonlyMap<string,readonly T[]>) {
  const recency = (row:T) => sidebarTime(row.updatedAt) || sidebarTime(row.createdAt)
  return [...byCwd.values()].flat().filter(row => row.archived)
    .sort((a, b) => recency(b) - recency(a))
}
