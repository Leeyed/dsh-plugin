import type { TerminalResumeArgs } from '../engines/types.d.mts'

type RecordView = {remoteId?: string; configId?: string; resumable?: boolean; dshModel?: string; modelProvider?: string; agyHistoryProfileId?: string}
type Overrides = Record<string, {baseUrl?: string; env?: Record<string, unknown>} | undefined>

// Copied into the user's shell, never executed by Direct Chat. Restrict the
// alphabet rather than assume which shell's escaping rules the terminal uses.
function formatArgv(argv: readonly string[]): string | undefined {
  if (!Array.isArray(argv) || !argv.length || typeof argv[0] !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(argv[0])) return
  const words: string[] = []
  for (const arg of argv) {
    if (typeof arg !== 'string' || /[^a-zA-Z0-9_.,:/@+=' -]/.test(arg)) return
    words.push(arg && !/[ ']/.test(arg) ? arg : `"${arg}"`)
  }
  return words.join(' ')
}

export function terminalResumeCommand(engine: {terminalResumeArgs?: TerminalResumeArgs} | undefined, record: RecordView, profileId: string, overrides: Overrides = {}): string | undefined {
  const {remoteId, modelProvider} = record
  if (!engine?.terminalResumeArgs || (record.configId ?? 'default') !== 'default' || record.resumable === false || record.dshModel ||
      !remoteId || typeof remoteId !== 'string' || !profileId || profileId.startsWith('dsh:')) return
  const hasLaunchOverrides = (id: string) => {
    const settings = Object.hasOwn(overrides, id) ? overrides[id] : undefined
    return Boolean(settings?.baseUrl || Object.keys(settings?.env ?? {}).length)
  }
  if (hasLaunchOverrides(profileId)) return
  try {
    const argv = engine.terminalResumeArgs({remoteId, profileId, modelProvider, historyProfileId: record.agyHistoryProfileId ?? profileId, hasLaunchOverrides})
    if (argv instanceof Promise) { void argv.catch(() => {}); return }
    return Array.isArray(argv) ? formatArgv(argv) : undefined
  } catch { return undefined } // A broken optional adapter must not break the session list.
}
