import { isDeepStrictEqual } from 'node:util'
import { isAbsolute } from 'node:path'
import type { McpEngine as Engine } from '../shared/session-config-mcp.mjs'

export type Fields = Record<string, unknown>

export type NativeDefinition = Fields & { headers?: Record<string,string>; env?: Record<string,string> }

export const plainObject = (value: unknown): value is Fields => value != null && [Object.prototype, null].includes(Object.getPrototypeOf(value))
export const stringList = (value: unknown): value is string[] => Array.isArray(value) && [...value].every(item => typeof item === 'string')
const stringMap = (value: unknown): value is Record<string,string> => plainObject(value) && Object.values(value).every(item => typeof item === 'string')
const headerName = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i

export function transport(engine: Engine, definition: unknown): 'stdio' | 'sse' | 'http' | undefined {
  if (!plainObject(definition)) return
  const selectors = ['command', 'url', 'serverUrl', 'httpUrl', 'sseUrl'].filter(key => Object.hasOwn(definition,key))
  if (selectors.length !== 1) return
  const [selector] = selectors
  const type = Object.hasOwn(definition,'type') ? definition.type : undefined
  const value = definition[selector]
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') ||
      (Object.hasOwn(definition,'disabled') && definition.disabled !== false) ||
      (Object.hasOwn(definition,'args') && !stringList(definition.args)) ||
      (Object.hasOwn(definition,'env') && !stringMap(definition.env)) ||
      (Object.hasOwn(definition,'headers') && !stringMap(definition.headers))) return
  if (selector === 'command' && (type === undefined || type === 'stdio')) return 'stdio'
  if (selector !== 'url' && !(engine === 'agy' && selector === 'serverUrl')) return
  const remote = engine === 'agy' && type === undefined ? 'http' : type
  if (remote !== 'http' && !(engine === 'claude' && remote === 'sse')) return
  if (Object.entries(definition.headers ?? {}).some(([key,value])=>!headerName.test(key) || /[\0\r\n]/.test(value))) return
  const template = /\$\{[a-z_][a-z0-9_]*(?::-([^{}]*))?\}/gi
  if (engine === 'claude' && /^\$\{[a-z_][a-z0-9_]*\}$/i.test(value)) return remote
  const url = engine === 'claude' ? value.replace(template, (_,fallback)=>fallback ?? '1') : value
  if (!/^https?:\/\//i.test(url) || /\s|\$\{/.test(url)) return
  const protocol = URL.parse(url)?.protocol
  if (protocol === 'https:' || protocol === 'http:') return remote
}

function remoteUrl(definition: NativeDefinition) {
  const value = Object.hasOwn(definition,'serverUrl') ? definition.serverUrl : definition.url
  // Query parameters, userinfo, and templates can mix identity with credentials.
  if (typeof value !== 'string' || /[?#\\]|\$\{|^https?:\/\/[^/]*@/i.test(value)) return
  return URL.parse(value) ? value : undefined
}

function routingHeaders(headers: Record<string,string>={}) {
  const normalized = new Map<string,string>()
  for (const [header,value] of Object.entries(headers)) {
    const key = header.toLowerCase()
    if (normalized.has(key)) return
    normalized.set(key,value)
  }
  normalized.delete('authorization')
  if ([...normalized.values()].some(value=>value.includes('${'))) return
  return normalized
}

function httpIdentity(definition: NativeDefinition) {
  const url=remoteUrl(definition), headers=routingHeaders(definition.headers)
  if (url && headers) return {url,headers}
}

function comparableDefinition(engine: Engine, definition: NativeDefinition) {
  // agy mcp add writes this default even when no enable/disable choice was made.
  if (engine!=='agy' || definition.disabled!==false) return definition
  const {disabled,...fields}=definition
  return fields
}

function stdioIdentity(engine: Engine, definition: NativeDefinition) {
  definition=comparableDefinition(engine,definition)
  const keys = engine==='claude' ? ['command','args','env','type'] : ['command','args','env']
  if (Object.keys(definition).some(key=>!keys.includes(key)) || JSON.stringify(definition).includes('${')) return
  return {command:definition.command,args:definition.args ?? [],env:definition.env ?? {}}
}

export function compareDefinitions(sourceEngine: Engine, source: NativeDefinition, targetEngine: Engine, target?: NativeDefinition) {
  if (!source || !target) return
  const from = transport(sourceEngine,source), to = transport(targetEngine,target)
  if (from==='stdio' && to==='stdio') {
    const a=stdioIdentity(sourceEngine,source), b=stdioIdentity(targetEngine,target)
    if (a && b && isDeepStrictEqual(a,b)) return 'equivalent'
    // Arguments and environment can contain credentials, even when their keys don't say so.
    if (source.command!==target.command && [source.command,target.command].every(value=>typeof value==='string' && !value.includes('${'))) return 'distinct'
    return
  }
  if (from!=='http' || to!=='http') return
  const a=httpIdentity(source), b=httpIdentity(target)
  if (!a || !b) return
  if (new URL(a.url).href!==new URL(b.url).href) return 'distinct'
  if (isDeepStrictEqual(a,b) && [comparableDefinition(sourceEngine,source),comparableDefinition(targetEngine,target)].every(definition=>Object.keys(definition).every(key=>
    ['type','url','serverUrl','headers'].includes(key)))) return 'equivalent'
}

export function matchesAgyAccount(global: NativeDefinition, account: NativeDefinition | undefined): account is NativeDefinition {
  if (!account) return false
  global=comparableDefinition('agy',global)
  account=comparableDefinition('agy',account)
  if (transport('agy',global)!=='http' || transport('agy',account)!=='http') return isDeepStrictEqual(global,account)
  const fields = ({headers,url,serverUrl,...rest}: NativeDefinition) => rest
  const a=httpIdentity(global), b=httpIdentity(account)
  return !!(a && b && isDeepStrictEqual(a,b) && isDeepStrictEqual(fields(global),fields(account)))
}

export function canAlias(engine: Engine, definition: NativeDefinition) {
  return transport(engine,definition)==='stdio' && stdioIdentity(engine,definition) &&
    !Object.keys(definition.env ?? {}).length
}

// A local command may carry credentials even in positional arguments. Never strip
// options to make a definition portable: that could also drop a tool restriction.
export function standaloneAgyCommand(definition: NativeDefinition) {
  const {command, args} = definition
  if (typeof command !== 'string' || !isAbsolute(command) || /[\x00-\x1f$]/.test(command) ||
      !canAlias('agy', definition) || (Array.isArray(args) && args.length)) return
  return command
}
