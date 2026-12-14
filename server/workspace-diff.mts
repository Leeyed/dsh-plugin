import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { filterOverrides, maxBuffer, runWorkspaceGit } from './workspace-git.mjs'
import { inside } from './workspace-contained.mjs'

type Hunk = {oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[]}
type ChangedFile = {
  path: string; previousPath: string | null; status: 'added' | 'deleted' | 'renamed' | 'modified'
  binary: boolean; oversized: boolean; untracked: boolean; additions: number; deletions: number; hunks: Hunk[]; digest: string
}
type FileContent = {bytes: Buffer; oversized?: false} | {bytes?: never; oversized: true}
type DiffOptions = { privateRoot?: string }
type DiffWorkspace = { directory: string; pathspec: string[]; allows(target: string): boolean }
const maxUntrackedFiles = 100
const maxContextLines = 20_000
const scopes = new Set(['uncommitted', 'unstaged', 'staged'])
const statusFor: Partial<Record<string, ChangedFile['status']>> = { A: 'added', D: 'deleted', R: 'renamed' }
const layers = new Set(['interface', 'implementation', 'test'])
const hunkStart = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const gitEscapes: Record<string, string> = { '\\': '\\\\', '"': '\\"', '\x07': '\\a', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\v': '\\v', '\f': '\\f', '\r': '\\r' }

const fail = (status: number, message: string) => Object.assign(new Error(message), { status })
const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex').slice(0, 32)

async function git(cwd: string, args: string[], signal?: AbortSignal, allowedExitCodes: number[] = []) {
  const {code, stdout, stderr} = await runWorkspaceGit(cwd, args, {signal, lazyFetch:false})
  if (code === 0) return stdout
  if (/not a git repository|must be run in a work tree/i.test(stderr)) throw fail(422, 'Not a Git worktree')
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw fail(413, 'Git changes exceed the diff limit')
  if (typeof code === 'number' && allowedExitCodes.includes(code)) return stdout
  throw fail(409, 'Could not read Git worktree changes')
}

async function comparison(cwd: string, scope: string, signal?: AbortSignal) {
  if (scope === 'unstaged') return []
  if (scope === 'staged') return ['--cached']
  const head = await git(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal, [1])
  if (head.trim()) return ['HEAD']
  const format = (await git(cwd, ['rev-parse', '--show-object-format'], signal)).trim()
  if (format !== 'sha1' && format !== 'sha256') throw fail(409, 'Unsupported Git object format')
  return [createHash(format).update('tree 0\0').digest('hex')]
}

// Git leaves spaces and UTF-8 in these headers and C-quotes control characters.
function patchPath(path: string) {
  const quoted = path.replace(/["\\\x00-\x1f\x7f]/g, char => gitEscapes[char] ?? '\\' + char.charCodeAt(0).toString(8).padStart(3, '0'))
  return quoted === path ? path : `"${quoted}"`
}

function patchHunks(text: string) {
  const hunks: Hunk[] = []
  let active: Hunk | undefined
  for (const line of text.split('\n')) {
    const match = hunkStart.exec(line)
    if (match) {
      const oldLines = Number(match[2] ?? 1)
      const newLines = Number(match[4] ?? 1)
      active = { oldStart: Number(match[1]) + (oldLines === 0 ? 1 : 0), oldLines,
        newStart: Number(match[3]) + (newLines === 0 ? 1 : 0), newLines, lines: [] }
      hunks.push(active)
    } else if (active && /^[ +\-\\]/.test(line)) {
      active.lines.push(line)
    }
  }
  return hunks
}

function trackedFiles(output: string, { directory, allows }: DiffWorkspace) {
  if (!output) return []
  const boundary = output.indexOf('\0\0')
  if (boundary < 0) throw fail(409, 'Could not read Git diff records')
  const paths = output.slice(0, boundary).split('\0')
  const patches = new Map<string, string[]>()
  for (const section of output.slice(boundary + 2).split(/^(?=diff --(?:git|cc|combined) )/m)) {
    if (!section.startsWith('diff --git ')) continue
    const header = section.split('\n', 1)[0]
    const sections = patches.get(header)
    if (sections) sections.push(section)
    else patches.set(header, [section])
  }
  const files = new Map<string, ChangedFile>()
  for (let i = 0; i < paths.length;) {
    const metadata = paths[i++]
    const code = / ([A-Z])\d*$/.exec(metadata)?.[1]
    const before = paths[i++]
    const path = code === 'R' || code === 'C' ? paths[i++] : before
    if (!code || !path || !before) throw fail(409, 'Could not read Git diff paths')
    if (!allows(resolve(directory, before)) || !allows(resolve(directory, path))) continue
    // Combined conflict patches have no two-sided hunks. Keep the file in the list.
    const sections = patches.get(`diff --git ${patchPath('a/' + before)} ${patchPath('b/' + path)}`) ?? []
    if (files.has(path) && code === 'U') continue
    const binary = sections.some(section => /^(?:Binary files .* differ|GIT binary patch)/m.test(section))
    const hunks = binary ? [] : sections.flatMap(patchHunks)
    let additions = 0
    let deletions = 0
    for (const hunk of hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) additions++
        if (line.startsWith('-')) deletions++
      }
    }
    files.set(path, { path, previousPath: code === 'R' ? before : null, status: statusFor[code] ?? 'modified',
      binary, oversized: false, untracked: false, additions, deletions, hunks,
      digest: digest(JSON.stringify([path, metadata, sections])) })
  }
  return [...files.values()]
}

async function inspectWorktreeFile({ directory, allows }: DiffWorkspace, path: string, budget: number, signal?: AbortSignal): Promise<FileContent | undefined> {
  signal?.throwIfAborted()
  const full = resolve(directory, path)
  if (!allows(full)) return
  const stat = await lstat(full)
  if (stat.isSymbolicLink()) {
    // Git diffs the target string itself without following the link.
    if (!allows(await realpath(dirname(full)))) return
    const target = await readlink(full, { encoding: 'buffer' })
    return target.length <= budget ? { bytes: target } : { oversized: true }
  }
  if (!stat.isFile()) return
  const canonical = await realpath(full)
  if (!allows(canonical)) return
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const actual = await realpath(process.platform === 'linux' ? `/proc/self/fd/${handle.fd}` : canonical)
    if (!allows(actual)) return
    const current = await handle.stat()
    if (!current.isFile()) return
    if (current.size > budget) return { oversized: true }
    const bytes = Buffer.alloc(current.size + 1)
    let length = 0
    while (length < bytes.length) {
      signal?.throwIfAborted()
      const read = await handle.read(bytes, length, bytes.length - length, length)
      if (!read.bytesRead) break
      length += read.bytesRead
    }
    return length > current.size ? { oversized: true } : { bytes: bytes.subarray(0, length) }
  } finally { await handle.close() }
}

