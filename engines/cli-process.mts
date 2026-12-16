import type { NonSharedBuffer } from 'node:buffer'
import {
  execFile, spawn,
  type ChildProcess, type ChildProcessByStdio, type ChildProcessWithoutNullStreams, type ExecFileOptions,
  type ExecFileOptionsWithBufferEncoding, type ExecFileOptionsWithStringEncoding, type PromiseWithChild,
  type SpawnOptions, type SpawnOptionsWithoutStdio, type SpawnOptionsWithStdioTuple,
} from 'node:child_process'
import { accessSync, closeSync, constants, openSync, readdirSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const winExtensions = ['.exe', '.com', '.cmd', '.bat']

function isWindowsBatch(filePath: string) {
  return /\.(?:cmd|bat)$/i.test(filePath)
}

function windowsExtensionBinDirs(home: string) {
  const archDir = process.arch === 'arm64' ? 'windows-arm64' : 'windows-x86_64'
  const roots = [
    join(home, '.vscode', 'extensions'),
    join(home, '.vscode-insiders', 'extensions'),
    join(home, '.antigravity', 'extensions'),
    join(home, '.cursor', 'extensions'),
  ]
  const dirs: string[] = []
  for (const root of roots) {
    try {
      const entries = readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && /^openai\.chatgpt-/i.test(entry.name))
        .map(entry => entry.name)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }))
      for (const name of entries) dirs.push(join(root, name, 'bin', archDir))
    } catch {}
  }
  return dirs
}

export function hasCliSearchOverride(env?: NodeJS.ProcessEnv, platform = process.platform) {
  return Object.keys(env ?? {}).some(key => platform === 'win32' ? /^(PATH|PATHEXT)$/i.test(key) : key === 'PATH')
}

// Collapse case-insensitive duplicates before locating a shim and handing it the environment.
function windowsSearchEnv(env?: NodeJS.ProcessEnv) {
  if (!env) return env
  const result = { ...env }
  for (const key of Object.keys(env)) {
    const canonical = key.toUpperCase()
    if (canonical !== 'PATH' && canonical !== 'PATHEXT') continue
    if (canonical !== key) delete result[key]
    result[canonical] = env[key]
  }
  return result
}

function windowsSearchDirs(env: NodeJS.ProcessEnv | undefined, { includeExtensions = false } = {}) {
  const pathValue = env?.PATH ?? process.env.PATH ?? process.env.Path ?? ''
  const fromPath = pathValue.split(';').map(entry => entry.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
  // Include standard Windows CLI install locations in case Desktop GUI PATH is minimal
  // or isolated profile env overrides USERPROFILE/APPDATA/LOCALAPPDATA.
  const home = process.env.USERPROFILE || homedir()
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const localAppData = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  const programData = process.env.PROGRAMDATA || 'C:\\ProgramData'
  const extra = [
    join(appData, 'npm'),
    join(localAppData, 'agy', 'bin'),
    join(localAppData, 'Programs', 'antigravity', 'bin'),
    join(localAppData, 'Programs', 'claude'),
    join(localAppData, 'Microsoft', 'WinGet', 'Links'),
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.bun', 'bin'),
    join(home, 'scoop', 'shims'),
    join(programData, 'chocolatey', 'bin'),
    ...(includeExtensions ? windowsExtensionBinDirs(home) : []),
  ]
  return [...new Set([...fromPath, ...extra])]
}

function windowsPathExts(env?: NodeJS.ProcessEnv) {
  const raw = env?.PATHEXT || process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD'
  const list = raw.split(';').map(ext => ext.trim().toLowerCase()).filter(ext => winExtensions.includes(ext))
  return [...new Set(['.exe', '.com', ...list, '.cmd', '.bat'])]
}

function isRegularFile(filePath: string) {
  try { return statSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false } catch { return false }
}

function executable(file: string) {
  if (!isRegularFile(file)) return false
  try { accessSync(file, constants.X_OK); return true } catch { return false }
}

// Some npm installers leave an executable text placeholder without a shebang.
// Never run it through a shell. Keep opaque/execute-only binaries in PATH order.
function isTextStub(file: string) {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const head = Buffer.alloc(16)
      const size = readSync(fd, head, 0, head.length, 0)
      const prefix = head.toString('latin1', 0, size)
      return !prefix.startsWith('#!') && /^[\t\r\n -~]*$/.test(prefix)
    } finally { closeSync(fd) }
  } catch { return false }
}

