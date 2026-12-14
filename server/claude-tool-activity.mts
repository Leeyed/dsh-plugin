import { commandExecution } from './command-execution.mjs'
import { titlePrefix } from './preview-text.mjs'
import { activity, maxReadLines, maxSearchMatches, maxSearchPaths, toolLocations, toolRead, toolDiffs, toolSearch, toolErrorText } from './tool-preview.mjs'
import { resultText } from './tool-result-text.mjs'

type Row = Record<string, unknown>
const fields = (raw: unknown): Row | undefined => raw != null && typeof raw === 'object' ? raw as Row : undefined
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
export interface ClaudeToolMetadata {
  kind: string
  locations?: ReturnType<typeof toolLocations>
  execution?: ReturnType<typeof commandExecution>
  diffs?: ReturnType<typeof toolDiffs>
}
export interface ClaudeToolDetails {
  locations?: ReturnType<typeof toolLocations>
  read?: ReturnType<typeof toolRead>
  search?: ReturnType<typeof toolSearch>
  diffs?: ReturnType<typeof toolDiffs>
  error?: string
}

const claudeShellTools = new Set<unknown>(['Bash', 'PowerShell'])

export function claudeCommandResult(name: unknown, block: { content?: unknown; is_error?: unknown } | null | undefined, raw: unknown) {
  const result = fields(raw)
  if (!claudeShellTools.has(name)) return undefined
  const { stdout, stderr } = result ?? {}
  const background = typeof result?.backgroundTaskId === 'string' && Boolean(result.backgroundTaskId.trim())
  if (result?.isImage !== true && (typeof stdout === 'string' || typeof stderr === 'string')) {
    return commandExecution({ stdout, stderr, background, exitCode: result?.exitCode ?? result?.exit_code })
  }
  let output = resultText(block?.content)
  // Claude prefixes its failed shell results with the process status when available.
  const exit = Boolean(block?.is_error) && /^Exit code (-?\d+)\r?\n/.exec(output ?? '')
  if (exit && output) output = output.slice(exit[0].length)
  return commandExecution({ output, background, exitCode: result?.exitCode ?? result?.exit_code ?? (exit ? Number(exit[1]) : undefined) })
}

const claudeKinds = new Map(Object.entries({
  Read: 'read', Write: 'write', Edit: 'edit', MultiEdit: 'edit', NotebookEdit: 'edit',
  Grep: 'search', Glob: 'search', Bash: 'execute', PowerShell: 'execute',
  WebSearch: 'search', WebFetch: 'fetch', EnterPlanMode: 'switch_mode', ExitPlanMode: 'switch_mode',
}))

export function claudeToolTitle(name: string | undefined, raw: unknown): string
export function claudeToolTitle(name: unknown, raw: unknown): unknown
export function claudeToolTitle(name: unknown, raw: unknown) {
  const input = fields(raw)
  const detail = input?.file_path || input?.notebook_path || input?.filePath || input?.path || input?.command ||
    input?.pattern || input?.url || input?.query || input?.description || input?.subagent_type || ''
  return detail ? `${name}: ${titlePrefix(String(detail).replace(/\s+/g, ' ').trim(), 80)}` : (name || 'Tool')
}

export function claudeToolDiffs(name: unknown, raw: unknown) {
  const input = fields(raw)
  if (!input) return undefined
  const path = input.file_path ?? input.filePath ?? input.path
  if (name === 'Write' && typeof path === 'string' && typeof input.content === 'string') {
    return toolDiffs([{ path, oldText: null, newText: input.content }])
  }
  if (name === 'Edit' && typeof path === 'string' &&
      typeof input.old_string === 'string' && typeof input.new_string === 'string') {
    return toolDiffs([{ path, oldText: input.old_string || null, newText: input.new_string }])
  }
  if (name === 'MultiEdit' && typeof path === 'string' && Array.isArray(input.edits)) {
    return toolDiffs(input.edits.map(edit => ({
      path,
      oldText: typeof edit?.old_string === 'string' ? (edit.old_string || null) : undefined,
      newText: edit?.new_string,
    })))
  }
  if (name === 'NotebookEdit' && typeof input.notebook_path === 'string' && typeof input.new_source === 'string') {
    return toolDiffs([{ path: input.notebook_path, oldText: null, newText: input.new_source }])
  }
  return undefined
}

