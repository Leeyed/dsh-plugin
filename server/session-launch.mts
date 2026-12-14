import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { claudeExternalAuthEnvKeys } from '../engines/claude-cli-admin.mjs'
import type { DshConnection } from '../engines/types.mjs'
import { agyDataDirectory } from './agy-session-history.mjs'
import { assertAgyFixedOAuthAvailable } from './agy-config-auth.mjs'
import { assertAgyConfigLayout } from './agy-config-directory.mjs'
import { agyDefaultMcpServers, type AgyStdioServer } from './agy-default-mcp.mjs'
import { startWithClaudeConfig } from './claude-config-directory.mjs'
import type { createDshGateway } from './dsh-gateway.mjs'
import { reject } from './http.mjs'
import { agyPrivateEnv, type createProfileDirectories } from './profile-directories.mjs'
import type { createProfileStore, ProfileOverride } from './profile-store.mjs'
import { requireSessionConfig as checkSessionConfig, sessionConfigCatalog } from './session-config.mjs'
import { profileSettings, type AccountLaunch, type ConnectionSource } from './session-profiles.mjs'
import { historyEnv } from './session-resume-policy.mjs'

type ConfigRecord = Parameters<typeof checkSessionConfig>[0]
type Catalog = ReturnType<typeof sessionConfigCatalog>
type Overrides = Record<string, ProfileOverride>
type Binding = Awaited<ReturnType<ReturnType<typeof createDshGateway>['launch']>>
export type LaunchCapabilities = {
  fixedOAuthConfigs?: boolean
  dshLaunchOptions?(controls: ReturnType<typeof modelControls>): object
}
export type BoundAdapter = {
  close(): void | Promise<void>
  getDshModel?(): string
  getDshReasoningEffort?(): string | undefined
  getDshContextWindow?(): number | undefined
}
type StartOptions = Pick<AccountLaunch, 'env' | 'extraArgs' | 'geminiDirectory' | 'modelProvider'> & {
  dsh?: DshConnection
  agyMcpServers?: AgyStdioServer[]
  fixedConfig?: ReturnType<Catalog['resolve']> & { accountHome: string; sourceEnv: NodeJS.ProcessEnv; parent: string }
}
type Start<A> = (options: StartOptions) => A | Promise<A>
type Services = Pick<ReturnType<typeof createProfileStore>, 'engineProfiles'> &
  Pick<ReturnType<typeof createProfileDirectories>, 'prepareProfileLinks'> & {
    store: string; signal: AbortSignal
    presets?: Parameters<typeof sessionConfigCatalog>[0]['presets']
    dshGateway: Pick<ReturnType<typeof createDshGateway>, 'supports' | 'launch'>
    capabilities(engine: string): LaunchCapabilities | undefined
    agyAccountChanging(profileId: string): boolean
  }

function closeOnce(adapter: BoundAdapter, cleanup: () => void) {
  const close = adapter.close.bind(adapter)
  let closing: Promise<void> | undefined
  adapter.close = () => {
    if (!closing) {
      closing = Promise.resolve().then(close)
      cleanup()
    }
    return closing
  }
}

// The adapter needs live model choices, not the gateway credential or its revocation handle.
function modelControls(binding: Binding, preferredEffort: (model: string) => string | undefined) {
  return Object.freeze({
    get model() { return binding.model },
    get models() { return binding.models },
    get routeMode() { return binding.routeMode },
    get imageMimeTypes() { return binding.imageMimeTypes },
    get titleModel() { return binding.titleModel },
    get effort() { return binding.effort },
    setModel(value: string) { return binding.setModel(value, preferredEffort(value)) },
    setEffort(value: string) { binding.setEffort(value) },
    setTitleModel(value: string) { binding.setTitleModel(value) },
  })
}

