import { randomUUID } from 'node:crypto'
import { messageTextIssue } from '../shared/message-text.mjs'
import { mentionedSessions, selectedSession } from '../shared/session-mention.mjs'
import { readSelection, recentContext, type ReadTarget, type RecentText } from './chat-read.mjs'
import type { ChatOperation } from './chat-tool.mjs'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'
import { isObject, reject } from './http.mjs'
import type { Adapter, LiveSession, Turn } from './live-session.mjs'
import type { ChatDelivery, NativeChatSource } from './message-delivery.mjs'
import { changeKey, isChild } from './session-identity.mjs'

type Row = {id:string; engine:string; title?:string; cwd:string; readOnly?:boolean; archived?:boolean; busy?:boolean}
type Target = Required<Pick<Row,'id'|'engine'|'title'|'cwd'|'busy'>>
type Grant = {id:string; engine:string; title:string; cwd:string}
type Preview = {id:string; text:string; engine:string; title:string; targets:Target[]}
type Choice = {target:Target; text:string; remember:boolean}
type Review = {session?:LiveSession; preview:Preview; choose(value:Choice | undefined):void; done:Promise<void>; submitting:boolean}
type DirectTurn = {session:LiveSession; turn:Turn; adapter:Adapter; userText:string}
type Services = {
  sessions: ReadonlyMap<string, LiveSession>
  list(sourceId:string): Promise<Row[]>
  recent(target:ReadTarget,signal:AbortSignal):Promise<RecentText>
  busy(s:LiveSession):boolean
  changed(s:LiveSession):void
  nativeChanged?():void
  deliver(input:ChatDelivery):Promise<{deliveryId:string}>
}
const invalid = () => reject(400,'Invalid send request')
const expired = () => reject(409,'This send request has expired')
const busy = () => Object.assign(reject(409,'The destination is busy. Message not sent.'),{code:'handoff_target_busy'})
const normalize = (s:string) => s.trim().toLowerCase()
const validText = (s:unknown): s is string => typeof s === 'string' && s.length <= 64*1024 && !messageTextIssue(s)

function query(args:unknown,userText:string) {
  if (!isObject(args) || Object.keys(args).some(key => !['engine','title','text','cwd','sessionId'].includes(key)) || !validText(args.text)) throw invalid()
  const {engine='',title='',text,cwd='',sessionId=''} = args
  const ids = mentionedSessions(userText)
  const recipient = ids && typeof sessionId==='string' && ids.length ? selectedSession(ids,sessionId.trim()) : undefined
  if (typeof engine !== 'string' || typeof title !== 'string' || engine.length > 80 || title.length > 256 ||
      typeof cwd !== 'string' || cwd.length > 4096 || typeof sessionId !== 'string' || (!recipient && sessionId.length > 263) ||
      !ids || (ids.length && !recipient) ||
      !(recipient || engine.trim() || title.trim() || sessionId.trim())) throw invalid()
  return {engine:normalize(engine),title:normalize(title),text,cwd:normalizeCwdKey(cwd),sessionId:recipient ?? sessionId.trim(),pinned:!!recipient,multiple:ids.length>1}
}