export function claudeToolActivity(name: unknown, raw: unknown): ClaudeToolMetadata {
  const input = fields(raw)
  const kind = claudeKinds.get(typeof name === 'string' ? name : '') ?? 'other'
  const filePath = input?.file_path ?? input?.filePath
  if (kind === 'read') return activity(kind, [{ path: filePath ?? input?.path, line: input?.offset }])
  if (kind === 'edit' || kind === 'write') {
    const diffs = claudeToolDiffs(name, input)
    return activity(kind, [{ path: filePath ?? input?.notebook_path ?? input?.path }], diffs ? { diffs } : undefined)
  }
  if (name === 'Grep' || name === 'Glob') return activity(kind, [{ path: input?.path }])
  if (claudeShellTools.has(name)) {
    const execution = commandExecution({ command: input?.command, background: input?.run_in_background })
    return { kind, ...(execution ? { execution } : {}) }
  }
  return { kind }
}

function stripClaudeReminders(text: string) {
  return text.replace(/\n?<system-reminder>[\s\S]*?<\/system-reminder>/gi, '').trimEnd()
}

// Scan offsets without splitting or normalizing a multi-megabyte result.
// Only structured Read drops one final newline. Paths split on LF only.
function scanLines(text: string, format: 'file' | 'lines' | 'paths', visit: (start: number, end: number, index: number) => void) {
  let start = 0, count = 0
  let cr = format === 'paths' ? -1 : text.indexOf('\r'), lf = text.indexOf('\n')
  while (cr >= 0 || lf >= 0) {
    const end = cr >= 0 && (lf < 0 || cr < lf) ? cr : lf
    visit(start,end,count++)
    start = end + (end === cr && lf === cr + 1 ? 2 : 1)
    if (cr === end) cr = text.indexOf('\r',start)
    if (lf >= 0 && lf < start) lf = text.indexOf('\n',start)
  }
  if (start < text.length || format !== 'file') visit(start,text.length,count++)
  return count
}

function parseClaudeReadLines(text: string, start: number, file?: Row) {
  const plain: { number: number; text: string }[] = []
  // A single non-numbered line, even beyond the preview, changes the format.
  let numbered: typeof plain | undefined = file ? undefined : []
  let lastNumber = 0
  const rowNumber = /^\s*(\d+)[→\t](.*)$/
  const cleaned = file ? text : stripClaudeReminders(text)
  const count = !cleaned ? 0 : scanLines(cleaned,file ? 'file' : 'lines', (from,to,index) => {
    if (!numbered && index >= maxReadLines) return
    const line = cleaned.slice(from,to)
    if (index < maxReadLines) plain.push({ number:start + index, text:line })
    if (!numbered) return
    const match = rowNumber.exec(line)
    if (!match) { numbered = undefined; return }
    lastNumber = Number(match[1])
    if (numbered.length < maxReadLines && positive(lastNumber)) numbered.push({ number:lastNumber, text:match[2] })
  })
  const totalLines = file ? (positive(file.totalLines) || file.totalLines === 0 ? file.totalLines : count)
    : Math.max(count, numbered ? lastNumber : start + count - 1)
  return { lines:numbered ?? plain, totalLines }
}

function parseClaudePaths(content: string) {
  const paths: string[] = []
  const whitespace = /\s/
  let total = 0
  scanLines(content,'paths',(from,to) => {
    while (from < to && whitespace.test(content[from])) from++
    if (from === to) return
    total++
    if (paths.length >= maxSearchPaths) return
    const path = content.slice(from,to).trimEnd()
    if (!path.includes('\0')) paths.push(path)
  })
  return toolSearch({kind:'paths',paths,total,truncated:total > paths.length},true)
}

function parseClaudeGrepMatches(content: string, result?: Row) {
  type Group = { path: string; matches: { lineNumber: number; line: string }[] }
  const groups = new Map<string, Group>()
  const files: Group[] = []
  const hit = /^(.+?):(\d+):(.*)$/
  let count = 0
  let colon = content.indexOf(':')
  if (colon >= 0) scanLines(content,'lines',(from,to) => {
    if (colon < 0 || colon >= to) return
    colon = content.indexOf(':',to)
    const rawLine = content.slice(from,to)
    const match = hit.exec(rawLine)
    if (!match) return
    const [, path, num, line] = match
    const lineNumber = Number(num)
    if (!positive(lineNumber)) return
    count++
    let group = groups.get(path)
    if (!group) {
      if (count > maxSearchMatches) return
      group = {path,matches:[]}
      groups.set(path,group)
      files.push(group)
    }
    // Results are grouped in first-file order. A late hit for an earlier
    // file displaces the very last displayed hit, not the last one read.
    if (count > maxSearchMatches) {
      const tail = files.at(-1)!
      if (tail === group) return
      tail.matches.pop()
      if (!tail.matches.length) { files.pop(); groups.delete(tail.path) }
    }
    group.matches.push({lineNumber,line})
  })
  if (!count && !result) return
  const reported = result?.numLines
  const total = positive(reported) && reported >= Math.min(count,maxSearchMatches) ? reported : count
  return toolSearch({kind:'matches',files,total,truncated:Boolean(result?.appliedLimit) || count > maxSearchMatches},true)
}

