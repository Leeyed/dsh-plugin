import { commandExecution, completeExecution } from './command-execution.mjs'
import { activity, toolLocations } from './tool-preview.mjs'
import { resultText } from './tool-result-text.mjs'

type Row = Record<string, unknown>
const toolKinds = new Set(['read', 'write', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])

const agyShellTools = new Set(['run_command', 'command_status', 'send_command_input'])

export function agyCommandExecution(name: string, args?: Row) {
  if (!agyShellTools.has(name)) return undefined
  return commandExecution({
    command: args?.CommandLine ?? args?.command,
    input: name === 'send_command_input' ? args?.Input ?? args?.input : undefined,
  })
}

const agyTimestamp = '(?:Created|Completed) At: \\d{4}-\\d{2}-\\d{2}T[^\\r\\n]{8,32}\\r?\\n'
const agyResultHeader = new RegExp(
  `^(?:${agyTimestamp})*(?:(?:The tool's output was truncated[^\\r\\n]*\\r?\\n\\r?\\n[^\\r\\n]*\\r?\\n)(?:${agyTimestamp})*)?Command exited with code (-?\\d+)\\.(?:\\r?\\n\\r?\\n|$)`,
)
const agyBackgroundHeader = new RegExp(`^(?:${agyTimestamp})*Tool is running as a background task with task id: [^\\r\\n]+`)

export function agyTranscriptCommandResult(text: unknown) {
  if (typeof text !== 'string') return undefined
  const match = agyResultHeader.exec(text)
  if (match) return commandExecution({
    output: text.slice(match[0].length),
    exitCode: Number(match[1]),
    outputTruncated: match[0].includes('output was truncated'),
  })
  if (agyBackgroundHeader.test(text)) {
    const log = /\r?\nTask logs are available at: [^\r\n]+\r?\nLog output:(?:\r?\n|$)/.exec(text)
    return log ? commandExecution({ output: text.slice(log.index + log[0].length) }) : undefined
  }
}

export function agyCommandResult(value: unknown, content: unknown) {
  const raw = value as Row | null | undefined
  const stdout = raw?.stdout ?? raw?.Stdout
  const stderr = raw?.stderr ?? raw?.Stderr
  const exitCode = raw?.exitCode ?? raw?.exit_code ?? raw?.ExitCode
  if (typeof stdout === 'string' || typeof stderr === 'string') {
    return commandExecution({ stdout, stderr, exitCode })
  }
  const output = resultText(raw?.output ?? raw?.Output ?? raw) ??
    resultText(Array.isArray(content) ? content.filter(item => item?.type === 'content').map(item => item.content) : content)
  const transcript = agyTranscriptCommandResult(output)
  if (transcript || agyBackgroundHeader.test(output ?? '')) return completeExecution(transcript, commandExecution({ exitCode }))
  return commandExecution({ output, exitCode })
}

const agyKinds = new Map(Object.entries({
  read_file: 'read', view_file: 'read', view_file_outline: 'read', view_code_item: 'read',
  edit_file: 'edit', write_file: 'write', write_to_file: 'write', replace_file_content: 'edit', multi_replace_file_content: 'edit',
  delete_file: 'delete', move_file: 'move',
  grep_search: 'search', find_by_name: 'search', list_dir: 'search', list_directory: 'search', search_web: 'search',
  run_command: 'execute', command_status: 'execute', send_command_input: 'execute',
  read_url_content: 'fetch', browser_subagent: 'fetch',
}))

export function agyToolActivity(name: string, args?: Row, nativeKind?: string, nativeLocations?: unknown) {
  const namedKind = agyKinds.get(name)
  const kind = namedKind === 'write' || !toolKinds.has(nativeKind ?? '') || nativeKind === 'other' ? namedKind ?? 'other' : nativeKind!
  const locations = toolLocations(nativeLocations)
  if (locations.length) return { kind, locations }
  if (!['read', 'write', 'edit', 'delete', 'move', 'search'].includes(kind)) return { kind }
  const path = args?.Path ?? args?.AbsolutePath ?? args?.TargetFile ?? args?.SearchPath ?? args?.path
  const line = args?.StartLine ?? args?.StartLineNumber ?? args?.start_line
  const paths: { path: unknown; line?: unknown }[] = [{ path, line }]
  if (kind === 'move') paths.push({ path: args?.DestinationPath })
  return activity(kind, paths)
}
