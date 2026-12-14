import { Component, useCallback, useMemo, useState, useSyncExternalStore, type ComponentType, type ExoticComponent, type ReactNode } from 'react'
import { canUseNativeQuestionComposer, elicitationQuestions, fromNativeQuestionAnswer, toNativeQuestionItems } from './elicitation.mts'

export const planReviewActionsSlot = 'conversation.plan-review.actions'

export type QuestionTranslate = (key: string, params?: Record<string, unknown>) => string
export type NativeQuestionAnswer = Parameters<typeof fromNativeQuestionAnswer>[1]
type Draft = { index: number; drafts: readonly unknown[] }
type DraftStore = { progressByRequest: Record<string, Draft>; requestKey: string | undefined; progress: Draft }
type DraftActions = { replace(key: string, next: Draft): void; clear(key: string): void; prune(liveKeys?: readonly string[]): void }
type CardSnapshot = { channel: 'none' | 'waterfall'; state: 'open'; waitState: 'counting'; countdown: undefined; closed: boolean }
type NativeItem = ReturnType<typeof toNativeQuestionItems>[number]
type Matched = {
  key: string
  answer(answer: NativeQuestionAnswer): Promise<unknown>
  dismiss(): Promise<unknown>
  cancel(): Promise<unknown>
}
type QuestionComposerProps = {
  t: QuestionTranslate
  renderSlot(name: string): ReactNode
} & (
  | { matched: Matched & {
      questions: readonly NativeItem[]; dismissal: 'cancel'; snapshot(): CardSnapshot; liveKeys(): string[]
      engage(): void; takeTime(): void; holdFocus(): void; releaseFocus(): void
    }
    useStore<T>(selector: (state: DraftStore) => T): T
    useQuestionCard<T>(key: string, selector: (snapshot: CardSnapshot) => T): T
    actions: DraftActions }
  | { matched: Matched & {
      kind: 'plan-review'; questions: readonly (NativeItem & { intent: { kind: string; approve: string } })[]
      snapshot(): Pick<CardSnapshot, 'channel'>
    } }
)
type QuestionComposer = ComponentType<QuestionComposerProps> | ExoticComponent<QuestionComposerProps>
type SlotEntry = {
  locale?: string; component: unknown
  children?: Readonly<Record<string, unknown>>
  options?: unknown
}
type ComposerContext = {
  slots: { entries(slot: string): readonly SlotEntry[]; subscribe(slot: string, listener: () => void): () => void }
  locale: { bind(namespace: 'question'): QuestionTranslate }
}

function records(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null
}

function isQuestionComposer(component: unknown): component is QuestionComposer {
  if (typeof component === 'function') return true
  if (!records(component)) return false
  const type = component.$$typeof
  return type === Symbol.for('react.memo') || type === Symbol.for('react.forward_ref') || type === Symbol.for('react.lazy')
}

export function createQuestionComposerSource(ctx: ComposerContext) {
  const slot = 'conversation.composer'
  const questionEntry = () => ctx.slots.entries(slot).find(entry => entry.locale === 'question' || (records(entry.options) && entry.options.locale === 'question'))
  return {
    subscribe: (fn: () => void) => ctx.slots.subscribe(slot, fn),
    getSnapshot: () => {
      const component = questionEntry()?.component
      return isQuestionComposer(component) ? component : undefined
    },
    getPlanSnapshot: () => {
      const entry = questionEntry()
      if (!entry || !isQuestionComposer(entry.component)) return undefined
      const children = entry.children ?? (records(entry.options) ? entry.options.children : undefined)
      return records(children) && children[planReviewActionsSlot] ? entry.component : undefined
    },
    t: ctx.locale.bind('question'),
  }
}

export type QuestionComposerSource = ReturnType<typeof createQuestionComposerSource>
type BoundaryProps = { resetKey: string; composer: QuestionComposer; fallback(): ReactNode; children: ReactNode }

export class NativeQuestionBoundary extends Component<BoundaryProps, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidUpdate(prevProps: BoundaryProps) {
    if (this.state.failed && (prevProps.resetKey !== this.props.resetKey || prevProps.composer !== this.props.composer)) {
      this.setState({ failed: false })
    }
  }
  render() {
    return this.state.failed ? this.props.fallback() : this.props.children
  }
}