function diffText(bytes?: Buffer) {
  if (bytes && !bytes.subarray(0, 8000).includes(0)) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch {}
  }
}

function addedFile(path: string, { bytes, oversized = false }: FileContent): ChangedFile {
  const text = diffText(bytes)
  const binary = bytes !== undefined && text === undefined
  const lines = text ? text.split('\n') : []
  const ended = lines.at(-1) === ''
  if (ended) lines.pop()
  const additions = lines.length
  const hunks = additions ? [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: additions,
    lines: [...lines.map(line => '+' + line), ...(ended ? [] : ['\\ No newline at end of file'])] }] : []
  return { path, previousPath: null, status: 'added', binary, oversized, untracked: true, additions, deletions: 0, hunks,
    digest: digest(JSON.stringify([path, oversized, bytes ? digest(bytes) : ''])) }
}

function ignoreMissingFile(error: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (error instanceof Error && 'code' in error && typeof error.code === 'string' &&
      ['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR'].includes(error.code)) return
  throw error
}

async function untrackedFiles(workspace: DiffWorkspace, output: string, budget: number, signal?: AbortSignal) {
  const paths = output.split('\0').filter(path => path && !path.endsWith('/') && workspace.allows(resolve(workspace.directory, path)))
  const files = []
  for (const path of paths.slice(0, maxUntrackedFiles)) {
    const content = await inspectWorktreeFile(workspace, path, budget, signal).catch(error => ignoreMissingFile(error, signal))
    if (!content) continue
    budget -= content.bytes?.length ?? 0
    files.push(addedFile(path, content))
  }
  return { files, omitted: Math.max(0, paths.length - maxUntrackedFiles) }
}

function defaultLayer(path: string) {
  if (/(?:^|\/)(?:tests?|__tests__|spec|e2e|testdata|__snapshots__|locales)\/|\.(?:test|spec)\.|_test\.go$|(?:^|\/)test_[^/]+\.py$|(?:lock\.ya?ml|\.lock|\.snap|package-lock\.json)$/.test(path)) return 'test'
  if (/(?:^|\/)(?:package\.json|Cargo\.toml|go\.mod|pyproject\.toml|pom\.xml)$|\.(?:d\.[cm]?ts|pyi|h|hpp|proto|graphql|thrift)$/.test(path)) return 'interface'
  return 'implementation'
}

async function classify(cwd: string, files: ChangedFile[], scope: string, signal?: AbortSignal) {
  const attributes = new Map<string, Record<string, string>>()
  for (let i = 0; i < files.length; i += 64) {
    const paths = files.slice(i, i + 64).map(file => file.path)
    const args = ['check-attr', '-z', ...(scope === 'staged' ? ['--cached'] : []), 'dsh-review-layer', 'linguist-generated', '--', ...paths]
    const fields = (await git(cwd, args, signal)).split('\0')
    for (let j = 0; j + 2 < fields.length; j += 3) {
      const [path, attribute, value] = fields.slice(j, j + 3)
      const entry = attributes.get(path) ?? {}
      entry[attribute] = value
      attributes.set(path, entry)
    }
  }
  return files.map(file => {
    const attribute = attributes.get(file.path)
    const explicit = attribute?.['dsh-review-layer'] ?? ''
    const generated = ['set', 'true'].includes(attribute?.['linguist-generated'] ?? '')
    return { ...file, layer: layers.has(explicit) ? explicit : generated ? 'test' : defaultLayer(file.path) }
  })
}

