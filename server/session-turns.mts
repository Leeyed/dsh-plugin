import { reject, requestError } from './http.mjs'
import { syncTurnWait, type Adapter, type LiveSession, type Steering, type Turn } from './live-session.mjs'
import { attachmentsFor, type Attachment, type createSessionAttachments } from './session-attachments.mjs'
import type { createSessionEvents, SessionEvent } from './session-events.mjs'
import type { createSessionCheckpoints, PreparedHistory } from './session-checkpoints.mjs'
import { isChild } from './session-identity.mjs'
import { titlePrefix } from './preview-text.mjs'
import type { Delivery, QueueItem, SessionMessage, SessionRecord } from './session-storage.mjs'
import { prepareTurn, withUserMessage, pendingQueueItem } from './turn-input.mjs'

type SteerEntry = { text: string } & ({ files: Attachment[]; item?: never } | { item: QueueItem; files?: never })
type TurnResult = ['done', { stopReason?: string }] | ['error', { message: string; stopReason?: never }]
function unconfirmedSteer() {
  return Object.assign(reject(409,'Follow-up not confirmed. Check the conversation before retrying.'),
    {code:'steering_unconfirmed'})
}
export type PromptInput = { text: string; attachmentCount: number; adapter?: Adapter | null }
type Services = Pick<ReturnType<typeof createSessionEvents>, 'emit' | 'finishActivity' | 'settlePendingQuestions'> & {
  attachments: Pick<ReturnType<typeof createSessionAttachments>, 'stageAttachments' | 'stageQueueItem' | 'discardQueueFiles' | 'queuedAttachments'>
  open(session: LiveSession): Promise<Adapter>
  release(session: LiveSession): void
  releaseUnconfirmed(session: LiveSession): void
  requireWritable(session: LiveSession): void
  canDrain(record: SessionRecord): boolean
  resolvePrompt(engine: string, input: PromptInput): unknown
  reviewArtifacts(record: SessionRecord): LiveSession['reviewArtifacts']
  refreshEngine(engine: string): Promise<void>
  refreshAfterTurn(session: LiveSession): void
  scheduleRelease(session: LiveSession): void
  prepareHistory: ReturnType<typeof createSessionCheckpoints>['prepareHistory']
  shareSettledHistory(record: SessionRecord): void
  save(session: LiveSession, record?: SessionRecord, force?: boolean, history?: PreparedHistory): void
  taskState(session: LiveSession, status: string, detail?: string): void
  broadcast(session: LiveSession, type: string, data: unknown): void
  broadcastGlobalStatus(extra?: { completed: { id: string; at: number } }): void
  snapshot(session: LiveSession): object
}