const emptyDraft = (): Draft => ({ index: 0, drafts: [] })

export function NativeQuestion({ source, sessionId, request, disabled, submit, decline, fallbackT, fallback }: {
  source: QuestionComposerSource; sessionId?: string | null; request: { id: string; requestedSchema?: unknown }
  disabled?: boolean; submit(content: ReturnType<typeof fromNativeQuestionAnswer>): unknown; decline(): unknown
  fallbackT?: QuestionTranslate; fallback(): ReactNode
}) {
  const Composer = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  const questions = useMemo(() => elicitationQuestions(request.requestedSchema), [request.requestedSchema])
  const useNative = Composer && canUseNativeQuestionComposer(questions)
  const nativeItems = useMemo(() => toNativeQuestionItems(questions), [questions])
  const requestKey = `${sessionId ?? ''}:${request.id}`

  // Supports both DSH 0.2.x (progressByRequest) and 0.1.x (requestKey/progress) draft store contracts.
  const [storeState, setStoreState] = useState<DraftStore>(() => ({
    progressByRequest: {},
    requestKey: undefined,
    progress: emptyDraft(),
  }))
  const useStore = useCallback(<T,>(selector: (state: DraftStore) => T) => selector(storeState), [storeState])
  const actions = useMemo<DraftActions>(() => ({
    replace: (key, next) => setStoreState(prev => ({
      progressByRequest: { ...prev.progressByRequest, [key]: next },
      requestKey: key,
      progress: next,
    })),
    clear: key => setStoreState(prev => {
      const hasEntry = Object.hasOwn(prev.progressByRequest, key)
      const isActive = prev.requestKey === key
      if (!hasEntry && !isActive) return prev
      const progressByRequest = { ...prev.progressByRequest }
      delete progressByRequest[key]
      return {
        progressByRequest,
        requestKey: isActive ? undefined : prev.requestKey,
        progress: isActive ? emptyDraft() : prev.progress,
      }
    }),
    prune: liveKeys => setStoreState(prev => {
      const keep = new Set(Array.isArray(liveKeys) ? liveKeys : [])
      let changed = false
      const progressByRequest: DraftStore['progressByRequest'] = {}
      for (const [k, v] of Object.entries(prev.progressByRequest)) {
        if (keep.has(k)) progressByRequest[k] = v
        else changed = true
      }
      return changed ? { ...prev, progressByRequest } : prev
    }),
  }), [])

  const cardSnapshot = useMemo<CardSnapshot>(() => ({
    channel: disabled ? 'none' : 'waterfall',
    state: 'open',
    waitState: 'counting',
    countdown: undefined,
    closed: false,
  }), [disabled])
  const useQuestionCard = useCallback(<T,>(_key: string, select: (snapshot: CardSnapshot) => T) => select(cardSnapshot), [cardSnapshot])

  const translate = useCallback<QuestionTranslate>((key, params) => {
    const translated = source.t(key, params)
    return translated === key && fallbackT ? fallbackT(key, params) : translated
  }, [source, fallbackT])

  const renderSlot = useCallback(() => null, [])

  const matched = useMemo<Extract<QuestionComposerProps, { actions: DraftActions }>['matched']>(() => ({
    key: requestKey,
    questions: nativeItems,
    dismissal: 'cancel',
    snapshot: () => cardSnapshot,
    liveKeys: () => [requestKey],
    engage: () => {},
    takeTime: () => {},
    holdFocus: () => {},
    releaseFocus: () => {},
    answer: answer => Promise.resolve(submit(fromNativeQuestionAnswer(questions, answer))),
    dismiss: () => Promise.resolve(decline()),
    cancel: () => Promise.resolve(decline()),
  }), [requestKey, nativeItems, cardSnapshot, questions, submit, decline])

  if (!useNative) return fallback()
  return <NativeQuestionBoundary resetKey={requestKey} composer={Composer} fallback={fallback}>
    <div className="dchat-native-question">
      <Composer
        key={requestKey}
        matched={matched}
        t={translate}
        useStore={useStore}
        useQuestionCard={useQuestionCard}
        actions={actions}
        renderSlot={renderSlot}
      />
    </div>
  </NativeQuestionBoundary>
}
