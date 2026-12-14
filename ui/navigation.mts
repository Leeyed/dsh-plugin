import { createComposerDrafts } from './composer-draft.mts'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'

type DraftLocation = { engine?: string; cwd?: string; groupId?: string }
type Target = { key: string } & (
  { id: string; engine?: never; cwd?: never; groupId?: never } | (DraftLocation & { id?: never })
)
type Engine = { id: string; status?: { installed?: boolean } }

const sessionKey = 'dsh-direct-chat.active-session'
const newTargetKey = 'dsh-direct-chat.new-target'
const cwdKey = 'dsh-direct-chat.cwd'
const engineKey = 'dsh-direct-chat.engine'

function browserStorage() {
  try { return globalThis.localStorage } catch {}
}

export function createNavigation(refreshHistory: () => void, storage: Parameters<typeof createComposerDrafts>[0] = browserStorage()) {
  const drafts = createComposerDrafts(storage)
  const read = (key: string) => { try { return storage?.getItem(key) } catch {} }
  let number = 0
  const createTarget = (engine?: string, cwd?: string, groupId?: string): Target =>
    ({ engine, cwd, key: 'draft-' + ++number, ...(groupId ? { groupId } : {}) })
  const savedId = read(sessionKey)
  let savedNew: unknown
  try { savedNew = JSON.parse(read(newTargetKey) ?? 'null') } catch {}
  const saved = savedNew && typeof savedNew === 'object' ? savedNew : {}
  let target: Target = savedId ? { id: savedId, key: savedId } : createTarget(
    'engine' in saved && typeof saved.engine === 'string' ? saved.engine : read(engineKey) || undefined,
    'cwd' in saved && typeof saved.cwd === 'string' ? saved.cwd : read(cwdKey) || undefined,
    'groupId' in saved && typeof saved.groupId === 'string' ? saved.groupId : undefined,
  )
  const rememberEngine = (engine?: string) => {
    if (engine) { try { storage?.setItem(engineKey, engine) } catch {} }
  }

  const listeners = new Set<() => void>()
  const set = (next: Target) => {
    target = next
    try {
      if (next.id) {
        storage?.setItem(sessionKey, next.id)
        storage?.removeItem(newTargetKey)
      } else {
        const { engine, cwd, groupId } = next
        storage?.setItem(newTargetKey, JSON.stringify({ engine, cwd, groupId }))
        storage?.removeItem(sessionKey)
      }
    } catch {}
    for (const listener of listeners) listener()
  }
  const start = (engine = read(engineKey) || undefined, cwd = read(cwdKey) || undefined, groupId?: string) => {
    rememberEngine(engine)
    if (!target.id && target.engine === engine && target.cwd === cwd && target.groupId === groupId) return
    set(createTarget(engine, cwd, groupId))
  }
  const groupForDraft = (source: Target | undefined, cwd?: string) => {
    if (source === target && !source.id && source.groupId && normalizeCwdKey(source.cwd) === normalizeCwdKey(cwd)) {
      return { id: source.groupId, cwd: source.cwd }
    }
  }
  return {
    getSnapshot: () => target,
    draftFor: drafts.forTarget,
    preferredEngine(engines: readonly Engine[]) {
      const saved = read(engineKey)
      return engines.find(item => item.id === saved && item.status?.installed !== false)?.id
    },
    selectNative() {
      try { storage?.removeItem(engineKey) } catch {}
    },
    rememberEngine,
    refreshHistory,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start,
    groupForDraft,
    switchDraftEngine(source: Target, sourceEngine: string | undefined, engine: string, cwd = source.cwd) {
      if (source !== target || source.id || sourceEngine === engine) return
      const group = groupForDraft(source, cwd)
      const destination = { cwd: group?.cwd ?? cwd, groupId: group?.id }
      if (!source.groupId || group) {
        const from = drafts.forTarget(source, sourceEngine)
        const to = drafts.forTarget(destination, engine)
        const { text, command, attachments } = from.getSnapshot()
        const existing = to.getSnapshot()
        if (!existing.sending) {
          if (!existing.text && !existing.attachments.length) {
            if (text) { to.setText(text); from.setText('') }
            if (attachments.length) { to.setAttachments(attachments); from.setAttachments([]) }
          }
          if (command && !existing.command) { to.setCommand(command); from.setCommand(null) }
        }
      }
      start(engine, destination.cwd, destination.groupId)
    },
    rememberCwd(cwd?: string) {
      if (cwd) { try { storage?.setItem(cwdKey, cwd) } catch {} }
    },
    open(id: string, expected?: Target) {
      if (expected) void refreshHistory()
      if ((expected && target !== expected) || target.id === id) return
      set({ id, key: expected?.key ?? id })
    },
    forget(ids: ReadonlySet<string>, { cwd, engine }: Pick<DraftLocation, 'cwd' | 'engine'> = {}) {
      for (const id of ids) drafts.forgetSession(id)
      if (target.id !== undefined && ids.has(target.id)) set(createTarget(read(engineKey) || engine || undefined, cwd ?? (read(cwdKey) || undefined)))
      else {
        try {
          const saved = read(sessionKey)
          if (saved != null && ids.has(saved)) storage?.removeItem(sessionKey)
        } catch {}
      }
    },
  }
}