export function createSessionLaunch({ store, presets, signal, engineProfiles, prepareProfileLinks,
  dshGateway, capabilities, agyAccountChanging }: Services) {
  const nativeRoot=process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')
  const nativeMcpFile=join(process.env.CLAUDE_CONFIG_DIR || homedir(),'.claude.json')
  const namedConfigs=sessionConfigCatalog({presets,file:join(store,'workspace-state','session-configs.json'),home:homedir(),nativeRoot,nativeMcpFile})
  const requireSessionConfig = (record: ConfigRecord) => checkSessionConfig(record,namedConfigs)
  function allowsClaudeNamedLaunch(launch: AccountLaunch) {
    const conflicts=claudeExternalAuthEnvKeys.some(key=>!['ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL'].includes(key) && (launch.env?.[key] ?? process.env[key]))
    return !launch.dshProfile && !launch.isolatedProfile && Boolean(launch.env?.ANTHROPIC_API_KEY) && !conflicts && !Object.keys(launch.env ?? {}).some(key=>historyEnv.test(key))
  }
  function checkedAgyAccount(profileId: string | undefined, launch?: AccountLaunch) {
    const profiles=engineProfiles('agy'), profile=profiles.list.find(p=>p.id===profileId && p.kind==='isolated')
    if (!profileId || !capabilities('agy')?.fixedOAuthConfigs || !profile || !/^[a-z0-9_-]+$/i.test(profileId) || profiles.overrides[profileId]?.disabled) {
      throw reject(409,'This configuration requires a supported isolated AGY OAuth account')
    }
    if (agyAccountChanging(profileId)) throw reject(409,'Finish signing in or out before starting a named configuration')
    const {env:sourceEnv,baseUrl}=profileSettings(profile,profiles.overrides)
    // An isolated OAuth account needs no source overrides. In particular, never pass an endpoint or key through.
    if (baseUrl || Object.keys(sourceEnv).length) throw reject(409,'Fixed AGY OAuth does not accept source overrides')
    const accountHome=join(store,'profiles','agy',profileId), geminiDirectory=join(accountHome,'.gemini')
    assertAgyFixedOAuthAvailable({accountHome,geminiDirectory:launch ? launch.geminiDirectory : geminiDirectory,
      appDataDirectory:agyDataDirectory(accountHome),env:launch ? launch.env : agyPrivateEnv(accountHome), sourceEnv,hostEnv:process.env})
    return {accountHome,sourceEnv,geminiDirectory}
  }
  function fixedAgyAccount(profileId: string | undefined, launch?: AccountLaunch) {
    const {accountHome,sourceEnv,geminiDirectory}=checkedAgyAccount(profileId,launch)
    assertAgyConfigLayout(geminiDirectory,homedir())
    return {accountHome,sourceEnv,agyMcpFile:join(geminiDirectory,'config','mcp_config.json')}
  }
  function defaultAgyMcp(launch: AccountLaunch) {
    const native = join(homedir(),'.gemini')
    if (process.platform !== 'linux' || !existsSync(join(native,'config','mcp_config.json'))) return
    try {
      const {geminiDirectory} = checkedAgyAccount(launch.isolatedProfile?.profileId,launch)
      const servers = agyDefaultMcpServers(native,geminiDirectory)
      if (servers.length) return servers
    } catch { /* Eligibility for supplements never gates native default sessions. */ }
  }
  function checkNamedLaunch(record: ConfigRecord, launch: AccountLaunch) {
    const id=requireSessionConfig(record)
    if (id==='default') return
    if (record.engine==='agy') {
      const account=fixedAgyAccount(launch.isolatedProfile?.profileId,launch)
      return {fixedConfig:{accountHome:account.accountHome,sourceEnv:account.sourceEnv,parent:store,...namedConfigs.resolve(id,'agy',account)}}
    }
    if (!allowsClaudeNamedLaunch(launch)) {
      throw reject(409,'This configuration requires a Claude API-key source using native session history')
    }
    return {claude:namedConfigs.resolve(id,'claude')}
  }
  async function startConfigured<A extends BoundAdapter>(record: ConfigRecord & { cwd: string }, launch: AccountLaunch, sessionId: string, start: Start<A>) {
    const selection=checkNamedLaunch(record,launch)
    if (selection?.fixedConfig) {
      const {isolatedProfile,...options}=launch
      return start({...options,fixedConfig:selection.fixedConfig})
    }
    return startAccountAdapter(launch,sessionId,options=>{
      return selection ? startWithClaudeConfig({parent:store,nativeRoot,nativeMcpFile,cwd:record.cwd,...selection.claude},
        {...options,signal},start) : start(options)
    })
  }
  function supportsNamedSource(engine: string, item: ConnectionSource, overrides: Overrides) {
    if (item.disabled || item.kind==='dsh') return false
    const settings=profileSettings(item,overrides)
    if (engine==='agy') return item.kind==='isolated' && capabilities(engine)?.fixedOAuthConfigs===true &&
      !settings.baseUrl && !Object.keys(settings.env).length
    return engine==='claude' && item.kind!=='isolated' && allowsClaudeNamedLaunch(settings)
  }
  function profileConfigChoices(engine: string, item: ConnectionSource, overrides: Overrides, configs: ReturnType<Catalog['list']>) {
    if (!configs.length || !supportsNamedSource(engine,item,overrides)) return
    let account: ReturnType<typeof fixedAgyAccount> | undefined
    if (engine==='agy') {
      try { account=fixedAgyAccount(item.id) } catch { return }
    }
    return configs.flatMap(({id,name,readOnly})=>{
      if (engine==='agy' && readOnly) return []
      try { namedConfigs.resolve(id,engine,account); return [{id,name}] }
      catch (error) {
        const detail = error && typeof error === 'object' && 'mcpName' in error && 'origin' in error &&
          typeof error.mcpName === 'string' && typeof error.origin === 'string' ? { mcpName: error.mcpName, origin: error.origin } : {}
        return [{ id, name, unavailable: true, ...detail }]
      }
    })
  }

  const supportsDsh = dshGateway.supports

  async function startAccountAdapter<A extends BoundAdapter>(launch: AccountLaunch, sessionId: string, start: Start<A>) {
    if (!launch.dshProfile) {
      const { isolatedProfile, ...startLaunch } = launch
      if (isolatedProfile) prepareProfileLinks(isolatedProfile.engine, isolatedProfile.profileId)
      const agyMcpServers = isolatedProfile?.engine === 'agy' && defaultAgyMcp(launch)
      return start(agyMcpServers ? {...startLaunch, agyMcpServers} : startLaunch)
    }
    const { engine, dshProfile } = launch
    if (!engine || !supportsDsh(engine)) {
      throw reject(409, 'This engine cannot use a DSH connection source')
    }
    const binding = await dshGateway.launch(dshProfile,sessionId,launch.dshModel,launch.dshReasoningEffort,signal,engine,launch.dshTitleModel)
    const {connection, revoke} = binding
    try {
      signal.throwIfAborted()
      const controls = modelControls(binding, value => {
        const remembered = engineProfiles(engine).defaultDshModels?.[dshProfile]?.efforts?.[value]
        return typeof remembered === 'string' ? remembered : undefined
      })
      let options: StartOptions
      if (connection) {
        options = {dsh:Object.freeze({...connection,controls})}
      } else {
        const native = capabilities(engine)?.dshLaunchOptions?.(controls)
        if (!native) throw reject(409, 'This engine cannot use a DSH connection source')
        options = {...native,env:binding.env}
      }
      const adapter = await start(options)
      adapter.getDshModel = () => binding.model
      adapter.getDshReasoningEffort = () => binding.reasoningEffort
      adapter.getDshContextWindow = () => binding.contextWindow
      closeOnce(adapter, revoke)
      return adapter
    } catch (error) {
      revoke()
      throw error
    }
  }

  return { namedConfigs, requireSessionConfig, supportsNamedSource, checkNamedLaunch, profileConfigChoices, supportsDsh, startConfigured }
}
