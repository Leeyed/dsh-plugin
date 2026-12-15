import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { IconPlusOutlineMedium, isMobileDevice, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import composerCss from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/InputBar.module.css'
import { MenuView } from '@deepseek-ai/dsh-client-ui-input-trigger/src/client/MenuView.tsx'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { listWorkspaceFiles } from './chat-api.mts'
import { recipientCandidates, recipientDirectory, recipientQuery, type RecipientContext } from './recipient-candidates.mts'
import type { InputTriggerCandidate, InputTriggerCrumb, MenuState } from '@deepseek-ai/dsh-client-ui-input-trigger/client'
import { stageCommand } from './composer-state.mts'
import {
  atMentionAt, composerMenuEntries, filterMentionEntries, replaceAtMention,
  replaceSlashCommand, slashCommandAt, splitMentionQuery, type MentionEntry, type MenuEntry,
} from './composer-commands.mts'

const emptyHeaders = new Map<string, InputTriggerCrumb[]>()
type Range = ReturnType<typeof slashCommandAt>
type Props = RecipientContext & {
  input: React.RefObject<HTMLTextAreaElement | null>; draft: string; onDraft(text: string): void
  onNativeChoice?(entry: MenuEntry, text: string, range: Range): boolean
  entries: readonly MenuEntry[]; addItems: readonly MenuEntry[]; sessionId?: string; disabled: boolean
  t(key: string): string
}
type MentionState = { key: string; status: 'idle' | 'pending' | 'ready'; entries: MentionEntry[] }
type Pick = MenuEntry | { id: string; mention: MentionEntry } | {id: string; recipient: string}
type Key = React.KeyboardEvent<HTMLTextAreaElement>

export function useComposerCommands({ input, draft, onDraft, onNativeChoice, entries, addItems, sessionId, disabled, t, engines, workspaceSource, sourceCwd }: Props) {
  const source = `direct-chat-command-${useId()}`
  const mentionSource = `direct-chat-mention-${useId()}`
  const caretAfterUpdate = useRef<number | null>(null)
  const composing = useRef(false)
  const compositionEnded = useRef(false)
  const fileCache = useRef(new Map<string, MentionEntry[]>())
  const [selection, setSelection] = useState<{ start: number; end: number } | null>(null)
  const [dismissedDraft, setDismissedDraft] = useState<string | null>(null)
  const [plusOpen, setPlusOpen] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [directory, setDirectory] = useState<{source:string; rows: Parameters<typeof recipientCandidates>[0]} | null>(null)
  const [mentionState, setMentionState] = useState<MentionState>({ key: '', status: 'idle', entries: [] })
  const typedRange = selection && slashCommandAt(draft, selection.start, selection.end)
  const slashRange = !plusOpen && dismissedDraft !== draft ? typedRange : null
  const mentionRange = !disabled && !plusOpen && !slashRange && dismissedDraft !== draft && selection
    ? atMentionAt(draft, selection.start, selection.end)
    : null
  const mentionParts = mentionRange ? splitMentionQuery(mentionRange.query) : null
  const mentionKey = mentionParts && sessionId ? `${sessionId}:${mentionParts.dir}` : ''
  const query = mentionRange && recipientQuery(mentionRange.query, draft[mentionRange.start + 1] === '"')
  const sourceKey = query != null ? sessionId : undefined
  useEffect(() => {
    if (!sourceKey) { setDirectory(null); return }
    const lookup = recipientDirectory(sourceKey)
    let current = true
    void lookup.load().then(rows => { if (current) setDirectory({ source: sourceKey, rows }) })
    return () => { current = false; lookup.dispose() }
  }, [sourceKey])
  const recipients = useMemo(() => sourceKey && directory?.source === sourceKey && query != null
    ? recipientCandidates(directory.rows, sourceKey, query, { engines, sourceCwd, workspaceSource, t }) : [],
  [directory, query, sourceKey, engines, sourceCwd, workspaceSource, t])

  useEffect(() => {
    fileCache.current.clear()
  }, [sessionId])

  useEffect(() => {
    if (!mentionKey || !sessionId || !mentionParts) return
    const cached = fileCache.current.get(mentionKey)
    if (cached) {
      setMentionState({ key: mentionKey, status: 'ready', entries: cached })
      return
    }
    const controller = new AbortController()
    setMentionState({ key: mentionKey, status: 'pending', entries: [] })
    listWorkspaceFiles(sessionId, mentionParts.dir, controller.signal).then(({ entries: list }) => {
      if (controller.signal.aborted) return
      fileCache.current.set(mentionKey, list)
      setMentionState({ key: mentionKey, status: 'ready', entries: list })
    }).catch(() => {
      if (!controller.signal.aborted) setMentionState({ key: mentionKey, status: 'ready', entries: [] })
    })
    return () => controller.abort()
  }, [mentionKey, sessionId])

  const commandItems = !disabled && (plusOpen || slashRange)
    ? composerMenuEntries(entries, plusOpen ? addItems : [], slashRange?.query ?? '', t)
    : []
  const mentionPending = Boolean(mentionRange && (!sessionId || mentionState.key !== mentionKey || mentionState.status === 'pending'))
  const mentionEntries = mentionRange && mentionState.key === mentionKey
    ? filterMentionEntries(mentionState.entries, mentionParts?.needle ?? '')
    : []
  const loadingRecipients = Boolean(sourceKey && directory?.source !== sourceKey)
  const mentionActive = Boolean(mentionRange && (loadingRecipients || recipients.length || mentionPending || mentionEntries.length > 0))
  const mode = commandItems.length > 0 ? 'command' : mentionActive ? 'mention' : null
  const allItems: { entry: Pick; candidate: InputTriggerCandidate }[] = mode === 'command'
    ? commandItems
    : mode === 'mention'
      ? mentionEntries.map(entry => ({
          entry: { id: `mention:${entry.path}`, mention: entry },
          candidate: {
            name: entry.name,
            section: t('mention.files'),
            label: entry.name,
            icon: entry.directory ? 'folder' : 'file',
            drill: entry.directory,
          },
        }))
      : []
  if (mode === 'mention' && !mentionPending) for (const candidate of recipients) {
    if (candidate.value) allItems.push({ entry: { id: candidate.value, recipient: candidate.value }, candidate })
  }
  const open = mode !== null
  const activeSource = mode === 'mention' ? mentionSource : source
  const activeIndex = allItems.length > 0 ? Math.max(0, allItems.findIndex(({ entry }) => entry.id === selectedId)) : -1
  const highlight = allItems.length > 0 ? { source: activeSource, index: activeIndex } : null
  const mentionCrumbs = (() => {
    if (mode !== 'mention' || !mentionParts?.dir) return emptyHeaders
    const segments = mentionParts.dir.split('/').filter(Boolean)
    const trail = [
      { label: t('mention.root'), value: '' },
      ...segments.map((seg, i) => ({
        label: seg,
        value: segments.slice(0, i + 1).join('/'),
        current: i === segments.length - 1,
      })),
    ]
    return new Map([[mentionSource, trail]])
  })()
  const menuState: MenuState = {
    open,
    hit: null,
    generation: 0,
    groups: open ? [{
      source: activeSource,
      status: mode === 'mention' && (mentionPending || loadingRecipients) ? 'pending' : 'ready',
      showGroupTitle: false,
      items: allItems.map(({ candidate }) => candidate),
    }] : [],
    highlight,
  }

  const track = (node: HTMLTextAreaElement) => setSelection({ start: node.selectionStart, end: node.selectionEnd })
  const close = () => {
    setPlusOpen(false)
    setDismissedDraft(draft)
    setSelectedId(null)
  }
  const refocus = () => input.current?.focus({ preventScroll: true })
  const updateDraft = ({ text, caret }: { text: string; caret: number }) => {
    const node = input.current
    onDraft(text)
    refocus()
    if (node?.value === text) node.setSelectionRange(caret, caret)
    else caretAfterUpdate.current = caret
  }

  useLayoutEffect(() => {
    if (caretAfterUpdate.current === null) return
    const caret = caretAfterUpdate.current
    caretAfterUpdate.current = null
    input.current?.setSelectionRange(caret, caret)
    setSelection({ start: caret, end: caret })
  }, [draft, input])

  useEffect(() => {
    if (disabled) setPlusOpen(false)
  }, [disabled])

  const choose = (entry: Pick | undefined, range = slashRange, action?: 'pick' | 'drill') => {
    if (!entry || disabled) return
    if ('recipient' in entry) {
      if (!mentionRange || !selection || input.current?.value !== draft) return
      close()
      const tail = draft.slice(selection.start)
      const prefix = draft.slice(0, mentionRange.start) + entry.recipient + (/^\s/.test(tail) ? '' : ' ')
      updateDraft({text: prefix + tail, caret: prefix.length})
      return
    }
    if ('mention' in entry) {
      if (!mentionRange) return
      const drill = action === 'drill' && entry.mention.directory
      if (!drill) close()
      else setSelectedId(null)
      updateDraft(replaceAtMention(draft, mentionRange, entry.mention.path, { drill }))
      return
    }
    const stripped = range
      ? `${draft.slice(0, range.start)}${draft.slice(range.end).replace(/^\s+/, '')}`
      : draft
    close()
    if (typeof entry.onSelect === 'function') {
      if (range) updateDraft({ text: stripped, caret: range.start })
      entry.onSelect()
      return
    }
    if (onNativeChoice?.(entry, stripped, range)) return
    if (range) {
      updateDraft(replaceSlashCommand(draft, range, entry.name))
    } else {
      const text = stageCommand(draft, entry.name, entries)
      updateDraft({ text, caret: entry.name.length + 2 })
    }
  }

  const imeGuard = (event: Key) => {
    const ongoing = composing.current || event.nativeEvent.isComposing || event.keyCode === 229
    const ended = compositionEnded.current
    compositionEnded.current = false
    if (ended && !ongoing && event.key === 'Enter') event.preventDefault()
    return ongoing || ended
  }

  const handlePickerKey = (event: Key) => {
    if (!open || event.ctrlKey || event.altKey || event.metaKey) return false
    if (event.key === 'Escape' || event.shiftKey && event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return true
    }
    if (event.shiftKey) return false
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      if (!allItems.length) return true
      const step = event.key === 'ArrowDown' ? 1 : -1
      setSelectedId(allItems[(activeIndex + step + allItems.length) % allItems.length].entry.id)
      return true
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      if (allItems.length === 0 && !mentionPending && !loadingRecipients) return false
      event.preventDefault()
      const picked = allItems[activeIndex]?.entry
      const action = event.key === 'Tab' && allItems[activeIndex]?.candidate.drill ? 'drill' : undefined
      if (!event.repeat) choose(picked, slashRange, action)
      return true
    }
    return false
  }

  const menuLabels: Partial<Record<Parameters<React.ComponentProps<typeof MenuView>['t']>[0], string>> = {
    'suggestions.aria': t('composer.commandList'),
    'crumbs.aria': t('mention.crumbs'),
    loading: t('mention.loading'),
    'drill.hint': t('mention.drillHint'),
    'drill.key': t('mention.drillKey'),
    'drill.aria': t('mention.drillAria'),
  }

  return {
    dropdown: open && <div className={composerCss.overlayAnchor} data-composer-overlay
      data-recipient-selected={activeIndex >= 0 && 'recipient' in allItems[activeIndex].entry ? '' : undefined}>
      <MenuView menu={createSnapshotStore(menuState)} headers={createSnapshotStore<ReadonlyMap<string, readonly InputTriggerCrumb[]>>(mentionCrumbs)}
        t={key => menuLabels[key] ?? key}
        onPick={(_, index, action) => choose(allItems[index]?.entry, slashRange, action)}
        onHover={(_, index) => setSelectedId(allItems[index]?.entry.id ?? null)}
        onCrumb={(_, index) => {
          const trail = mentionCrumbs.get(mentionSource)
          const crumb = trail?.[index]
          if (!crumb || !mentionRange) return
          if (crumb.value) updateDraft(replaceAtMention(draft, mentionRange, crumb.value, { drill: true }))
          else updateDraft({ text: `${draft.slice(0, mentionRange.start)}@${draft.slice(mentionRange.end)}`, caret: mentionRange.start + 1 })
        }}
        onDismiss={close} />
    </div>,
    plus: (addItems.length > 0 || entries.length > 0) && <Tooltip label={t('plus.title')} side="top" delayMs={500} portal>
      <button type="button" className={composerCss.add} aria-label={t('plus.title')} aria-haspopup="listbox"
        aria-expanded={plusOpen && open} disabled={disabled}
        onMouseDown={event => event.preventDefault()}
        onClick={event => {
          if (!event.detail || !isMobileDevice()) refocus()
          if (plusOpen) return close()
          setSelectedId(null)
          setPlusOpen(true)
        }}>
        <IconPlusOutlineMedium size={14} />
      </button>
    </Tooltip>,
    stageText(text: string) {
      close()
      setDismissedDraft(text)
      updateDraft({ text, caret: text.length })
    },
    stageNative: (name: string) => choose(entries.find(entry => entry.name === name), null),
    handleInputKey(event: Key) {
      return event.defaultPrevented || imeGuard(event) || handlePickerKey(event)
    },
    inputProps: {
      onCompositionStart: event => {
        composing.current = true
        compositionEnded.current = false
        event.currentTarget.dataset.composerComposing = ''
      },
      onCompositionEnd: event => {
        composing.current = false
        compositionEnded.current = true
        delete event.currentTarget.dataset.composerComposing
      },
      onKeyUp: () => { compositionEnded.current = false },
      onChange(event) {
        onDraft(event.currentTarget.value)
        track(event.currentTarget)
        setPlusOpen(false)
        setDismissedDraft(null)
        setSelectedId(null)
      },
      onFocus: event => track(event.currentTarget),
      onSelect: event => track(event.currentTarget),
      onBlur() {
        composing.current = false
        compositionEnded.current = false
        setPlusOpen(false)
        setSelection(null)
      },
      'aria-autocomplete': 'list',
      'aria-activedescendant': highlight ? `dsh-slash-option-${highlight.source}-${highlight.index}` : undefined,
    } satisfies React.TextareaHTMLAttributes<HTMLTextAreaElement>,
  }
}