function posixFallback(bin: string, env: NodeJS.ProcessEnv | undefined, platform: NodeJS.Platform) {
  // A profile's own PATH (including an unset) is authoritative. Relative entries
  // depend on the child's cwd, so leave those searches entirely to the OS.
  if (bin.includes('/') || bin === '.' || bin === '..' || (env && env.PATH !== process.env.PATH)) return
  const dirs = (process.env.PATH ?? '/usr/bin:/bin').split(':')
  if (!dirs.every(isAbsolute)) return
  const extra = [join(homedir(), '.local', 'bin'), ...(platform === 'darwin' ? ['/opt/homebrew/bin'] : []), '/usr/local/bin']
  let skippedStub = false
  for (const dir of new Set([...dirs, ...extra])) {
    if (!isAbsolute(dir)) continue
    const file = join(dir, bin)
    if (!executable(file)) continue
    if (isTextStub(file)) { skippedStub = true; continue }
    // Keep normal PATH resolution (and argv[0]) unless the OS would miss it.
    return skippedStub || !dirs.includes(dir) ? file : undefined
  }
}

export function resolveCliCommand(bin: string, env?: NodeJS.ProcessEnv, platform = process.platform) {
  return resolveCommand(bin, platform === 'win32' ? windowsSearchEnv(env) : env, platform)
}

// spawn can throw synchronously or emit an error later. Do not forward its
// raw message, executable path or arguments to a remote client.
function cliStartFailure(label: string, cwd: string, error: unknown) {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    try {
      if (!statSync(cwd).isDirectory()) return new Error(`${label} workspace is not a directory.`)
    } catch (cause) {
      if (cause && typeof cause === 'object' && 'code' in cause && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')) {
        return new Error(`${label} workspace was not found. Check the workspace directory.`)
      }
      return new Error(`${label} workspace is inaccessible. Check directory permissions.`)
    }
    return Object.assign(new Error(`${label} CLI or its interpreter was not found. Check the installation and DSH's PATH.`), { code: 'ENOENT' })
  }
  if (code === 'ENOEXEC') return new Error(`${label} CLI has an invalid executable format (ENOEXEC). Check the installation and CPU architecture.`)
  if (code === 'EACCES' || code === 'EPERM') return new Error(`${label} could not start. Check CLI and workspace permissions.`)
  return new Error(`${label} process failed to start`)
}

function resolveCommand(bin: string, env: NodeJS.ProcessEnv | undefined, platform: NodeJS.Platform): {
  command: string
  argsPrefix: string[]
  resolvedPath: string | undefined
  isBatch: boolean
} {
  if (platform !== 'win32' || typeof bin !== 'string' || !bin) {
    const resolvedPath = typeof bin === 'string' && bin && (platform === 'linux' || platform === 'darwin')
      ? posixFallback(bin, env, platform) : undefined
    return { command: resolvedPath ?? bin, argsPrefix: [], resolvedPath, isBatch: false }
  }
  const exts = windowsPathExts(env)
  const hasSep = /[\\/]/.test(bin)
  const hasExt = /\.[a-z0-9]+$/i.test(bin)
  let resolvedPath: string | undefined
  if (hasSep) {
    const candidates = hasExt ? [bin] : exts.map(ext => bin + ext)
    resolvedPath = candidates.find(isRegularFile)
  } else {
    for (const dir of windowsSearchDirs(env, { includeExtensions: bin.toLowerCase() === 'codex' })) {
      const candidates = hasExt ? [join(dir, bin)] : exts.map(ext => join(dir, bin + ext))
      const match = candidates.find(isRegularFile)
      if (match) { resolvedPath = match; break }
    }
  }
  if (!resolvedPath) {
    return { command: bin, argsPrefix: [], resolvedPath: undefined, isBatch: false }
  }
  if (isWindowsBatch(resolvedPath)) {
    return {
      command: process.env.ComSpec || 'cmd.exe',
      argsPrefix: ['/d', '/c', resolvedPath],
      resolvedPath,
      isBatch: true,
    }
  }
  return { command: resolvedPath, argsPrefix: [], resolvedPath, isBatch: false }
}