async function diffWorkspace(cwd: unknown, scope: string, signal: AbortSignal | undefined, { privateRoot }: DiffOptions): Promise<DiffWorkspace> {
  if (!scopes.has(scope)) throw fail(400, 'Unknown Git diff scope')
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw fail(422, 'No workspace directory selected')
  signal?.throwIfAborted()
  const directory = await realpath(cwd).catch(() => { throw fail(422, 'Workspace directory is unavailable') })
  if (!(await lstat(directory)).isDirectory()) throw fail(422, 'Workspace directory is unavailable')
  // The index can retain private paths even after a directory was removed or replaced.
  const excluded: string[] = []
  const pathspec = ['.']
  if (privateRoot) {
    const original = resolve(privateRoot)
    const roots = new Set([original, await realpath(original).catch(() => original)])
    if (inside(cwd, original)) roots.add(resolve(directory, relative(cwd, original)))
    for (const root of roots) {
      if (inside(root, directory) || inside(root, cwd)) throw fail(403, 'Directory is outside this workspace')
      if (!inside(directory, root)) continue
      excluded.push(root)
      // Exclude before Git pairs renames or emits patch bytes, even for paths containing glob characters.
      pathspec.push(':(exclude,literal)' + relative(directory, root).split(sep).join('/'))
    }
  }
  const inWorktree = await git(directory, ['rev-parse', '--is-inside-work-tree'], signal)
  if (inWorktree.trim() !== 'true') throw fail(422, 'Not a Git worktree')
  const allows = (target: string) => inside(directory, target) && !excluded.some(root => inside(root, target))
  return { directory, pathspec, allows }
}

async function readDiff(workspace: DiffWorkspace, scope: string, signal?: AbortSignal) {
  const { directory, pathspec } = workspace
  const [range, overrides] = await Promise.all([comparison(directory, scope, signal), filterOverrides(args => git(directory, args, signal, [1]))])
  const diffArgs = [...overrides, '-c', 'core.quotePath=false', 'diff', '--raw', '-z', '--patch', '--no-ext-diff', '--no-textconv',
    '--no-color', '--relative', '-M', '--src-prefix=a/', '--dst-prefix=b/', '--submodule=short', '--ignore-submodules=dirty']
  const [patch, listed] = await Promise.all([
    git(directory, [...diffArgs, ...range, '--', ...pathspec], signal),
    scope === 'staged' ? '' : git(directory, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...pathspec], signal),
  ])
  const tracked = trackedFiles(patch, workspace)
  const untracked = await untrackedFiles(workspace, listed, maxBuffer - Buffer.byteLength(patch), signal)
  return { base: null, files: await classify(directory, [...tracked, ...untracked.files], scope, signal), omitted: untracked.omitted }
}

export async function workspaceDiff(cwd: unknown, signal?: AbortSignal, scope = 'uncommitted', options: DiffOptions = {}) {
  return readDiff(await diffWorkspace(cwd, scope, signal, options), scope, signal)
}

export async function workspaceDiffText(cwd: unknown, signal: AbortSignal | undefined, scope: string, path: string | null,
  expectedDigest: string | null, options: DiffOptions = {}) {
  if (typeof path !== 'string' || isAbsolute(path) || path.split('/').some(part =>
    part === '' || part === '.' || part === '..' || part.includes('\0')) || !/^[a-f0-9]{32}$/.test(expectedDigest ?? '')) {
    throw fail(400, 'Invalid changed file reference')
  }
  const workspace = await diffWorkspace(cwd, scope, signal, options)
  const { directory, allows } = workspace
  if (!allows(resolve(directory, path))) throw fail(403, 'File is outside this workspace')
  const { files } = await readDiff(workspace, scope, signal)
  const file = files.find(file => file.path === path)
  if (!file || file.digest !== expectedDigest) throw fail(409, 'The file diff changed. Refresh changes to read its context.')
  if (file.oversized) throw fail(413, 'The file exceeds the diff context limit')
  if (file.binary || file.status === 'deleted') throw fail(415, 'No text on the new side of this diff')
  // The relative index expression respects sessions rooted below the checkout root.
  let text
  if (scope === 'staged') {
    text = await git(directory, ['cat-file', 'blob', `:0:./${path}`], signal)
  } else {
    const content = await inspectWorktreeFile(workspace, path, maxBuffer, signal).catch(error => ignoreMissingFile(error, signal))
    if (content?.oversized) throw fail(413, 'The file exceeds the diff context limit')
    text = diffText(content?.bytes)
  }
  if (text === undefined || text.includes('\0')) throw fail(415, 'No text on the new side of this diff')
  if (text.split('\n', maxContextLines + 2).length > maxContextLines + 1) throw fail(413, 'The file exceeds the diff context limit')
  return { text }
}
