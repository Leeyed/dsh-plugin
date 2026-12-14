export const localDiffScopes = ['uncommitted', 'unstaged', 'staged'] as const

type LocalSelection = {
  source: { kind: 'local'; scope: typeof localDiffScopes[number]; base: null; baseRef: null; commits: null }
  comment: { path: string; side: 'L' | 'R'; startLine: number; endLine: number; hunk: string; body: string }
}
type Draft = { key: string; kind: 'pending'; selection: LocalSelection }
type Snapshot = { raw?: string | null; threads: Draft[]; error: null | 'load' | 'save' }
type FileComments = Pick<Snapshot, 'threads' | 'error'> & { locked: boolean }
type Options = {
  storage?: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  events?: EventTarget | null
  newId?: () => string
}
const emptyThreads: Draft[] = []

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function validSelection(selection: unknown): selection is LocalSelection {
  if (!isRecord(selection)) return false
  const { source, comment } = selection
  return isRecord(source) && source.kind === 'local' && localDiffScopes.some(scope => scope === source.scope) && source.base === null &&
    source.baseRef === null && source.commits === null && isRecord(comment) && typeof comment.path === 'string' &&
    (comment.side === 'L' || comment.side === 'R') && typeof comment.startLine === 'number' && Number.isSafeInteger(comment.startLine) && comment.startLine > 0 &&
    typeof comment.endLine === 'number' && Number.isSafeInteger(comment.endLine) && comment.endLine >= comment.startLine &&
    typeof comment.hunk === 'string' && typeof comment.body === 'string'
}

function validDraft(thread: unknown): thread is Draft {
  return isRecord(thread) && typeof thread.key === 'string' && thread.kind === 'pending' && validSelection(thread.selection)
}

// Forge's pending records represent drafts on a change request. Direct sessions store local drafts
// separately and expose the same fileComments/editThread interface to the native comment cards.
export function createForgeReviewDrafts(id: string, cwd: string, {
  storage = () => globalThis.localStorage, events = globalThis.window,
  newId = () => Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
}: Options = {}) {
  const storageKey = `dsh-direct-chat.forge-review.v1.${JSON.stringify([id, cwd])}`
  const listeners = new Set<() => void>()
  const files = new Map<string, { owner: Snapshot; value: FileComments }>()
  const read = (): Snapshot => {
    try {
      const raw = storage().getItem(storageKey)
      const threads: unknown = raw === null ? emptyThreads : JSON.parse(raw)
      if (!Array.isArray(threads) || !threads.every(validDraft)) throw new Error('Invalid review drafts')
      return { raw, threads, error: null }
    } catch { return { threads: emptyThreads, error: 'load' } }
  }
  let state = read()
  const publish = (next: Snapshot) => {
    if (next.raw === state.raw && next.error === state.error) return
    state = next
    for (const listener of listeners) listener()
  }
  const reload = (event: Event) => {
    if ('key' in event && (event.key === storageKey || event.key === null)) publish(read())
  }
  const update = (change: (threads: Draft[]) => Draft[] | undefined) => {
    const current = read()
    if (current.error) { publish(current); return false }
    const threads = change(current.threads)
    if (!threads) return false
    const raw = JSON.stringify(threads)
    try {
      if (threads.length) storage().setItem(storageKey, raw)
      else storage().removeItem(storageKey)
    } catch {
      publish({ ...state, error: 'save' })
      return false
    }
    publish({ raw: threads.length ? raw : null, threads, error: null })
    return true
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      if (!listeners.size) {
        events?.addEventListener('storage', reload)
        publish(read())
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) events?.removeEventListener('storage', reload)
      }
    },
    save(selection: unknown) {
      if (!validSelection(selection) || !selection.comment.body.trim()) return false
      return update(threads => [...threads, { kind: 'pending', key: newId(), selection }])
    },
    editThread(key: string, body: string | null) {
      return update(threads => {
        if (!threads.some(thread => thread.key === key)) return
        return threads.flatMap(thread => {
          if (thread.key !== key) return [thread]
          return body === null ? [] : [{ ...thread, selection: {
            ...thread.selection, comment: { ...thread.selection.comment, body },
          } }]
        })
      })
    },
    fileComments(path: string, source: { scope: string }) {
      const key = JSON.stringify([source.scope, path])
      const previous = files.get(key)
      if (previous?.owner === state) return previous.value
      const threads = state.threads.filter(({ selection }) => selection.source.scope === source.scope && selection.comment.path === path)
      const value = { threads, locked: state.error === 'load', error: state.error }
      files.set(key, { owner: state, value })
      return value
    },
  }
}