export function createSessionTurns({ attachments: { stageAttachments, stageQueueItem, discardQueueFiles, queuedAttachments },
  open, release, releaseUnconfirmed, requireWritable, canDrain, resolvePrompt, reviewArtifacts, refreshEngine, refreshAfterTurn, scheduleRelease,
  prepareHistory, shareSettledHistory, save, taskState, broadcast, broadcastGlobalStatus, snapshot, emit: publish, finishActivity, settlePendingQuestions }: Services) {
  type Continuation = { result: Promise<{stopReason:string}>; events: SessionEvent[] }
  // A native wake can arrive while the previous turn is committing its last rows.
  const waiting = new WeakMap<LiveSession,Continuation[]>()
  function emit(s: LiveSession, ...event: SessionEvent) {
    const next = waiting.get(s)?.at(-1)
    if (next) next.events.push(event)
    else publish(s,...event)
  }
  function resume(s: LiveSession, a: Adapter, work: Continuation) {
    s.busy = true
    trackTurn(s,a,work.result)
    for (const event of work.events) publish(s,...event)
  }
  function clearTurn(s: LiveSession) {
    waiting.delete(s)
    s.busy = Boolean(s.configuring)
    s.turn = null
    releaseUnconfirmed(s)
  }
  function saveUserMessage(s: LiveSession, message: SessionMessage, item: QueueItem | undefined,
    options: Parameters<typeof withUserMessage>[3], history?: PreparedHistory) {
    const record = s.record
    const next = withUserMessage(record, message, item, options)
    // Acknowledged steering already entered the engine, even if local persistence fails.
    if (options?.steering) {
      Object.assign(record,next)
      s.importViewOnly = false
    }
    save(s,next,true,history)
    Object.assign(record,next)
    s.importViewOnly = false
    if (record.engine === 'agy') s.reviewArtifacts = reviewArtifacts(record)
    if (item) discardQueueFiles(s,item)
    if (!record.queue.length) s.queuePaused = false
  }
  function runTurn(s: LiveSession, a: Adapter, text: string, files: Attachment[], item?: QueueItem, manualHandoff?: Delivery, history?: PreparedHistory) {
    const hadPendingHandoff = Boolean(s.record.pendingHandoff?.prompt)
    const prepared = prepareTurn(stageAttachments,s.record,text,files,{ consumeHandoff: true })
    const handoffTitle = (() => {
      if (!hadPendingHandoff || !s.record.handoffFrom || s.record.nativeRenamed) return ''
      const currentTitle = typeof s.record.title === 'string' ? s.record.title.trim() : ''
      if (currentTitle && currentTitle !== s.record.engine) return currentTitle.slice(0, 256)
      const fallback = titlePrefix(prepared.message.text.trim() || prepared.message.attachments?.[0]?.name || '', 80)
      if (fallback) s.record.title = fallback
      return fallback
    })()
    if (manualHandoff) prepared.message.manualHandoff={deliveryId:manualHandoff.deliveryId}
    try { saveUserMessage(s,prepared.message,item,{manualHandoff},history) }
    catch (error) { prepared.discard(); throw error }
    a.onContinuation?.(result => {
      if (s.adapter !== a || !canDrain(s.record) || s.forking || (s.busy && !s.turn && !s.starting && !s.configuring)) return false
      if (s.bindingChange) s.bindingChange.interrupted = true
      const work: Continuation = { result, events:[] }
      if (s.turn) {
        const queued = waiting.get(s) ?? []
        queued.push(work)
        waiting.set(s,queued)
      } else {
        // The native turn is already running. Invalidate only the uncommitted send.
        s.starting = null
        s.turnStartedAt = null
        resume(s,a,work)
      }
      return true
    })
    trackTurn(s,a,Promise.resolve().then(() => a.prompt(prepared.prompt,prepared.media)),s.record.messages.at(-1),handoffTitle)
  }
  function trackTurn(s: LiveSession, a: Adapter, resultPromise: Promise<void | {stopReason:string}>, userMessage?: SessionMessage, handoffTitle = '') {
    const turn: Turn = s.turn = { userMessage }
    const replyStart = s.record.messages.length
    s.lastText = null
    s.nativeMergeCheck = undefined
    if (!s.executionPreviewTimer) shareSettledHistory(s.record)
    s.afterActivity = false
    const startedAt = s.startedAt = performance.now()
    s.turnStartedAt = s.turnStartedAt ?? Date.now()
    s.waitStartedAt = null
    s.waitMs = 0
    s.turnHasUsage = false
    s.unreadDone = false
    s.unreadError = false
    s.retryNotice = null
    if (s.record.requestId) taskState(s,'running')
    s.updates = [...(s.record.capabilities || [])]
    broadcast(s,'snapshot',snapshot(s))
    broadcastGlobalStatus()
    const finish = async (...[type, result]: TurnResult) => {
      if (s.steering) {
        // Give a late acknowledgement time to arrive, even for an external adapter
        // with no RPC deadline. Never time out the main turn itself.
        const pending = s.steering
        const timer = setTimeout(pending.stopWaiting, 12_000)
        try { await pending.promise.catch(()=>{}) } finally { clearTimeout(timer) }
      }
      s.pendingTools?.clear()
      s.permissions.clear()
      s.elicitations.clear()
      syncTurnWait(s)
      const turnMs = performance.now() - startedAt
      const genMs = Math.max(1, turnMs - (s.waitMs || 0))
      s.record.metrics ??= {}
      s.record.metrics.turnMs = turnMs
      if (s.turnHasUsage && s.record.metrics.outputTokens !== undefined) {
        s.record.metrics.tps = Math.round(s.record.metrics.outputTokens / (genMs / 1000) * 10) / 10
      }
      broadcast(s,'metrics',s.record.metrics)
      s.startedAt = null
      s.turnStartedAt = null
      s.record.updatedAt = Date.now()
      if (s.record.requestId) taskState(s,type==='error'?'failed':result?.stopReason==='cancelled'?'cancelled':'completed',
        type==='error'?result.message:s.lastText?.text.slice(0,400))
      s.retryNotice = null
      s.permissions.clear()
      s.elicitations.clear()
      settlePendingQuestions(s, result?.stopReason === 'cancelled' ? 'cancelled' : 'interrupted')
      finishActivity(s)
      if (type === 'done' && result?.stopReason !== 'cancelled') {
        const lastUser = s.record.messages.findLastIndex(message => message.role === 'user')
        const replies = s.record.messages.slice(Math.max(replyStart, lastUser + 1))
        const reply = replies.findLast(message => message.phase === 'final_answer' && message.text?.trim())
          ?? replies.findLast(message => message.role === 'assistant' && message.text?.trim())
        if (reply) {
          reply.completedAt = s.record.updatedAt
          // A steered prompt can span multiple transcript groups. Its usage cannot be assigned to just one.
          if (userMessage && lastUser === replyStart - 1 && turn.footerUsage) reply.turnUsage = turn.footerUsage
        }
      }
      if (type === 'error' || result?.stopReason === 'cancelled') {
        for (const message of s.record.messages.slice(replyStart)) {
          if (message.role === 'assistant') message.interrupted = true
        }
      }
      if (!s.clients.size && !isChild(s.record)) {
        if (type === 'error') s.unreadError = true
        else if (result?.stopReason !== 'cancelled') s.unreadDone = true
      }
      s.record.remoteId = a.id
      // Only the configuration request can commit an unacknowledged selection.
      if (!s.configuring && s.unconfirmedOptions !== a) s.record.options = a.options
      if (type === 'done' && handoffTitle && s.record.engine === 'codex' && !s.record.nativeRenamed && s.record.remoteId && typeof a.rename === 'function') {
        try {
          await a.rename(handoffTitle)
          s.record.nativeTitle = handoffTitle
          s.record.nativeRenamed = true
          await refreshEngine(s.record.engine).catch(() => {})
        } catch {}
      }
      if (type === 'error') s.record.lastError = typeof result?.message === 'string' && result.message ? result.message : 'Request failed'
      else if (turn.steerError) s.record.lastError = turn.steerError
      else delete s.record.lastError
      if (s.record.engine === 'agy') s.reviewArtifacts = reviewArtifacts(s.record)
      if (type === 'error') release(s)
      // Keep the turn busy through the commit. Late tool events can arrive
      // while yielding, even though the engine has returned its final result.
      const pending = prepareHistory(s.record)
      if (pending) {
        const history = await pending
        try {
          finishActivity(s)
          save(s, s.record, false, history)
        } finally { history?.discard() }
      } else save(s)
      if (type === 'error') s.queuePaused = Boolean(s.record.queue.length)
      const queued = waiting.get(s)
      if (queued?.length && s.adapter === a && canDrain(s.record)) {
        const next = queued.shift()!
        if (!queued.length) waiting.delete(s)
        resume(s,a,next)
        return
      }
      clearTurn(s)
      const completed = type === 'done' && result?.stopReason !== 'cancelled' && !isChild(s.record)
        ? { id: s.record.id, at: s.record.updatedAt } : undefined
      broadcast(s,'snapshot',snapshot(s))
      broadcast(s,type,result)
      refreshAfterTurn(s)
      broadcastGlobalStatus(completed ? { completed } : undefined)
      scheduleRelease(s)
      drainQueue(s)
    }
    const settle = (...result: TurnResult) => {
      if (s.turn !== turn) return
      turn.cancelChatSend?.()
      // Cover the entire settlement, including steering and native handoff renaming.
      turn.settling = finish(...result).catch(error => queueFailure(s,error))
    }
    resultPromise.then(result => settle('done',result || {}), (err: unknown) => settle('error', { message: requestError(err).message }))
  }
  function replaceQueue(s: LiveSession, queue: QueueItem[]) {
    save(s,{...s.record,queue},true)
    s.record.queue = queue
    if (!queue.length) s.queuePaused = false
  }
  function queueFailure(s: LiveSession, error: unknown) {
    if (s.turn?.settling) {
      clearTurn(s)
      s.retryNotice = null
    }
    const message = requestError(error).message
    s.record.lastError = message
    if (!s.clients.size && !isChild(s.record)) s.unreadError = true
    s.queuePaused = Boolean(s.record.queue.length)
    try { save(s) }
    catch { /* Storage failures must leave the queue paused and the original error visible. */ }
    broadcast(s,'snapshot',snapshot(s))
    broadcast(s,'error',{message})
    broadcastGlobalStatus()
    scheduleRelease(s)
  }
  async function enqueue(s: LiveSession, text: string, files: Attachment[], clientRequestId?: string) {
    await resolvePrompt(s.record.engine, {text,attachmentCount:files.length})
    requireWritable(s)
    if (s.forking) throw reject(409,'Session is busy')
    const item = stageQueueItem(s, text, files, clientRequestId)
    try { replaceQueue(s,[...s.record.queue,item]) }
    catch (error) {
      discardQueueFiles(s,item)
      throw error
    }
    drainQueue(s)
    broadcast(s,'snapshot',snapshot(s))
  }
  async function editQueueItem(s: LiveSession, item: QueueItem, text: string) {
    if (item.attachments?.length) throw reject(409,'Only queued messages without attachments can be edited')
    await resolvePrompt(s.record.engine, {text,attachmentCount:0,adapter:s.adapter})
    requireWritable(s)
    if (pendingQueueItem(s,item.id)!==item) throw reject(409,'Queued message changed while it was being edited')
    replaceQueue(s,s.record.queue.map(row=>row===item ? {...item,text} : row))
    broadcast(s,'snapshot',snapshot(s))
  }
  async function startPrompt(s: LiveSession, text: string, files: Attachment[], item?: QueueItem,
    confirmManualHandoff?: () => Delivery) {
    const starting = {item,cancelled:false}
    s.starting = starting
    s.busy = true
    s.turnStartedAt = Date.now()
    s.unreadDone = false
    s.unreadError = false
    broadcastGlobalStatus()
    try {
      if (!item) await resolvePrompt(s.record.engine, {text,attachmentCount:files.length})
      if (s.starting !== starting) throw reject(409,'Session is busy')
      const a = await open(s)
      if (item) files = queuedAttachments(s,item,a.capabilities)
      else if (s.adapterLaunch?.dshProfile && files.some(file=>file.type==='image')) files = attachmentsFor(files,a.capabilities)
      await resolvePrompt(s.record.engine, {text,attachmentCount:files.length,adapter:a})
      if (s.starting !== starting) throw reject(409,'Session is busy')
      const pending = !item && !confirmManualHandoff && !starting.cancelled && prepareHistory(s.record)
      const history = pending ? await pending : undefined
      try {
        requireWritable(s)
        if (s.starting !== starting) throw reject(409,'Session is busy')
        if (starting.cancelled) throw reject(409,'Turn was stopped before it started')
        if (s.adapter !== a) throw reject(409,'Engine disconnected before sending. Retry the message.')
        runTurn(s,a,text,files,item,confirmManualHandoff?.(),history)
      } finally { history?.discard() }
    } catch (error) {
      if (s.starting !== starting) {
        // A queued item is still durable and the new owner will drain it.
        if (item) return
        throw error
      }
      s.busy = false
      s.turnStartedAt = null
      broadcastGlobalStatus()
      scheduleRelease(s)
      throw error
    } finally {
      if (s.starting === starting) s.starting = null
    }
  }
  function drainQueue(s: LiveSession) {
    const [item] = s.record.queue
    if (!item || s.queuePaused || s.busy || s.forking || s.cancelling || !canDrain(s.record)) return
    void startPrompt(s,item.text,[],item).catch(error=>queueFailure(s,error))
  }
  async function runSteer(s: LiveSession, entries: SteerEntry[], pauseOnFailure = false) {
    const a = s.adapter
    const turn = s.turn
    if (!turn || turn.settling || s.cancelling || typeof a?.steer !== 'function') {
      throw reject(409,'Current turn does not accept steering')
    }
    if (s.steering) throw reject(409,'Steering is in progress')
    const send = a.steer.bind(a)
    const deferred = a.steeringConfirmation === 'deferred'
    const dispatched = Promise.withResolvers<void>()
    dispatched.promise.catch(()=>{})
    const stopped = Promise.withResolvers<never>()
    stopped.promise.catch(()=>{})
    const controller = new AbortController()
    const pending: Steering = { items: new Set(entries.flatMap(entry => entry.item ? [entry.item] : [])),
      stopWaiting() {
        pending.cancelled = true
        const reason = unconfirmedSteer()
        stopped.reject(reason)
        controller.abort(reason)
      },
      dispatched: dispatched.promise, promise: dispatched.promise }
    s.steering = pending
    let didDispatch = false
    pending.promise = Promise.resolve().then(async()=>{
      for (const {text,files,item} of entries) {
        const attachments = item ? queuedAttachments(s,item,a.capabilities) : files
        const command = await Promise.race([stopped.promise,
          resolvePrompt(s.record.engine, {text,attachmentCount:attachments.length,adapter:a})])
        requireWritable(s)
        if (s.turn!==turn || turn.settling || pending.cancelled || command) {
          throw reject(409,'Current turn does not accept steering')
        }
        const prepared = prepareTurn(stageAttachments,s.record,text,attachments)
        const boundary = () => {
          finishActivity(s)
          s.lastText = null
          s.afterActivity = false
          return s.record.messages.length
        }
        // Deferred input belongs at dispatch unless a native echo gives its exact position.
        const dispatch = deferred ? boundary() : undefined
        let recorded = false
        const commit = (position: number) => {
          if (recorded) return
          recorded = true
          if (pending.echo) {
            if (item && 'ids' in pending.echo) {
              const remaining = pending.echo.ids.filter(id => id !== item.id)
              pending.echo = remaining.length ? { ids: remaining } : null
            } else {
              pending.echo = null
            }
          }
          saveUserMessage(s,prepared.message,item,{steering:true,position})
          broadcast(s,'snapshot',snapshot(s))
        }
        try {
          let attempt
          try {
            const response = send(prepared.prompt,prepared.media,() => {
              if (!recorded && s.turn === turn && s.steering === pending && !pending.cancelled) commit(boundary())
            }, controller.signal)
            attempt = Promise.resolve(response)
          } catch (error) {
            attempt = Promise.reject(error)
          }
          if (!didDispatch) {
            didDispatch = true
            if (deferred && !recorded) {
              pending.echo = item
                ? { ids: entries.flatMap(entry => entry.item ? [entry.item.id] : []) }
                : {
                    text: prepared.message.text || (prepared.message.attachments ?? []).map(file => file.name).join(', '),
                    start: dispatch ?? s.record.messages.length,
                  }
              // Allow synchronous pre-dispatch rejections inside a.steer() to reject the HTTP request directly.
              await Promise.race([attempt, Promise.resolve()])
              broadcast(s,'snapshot',snapshot(s))
            }
            dispatched.resolve()
          }
          await Promise.race([attempt,stopped.promise])
        } catch (error) {
          if (recorded) continue
          prepared.discard()
          const {status,code} = requestError(error)
          // Only an explicit rejection permits normal draining. Timeouts and
          // gateway failures can follow successful delivery to the engine.
          if (status === 409 && code !== 'steering_unconfirmed') throw error
          if (item) s.queuePaused = true
          throw code === 'steering_unconfirmed' ? error : unconfirmedSteer()
        }
        if (!recorded) commit(dispatch ?? boundary())
      }
      dispatched.resolve()
    }).catch(error=>{
      dispatched.reject(error)
      if (pauseOnFailure && s.record.queue.some(item=>pending.items.has(item))) s.queuePaused = true
      if (s.turn === turn && didDispatch && (requestError(error).code === 'steering_unconfirmed' ||
          (deferred && !pending.cancelled && !s.cancelling))) {
        const message = requestError(error).message
        turn.steerError = message
        s.record.lastError = message
        try { save(s) } catch {}
      }
      throw error
    }).finally(()=>{
      s.steering = null
      broadcast(s,'snapshot',snapshot(s))
    })
    if (!deferred) return await pending.promise
    pending.promise.catch(()=>{})
    return await pending.dispatched
  }
  async function cancelTurn(s: LiveSession) {
    if (s.starting) {
      s.starting.cancelled = true
    } else if (s.record.requestId && s.busy && !s.adapter && s.opening) {
      taskState(s,'cancelled')
    } else if (s.cancelling) {
      await s.cancelling
    } else if (s.turn?.settling) {
      // The adapter may already own another turn by now. Stop only this wait.
      s.steering?.stopWaiting()
    } else if (s.turn) {
      s.turn.cancelChatSend?.()
      s.steering?.stopWaiting()
      s.cancelling = Promise.resolve().then(()=>s.adapter?.cancel())
      try { await s.cancelling }
      finally {
        s.cancelling = null
        scheduleRelease(s)
        drainQueue(s)
      }
    }
  }
  return { emit, runTurn, replaceQueue, queueFailure, enqueue, editQueueItem, startPrompt, drainQueue, runSteer, cancelTurn }
}
