import { Component, useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { canUseNativeQuestionComposer, elicitationQuestions, fromNativeQuestionAnswer, toNativeQuestionItems } from './chat-state.mjs'

export const planReviewActionsSlot = 'conversation.plan-review.actions'

export function createQuestionComposerSource(ctx) {
  const slot = 'conversation.composer'
  const questionEntry = () => ctx.slots.entries(slot).find(entry => entry.locale === 'question' || entry.options?.locale === 'question')
  return {
    subscribe: fn => ctx.slots.subscribe(slot, fn),
    getSnapshot: () => questionEntry()?.component,
    getPlanSnapshot: () => {
      const entry = questionEntry()
      return (entry?.children ?? entry?.options?.children)?.[planReviewActionsSlot] ? entry.component : undefined
    },
    t: ctx.locale.bind('question'),
  }
}

export class NativeQuestionBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
  }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidUpdate(prevProps) {
    if (this.state.failed && (prevProps.resetKey !== this.props.resetKey || prevProps.composer !== this.props.composer)) {
      this.setState({ failed: false })
    }
  }
  render() {
    return this.state.failed ? this.props.fallback() : this.props.children
  }
}

const emptyDraft = () => ({ index: 0, drafts: [] })

export function NativeQuestion({ source, sessionId, request, disabled, submit, decline, fallbackT, fallback }) {
  const Composer = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  const questions = useMemo(() => elicitationQuestions(request.requestedSchema), [request.requestedSchema])
  const useNative = Boolean(Composer) && canUseNativeQuestionComposer(questions)
  const nativeItems = useMemo(() => toNativeQuestionItems(questions), [questions])
  const requestKey = `${sessionId ?? ''}:${request.id}`

  // Supports both DSH 0.2.x (progressByRequest) and 0.1.x (requestKey/progress) draft store contracts.
  const [storeState, setStoreState] = useState(() => ({
    progressByRequest: {},
    requestKey: undefined,
    progress: emptyDraft(),
  }))
  const useStore = useCallback(selector => selector(storeState), [storeState])
  const actions = useMemo(() => ({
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
      const progressByRequest = {}
      for (const [k, v] of Object.entries(prev.progressByRequest)) {
        if (keep.has(k)) progressByRequest[k] = v
        else changed = true
      }
      return changed ? { ...prev, progressByRequest } : prev
    }),
  }), [])

  const cardSnapshot = useMemo(() => ({
    channel: disabled ? 'none' : 'waterfall',
    state: 'open',
    waitState: 'counting',
    countdown: undefined,
    closed: false,
  }), [disabled])
  const useQuestionCard = useCallback((_key, select) => select(cardSnapshot), [cardSnapshot])

  const translate = useCallback((key, params) => {
    const translated = source.t(key, params)
    return translated === key && fallbackT ? fallbackT(key, params) : translated
  }, [source, fallbackT])

  const renderSlot = useCallback(() => null, [])

  const matched = useMemo(() => ({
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
