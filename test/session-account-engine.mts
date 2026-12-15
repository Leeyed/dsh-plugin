import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { agyCliAdmin } from '../engines/agy-cli-admin.mjs'
import type { DshConnection } from '../engines/types.mjs'
import { builtInDshClient, nativeDshProtocols } from '../server/dsh-native-protocols.mjs'

// Each fixture gets its own ESM instance, shared by the test and the real registry.
const params = new URL(import.meta.url).searchParams
const name = params.get('engine')
assert.ok(name)
type Env = Record<string,string>
type Launch = {
  env?:Env; resumeId?:string; emit(event:string, data:object):void
  modelProvider?:string; dsh?:DshConnection
  historyDirectory?:string; runtimeDirectory?:string
  fixedConfig?:{accountHome:string; mcpServers:Record<string,{command:string}>}
}
type RecordEntry = {remoteId:string; cwd:string; createdAt:number; updatedAt:number; title?:string; messages:object[]}
type Stop = {stopReason:string}
export const starts:(Pick<Launch,'resumeId'|'fixedConfig'|'historyDirectory'|'runtimeDirectory'> & {id:string; env:Env})[]=[]
export const turns:PromiseWithResolvers<Stop>[]=[]
export const continuations:((result:Promise<Stop>)=>boolean)[]=[]
export const disconnects:PromiseWithResolvers<void>[]=[]
let promptGate: {entered:PromiseWithResolvers<void>;release:PromiseWithResolvers<void>} | undefined
export function delayPromptValidation() {
  return promptGate = {entered:Promise.withResolvers<void>(),release:Promise.withResolvers<void>()}
}
export const prompts:{text:string;attachments:unknown[]}[]=[]
export const promptOptions:string[][]=[], usage:Env[]=[], closes:string[]=[], imports:RecordEntry[]=[]
export const metadata:{action:string;file?:string;remoteId?:string;env?:Env;title?:string;archived?:boolean}[]=[]
export const forks:(Pick<Launch,'env'|'historyDirectory'|'runtimeDirectory'> & {sourceId:string})[]=[]
let failNextStart=false
let failNextClose=false
export function failClose() { failNextClose=true }
let pendingClose: Promise<void> | undefined
let pendingRename: { entered:PromiseWithResolvers<void>; release:PromiseWithResolvers<void> } | undefined
export function delayRename() {
  return pendingRename = { entered:Promise.withResolvers<void>(), release:Promise.withResolvers<void>() }
}
export function delayClose() {
  const gate = Promise.withResolvers<void>()
  pendingClose = gate.promise
  return gate
}
export const emitters:Launch['emit'][]=[]
const providers=new Map<string,string>()
export function failNext() { failNextStart=true }