// cmd parses the invocation once and the shim's %* forwarding line a second time.
// Protect the executable once, and each CRT-quoted argv value through both parses.
export function windowsBatchArgs(path: string, args: readonly string[]) {
  const escape = (value: string) => value.replace(/[()%!^"<>&| \t,;=]/g, '^$&')
  const words = args.map(arg => {
    if (/[\r\n]/.test(arg)) throw new Error('Windows batch arguments cannot contain a line break')
    const quoted = '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"'
    return escape(escape(quoted))
  })
  return ['/d', '/v:off', '/s', '/c', '"' + [escape(path), ...words].join(' ') + '"']
}

// execFile also calls child.kill internally for timeouts, aborts and maxBuffer.
// Keep cmd alive until taskkill has located its descendants by parent PID.
function manageBatchTree(child: ChildProcess) {
  const kill = child.kill.bind(child)
  let stopping = false
  child.kill = (signal = 'SIGTERM') => {
    if (!child.pid || signal === 0 || child.exitCode !== null || child.signalCode !== null) return kill(signal)
    if (stopping) return true
    stopping = true
    const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    execFile(taskkill, ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, timeout: 2000 }, error => {
      if (error && child.exitCode === null && child.signalCode === null) kill(signal)
    })
    return true
  }
}

function cliLaunch<T extends SpawnOptions | ExecFileOptions>(bin: string, options: T) {
  const launch = process.platform === 'win32'
    ? { ...options, env: windowsSearchEnv(options.env), windowsHide: options.windowsHide ?? true } : options
  const { command, resolvedPath, isBatch } = resolveCommand(bin, launch.env, process.platform)
  if (isBatch) launch.windowsVerbatimArguments = true
  return { command, launch, isBatch, argv: (args: readonly string[]) =>
    isBatch && resolvedPath ? windowsBatchArgs(resolvedPath, args) : args }
}

export function spawnCli<Stderr extends 'pipe' | 'ignore'>(
  bin: string, args: readonly string[] | undefined, options: SpawnOptionsWithStdioTuple<'pipe', 'pipe', Stderr>,
): ChildProcessByStdio<Writable, Readable, Stderr extends 'pipe' ? Readable : null>
export function spawnCli(bin: string, args?: readonly string[], options?: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams
export function spawnCli(bin: string, args: readonly string[] | undefined, options: SpawnOptions): ReturnType<typeof spawn>
export function spawnCli(bin: string, args: readonly string[] = [], options: SpawnOptions = {}) {
  const { command, argv, launch, isBatch } = cliLaunch(bin, options)
  const child = spawn(command, argv(args), launch)
  if (isBatch) manageBatchTree(child)
  return child
}

export function spawnSessionCli<Stderr extends 'pipe' | 'ignore'>(label: string, bin: string, args: readonly string[],
  options: SpawnOptionsWithStdioTuple<'pipe', 'pipe', Stderr> & { cwd: string }, onError: (error: Error) => void) {
  try {
    const child = spawnCli(bin, args, options)
    child.on('error', error => onError(cliStartFailure(label, options.cwd, error)))
    return child
  } catch (error) { throw cliStartFailure(label, options.cwd, error) }
}

function managedResult<T extends { child: ChildProcess }>(result: T, isBatch: boolean) {
  if (isBatch) manageBatchTree(result.child)
  return result
}

export function prepareCliFile(bin: string, options: ExecFileOptionsWithStringEncoding) {
  const { command, argv, launch, isBatch } = cliLaunch(bin, options)
  return (args: readonly string[], timeout: number) =>
    managedResult(execute(command, argv(args), { ...launch, timeout }), isBatch)
}

export function execCliFile(bin: string, args: readonly string[] | undefined, options: ExecFileOptionsWithBufferEncoding): PromiseWithChild<{ stdout: NonSharedBuffer; stderr: NonSharedBuffer }>
export function execCliFile(bin: string, args?: readonly string[], options?: ExecFileOptionsWithStringEncoding): PromiseWithChild<{ stdout: string; stderr: string }>
export function execCliFile(bin: string, args: readonly string[] | undefined, options: ExecFileOptions): ReturnType<typeof execute>
export function execCliFile(bin: string, args: readonly string[] = [], options: ExecFileOptions = {}) {
  const { command, argv, launch, isBatch } = cliLaunch(bin, options)
  return managedResult(execute(command, argv(args), launch), isBatch)
}
