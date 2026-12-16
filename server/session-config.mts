import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isMcpEngine as isEngine, mcpEngines, mcpName, type McpEngine as Engine } from '../shared/session-config-mcp.mjs'
import { portableAgyMcp } from './agy-default-mcp.mjs'
import { canAlias, compareDefinitions, matchesAgyAccount, plainObject, stringList, transport,
  type Fields, type NativeDefinition } from './session-mcp-definitions.mjs'

type Origin = Engine | 'engine'
type SavedBindings = Record<string, Origin>
type Inventory = Map<string,NativeDefinition>
type Skill = { name: string; path: string }
type Preset = { id: string; name?: string; skills: Skill[]; mcpServers: Record<string,Fields> }
type ConfigRecord = { configId?: string; engine: string }
type Definitions = { has(id: string): boolean }
type CatalogPaths = { file: string; home: string; nativeRoot: string; nativeMcpFile: string; presets?: Preset[] }

// A missing field is a legacy native-default session, not the current account's default.
export function sessionConfigId({ configId = 'default' }: Pick<ConfigRecord,'configId'>) {
  return configId
}

export function supportsSessionConfig(record: ConfigRecord, definitions?: Definitions) {
  const id = sessionConfigId(record)
  return id === 'default' || (isEngine(record.engine) && definitions?.has(id) === true)
}

export function requireSessionConfig(record: ConfigRecord, definitions?: Definitions) {
  if (!supportsSessionConfig(record, definitions)) throw Object.assign(
    new Error('This engine cannot enforce the selected session configuration. The native default was not substituted.'),
    { status: 409, code: 'session_config_unsupported' },
  )
  return sessionConfigId(record)
}

const invalid = (status: number,message: string,code?: string) => Object.assign(new Error(message),{status,code})
const skillName = /^[a-z0-9][a-z0-9_-]*$/i
const resourcesUnavailable = () => invalid(409,'Selected resources are no longer available or cannot use the same native definition','config_resources_unavailable')

function optional<T>(read: ()=>T,fallback: T): T {
  try { return read() } catch (e) { if(e instanceof Error && 'code' in e && e.code==='ENOENT') return fallback; throw e }
}

function bindings(names: string[], supplied?: unknown, previous?: SavedBindings, status = 400): SavedBindings {
  const allowed = new Set(names)
  if (supplied !== undefined && (!plainObject(supplied) || Object.entries(supplied).some(([name, origin]) =>
    !allowed.has(name) || (origin !== 'engine' && !isEngine(origin))))) {
    throw invalid(status,'Invalid MCP bindings','config_bindings_invalid')
  }
  const source = (supplied as SavedBindings | undefined) ?? previous
  return Object.fromEntries(names.map(name => [name, source && Object.hasOwn(source,name) ? source[name] : 'claude']))
}

function readMcpInventory(engine: Engine, path: string, account = false) {
  try {
    const entry = lstatSync(path, {throwIfNoEntry:false})
    if (entry && !(account ? entry : statSync(path)).isFile()) throw new Error()
    // Some CLIs create a zero-byte placeholder before the first server is added.
    const raw = entry ? readFileSync(path,'utf8') : ''
    const data: unknown = raw === '' ? {} : JSON.parse(raw)
    if (!plainObject(data)) throw new Error()
    const servers = Object.hasOwn(data,'mcpServers') ? data.mcpServers : {}
    if (!plainObject(servers)) throw new Error()
    const definitions = new Map(Object.entries(servers).filter((pair): pair is [string,NativeDefinition] => {
      const [name,definition] = pair
      if (!mcpName(name) || !transport(engine,definition)) return false
      const pending = [definition]
      while (pending.length) {
        const value = pending.pop()
        if (typeof value === 'number' && !Number.isFinite(value)) return false
        if (value !== null && typeof value === 'object') for (const item of Object.values(value)) pending.push(item)
      }
      return true
    }))
    // Disabled and malformed entries still reserve their name in the account.
    return { definitions, declared: new Set(Object.keys(servers)) }
  } catch {
    throw invalid(409,`Cannot read the native ${engine === 'claude' ? 'Claude' : 'AGY'} MCP inventory`,`config_${engine}_mcp_unavailable`)
  }
}

