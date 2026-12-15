import { sideQuestionText } from '../shared/side-question.mts'

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null | undefined
type Target = { id?: string; groupId?: string; cwd?: string }
export function draftConfigKey(engine?: string, cwd?: string, groupId?: string) {
  return JSON.stringify(groupId ? ['group', groupId, engine ?? null, cwd ?? ''] : [engine ?? null, cwd ?? ''])
}
type Draft = {
  text: string
  command: string | null
  attachments: { id: number; file: File }[]
  sending: boolean
  error: string | undefined
}
type Change<T> = T | ((current: T) => T)
export type DraftContents = Pick<Draft, 'text' | 'command' | 'attachments'>

const prefix = 'dsh-direct-chat.composer-draft.'
const empty: Draft = { text: '', command: null, attachments: [], sending: false, error: '' }

export function createComposerDrafts(storage?: DraftStorage) {
  const drafts = new Map<string, ReturnType<typeof createDraft>>()
  return {
    forTarget(target: Target, engine?: string) {
      const key = prefix + JSON.stringify(target.id ? ['session', target.id]
        : target.groupId ? ['group', target.groupId, engine ?? null, target.cwd ?? '']
        : ['new', engine ?? null, target.cwd ?? ''])
      let draft = drafts.get(key)
      if (!draft) {
        draft = createDraft(storage, key)
        drafts.set(key, draft)
      }
      return draft
    },
    forgetSession(id: string) {
      const key = prefix + JSON.stringify(['session', id])
      drafts.get(key)?.forget()
      drafts.delete(key)
      try { storage?.removeItem(key) } catch {}
    },
  }
}

function createDraft(storage: DraftStorage, key: string) {
  let snapshot = { ...empty }
  try {
    const saved: unknown = JSON.parse(storage?.getItem(key) ?? 'null')
    if (saved && typeof saved === 'object') {
      if ('text' in saved && typeof saved.text === 'string') snapshot.text = saved.text
      if ('command' in saved && typeof saved.command === 'string' && /^[^/\\\s]+$/.test(saved.command)) snapshot.command = saved.command
    }
  } catch {}

  const listeners = new Set<() => void>()
  let forgotten = false
  const update = (next: Draft) => {
    if (next.text !== snapshot.text || next.command !== snapshot.command) {
      try {
        const { text, command } = next
        if ((text || command) && command !== 'btw' && sideQuestionText(text) === undefined) storage?.setItem(key, JSON.stringify({ text, command }))
        else storage?.removeItem(key)
      } catch {}
    }
    snapshot = next
    for (const listener of listeners) listener()
  }
  const set = <K extends 'text' | 'command' | 'attachments'>(field: K, value: Change<Draft[K]>) => {
    if (forgotten || snapshot.sending) return
    const next = typeof value === 'function' ? value(snapshot[field]) : value
    if (snapshot[field] !== next) update({ ...snapshot, [field]: next, error: '' })
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setText: (value: Change<Draft['text']>) => set('text', value),
    setCommand: (value: Change<Draft['command']>) => set('command', value),
    setAttachments: (value: Change<Draft['attachments']>) => set('attachments', value),
    acceptDraft({ text, command, attachments }: DraftContents) {
      if (forgotten || snapshot.sending || snapshot.text || snapshot.command || snapshot.attachments.length) return false
      if (!text && !command && !attachments.length) return false
      update({ ...empty, text, command, attachments })
      return true
    },
    clearTransferred(expected: Draft) {
      if (!forgotten && !snapshot.sending && snapshot === expected) update(empty)
    },
    beginSend() {
      if (forgotten || snapshot.sending) return
      update({ ...snapshot, sending: true, error: '' })
      let settled = false
      return (accepted: boolean, error?: string) => {
        if (forgotten || settled) return
        settled = true
        update(accepted ? empty : { ...snapshot, sending: false, error })
      }
    },
    forget() {
      forgotten = true
      update(empty)
    },
  }
}
