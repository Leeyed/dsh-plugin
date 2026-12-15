import type { InputTriggerCandidate } from '@deepseek-ai/dsh-client-ui-input-trigger/client'

type TextRange = { start: number; end: number }
export type MentionEntry = { name: string; path: string; directory: boolean }
type Command = { name?: unknown; description?: unknown; input?: { hint?: unknown } | null }
type NativeEntry = { id: string; name: string; label: string; description: string; hint: string }
export type MenuEntry = {
  id: string; name: string; label?: string; title?: string; description?: string; hint?: string
  icon?: InputTriggerCandidate['icon']; onSelect?: () => void
}

export function slashCommandAt(text: string, caret: number, selectionEnd = caret) {
  if (caret !== selectionEnd) return null
  const match = /^(\s*)\/([^/\s]*)/.exec(text)
  if (!match) return null
  const start = match[1].length
  const end = match[0].length
  if (caret <= start || caret > end || text[end] === '/') return null
  return { start, end, query: text.slice(start + 1, caret) }
}

export function replaceSlashCommand(text: string, { start, end }: TextRange, name: string) {
  const before = text.slice(0, start)
  const tail = text.slice(end)
  const prefix = `${before}/${name}`
  return { text: prefix + (tail || ' '), caret: prefix.length + 1 }
}

export function atMentionAt(text: string, caret: number, selectionEnd = caret) {
  if (caret !== selectionEnd || caret <= 0) return null
  const before = text.slice(0, caret)
  const quoted = /(?:^|\s)@"([^"\r\n]*)$/.exec(before)
  if (quoted) {
    const tail = text.slice(caret)
    const close = /^[^"\r\n]*"/.exec(tail)
    return { start: caret - quoted[1].length - 2, end: caret + (close?.[0].length ?? 0), query: quoted[1] }
  }
  const match = /(?:^|\s|\p{Script=Han})@([^\s@"「」]*)$/u.exec(before)
  if (!match) return null
  const query = match[1]
  const start = caret - query.length - 1
  const tail = text.slice(caret)
  const tailEnd = tail.search(/\s/)
  const end = caret + (tailEnd === -1 ? tail.length : tailEnd)
  return { start, end, query }
}

export function splitMentionQuery(query: string) {
  const clean = String(query || '').replace(/^\/+/, '')
  const slash = clean.lastIndexOf('/')
  if (slash === -1) return { dir: '', needle: clean }
  return { dir: clean.slice(0, slash), needle: clean.slice(slash + 1) }
}

export function filterMentionEntries<T extends MentionEntry>(entries: readonly T[] | null | undefined, needle: string) {
  const q = String(needle || '').trim().toLowerCase()
  const list: readonly T[] = Array.isArray(entries) ? entries : []
  if (!q) return list.slice(0, 60)
  const starts = (item: T) => item.name.toLowerCase().startsWith(q)
  return list
    .filter(item => item.name.toLowerCase().includes(q) || item.path.toLowerCase().includes(q))
    .sort((a, b) => Number(starts(b)) - Number(starts(a)) || Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))
    .slice(0, 60)
}

export function replaceAtMention(text: string, { start, end }: TextRange, path: string, { drill = false } = {}) {
  const before = text.slice(0, start)
  const tail = text.slice(end)
  const quoted = /\s|@/.test(path)
  const value = drill ? `${path}/` : path
  const formatted = quoted ? `@"${value}"` : `@${value}`
  const inserted = !drill && !tail ? `${formatted} ` : formatted
  return { text: `${before}${inserted}${tail}`, caret: before.length + inserted.length - (quoted && drill ? 1 : 0) }
}

export function commandEntries(commands?: readonly (Command | null)[] | null) {
  const native = new Map<string, NativeEntry>()
  const list: readonly (Command | null)[] = Array.isArray(commands) ? commands : []
  for (const command of list) {
    const { name, description, input } = command ?? {}
    if (typeof name !== 'string' || !/^[^/\\\s\u0000-\u001f\u007f]+$/.test(name)) continue
    const key = name.toLowerCase()
    if (native.has(key)) continue
    native.set(key, { id: `cli:${name}`, name, label: `/${name}`,
      description: typeof description === 'string' ? description : '', hint: typeof input?.hint === 'string' ? input.hint : '' })
  }
  return [...native.values()]
}

export function filterCommandEntries<T extends MenuEntry>(entries: readonly T[], query: string) {
  const needle = query.trim().toLowerCase().replace(/^\//, '')
  const starts = (entry: T) => [entry.name, entry.title].some(value => typeof value === 'string' && value.toLowerCase().startsWith(needle))
  return entries.filter(entry => !needle || [entry.name, entry.title, entry.description, entry.hint]
    .some(value => typeof value === 'string' && value.toLowerCase().includes(needle)))
    .sort((a, b) => Number(starts(b)) - Number(starts(a)))
}

const addOrder = ['file', 'goal', 'plan', 'feedback', 'parallel', 'send-queue', 'send-steer']
const commandOrder = ['compact', 'permission', 'model', 'export']
const sectionOrder = [...addOrder, ...commandOrder]

export function composerMenuEntries<T extends MenuEntry, A extends MenuEntry>(entries: readonly T[], addItems: readonly A[],
  query: string, t: (key: 'plus.add' | 'plus.commands') => string) {
  const rank = (entry: MenuEntry) => {
    const index = sectionOrder.indexOf(entry.name)
    return index === -1 ? sectionOrder.length : index
  }
  const visible = query
    ? filterCommandEntries(entries, query)
    : [...addItems, ...entries].sort((a, b) => rank(a) - rank(b))
  return visible.map(entry => ({
    entry,
    candidate: {
      name: entry.name,
      label: entry.title,
      description: entry.description || entry.hint || undefined,
      icon: entry.icon,
      section: query ? undefined : t(addOrder.includes(entry.name) ? 'plus.add' : 'plus.commands'),
    },
  }))
}