// Resolve secrets and executable definitions only on the host. The settings file contains names only.
export function sessionConfigCatalog({presets=[],file,home,nativeRoot,nativeMcpFile}: CatalogPaths) {
  function readSaved() {
    try {
      const rows: unknown = optional(()=>JSON.parse(readFileSync(file,'utf8')),[])
      if (!Array.isArray(rows)) throw new Error()
      const entries = new Map<string,unknown>()
      for (const row of rows) {
        if (!Array.isArray(row) || row.length!==2 || typeof row[0]!=='string' || !skillName.test(row[0]) ||
            row[0]==='default' || entries.has(row[0])) throw new Error()
        entries.set(row[0],row[1])
      }
      return entries
    } catch { throw invalid(409,'Cannot read saved session configurations','config_saved_unavailable') }
  }
  const predefined=new Map<string,Preset>()
  let saved: Map<string,unknown>
  try { saved=readSaved() } catch (error) {
    // A damaged optional catalog must not prevent native-default sessions from opening.
    const unavailable=()=>{throw error}
    return {has:()=>false,resolve:unavailable,list:unavailable,snapshot:unavailable,change:unavailable}
  }
  const globalFiles = {claude:nativeMcpFile,agy:join(home,'.gemini','config','mcp_config.json')}
  const globalInventories = () => mcpEngines.map(engine=>readMcpInventory(engine,globalFiles[engine]).definitions)
  for(const item of presets) {
    if(typeof item?.id!=='string' || !skillName.test(item.id) || item.id==='default' || predefined.has(item.id) || saved.has(item.id) ||
       (item.name!==undefined && typeof item.name!=='string') || !Array.isArray(item.skills) ||
       item.skills.some(skill=>typeof skill?.name!=='string') || !plainObject(item.mcpServers)) throw new Error('Invalid named session configuration')
    predefined.set(item.id,structuredClone(item))
  }
  function skillInventory() {
    const skills=new Map<string,string>()
    for(const root of [join(nativeRoot,'skills'),join(home,'.agents','skills')]) {
      for(const entry of optional(()=>readdirSync(root,{withFileTypes:true}),[])) {
        const {name}=entry
        if(!entry.isDirectory() && !entry.isSymbolicLink()) continue
        if(entry.isSymbolicLink() && !optional(()=>statSync(join(root,name)).isDirectory(),false)) continue
        if(skillName.test(name) && !skills.has(name) && optional(()=>statSync(join(root,name,'SKILL.md')).isFile(),false)) skills.set(name,join(root,name))
      }
    }
    return skills
  }
  function savedEntry(entry: unknown,id: string) {
    if (!plainObject(entry) || entry.id!==id || typeof entry.name!=='string' || !entry.name.trim() ||
        !stringList(entry.skills) || !entry.skills.every(name=>skillName.test(name)) ||
        !stringList(entry.mcpServers) || !entry.mcpServers.every(mcpName)) throw resourcesUnavailable()
    const {name}=entry, skills=[...new Set(entry.skills)], mcpServers=[...new Set(entry.mcpServers)]
    const mcpBindings=bindings(mcpServers,Object.hasOwn(entry,'mcpBindings') ? entry.mcpBindings : undefined,undefined,409)
    return {id,name,skills,mcpServers,mcpBindings}
  }
  function list(entries=saved) {
    return [...predefined.values()].map(c=>{
      const mcpServers=Object.keys(c.mcpServers)
      return {id:c.id,name:c.name || c.id,skills:c.skills.map(s=>s.name),mcpServers,mcpBindings:bindings(mcpServers),readOnly:true}
    }).concat([...entries].map(([id,entry])=>({...savedEntry(entry,id),readOnly:false})))
  }
  function snapshot(entries=saved,skills=skillInventory(),servers=globalInventories()) {
    const mcpServers=[...new Set(servers.flatMap(inventory=>[...inventory.keys()]))].sort()
    const mcpOrigins=Object.fromEntries(mcpServers.map(name=>[name,mcpEngines.filter((_,i)=>servers[i].has(name))]))
    return {configs:list(entries),skills:[...skills.keys()].sort(),mcpServers,mcpOrigins}
  }
  function selected(names: unknown,available: (name: string)=>boolean) {
    if(!stringList(names) || names.some(n=>!available(n))) throw resourcesUnavailable()
    return [...new Set(names)]
  }
  function resolve(id: string,engine: string='claude',{agyMcpFile}: {agyMcpFile?: string}={}) {
    if (!isEngine(engine) || (predefined.has(id) && engine!=='claude')) {
      throw invalid(409,'This engine cannot enforce the selected session configuration','session_config_unsupported')
    }
    const preset=predefined.get(id)
    if(preset) {
      const {skills,mcpServers}=preset
      return structuredClone({skills,mcpServers})
    }
    if(!saved.has(id)) throw invalid(409,'Session configuration no longer exists')
    const entry=savedEntry(saved.get(id),id)
    const skills=entry.skills.length ? skillInventory() : new Map<string,string>()
    const resolvedSkills=entry.skills.map(name=>{
      const path=skills.get(name)
      if (path===undefined) throw resourcesUnavailable()
      return {name,path}
    })
    const globals=new Map<Engine,Inventory>()
    const globalInventory=(origin: Engine)=>{
      const cached=globals.get(origin)
      if (cached) return cached
      const inventory=readMcpInventory(origin,globalFiles[origin]).definitions
      globals.set(origin,inventory)
      return inventory
    }
    let account: ReturnType<typeof readMcpInventory> | undefined, portable: Inventory | undefined
    let conflict: {mcpName: string; origin: Origin} | undefined
    const targetNames = new Set<string>()
    const resolved=entry.mcpServers.map((name): [string,NativeDefinition]=>{
      const origin=entry.mcpBindings[name]
      const targetInventory=globalInventory(engine)
      let targetName=name, targetGlobal=targetInventory.get(name), comparison
      if (origin!=='engine' && origin!==engine) {
        const source=globalInventory(origin).get(name)
        if (!source) throw resourcesUnavailable()
        comparison=compareDefinitions(origin,source,engine,targetGlobal)
        if (comparison!=='equivalent' && canAlias(origin,source)) {
          const aliases=[...targetInventory].filter(([alias,definition])=>alias!==name && canAlias(engine,definition) &&
            compareDefinitions(origin,source,engine,definition)==='equivalent')
          if (aliases.length>1) throw resourcesUnavailable()
          const [alias]=aliases
          if (alias) {
            targetName=alias[0]
            targetGlobal=alias[1]
            comparison='equivalent'
          }
        }
        if (comparison!=='equivalent' && comparison!=='distinct') throw resourcesUnavailable()
      }
      if (!targetGlobal || targetNames.has(targetName)) throw resourcesUnavailable()
      targetNames.add(targetName)
      let target=targetGlobal
      if (engine==='agy' && agyMcpFile!==undefined) {
        account ??= readMcpInventory(engine,agyMcpFile,true)
        const accountTarget=account.definitions.get(targetName)
        if (matchesAgyAccount(targetGlobal,accountTarget)) target=accountTarget
        else {
          if (account.declared.has(targetName)) throw resourcesUnavailable()
          portable ??= portableAgyMcp(globalFiles.agy,agyMcpFile)
          if (!isDeepStrictEqual(portable.get(targetName),targetGlobal)) throw resourcesUnavailable()
        }
      }
      if (comparison==='distinct') {
        // Only offer a one-entry repair if all other selected resources resolve.
        if (conflict) throw resourcesUnavailable()
        conflict={mcpName:name,origin}
      }
      return [targetName,target]
    })
    if (conflict) throw Object.assign(invalid(409,'The selected MCP server differs between engines','config_mcp_binding_conflict'),conflict)
    return {skills:resolvedSkills,mcpServers:Object.fromEntries(resolved)}
  }
  function change(input: unknown,isBound: (id: string,removing: boolean)=>boolean) {
    if (!isChangeInput(input)) throw invalid(400,'Invalid configuration action')
    const {id}=input
    if(id==='default' || (typeof id==='string' && predefined.has(id))) throw invalid(409,'This configuration is read-only')
    if(id!==undefined && (typeof id!=='string' || !saved.has(id))) throw invalid(404,'Unknown configuration')
    const next=new Map(saved)
    let skills: Map<string,string> | undefined, servers: Inventory[] | undefined
    if(input.action==='delete') {
      if (id===undefined) throw invalid(404,'Unknown configuration')
      if(isBound(id,true)) throw invalid(409,'A session still uses this configuration','config_in_use')
      next.delete(id)
    } else {
      if(id && isBound(id,false)) throw invalid(409,'Close sessions using this configuration before editing it','config_active')
      if (input.action==='follow-mcp') {
        if (id===undefined) throw invalid(404,'Unknown configuration')
        const {mcpName:name,origin}=input
        if (!mcpName(name) || !isEngine(origin)) throw invalid(400,'Invalid MCP binding change','config_bindings_invalid')
        const entry=savedEntry(saved.get(id),id)
        if (!Object.hasOwn(entry.mcpBindings,name) || entry.mcpBindings[name]!==origin) {
          throw invalid(409,'The selected MCP binding has changed','config_mcp_binding_changed')
        }
        servers=globalInventories()
        if (!servers.every(inventory=>inventory.has(name))) throw resourcesUnavailable()
        entry.mcpBindings[name]='engine'
        next.set(id,entry)
      } else {
        const name=typeof input.name==='string' && input.name.trim()
        if(!name || name.length>100 || /[\x00-\x1f\x7f]/.test(name)) throw invalid(400,'Expected a configuration name (1-100 characters)')
        if(list().some(c=>c.id!==id && c.name===name)) throw invalid(409,'A configuration with this name already exists','config_duplicate_name')
        const key=id ?? randomUUID()
        const mcpServers=selected(input.mcpServers,mcpName)
        const previous=id===undefined ? undefined : savedEntry(saved.get(id),id).mcpBindings
        const mcpBindings=bindings(mcpServers,Object.hasOwn(input,'mcpBindings') ? input.mcpBindings : undefined,previous,400)
        const availableSkills=skills=skillInventory()
        const inventories=servers=globalInventories()
        selected(mcpServers,n=>mcpEngines.some((origin,i)=>
          (mcpBindings[n]==='engine' || mcpBindings[n]===origin) && inventories[i].has(n)))
        next.set(key,{id:key,name,skills:selected(input.skills,n=>availableSkills.has(n)),mcpServers,mcpBindings})
      }
    }
    const result=snapshot(next,skills,servers)
    const persisted=result.configs.filter(c=>!c.readOnly).map(({readOnly,...entry})=>[entry.id,entry] as const)
    writeFileSync(file+'.tmp',JSON.stringify(persisted),{mode:0o600});renameSync(file+'.tmp',file)
    saved.clear();for(const [k,v] of persisted) saved.set(k,structuredClone(v))
    return result
  }
  return {has:(id: string)=>predefined.has(id)||saved.has(id),resolve,list:()=>list(),snapshot:()=>snapshot(),change}
}

function isChangeInput(input: unknown): input is Fields & {action: 'save' | 'delete' | 'follow-mcp'} {
  return !!input && typeof input==='object' && 'action' in input &&
    (input.action==='save' || input.action==='delete' || input.action==='follow-mcp')
}
