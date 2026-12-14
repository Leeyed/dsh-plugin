import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { installAgySkills, skillConflict } from './agy-skill-install.mjs'
import { recoverAgyConfigurations, prepareAgyRecovery } from './agy-config-recovery.mjs'

interface AgyConfigDirectoryOptions {
  parent: string
  nativeGemini: string
  accountDataDirectory: string
  skills: ({ name?: unknown; path?: unknown } | null | undefined)[]
  mcpServers: unknown
  instructionHome?: string
  signal?: AbortSignal
}

const policyFiles = ['config.json', 'hooks.json', 'GEMINI.md']
const knownConfigEntries = new Set([...policyFiles, 'skills', 'mcp_config.json'])
const absolutePath = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
const plainObject = (value: unknown) => value && [Object.prototype, null].includes(Object.getPrototypeOf(value))

function conflict(message: string) {
  return Object.assign(new Error(message), { status: 409, code: 'agy_config_unavailable' })
}

// Native ACP creates these empty placeholders even without any project configuration.
function supportedEntry(config: string, name: string) {
  if (knownConfigEntries.has(name)) return true
  const path = join(config, name)
  if (name === 'projects') return lstatSync(path).isDirectory() && readdirSync(path).length === 0
  if (name !== '.migrated') return false
  const info = lstatSync(path)
  return info.isFile() && info.nlink === 1 && info.size === 0
}

// Do not advertise a lease that would drop other native customizations or policy.
export function assertAgyConfigLayout(nativeGemini: string, instructionHome?: string) {
  const config = join(nativeGemini, 'config')
  try {
    if (!lstatSync(config).isDirectory() || readdirSync(config).some(name => !supportedEntry(config, name)) ||
        readdirSync(nativeGemini).some(name => !['antigravity-cli', 'config', 'skills'].includes(name))) throw Error()
    for (const name of policyFiles) requiredPolicy(join(config, name), name, instructionHome)
  } catch { throw conflict('Named AGY configurations require a supported native configuration layout with readable policy files') }
}

function within(root: string, path: string) {
  const delta = relative(root, path)
  return delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
}

function serializeMcp(mcpServers: unknown) {
  if (!plainObject(mcpServers) || Object.values(mcpServers as Record<string, unknown>).some(value => !plainObject(value))) {
    throw conflict('Invalid AGY MCP selection')
  }
  try {
    return JSON.stringify({ mcpServers }, (_key, value: unknown) => {
      if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
          Number.isFinite(value) || Array.isArray(value) || plainObject(value)) return value
      throw new Error('Not JSON data')
    })
  } catch {
    throw conflict('AGY MCP definitions must be JSON data')
  }
}

function requiredPolicy(source: string, name: string, instructionHome?: string) {
  try {
    const info=lstatSync(source)
    if (!info.isFile()) {
      if (!info.isSymbolicLink() || name!=='GEMINI.md' || !absolutePath(instructionHome)) throw Error()
      const home=realpathSync(instructionHome), target=realpathSync(source)
      if (![join(home,'.gemini','config','GEMINI.md'),join(home,'.agents','AGENTS.md')].includes(target) || !statSync(target).isFile()) throw Error()
    }
    accessSync(source, constants.R_OK)
  } catch {
    throw conflict(`Named AGY configurations require a readable native config/${name} regular file`)
  }
}

// The caller owns the parent and keeps native policy paths present until AGY exits.
// An absent policy cannot be omitted (later additions would be invisible) or linked.
export async function prepareAgyConfigDirectory({ parent, nativeGemini, accountDataDirectory, skills, mcpServers, instructionHome, signal }: AgyConfigDirectoryOptions) {
  signal?.throwIfAborted()
  if (process.platform !== 'linux') throw conflict('Named AGY configurations require Linux')
  if (![parent, nativeGemini, accountDataDirectory].every(absolutePath)) {
    throw conflict('Expected absolute AGY configuration and account directories')
  }
  const [leaseParent, nativeRoot, accountRoot] = await Promise.all(
    [parent, nativeGemini, accountDataDirectory].map(path => realpath(path)),
  )
  for (const path of [leaseParent, nativeRoot, accountRoot]) {
    if (!(await stat(path)).isDirectory()) throw conflict('Expected existing AGY directories')
  }
  const nativeConfig = join(nativeRoot, 'config')
  if (!(await lstat(nativeConfig).catch(() => undefined))?.isDirectory()) {
    throw conflict('Named AGY configurations require a native config directory')
  }
  if (within(nativeRoot, leaseParent) || within(accountRoot, leaseParent) || within(accountRoot, nativeConfig)) {
    throw conflict('AGY lease storage and native policy must be outside account data')
  }
  const mcp = serializeMcp(mcpServers)
  if (!Array.isArray(skills)) throw conflict('Invalid AGY skill selection')
  const names = new Set<string>()
  const selected: [name: string, source: string][] = []
  for (const skill of skills) {
    signal?.throwIfAborted()
    const { name, path } = skill ?? {}
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(name) ||
        names.has(name.toLowerCase()) || !absolutePath(path)) throw conflict('Invalid AGY skill selection')
    names.add(name.toLowerCase())
    const source = await realpath(path).catch(() => { throw skillConflict('missing or inaccessible skill directory') })
    if ([leaseParent, nativeRoot, accountRoot].some(root => within(root, source) || within(source, root))) {
      throw skillConflict('expected a skill directory separate from account, policy and temporary data')
    }
    const doc = await lstat(join(source, 'SKILL.md')).catch(() => undefined)
    if (!doc?.isFile() || doc.nlink !== 1) throw skillConflict('expected a regular SKILL.md file')
    selected.push([name, source])
  }
  for (const name of policyFiles) requiredPolicy(join(nativeConfig, name), name, instructionHome)

  await recoverAgyConfigurations(leaseParent, signal)
  const geminiDirectory = await mkdtemp(join(leaseParent, 'agy-config-'))
  let cleanup: Promise<void> | undefined
  const dispose = () => cleanup ??= rm(geminiDirectory, { recursive: true, force: true, maxRetries: 2 }).catch(() => {
    cleanup = undefined
    throw conflict('Could not remove the private AGY configuration directory')
  })
  try {
    const config = join(geminiDirectory, 'config')
    const skillRoot = join(config, 'skills')
    await mkdir(config, { mode: 0o700 })
    await mkdir(skillRoot, { mode: 0o700 })
    await installAgySkills(selected, skillRoot, signal)
    signal?.throwIfAborted()
    for (const name of policyFiles) {
      const source = join(nativeConfig, name)
      await symlink(source, join(config, name))
      requiredPolicy(source, name, instructionHome)
    }
    await writeFile(join(config, 'mcp_config.json'), mcp, { mode: 0o600, flag: 'wx' })
    signal?.throwIfAborted()
    const recordChild = await prepareAgyRecovery(geminiDirectory, signal).catch(() => () => {})
    signal?.throwIfAborted()
    return { geminiDirectory, appDataDirectory: accountDataDirectory, dispose, recordChild }
  } catch (error) {
    await dispose()
    throw error
  }
}
