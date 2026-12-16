import { constants } from 'node:fs'
import { access, link, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'

interface ClaudeConfigLayout {
  parent: string
  nativeRoot: string
  nativeMcpFile?: string
  cwd?: string
  skills: readonly {name: string; path: string}[]
  mcpServers: Readonly<Record<string, unknown>>
}

interface ClaudeLaunchOptions {
  signal?: AbortSignal
  env?: Readonly<NodeJS.ProcessEnv>
}

async function statIfPresent(path: string) {
  try { return await stat(path) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
}

async function linkNative(source: string, destination: string, type: 'dir' | 'file') {
  if (process.platform === 'win32' && type === 'dir') return symlink(source, destination, 'junction')
  try { await symlink(source, destination, type) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw error
    // Without Windows symlink privileges, keep a shared file rather than a stale policy copy.
    await link(await realpath(source), destination)
  }
}

async function ensureHistoryDirectory(history: string) {
  let entry = await statIfPresent(history)
  if (!entry) {
    try { await mkdir(history, {mode:0o700}) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    entry = await statIfPresent(history)
  }
  if (!entry?.isDirectory()) throw new Error('Claude history is not a directory')
}

async function scopedMcpConfig(file: ClaudeConfigLayout['nativeMcpFile'],cwd: ClaudeConfigLayout['cwd'],mcpServers: ClaudeConfigLayout['mcpServers']) {
  const scoped: {mcpServers: typeof mcpServers; projects?: Record<string, Record<string, unknown>>} & Record<string, unknown> = {mcpServers}
  if (!file || !cwd) return scoped
  let native: unknown
  const object=(value: unknown): value is Record<string, unknown> => value!==null && typeof value==='object' && !Array.isArray(value)
  const unreadable=()=>Object.assign(new Error('Cannot read native Claude project MCP settings'),{status:409})
  try {
    const raw = await readFile(file,'utf8')
    if (raw === '') return scoped
    native=JSON.parse(raw)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT') return scoped
    throw unreadable()
  }
  if (!object(native) || (Object.hasOwn(native,'projects') && !object(native.projects))) throw unreadable()
  // Local-scope MCP is keyed by project path. Keep the original keys so Claude decides applicability.
  const switches=['enabledMcpjsonServers','disabledMcpjsonServers','enabledMcpServers','disabledMcpServers','enableAllProjectMcpServers']
  for (const key of switches) if (Object.hasOwn(native,key)) scoped[key]=native[key]
  const projectKey = (path: string) => process.platform === 'win32' ? path.replaceAll('\\','/').toLowerCase() : path
  const ancestors = new Set<string>()
  for (let path=await realpath(cwd);;path=dirname(path)) {
    ancestors.add(projectKey(path))
    if (dirname(path)===path) break
  }
  for (const [path, entry] of Object.entries(native.projects ?? {})) {
    if (!ancestors.has(projectKey(path))) continue
    if (!object(entry)) throw unreadable()
    const fields=['mcpServers',...switches].filter(key=>Object.hasOwn(entry,key))
    if (fields.length) (scoped.projects ??= {})[path]=Object.fromEntries(fields.map(key=>[key,entry[key]]))
  }
  return scoped
}

// Inputs are resolved by the caller from trusted user-level definitions, never from a project.
// The caller owns the private parent and disposes the directory only after the CLI exits.
export async function prepareClaudeConfigDirectory({ parent, nativeRoot, nativeMcpFile, cwd, skills, mcpServers }: ClaudeConfigLayout) {
  if (![parent,nativeRoot].every(isAbsolute)) throw new Error('Expected absolute Claude configuration directories')
  const history = join(nativeRoot,'projects'), settings = join(nativeRoot,'settings.json')
  const policy = await statIfPresent(settings)
  // A lease without the link could miss newly saved native policy. A dangling link could write it.
  if (!policy) throw Object.assign(new Error(
    'Named Claude configurations require an existing native settings.json. Use the native default configuration to save a user setting, or repair the settings link, before retrying.',
  ), {status:409})
  if (!policy.isFile()) throw new Error('Claude settings are not a file')
  await access(settings, constants.R_OK)
  const paths: [name: string, source: string][] = []
  const names = new Set<string>()
  for (const {name,path} of skills) {
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(name) || names.has(name.toLowerCase()) || !isAbsolute(path)) throw new Error('Invalid Claude skill selection')
    names.add(name.toLowerCase())
    const source = await realpath(path)
    if (!(await stat(join(source,'SKILL.md'))).isFile()) throw new Error('Missing Claude skill document')
    paths.push([name,source])
  }
  await ensureHistoryDirectory(history)
  const directory = await mkdtemp(join(parent,'claude-config-'))
  const dispose = () => rm(directory,{recursive:true,force:true})
  try {
    await mkdir(join(directory,'skills'),{mode:0o700})
    for (const [name,source] of paths) await linkNative(source,join(directory,'skills',name),'dir')
    await linkNative(history,join(directory,'projects'),'dir')
    await linkNative(settings,join(directory,'settings.json'),'file')
    for (const [name,type] of [['CLAUDE.md','file'],['rules','dir']] as const) {
      const source=join(nativeRoot,name)
      if (await statIfPresent(source)) await linkNative(source,join(directory,name),type)
    }
    const scoped=await scopedMcpConfig(nativeMcpFile,cwd,mcpServers)
    await writeFile(join(directory,'.claude.json'),JSON.stringify(scoped),{mode:0o600,flag:'wx'})
    return { directory, dispose }
  } catch (error) {await dispose(); throw error}
}

export async function startWithClaudeConfig<Options extends ClaudeLaunchOptions, Adapter extends {close(): void | PromiseLike<void>}>(
  layout: ClaudeConfigLayout,
  options: Options & ClaudeLaunchOptions,
  start: (options: Options & {env: NodeJS.ProcessEnv & {CLAUDE_CONFIG_DIR: string}}) => Adapter | PromiseLike<Adapter>,
) {
  options.signal?.throwIfAborted()
  const lease = await prepareClaudeConfigDirectory(layout)
  let adapter
  try {
    options.signal?.throwIfAborted()
    adapter = await start({...options, env:{...options.env, CLAUDE_CONFIG_DIR:lease.directory}})
  } catch (error) { await lease.dispose(); throw error }
  const close = adapter.close.bind(adapter)
  let closing: Promise<void> | undefined
  adapter.close = () => closing ??= Promise.resolve().then(close).then(lease.dispose)
  return adapter
}
