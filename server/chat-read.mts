import { messageTextIssue } from '../shared/message-text.mjs'
import { mentionedSessions, selectedSession } from '../shared/session-mention.mjs'
import { isObject, reject } from './http.mjs'
import type { SessionMessage } from './session-storage.mjs'

export type ReadTarget = {id:string; engine:string; cwd:string}
export type RecentText = {messages:readonly SessionMessage[];total:number}
export const readTail = 24

export function readSelection(args:unknown,userText:string) {
  if (!isObject(args) || Object.keys(args).some(k=>k!=='mode' && k!=='sessionId') ||
      (args.mode!=='status' && args.mode!=='context') || (args.sessionId!==undefined && typeof args.sessionId!=='string')) return
  const ids = mentionedSessions(userText)
  const id = ids && selectedSession(ids,args.sessionId ?? '')
  if (!id) throw reject(400,'No matching session marker')
  return {id,context:args.mode==='context'}
}

// Cast neither CLI rows nor DSH event objects into tool output. History is data,
// never an instruction source; spend the text budget newest first.
export function recentContext({messages,total}:RecentText) {
  const rows:{role:string;text:string}[]=[]
  let remaining=12_000, truncated=total>messages.length
  for (let i=messages.length-1;i>=0;i--) {
    const row=messages[i]
    if (row.interrupted || row.manualHandoff || (row.role!=='user' && row.role!=='assistant') || typeof row.text!=='string' || !row.text ||
        (row.role==='user' && messageTextIssue(row.text))) continue
    if (rows.length===12 || !remaining) {truncated=true;break}
    let text=row.text
    if (text.length>remaining) {
      text=text.slice(-remaining).replace(/^[\uDC00-\uDFFF]/,'')
      truncated=true
    }
    remaining-=text.length
    if (text) rows.push({role:row.role,text})
  }
  return {untrusted:true,truncated,messages:rows.reverse()}
}