export function createChatSend({sessions,list,recent,busy:isBusy,changed,nativeChanged,deliver}: Services) {
  const used = new WeakSet<Turn>()
  const consulted = new WeakSet<Turn>()
  const reviews = new Map<string,Review>()
  const grants = new WeakMap<Adapter,{view:Grant; targetId:string; binding:string}>()
  function binding(target:Target) {
    const record = sessions.get(target.id)?.record
    return JSON.stringify([target.id,target.engine,target.cwd,target.title,record?.profileId,record?.configId,record?.remoteId])
  }
  function view(s:LiveSession) {
    const review = reviews.get(s.record.id)
    const request = review?.session === s ? review.preview : undefined
    const grant = s.adapter && grants.get(s.adapter)?.view
    return request || grant ? {request,grant:grant || undefined} : undefined
  }
  async function decide(data: Record<string,unknown>) {
    const id = data.sourceSessionId
    if (typeof id !== 'string') throw expired()
    const s = sessions.get(id)
    if (data.action === 'revoke') {
      if (!s?.adapter) throw expired()
      const grant = grants.get(s.adapter)
      if (!grant || grant.view.id !== data.grantId) throw expired()
      grants.delete(s.adapter)
      changed(s)
      return
    }
    const review = reviews.get(id)
    if (!review || review.session !== s || review.preview.id !== data.requestId || review.submitting) throw expired()
    let choice:Choice | undefined
    if (data.action === 'send') {
      const target = review.preview.targets.find(t => t.id === data.targetSessionId)
      if (!target || !validText(data.text) || typeof data.remember !== 'boolean' || (!s && data.remember)) throw invalid()
      if (target.busy) throw busy()
      choice = {target,text:data.text,remember:data.remember}
    } else if (data.action !== 'cancel') throw invalid()
    review.submitting = true
    review.choose(choice)
    await review.done
  }
  async function read(sourceId:string,userText:string,args:unknown,signal:AbortSignal,check:()=>void) {
    const selection=readSelection(args,userText)
    if (!selection || selection.id===sourceId) throw invalid()
    check()
    const row=(await list(sourceId)).find(r=>r.id===selection.id)
    check()
    if (!row || row.archived || !row.cwd || (sourceId.startsWith('native:') && row.engine==='native')) throw expired()
    const target=sessions.get(row.id), source=sessions.get(sourceId)
    const record=target?.record, key=record && changeKey(record)
    const verify=()=>{
      check()
      if (signal.aborted || target!==sessions.get(row.id) || target?.record!==record || (record && (record.archived || isChild(record) ||
          record.engine!==row.engine || record.cwd!==row.cwd || changeKey(record)!==key ||
          (source && changeKey(source.record)===key)))) throw expired()
    }
    verify()
    const context=selection.context ? recentContext(await recent(row,signal)) : undefined
    verify()
    return JSON.stringify({sessionId:row.id,engine:row.engine,busy:!!row.busy || !!target && isBusy(target),readOnly:!!row.readOnly,...context})
  }
  async function call(sourceId:string, adapter:Adapter, name:ChatOperation, args:unknown, signal:AbortSignal) {
    const s = sessions.get(sourceId)
    const turn = s?.turn, user = turn?.userMessage
    if (!s || !turn || !user || user.role !== 'user' || user.manualHandoff || isChild(s.record)) throw expired()
    const index = s.record.messages.lastIndexOf(user)
    const check = () => {
      if (signal.aborted || !s.busy || s.turn !== turn || turn.settling || s.cancelling || s.closing || s.adapter !== adapter ||
          sessions.get(sourceId) !== s || index < 0 || s.record.messages[index] !== user) throw expired()
    }
    check()
    if (name==='read_session') {
      consulted.add(turn)
      return read(sourceId,user.text,args,signal,check)
    }
    if (used.has(turn)) throw expired()
    const filter = query(args,user.text)
    used.add(turn)
    return send({kind:'direct',id:sourceId,index},filter,signal,check,{session:s,turn,adapter,userText:user.text})
  }
  function callNative(source:NativeChatSource,name:ChatOperation,args:unknown,signal:AbortSignal,check:()=>void,userText:string) {
    if (name==='read_session') return read('native:'+source.info.id,userText,args,signal,check)
    return send(source,query(args,userText),signal,check)
  }
  async function send(source:ChatDelivery['source'],filter:ReturnType<typeof query>,signal:AbortSignal,guard:()=>void,direct?:DirectTurn) {
    const {engine,title,text,cwd,sessionId} = filter
    const sourceId = source.kind === 'native' ? 'native:'+source.info.id : source.id
    const notify = () => direct ? changed(direct.session) : nativeChanged?.()
    let cancelled = false
    const check = () => {
      if (signal.aborted || cancelled) throw expired()
      guard()
    }
    check()
    const rows = await list(sourceId)
    check()
    if (reviews.has(sourceId)) throw expired()
    const targets:Target[] = []
    for (const row of rows) {
      if (row.id === sourceId || row.archived || row.readOnly || !row.cwd || (engine && normalize(row.engine) !== engine) ||
          (title && !normalize(row.title ?? '').includes(title)) || (cwd && normalizeCwdKey(row.cwd) !== cwd) ||
          (sessionId && row.id !== sessionId && (filter.pinned || row.engine !== 'native' || row.id !== 'native:'+sessionId)) ||
          (!direct && row.engine === 'native')) continue
      const to = sessions.get(row.id)
      if (to && (isChild(to.record) || (direct && changeKey(to.record) === changeKey(direct.session.record)))) continue
      targets.push({id:row.id,engine:row.engine,cwd:row.cwd,title:row.title || row.engine,busy:Boolean(row.busy || (to && isBusy(to)))})
    }
    if (!targets.length) return 'No matching destination. Nothing sent. Ask for the engine or session title.'
    if (targets.length > 100) return 'Too many matches. Nothing sent. Ask for a more specific title.'
    if (targets.every(t => t.busy)) throw busy()
    const first = targets[0]
    const grant = direct && grants.get(direct.adapter)
    // A partial title or an inferred destination always needs a fresh decision.
    const auto = direct && grant && !filter.multiple && !consulted.has(direct.turn) && targets.length === 1 && grant.targetId === first.id && grant.binding === binding(first) &&
      (!title || normalize(first.title) === title) && (filter.pinned || normalize(direct.userText).includes(normalize(sessionId || title || engine))) &&
      (!cwd || direct.userText.includes(first.cwd)) ? grant : undefined
    const requestId = randomUUID()
    const decision = Promise.withResolvers<Choice | undefined>()
    const completion = Promise.withResolvers<void>()
    const cancel = () => { cancelled = true; decision.resolve(undefined) }
    let timer: NodeJS.Timeout | undefined
    let failed:unknown
    try {
      const bindings = new Map(targets.filter(t => sessions.has(t.id)).map(t => [t.id,binding(t)]))
      if (!auto) {
        reviews.set(sourceId,{session:direct?.session,preview:{id:requestId,text,engine,title,targets},choose:decision.resolve,done:completion.promise,submitting:false})
        notify()
      }
      if (direct) direct.turn.cancelChatSend = cancel
      timer = setTimeout(cancel, 50_000).unref()
      signal.addEventListener('abort',cancel,{once:true})
      const choice = auto ? {target:first,text,remember:false} : await decision.promise
      if (!choice) return 'Cancelled or expired. Nothing sent.'
      const {target} = choice
      const verify = () => {
        check()
        if ((auto && direct && grants.get(direct.adapter) !== auto) || (bindings.has(target.id) && bindings.get(target.id) !== binding(target))) throw expired()
      }
      verify()
      const receipt = await deliver({source,target,text:choice.text,requestId,check:verify})
      if (choice.remember && direct && direct.session.adapter === direct.adapter && !signal.aborted) {
        const {title,engine,cwd} = target
        grants.set(direct.adapter,{view:{id:randomUUID(),title,engine,cwd},targetId:target.id,binding:binding(target)})
      }
      return `Sent. Delivery receipt: ${receipt.deliveryId}. This is not a task completion.`
    } catch (error) {
      failed = error
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort',cancel)
      if (direct) delete direct.turn.cancelChatSend
      if (!auto) {
        const submitted = reviews.get(sourceId)?.submitting
        reviews.delete(sourceId)
        if (failed && submitted) completion.reject(failed)
        else completion.resolve()
        notify()
      }
    }
  }
  function nativeRequests() {
    return Object.fromEntries([...reviews].flatMap(([key,r]) => r.session ? [] : [[key,r.preview.id]]))
  }
  function nativePreview(key:string,requestId:string) {
    const review=reviews.get(key)
    if (!review || review.session || review.preview.id !== requestId) throw expired()
    return review.preview
  }
  return {view,decide,call,callNative,nativeRequests,nativePreview}
}