export function claudeToolResult(name: unknown, rawInput: unknown, block: { content?: unknown; is_error?: unknown } | null | undefined, rawResult?: unknown): ClaudeToolDetails {
  const input = fields(rawInput), result = fields(rawResult)
  const text = resultText(block?.content)
  if (block?.is_error) {
    const error = toolErrorText(text ?? (typeof result?.error === 'string' ? result.error : undefined))
    return error ? { error } : {}
  }
  if (name === 'Read') {
    const file = fields(result?.file)
    const inputPath = input?.file_path ?? input?.filePath ?? input?.path
    const path = inputPath ?? file?.filePath
    const backfill = !inputPath && file?.filePath
      ? toolLocations([{ path: file.filePath, line: file.startLine ?? input?.offset }]) : []
    if (typeof file?.content === 'string') {
      const start = positive(file.startLine) ? file.startLine
        : (positive(input?.offset) ? input.offset : 1)
      const read = toolRead({ label: path, ...parseClaudeReadLines(file.content,start,file) }, true)
      return { ...(backfill.length ? { locations: backfill } : {}), ...(read ? { read } : {}) }
    }
    if (typeof text === 'string' && text.trim()) {
      const read = toolRead({ label: path, ...parseClaudeReadLines(text,positive(input?.offset) ? input.offset : 1) }, true)
      return { ...(backfill.length ? { locations: backfill } : {}), ...(read ? { read } : {}) }
    }
    return backfill.length ? { locations: backfill } : {}
  }
  if (name === 'Write' && result?.type === 'update' && typeof result.originalFile === 'string' &&
      typeof (result.content ?? input?.content) === 'string' && typeof (result.filePath ?? input?.file_path) === 'string') {
    const inputPath = input?.file_path ?? input?.filePath ?? input?.path
    const targetPath = result.filePath ?? inputPath
    const backfill = !inputPath && result.filePath ? toolLocations([{ path: result.filePath }]) : []
    const diffs = toolDiffs([{
      path: targetPath,
      oldText: result.originalFile,
      newText: result.content ?? input?.content,
    }])
    return { ...(backfill.length ? { locations: backfill } : {}), ...(diffs ? { diffs } : {}) }
  }
  if ((name === 'Write' || name === 'Edit' || name === 'MultiEdit') && !(input?.file_path ?? input?.filePath ?? input?.path) &&
      typeof result?.filePath === 'string' && result.filePath) {
    const locations = toolLocations([{ path: result.filePath }])
    return locations.length ? { locations } : {}
  }
  if (name === 'Glob') {
    if (Array.isArray(result?.filenames)) {
      const search = toolSearch({
        kind: 'paths',
        paths: result.filenames,
        total: Number.isSafeInteger(result.numFiles) ? result.numFiles : result.filenames.length,
        truncated: Boolean(result.truncated),
      })
      return search ? { search } : {}
    }
    if (typeof text === 'string') {
      const cleaned = stripClaudeReminders(text).trim()
      const search = parseClaudePaths(/^no files found$/i.test(cleaned) ? '' : cleaned)
      return search ? { search } : {}
    }
    return {}
  }
  if (name === 'Grep') {
    if (result?.mode === 'content' && typeof result.content === 'string') {
      const search = parseClaudeGrepMatches(result.content,result)
      return search ? { search } : {}
    }
    if (Array.isArray(result?.filenames)) {
      const search = toolSearch({
        kind: 'paths',
        paths: result.filenames,
        total: Number.isSafeInteger(result.numFiles) ? result.numFiles : result.filenames.length,
        truncated: Boolean(result.appliedLimit),
      })
      return search ? { search } : {}
    }
    if (typeof text === 'string') {
      const cleaned = stripClaudeReminders(text).trim()
      const search = parseClaudeGrepMatches(cleaned) ?? parseClaudePaths(/^no matches found$/i.test(cleaned) ? '' : cleaned)
      return search ? { search } : {}
    }
    return {}
  }
  return {}
}