function start({env={},resumeId,emit,modelProvider,dsh:connection,historyDirectory,runtimeDirectory,fixedConfig}:Launch) {
  const dsh=connection?.controls
  const codexDsh=name==='codex' && dsh, agyDsh=name==='agy' && dsh
  const account=env.ACCOUNT || (env.HOME ? 'isolated' : 'default')
  const id=account==='wrong-id' || failNextStart ? randomUUID() : resumeId || randomUUID()
  failNextStart=false
  const selectedProvider=codexDsh ? 'dsh-direct-chat' : modelProvider || 'openai'
  if (name==='codex' && resumeId && providers.has(resumeId) && providers.get(resumeId)!==selectedProvider) {
    throw Object.assign(new Error('Provider is locked'),{code:'codex_provider_locked'})
  }
  providers.set(id,selectedProvider)
  const models=dsh ? dsh.models.map(item=>item.id) : account==='two' || account==='isolated' ? ['second','common'] : ['first','common']
  let model=models[0], mode='ask'
  const options=()=>[
    {id:'model',category:'model',type:'select',currentValue:dsh?.model ?? model,options:models.map(value=>({value,name:value}))},
    ...(account==='modes' ? [{id:'permission-policy',category:'mode',type:'select',currentValue:mode,
      options:[{name:'Permissions',options:['ask','plan','ignored'].map(value=>({value,name:value}))}]}] : []),
    ...(dsh?.effort ? [{id:'reasoning_effort',...dsh.effort}] : []),
    ...(agyDsh ? [{id:'dsh_title_model', currentValue:agyDsh.titleModel ? 'model:'+agyDsh.titleModel : 'session',
      options:['session',...models.map(value=>'model:'+value)].map(value=>({value}))}] : []),
  ]
  starts.push({env,resumeId,id,...(fixedConfig ? {fixedConfig} : {}),...(historyDirectory ? {historyDirectory,runtimeDirectory} : {})})
  emitters.push(emit)
  const disconnected = Promise.withResolvers<void>()
  disconnects.push(disconnected)
  return {id,get options(){return options()},capabilities:name==='agy' ? {fork:true} : {},
    disconnected:disconnected.promise,
    onContinuation(accept:(result:Promise<Stop>)=>boolean){continuations.push(accept)},
    ...(pendingRename && { async rename() {
      const gate = pendingRename
      pendingRename = undefined
      gate?.entered.resolve()
      await gate?.release.promise
    } }),
    modelProvider:codexDsh ? 'dsh-direct-chat' : modelProvider || (name==='codex' ? 'openai' : undefined),
    async configure(option:string,value:string){
      if (option==='permission-policy') mode=value==='ignored' ? mode : value
      else if (option==='reasoning_effort' && dsh) dsh.setEffort(value)
      else if (option==='dsh_title_model' && agyDsh) agyDsh.setTitleModel(value==='session' ? '' : value.slice(6))
      else if (option==='model' && models.includes(value)) {
        if (dsh) await dsh.setModel(value)
        else model=value
      } else throw new Error('Unavailable fixture model')
      return options()
    },
    close(){
      closes.push(account)
      if (pendingClose) {
        const waiting = pendingClose
        pendingClose = undefined
        return waiting
      }
      if (failNextClose) { failNextClose=false; throw new Error('Fixture close failed') }
      if (account==='two') model='common'
      emit('update',{update:{sessionUpdate:'config_option_update',configOptions:options()}})
    },
    accountUsage(){return {limits:[{label:account,usedPercent:10}]}},
    prompt(text:string,attachments:unknown[]){
      promptOptions.push([dsh?.model ?? model,mode])
      prompts.push({text,attachments})
      emit('update',{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:account+' '+text}}})
      const turn=Promise.withResolvers<Stop>()
      turns.push(turn)
      return turn.promise
    },
  }
}

type Session = ReturnType<typeof start>
const client = builtInDshClient(name)
const history: {
  list():RecordEntry[]; messages(entry:RecordEntry):object[] | Promise<object[]>; terminalMessages?(entry:RecordEntry):object[]
  context(entry:{file:string}):{used:number;size:number}
} = {
  list:()=>imports, messages:entry=>entry.messages ?? [],
  context({file}) { metadata.push({action:'context',file}); return {used:10,size:100} },
}

function fork({sourceId,...options}:Launch & {sourceId:string}): Session | Promise<Session> {
  forks.push({sourceId,env:options.env,historyDirectory:options.historyDirectory,runtimeDirectory:options.runtimeDirectory})
  return engine.start(options)
}
const initialStart:(options:Launch)=>Session | Promise<Session> = start
export const engine={
  resolvePrompt({adapter}:{adapter?:unknown}) {
    if (!adapter || !promptGate) return
    const gate = promptGate
    promptGate = undefined
    gate.entered.resolve()
    return gate.release.promise
  },
  id:name, label:'Fixture', resumeEmpty:name==='agy', fixedOAuthConfigs:name==='agy',
  ...(params.has('llm') && client ? {dshProtocol:nativeDshProtocols[client.wire]} : {}),
  ...(name==='external-resume' ? {terminalResumeArgs:({remoteId}:{remoteId:string})=>['external','resume',remoteId]} : {}),
  ...(name==='agy' ? {forkCapability:'negotiated'} : {}),
  ...(name==='agy' || name==='codex' || (name==='claude' && params.has('configs')) ? {fork} : {}),
  history,
  rename({env,remoteId,title}:{env?:Env;remoteId:string;title:string}) { metadata.push({action:'rename',env,remoteId,title}) },
  setArchived({env,remoteId,archived}:{env?:Env;remoteId:string;archived:boolean}) { metadata.push({action:'archive',env,remoteId,archived}) },
  readOAuthAccount:name==='agy' ? agyCliAdmin.readOAuthAccount : undefined,
  logoutCli:name==='agy' ? agyCliAdmin.logoutCli : undefined,
  configProfiles:name==='codex' ? ()=>[{id:'provider:other',name:'Other provider',kind:'config',modelProvider:'other'}] : undefined,
  defaultModelProvider:name==='codex' ? ()=>'openai' : undefined,
  start:initialStart,
  accountUsage({env={}}:{env?:Env}){
    usage.push(env)
    return {limits:[{label:env.ACCOUNT || 'default',usedPercent:10}]}
  },
}
