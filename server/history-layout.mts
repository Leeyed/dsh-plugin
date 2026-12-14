export const HISTORY_ENGINES = ['agy', 'codex', 'claude'] as const
export type HistoryEngine = typeof HISTORY_ENGINES[number]
type Entry = { name: string; kind: 'directory' | 'jsonl' | 'sqlite'; ext?: string; auxiliary?: true }

// Auxiliary data is checked before removal but is not required to resume a transcript.
const layouts: Record<HistoryEngine, Entry[]> = {
  agy: [
    { name: 'conversations', kind: 'directory', ext: '.db' },
    { name: 'brain', kind: 'directory' },
    { name: 'annotations', kind: 'directory' },
    { name: 'conversation_summaries.db', kind: 'sqlite' },
  ],
  codex: [
    { name: 'sessions', kind: 'directory', ext: '.jsonl' },
    { name: 'archived_sessions', kind: 'directory', ext: '.jsonl' },
    { name: 'session_index.jsonl', kind: 'jsonl' },
    { name: 'state_5.sqlite', kind: 'sqlite' },
  ],
  claude: [
    { name: 'projects', kind: 'directory', ext: '.jsonl' },
    { name: 'plans', kind: 'directory', auxiliary: true },
    { name: 'teams', kind: 'directory', auxiliary: true },
    { name: 'tasks', kind: 'directory', auxiliary: true },
    { name: 'session-env', kind: 'directory', auxiliary: true },
    { name: 'history.jsonl', kind: 'jsonl', auxiliary: true },
  ],
}

export function historyLayout(engine: string): readonly Entry[] {
  return Object.hasOwn(layouts,engine) ? layouts[engine as HistoryEngine] : []
}

const resumeEntries = new Map<string, readonly string[]>(HISTORY_ENGINES.map(engine =>
  [engine, layouts[engine].filter(entry => !entry.auxiliary).map(entry => entry.name)]))
export const sessionHistoryEntries = (engine: string) => resumeEntries.get(engine)
